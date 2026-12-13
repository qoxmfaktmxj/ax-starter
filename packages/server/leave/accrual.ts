import { and, asc, desc, eq, isNull, sql } from "drizzle-orm";
import type { LeaveAccrualInput } from "../../contracts/leave-accrual";
import {
  applyLeaveAccrualCommand,
  leaveAccrualWorkspaceQuery,
  reviewLeaveAccrualCommand,
  type LeaveAccrualReviewCommand,
  type LeaveAccrualReviewSnapshot,
  type LeaveAccrualWorkspace,
} from "../../contracts/leave-accrual-workspace";
import type { ExecutionContext } from "../../core/authz";
import { businessDate } from "../../core/time-zone";
import {
  calculateLeaveAccrual,
  deriveLeaveAccrualWindow,
} from "../../core/leave-accrual";
import {
  approvalActor,
  approvalWrite,
  command,
  digest,
  has,
} from "../approvals/service";
import { serverTime, type Tx } from "../attendance/service";
import { ApiError } from "../auth/context";
import { db } from "../db";
import { appUsers, employees, organizations } from "../db/schema";
import {
  attendanceEvidence,
  manualCredits,
  reconcileAttendance,
  reconcileManualCredits,
} from "./accrual-evidence";
import { readStatutoryLedger } from "./accrual-ledger";
import {
  leaveAccrualReviews as reviews,
  leaveStatutoryEntitlements as entitlements,
  leaveStatutoryManualMatches,
} from "./accrual-tables";
import { leavePolicies } from "./tables";

type Actor = typeof appUsers.$inferSelect;
type Selection = Pick<
  LeaveAccrualReviewCommand,
  "employeeId" | "policyId" | "kind" | "cycle"
>;
const invalid = (message: string) => new ApiError(422, "VALIDATION", message);
const denied = () =>
  new ApiError(
    403,
    "FORBIDDEN",
    "법정 연차를 조회하거나 관리할 권한을 확인하세요.",
  );
const changed = () =>
  new ApiError(
    409,
    "VERSION_CONFLICT",
    "연차 산정 근거가 변경되었습니다. 다시 조회하고 검토하세요.",
  );

function visibleEmployee(employee: Awaited<ReturnType<typeof person>>) {
  const { id, employeeNo, name, orgName, hireDate, retiredOn } = employee;
  return { id, employeeNo, name, orgName, hireDate, retiredOn };
}

function canManage(ctx: ExecutionContext, actor: Actor) {
  return (
    actor.dataScope === "ALL" &&
    ctx.dataScope === "ALL" &&
    has(ctx, actor, "leave.manage")
  );
}

async function person(tx: Tx, id: string, orgId?: string, write = false) {
  const query = tx
    .select({
      id: employees.id,
      employeeNo: employees.employeeNo,
      name: employees.name,
      orgId: employees.orgId,
      orgName: organizations.name,
      hireDate: employees.hireDate,
      retiredOn: employees.retiredOn,
      status: employees.status,
      rowVersion: employees.rowVersion,
    })
    .from(employees)
    .innerJoin(organizations, eq(organizations.id, employees.orgId))
    .where(
      and(
        eq(employees.id, id),
        isNull(employees.deletedAt),
        orgId ? eq(employees.orgId, orgId) : undefined,
      ),
    );
  const [row] = await (write ? query.for("update", { of: employees }) : query);
  if (!row)
    throw new ApiError(
      404,
      "NOT_FOUND",
      "연차를 조회할 사원을 찾을 수 없습니다.",
    );
  return row;
}

async function assessment(
  tx: Tx,
  selection: Selection,
  employee: Awaited<ReturnType<typeof person>>,
) {
  const today = businessDate(await serverTime(tx));
  const [policy] = await tx
    .select()
    .from(leavePolicies)
    .where(eq(leavePolicies.id, selection.policyId));
  const window = deriveLeaveAccrualWindow(
    employee.hireDate,
    selection.kind,
    selection.cycle,
  );
  if (
    !policy ||
    (window && policy.year !== Number(window.validFrom.slice(0, 4)))
  )
    throw invalid("연차 발생일이 속한 연도의 휴가 기준을 선택하세요.");
  const recordedMonths = await attendanceEvidence(tx, employee.id, window);
  const manualGrants = await manualCredits(
    tx,
    employee.id,
    policy,
    window,
    today,
  );
  const [existing] = window
    ? await tx
        .select({ id: entitlements.id })
        .from(entitlements)
        .where(
          and(
            eq(entitlements.employeeId, employee.id),
            eq(entitlements.kind, selection.kind),
            eq(entitlements.periodStart, window.periodStart),
            eq(entitlements.periodEnd, window.periodEnd),
          ),
        )
    : [];
  const activeOnGrant =
    window && (employee.status !== "RETIRED" || employee.retiredOn)
      ? !employee.retiredOn || employee.retiredOn >= window.validFrom
      : null;
  const input: LeaveAccrualInput = {
    kind: selection.kind,
    cycle: selection.cycle,
    hireDate: employee.hireDate,
    asOf: today,
    eligibility: "UNKNOWN",
    schedule: { kind: "UNKNOWN" },
    employedOnGrantDate: activeOnGrant,
    months: recordedMonths.map((record) => record.month),
  };
  const version = digest({
    employee,
    policy,
    input,
    recordedMonths,
    manualGrants,
    existing,
  });
  return {
    today,
    policy,
    recordedMonths,
    manualGrants,
    existing,
    input,
    version,
  };
}

