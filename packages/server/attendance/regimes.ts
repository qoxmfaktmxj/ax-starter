import { and, asc, desc, eq, gte, isNull, lte, sql } from "drizzle-orm";
import { z } from "zod";
import { workDate } from "../../contracts/day-work";
import {
  assignWorkRegimeCommand,
  closeWorkRegimeCommand,
  type WorkRegimeReview,
  type WorkRegimeWorkspace,
} from "../../contracts/work-regimes";
import type { ExecutionContext } from "../../core/authz";
import { businessDate } from "../../core/time-zone";
import { shiftDay } from "../../core/day-work";
import {
  calculateWorkRegimeSettlement,
  canResolveWorkRegimeFacts,
  canReviewWorkRegimeFacts,
  validateWorkRegime,
} from "../../core/work-regimes";
import {
  approvalActor,
  approvalWrite,
  command,
  digest,
  has,
} from "../approvals/service";
import { ApiError } from "../auth/context";
import { db } from "../db";
import {
  appUsers,
  dayWorkClosures,
  dayWorkPlans,
  employees,
} from "../db/schema";
import { hrAppointments } from "../hr-register/tables";
import { getSettlementLeaves } from "../leave/settlement";
import { readWorkRegimeFacts } from "./regime-facts";
import {
  workRegimeAssignments as assignments,
  workRegimeSettlements as settlements,
} from "./regime-tables";
import { serverTime, type Tx } from "./service";

type Actor = typeof appUsers.$inferSelect;
type Assignment = typeof assignments.$inferSelect;
const subjectFields = {
  id: employees.id,
  orgId: employees.orgId,
  name: employees.name,
  employeeNo: employees.employeeNo,
  hireDate: employees.hireDate,
  retiredOn: employees.retiredOn,
};
type Person = Pick<typeof employees.$inferSelect, keyof typeof subjectFields>;
const denied = () =>
  new ApiError(
    403,
    "FORBIDDEN",
    "근로시간제 조회 또는 관리 권한을 확인하세요.",
  );
const missing = () =>
  new ApiError(
    404,
    "NOT_FOUND",
    "사원 또는 근로시간제 배정을 찾을 수 없습니다.",
  );
const invalid = (message: string) => new ApiError(422, "VALIDATION", message);
const conflict = (message: string) => new ApiError(409, "CONFLICT", message);

async function subject(
  tx: Tx,
  ctx: ExecutionContext,
  actor: Actor,
  employeeNo: string | null,
  write = false,
) {
  const [linked] =
    actor.employeeId && actor.orgId
      ? await tx
          .select({ id: employees.id, status: employees.status })
          .from(employees)
          .where(
            and(
              eq(employees.id, actor.employeeId),
              eq(employees.orgId, actor.orgId),
              isNull(employees.deletedAt),
            ),
          )
      : [];
  const manager = has(ctx, actor, "attendance.team");
  const all = manager && actor.dataScope === "ALL" && ctx.dataScope === "ALL";
  const canManage =
    all ||
    Boolean(
      manager && actor.dataScope === "ORG" && linked?.status === "ACTIVE",
    );
  const canSelf = has(ctx, actor, "attendance.self") && Boolean(linked);
  if ((!employeeNo && !canSelf) || (employeeNo && !canManage)) throw denied();
  const query = tx
    .select(subjectFields)
    .from(employees)
    .where(
      and(
        isNull(employees.deletedAt),
        employeeNo
          ? eq(employees.employeeNo, employeeNo)
          : eq(employees.id, linked!.id),
        employeeNo && !all ? eq(employees.orgId, actor.orgId!) : undefined,
      ),
    );
  const [person] = await (write ? query.for("update") : query);
  if (!person) throw missing();
  const self = person.id === actor.employeeId;
  if (write && self) throw denied();
  return { person, self, canManage, all };
}

async function recentOrgEntry(tx: Tx, person: Person) {
  const [entry] = await tx
    .select({ date: hrAppointments.effectiveDate })
    .from(hrAppointments)
    .where(
      and(
        eq(hrAppointments.employeeId, person.id),
        sql`${hrAppointments.after}->>'orgId' = ${person.orgId}`,
        sql`${hrAppointments.before}->>'orgId' <> ${person.orgId}`,
      ),
    )
    .orderBy(desc(hrAppointments.effectiveDate))
    .limit(1);
  return entry?.date;
}

async function effectiveThrough(tx: Tx, person: Person, row: Assignment) {
  const [departure] = await tx
    .select({ date: hrAppointments.effectiveDate })
    .from(hrAppointments)
    .where(
      and(
        eq(hrAppointments.employeeId, person.id),
        gte(hrAppointments.effectiveDate, row.from),
        sql`${hrAppointments.before}->>'orgId' = ${row.orgId}`,
        sql`${hrAppointments.after}->>'orgId' <> ${row.orgId}`,
      ),
    )
    .orderBy(asc(hrAppointments.effectiveDate))
    .limit(1);
  const changedInPeriod = Boolean(departure && departure.date <= row.to);
  const through = [
    row.to,
    person.retiredOn,
    departure && changedInPeriod ? shiftDay(departure.date, -1) : null,
  ]
    .filter((date): date is string => Boolean(date))
    .sort()[0];
  return {
    through,
    changedOrg: changedInPeriod || (!departure && person.orgId !== row.orgId),
    verifiedChangeBoundary: changedInPeriod,
  };
}

async function reviewPeriod(
  tx: Tx,
  person: Person,
  row: Assignment,
  now: Date,
  canManage: boolean,
): Promise<WorkRegimeReview> {
  const [closed] = await tx
    .select({ snapshot: settlements.snapshot })
    .from(settlements)
    .where(eq(settlements.assignmentId, row.id));
  if (closed) {
    const { reviewResolution, ...record } = closed.snapshot;
    return {
      ...record,
      reviewableIssueCodes: record.reviewableIssueCodes ?? [],
      blockingIssueCodes: record.blockingIssueCodes ?? [],
      canCloseWithReview: false,
      ...(canManage && reviewResolution ? { reviewResolution } : {}),
    };
  }
  const from = row.from < person.hireDate ? person.hireDate : row.from;
  const {
    through: to,
    changedOrg,
    verifiedChangeBoundary,
  } = await effectiveThrough(tx, person, row);
  const today = businessDate(now);
  const eligible = from <= to;
  const facts = eligible
    ? await readWorkRegimeFacts(
        tx,
        person.id,
        row.orgId,
        row.assignment,
        from,
        to,
        now,
      )
    : [];
  const calculated = calculateWorkRegimeSettlement(row.assignment, facts, {
    asOf: today,
    effectiveFrom: from,
    effectiveTo: to,
    changedDuringPeriod: changedOrg,
    verifiedChangeBoundary,
  });
  const version = digest({
    id: row.id,
    assignment: row.assignment,
    from,
    to,
    facts,
    calculated,
  });
  const mayClose = canManage && eligible && to < today;
  return {
    ...calculated,
    assignmentId: row.id,
    from,
    to,
    facts,
    version,
    closedAt: null,
    canClose: mayClose && calculated.status === "READY_FOR_REVIEW",
    canCloseWithReview: mayClose && canReviewWorkRegimeFacts(calculated),
  };
}