function maybeEligible(snapshot: LeaveAccrualReviewSnapshot) {
  return (
    snapshot.result.status === "ELIGIBLE" &&
    Boolean(
      snapshot.result.minutes &&
      snapshot.result.validFrom &&
      snapshot.result.validThrough,
    )
  );
}

export async function readLeaveAccrual(
  ctx: ExecutionContext,
  params: URLSearchParams,
): Promise<LeaveAccrualWorkspace> {
  const parsed = leaveAccrualWorkspaceQuery.safeParse(
    Object.fromEntries(params),
  );
  if (!parsed.success) throw invalid("법정 연차 조회 조건을 확인하세요.");
  const query = parsed.data;
  return db.transaction(
    async (tx) => {
      const actor = await approvalActor(tx, ctx);
      const manage = canManage(ctx, actor);
      const today = businessDate(await serverTime(tx));
      if (query.view === "self") {
        if (!has(ctx, actor, "leave.self") || !actor.employeeId || !actor.orgId)
          throw denied();
        const employee = await person(tx, actor.employeeId, actor.orgId);
        return {
          today,
          canManage: manage,
          employee: visibleEmployee(employee),
          policies: [],
          ledger: await readStatutoryLedger(tx, employee.id, today),
          preview: null,
        };
      }
      if (!manage) throw denied();
      const policies = await tx
        .select()
        .from(leavePolicies)
        .orderBy(desc(leavePolicies.year), asc(leavePolicies.code));
      const employee = query.employeeId
        ? await person(tx, query.employeeId)
        : null;
      const ledger = employee
        ? await readStatutoryLedger(tx, employee.id, today)
        : [];
      if (!employee || !query.policyId || !query.kind || !query.cycle)
        return {
          today,
          canManage: manage,
          employee: employee ? visibleEmployee(employee) : null,
          policies,
          ledger,
          preview: null,
        };
      const source = await assessment(
        tx,
        {
          employeeId: employee.id,
          policyId: query.policyId,
          kind: query.kind,
          cycle: query.cycle,
        },
        employee,
      );
      const [review] = await tx
        .select()
        .from(reviews)
        .where(
          and(
            eq(reviews.employeeId, employee.id),
            eq(reviews.policyId, query.policyId),
            sql`${reviews.snapshot}->>'kind' = ${query.kind}`,
            sql`${reviews.snapshot}->>'cycle' = ${String(query.cycle)}`,
          ),
        )
        .orderBy(desc(reviews.reviewedAt), desc(reviews.id))
        .limit(1);
      const attendance = reconcileAttendance(source.recordedMonths);
      return {
        today,
        canManage: manage,
        employee: visibleEmployee(employee),
        policies,
        ledger,
        preview: {
          version: source.version,
          result: calculateLeaveAccrual(source.input),
          months: attendance.months,
          requiresHrAttendance: attendance.sources.some(
            (item) => item.source === "UNCONFIRMED",
          ),
          manualGrants: source.manualGrants,
          existingEntitlementId: source.existing?.id ?? null,
          review: review
            ? {
                id: review.id,
                version: review.version,
                result: review.snapshot.result,
                manualOffsetMinutes: review.snapshot.manualOffsetMinutes,
                manualTransferredMinutes:
                  review.snapshot.manualTransfers?.reduce(
                    (sum, item) => sum + item.transferredMinutes,
                    0,
                  ) ?? 0,
                canApply:
                  !source.existing &&
                  review.version === source.version &&
                  maybeEligible(review.snapshot),
                attendanceSources: review.snapshot.attendanceSources,
                note: review.snapshot.evidence.note,
              }
            : null,
        },
      };
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}

export async function reviewLeaveAccrual(ctx: ExecutionContext, raw: unknown) {
  const parsed = reviewLeaveAccrualCommand.safeParse(raw);
  if (!parsed.success)
    throw invalid("출근 증빙, 연차 대상 및 수동 부여 대사 내역을 확인하세요.");
  const evidence = parsed.data;
  const op = "leave.statutory.review";
  return approvalWrite(ctx, op, async (tx, actor) => {
    if (!canManage(ctx, actor)) throw denied();
    const employee = await person(tx, evidence.employeeId, undefined, true);
    return command(
      tx,
      ctx,
      actor,
      op,
      evidence.requestId,
      evidence,
      async () => {
        const source = await assessment(tx, evidence, employee);
        if (source.version !== evidence.version || source.existing)
          throw changed();
        const attendance = reconcileAttendance(
          source.recordedMonths,
          evidence.attendance,
        );
        const input: LeaveAccrualInput = {
          ...source.input,
          months: attendance.months.filter(
            (month, i) => attendance.sources[i].source !== "UNCONFIRMED",
          ),
          eligibility: evidence.eligibility,
          schedule: evidence.schedule,
          reviewConditions: evidence.reviewConditions,
        };
        // A missing weekday denominator must not turn incomplete records into a grant.
        const result = calculateLeaveAccrual(input);
        const manualTotal = evidence.manualMatches.reduce(
          (sum, item) => sum + item.minutes,
          0,
        );
        if (result.minutes !== null && manualTotal > result.minutes)
          throw invalid(
            "기발생 수동 권리 대사 합계는 법정 산정 분수를 초과할 수 없습니다.",
          );
        const manualTransfers = reconcileManualCredits(
          source.manualGrants,
          evidence.manualMatches,
        );
        const manualOffsetMinutes =
          manualTotal -
          manualTransfers.reduce(
            (sum, item) => sum + item.transferredMinutes,
            0,
          );
        const snapshot: LeaveAccrualReviewSnapshot = {
          kind: evidence.kind,
          cycle: evidence.cycle,
          evidence,
          input,
          result,
          manualOffsetMinutes,
          manualTransfers,
          attendanceSources: attendance.sources,
        };
        const [saved] = await tx
          .insert(reviews)
          .values({
            employeeId: employee.id,
            orgId: employee.orgId,
            policyId: source.policy.id,
            version: source.version,
            snapshot,
            reviewedBy: actor.id,
          })
          .returning({ id: reviews.id });
        return { id: saved.id, version: source.version, result };
      },
      [
        "attendanceSources",
        "eligibility",
        "schedule",
        "manualMatches",
        "result",
      ],
    );
  });
}

export async function applyLeaveAccrual(ctx: ExecutionContext, raw: unknown) {
  const parsed = applyLeaveAccrualCommand.safeParse(raw);
  if (!parsed.success)
    throw invalid("연차 검토 결과와 기준 버전을 확인하세요.");
  const action = parsed.data;
  const op = "leave.statutory.apply";
  return approvalWrite(ctx, op, async (tx, actor) => {
    if (!canManage(ctx, actor)) throw denied();
    const [review] = await tx
      .select()
      .from(reviews)
      .where(eq(reviews.id, action.reviewId));
    if (!review)
      throw new ApiError(
        404,
        "NOT_FOUND",
        "저장한 연차 검토 결과를 찾을 수 없습니다.",
      );
    const employee = await person(tx, review.employeeId, undefined, true);
    return command(
      tx,
      ctx,
      actor,
      op,
      action.requestId,
      action,
      async () => {
        const source = await assessment(tx, review.snapshot.evidence, employee);
        if (
          action.version !== review.version ||
          source.version !== review.version ||
          source.existing
        )
          throw changed();
        const { result, manualOffsetMinutes, manualTransfers } =
          review.snapshot;
        if (!maybeEligible(review.snapshot))
          throw invalid(
            "확정한 발생 조건과 증빙이 있는 연차만 반영할 수 있습니다.",
          );
        const [saved] = await tx
          .insert(entitlements)
          .values({
            employeeId: employee.id,
            orgId: employee.orgId,
            reviewId: review.id,
            kind: result.kind,
            policyCode: source.policy.code,
            periodStart: result.periodStart!,
            periodEnd: result.periodEnd!,
            validFrom: result.validFrom!,
            validThrough: result.validThrough!,
            minutes: result.minutes!,
            manualOffsetMinutes,
            postedBy: actor.id,
          })
          .onConflictDoNothing()
          .returning({ id: entitlements.id });
        if (!saved) throw changed();
        if (manualTransfers?.length)
          await tx.insert(leaveStatutoryManualMatches).values(
            manualTransfers.map((match) => ({
              ...match,
              entitlementId: saved.id,
            })),
          );
        for (
          let year = source.policy.year + 1;
          year <= Number(result.validThrough!.slice(0, 4));
          year++
        ) {
          await tx
            .insert(leavePolicies)
            .values({
              year,
              code: source.policy.code,
              name: source.policy.name,
              unit: source.policy.unit,
            })
            .onConflictDoNothing();
        }
        return saved;
      },
      [
        "reviewId",
        "validFrom",
        "validThrough",
        "minutes",
        "manualOffsetMinutes",
      ],
    );
  });
}