export async function readWorkRegimes(
  ctx: ExecutionContext,
  employeeNo: string | null,
  date: string | null,
): Promise<WorkRegimeWorkspace> {
  const parsed = z
    .object({
      employeeNo: z.string().min(1).max(20).nullable(),
      date: workDate.nullable(),
    })
    .safeParse({ employeeNo, date });
  if (!parsed.success) throw invalid("사번과 기준일을 확인하세요.");
  return db.transaction(
    async (tx) => {
      const actor = await approvalActor(tx, ctx);
      const { person, self, canManage, all } = await subject(
        tx,
        ctx,
        actor,
        parsed.data.employeeNo,
      );
      const now = await serverTime(tx);
      const today = businessDate(now);
      const chosenDate = parsed.data.date ?? today;
      const rows = await tx
        .select()
        .from(assignments)
        .where(
          and(
            eq(assignments.employeeId, person.id),
            self || all ? undefined : eq(assignments.orgId, person.orgId),
          ),
        )
        .orderBy(desc(assignments.from), desc(assignments.id));
      const chosen = rows.find(
        (row) => row.from <= chosenDate && row.to >= chosenDate,
      );
      return {
        employeeNo: person.employeeNo,
        name: person.name,
        today,
        canManage,
        self,
        assignments: rows.map(({ id, assignment }) => ({ id, assignment })),
        review: chosen
          ? await reviewPeriod(tx, person, chosen, now, canManage && !self)
          : null,
      };
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}

export async function assignWorkRegime(ctx: ExecutionContext, raw: unknown) {
  const parsed = assignWorkRegimeCommand.safeParse(raw);
  if (!parsed.success)
    throw invalid("사원과 근로시간제 배정 입력을 확인하세요.");
  const { requestId, employeeNo, assignment } = parsed.data;
  const op = "attendance.regime.assign";
  return approvalWrite(ctx, op, async (tx, actor) => {
    const { person } = await subject(tx, ctx, actor, employeeNo, true);
    return command(
      tx,
      ctx,
      actor,
      op,
      requestId,
      parsed.data,
      async () => {
        const issues = validateWorkRegime(assignment);
        if (issues.length) throw invalid(issues[0].message);
        if (
          assignment.from < person.hireDate ||
          (person.retiredOn && assignment.to > person.retiredOn)
        )
          throw invalid("배정 기간은 사원의 재직 기간에 포함되어야 합니다.");
        const orgEntry = await recentOrgEntry(tx, person);
        if (orgEntry && assignment.from < orgEntry)
          throw invalid("현재 소속으로 이동한 날 이후에 배정하세요.");
        const [closed] = await tx
          .select({ month: dayWorkClosures.month })
          .from(dayWorkClosures)
          .where(
            and(
              eq(dayWorkClosures.employeeId, person.id),
              gte(dayWorkClosures.month, assignment.from.slice(0, 7)),
              lte(dayWorkClosures.month, assignment.to.slice(0, 7)),
            ),
          )
          .limit(1);
        if (closed) throw conflict("이미 월 마감한 근태가 포함되어 있습니다.");
        const [overlap] = await tx
          .select({ id: assignments.id })
          .from(assignments)
          .where(
            and(
              eq(assignments.employeeId, person.id),
              lte(assignments.from, assignment.to),
              gte(assignments.to, assignment.from),
            ),
          )
          .limit(1);
        const [standard] = await tx
          .select({ id: dayWorkPlans.id })
          .from(dayWorkPlans)
          .where(
            and(
              eq(dayWorkPlans.employeeId, person.id),
              eq(dayWorkPlans.orgId, person.orgId),
              lte(dayWorkPlans.startDate, assignment.to),
              gte(dayWorkPlans.endDate, assignment.from),
            ),
          )
          .limit(1);
        if (overlap || standard)
          throw conflict(
            "이미 배정된 근무표 또는 근로시간제와 기간이 겹칩니다.",
          );
        const leaves = await getSettlementLeaves(
          tx,
          person.id,
          person.orgId,
          assignment.from,
          assignment.to,
        );
        if (leaves.length)
          throw conflict(
            "승인되었거나 처리 대기 중인 휴가가 있는 기간에는 근로시간제를 새로 배정할 수 없습니다.",
          );
        const [saved] = await tx
          .insert(assignments)
          .values({
            employeeId: person.id,
            orgId: person.orgId,
            from: assignment.from,
            to: assignment.to,
            assignment,
            assignedBy: actor.id,
          })
          .returning({ id: assignments.id });
        return saved;
      },
      ["employeeId", "orgId", "assignment"],
    );
  });
}

export async function closeWorkRegime(ctx: ExecutionContext, raw: unknown) {
  const parsed = closeWorkRegimeCommand.safeParse(raw);
  if (!parsed.success)
    throw invalid("정산 대상, 버전과 조치 및 급여 검토 근거를 확인하세요.");
  const { requestId, employeeNo, assignmentId, version, reviewResolution } =
    parsed.data;
  const op = "attendance.regime.close";
  return approvalWrite(ctx, op, async (tx, actor) => {
    const { person, all } = await subject(tx, ctx, actor, employeeNo, true);
    const [row] = await tx
      .select()
      .from(assignments)
      .where(
        and(
          eq(assignments.id, assignmentId),
          eq(assignments.employeeId, person.id),
          all ? undefined : eq(assignments.orgId, person.orgId),
        ),
      );
    if (!row) throw missing();
    return command(
      tx,
      ctx,
      actor,
      op,
      requestId,
      parsed.data,
      async () => {
        const now = await serverTime(tx);
        const review = await reviewPeriod(tx, person, row, now, true);
        if (review.closedAt)
          throw conflict("이미 확정된 근로시간제 정산입니다.");
        if (version !== review.version)
          throw conflict("정산 근거가 변경되었습니다. 다시 조회하세요.");
        if (!review.canClose && !review.canCloseWithReview)
          throw conflict("종료된 기간의 타각, 휴가와 검토 항목을 확인하세요.");
        if (
          (review.canCloseWithReview &&
            !canResolveWorkRegimeFacts(review, reviewResolution)) ||
          (review.canClose && reviewResolution)
        )
          throw invalid(
            "검토 이슈 전체와 조치 및 급여 검토 근거를 확인하세요.",
          );
        await tx.insert(settlements).values({
          assignmentId,
          employeeId: person.id,
          orgId: row.orgId,
          from: review.from,
          to: review.to,
          snapshot: {
            ...review,
            closedAt: now.toISOString(),
            canClose: false,
            canCloseWithReview: false,
            ...(reviewResolution ? { reviewResolution } : {}),
          },
          closedBy: actor.id,
          closedAt: now,
        });
        return { id: assignmentId };
      },
      [
        "facts",
        "version",
        "closedAt",
        ...(reviewResolution ? ["reviewResolution"] : []),
      ],
    );
  });
}
