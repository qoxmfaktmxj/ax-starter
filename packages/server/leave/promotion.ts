import {
  and,
  asc,
  desc,
  eq,
  gte,
  inArray,
  isNull,
  lt,
  lte,
  ne,
  sql,
} from "drizzle-orm";
import {
  leaveExpiryBasisQuery,
  leavePromotionCommand,
  leavePromotionQuery,
  type LeaveExpiryBasis,
  type LeaveExpiryBasisList,
  type LeavePromotionAction,
  type LeavePromotionLot,
  type LeavePromotionNotice,
  type LeavePromotionUsage,
  type LeavePromotionWorkspace,
} from "../../contracts/leave-promotion";
import type { ExecutionContext } from "../../core/authz";
import { businessDate } from "../../core/time-zone";
import {
  assessLeavePromotion,
  leaveExpiryBasis,
  leavePromotionRuleVersion,
  leavePromotionSchedule,
  nextLeavePromotionAction,
  planDueOn,
  secondRequiredMinutes,
  secondWindowStart,
} from "../../core/leave-promotion";
import {
  approvalActor,
  approvalWrite,
  command,
  has,
  type ApprovalTx,
} from "../approvals/service";
import { serverTime } from "../attendance/service";
import { ApiError } from "../auth/context";
import { db } from "../db";
import { appUsers, employees, organizations } from "../db/schema";
import {
  leaveAccrualReviews as reviews,
  leaveStatutoryAllocations as allocations,
  leaveStatutoryEntitlements as entitlements,
} from "./accrual-tables";
import {
  leavePromotionCases as cases,
  leavePromotionNotices as notices,
  leavePromotionPlans as plans,
  leavePromotionReads as reads,
} from "./promotion-tables";
import { leaveRequests } from "./tables";
import { conflict, forbidden, invalid, notFound } from "../errors";

type Actor = typeof appUsers.$inferSelect;
type Tx = ApprovalTx;
const denied = () =>
  forbidden("연차 사용촉진을 조회하거나 처리할 권한을 확인하세요.");
const missing = () => notFound("사용촉진 대상 연차를 찾을 수 없습니다.");
const stale = () =>
  new ApiError(
    409,
    "VERSION_CONFLICT",
    "사용촉진 진행 상태가 변경되었습니다. 다시 조회하세요.",
  );
const dueActions: LeavePromotionAction[] = [
  "FIRST_DUE",
  "FIRST_LATE",
  "AWAIT_PLAN",
  "SECOND_DUE",
  "SECOND_LATE",
];

function rights(ctx: ExecutionContext, actor: Actor) {
  if (actor.dataScope !== ctx.dataScope) throw denied();
  const manage =
    has(ctx, actor, "leave.manage") &&
    (actor.dataScope === "ALL" || (actor.dataScope === "ORG" && !!actor.orgId));
  const self =
    has(ctx, actor, "leave.self") && !!actor.employeeId && !!actor.orgId;
  if (!manage && !self) throw denied();
  return { manage, self, all: actor.dataScope === "ALL" };
}

const today = async (tx: Tx) => businessDate(await serverTime(tx));

async function lot(tx: Tx, entitlementId: string) {
  const [row] = await tx
    .select({
      id: entitlements.id,
      employeeId: entitlements.employeeId,
      kind: entitlements.kind,
      validFrom: entitlements.validFrom,
      validThrough: entitlements.validThrough,
      minutes: entitlements.minutes,
      offset: entitlements.manualOffsetMinutes,
      orgId: employees.orgId,
    })
    .from(entitlements)
    .innerJoin(employees, eq(employees.id, entitlements.employeeId))
    .where(and(eq(entitlements.id, entitlementId), isNull(employees.deletedAt)))
    .for("no key update", { of: entitlements });
  return row;
}

async function usage(tx: Tx, ids: string[]) {
  const result = new Map<string, { pending: number; used: number }>();
  if (!ids.length) return result;
  const rows = await tx
    .select({
      id: allocations.entitlementId,
      pending:
        sql<number>`coalesce(sum(${allocations.minutes}) filter (where ${leaveRequests.status} = 'PENDING'), 0)`.mapWith(
          Number,
        ),
      used: sql<number>`coalesce(sum(${allocations.minutes}) filter (where ${leaveRequests.status} = 'APPROVED'), 0)`.mapWith(
        Number,
      ),
    })
    .from(allocations)
    .innerJoin(leaveRequests, eq(leaveRequests.id, allocations.requestId))
    .where(inArray(allocations.entitlementId, ids))
    .groupBy(allocations.entitlementId);
  for (const { id, ...row } of rows) result.set(id, row);
  return result;
}

async function remainingOf(
  tx: Tx,
  row: { id: string; minutes: number; offset: number },
) {
  const used = (await usage(tx, [row.id])).get(row.id);
  return Math.max(
    0,
    row.minutes - row.offset - (used?.pending ?? 0) - (used?.used ?? 0),
  );
}

function checkDates(entries: LeavePromotionUsage[], from: string, to: string) {
  if (entries.some((entry) => entry.date < from || entry.date > to))
    throw invalid("사용일은 오늘부터 연차 사용 기한 사이에서 선택하세요.");
  return entries
    .slice()
    .sort((left, right) => left.date.localeCompare(right.date));
}
const total = (entries: LeavePromotionUsage[]) =>
  entries.reduce((sum, entry) => sum + entry.minutes, 0);

async function history(tx: Tx, ids: string[]) {
  if (!ids.length) return { notices: [], plans: [], states: [] };
  // 한 트랜잭션 연결에서는 조회를 차례로 실행한다.
  const noticeRows = await tx
    .select({ notice: notices, readAt: reads.readAt })
    .from(notices)
    .leftJoin(reads, eq(reads.noticeId, notices.id))
    .where(inArray(notices.entitlementId, ids))
    .orderBy(asc(notices.step));
  const planRows = await tx
    .select()
    .from(plans)
    .where(inArray(plans.entitlementId, ids));
  const stateRows = await tx
    .select({ id: cases.entitlementId, rowVersion: cases.rowVersion })
    .from(cases)
    .where(inArray(cases.entitlementId, ids));
  return { notices: noticeRows, plans: planRows, states: stateRows };
}

function toNotice(
  row: typeof notices.$inferSelect,
  readAt: Date | null,
): LeavePromotionNotice {
  return {
    id: row.id,
    step: row.step,
    issuedAt: row.issuedAt.toISOString(),
    issuedOn: row.issuedOn,
    windowStart: row.windowStart,
    windowEnd: row.windowEnd,
    planDueOn: row.planDueOn,
    remainingMinutes: row.remainingMinutes,
    requiredMinutes: row.requiredMinutes,
    designations: row.designations,
    inWindow: row.inWindow,
    outsideReason: row.outsideReason,
    readAt: readAt?.toISOString() ?? null,
  };
}

function promotionState(
  row: {
    id: string;
    kind: LeavePromotionLot["kind"];
    validFrom: string;
    validThrough: string;
  },
  past: Awaited<ReturnType<typeof history>>,
  day: string,
) {
  const own = past.notices
    .filter((item) => item.notice.entitlementId === row.id)
    .map((item) => toNotice(item.notice, item.readAt));
  const first = own.find((item) => item.step === "FIRST");
  const second = own.find((item) => item.step === "SECOND");
  const planRow = past.plans.find((item) => item.entitlementId === row.id);
  const plan = planRow
    ? {
        entries: planRow.entries,
        minutes: planRow.minutes,
        remainingMinutes: planRow.remainingMinutes,
        submittedAt: planRow.submittedAt.toISOString(),
        submittedOn: planRow.submittedOn,
        onTime: planRow.onTime,
      }
    : null;
  const schedule = leavePromotionSchedule(
    row.kind,
    row.validFrom,
    row.validThrough,
  );
  const status = assessLeavePromotion({
    schedule,
    today: day,
    first,
    plan,
    second,
  });
  return { notices: own, first, second, plan, schedule, status };
}

export async function readLeavePromotion(
  ctx: ExecutionContext,
  params: URLSearchParams,
): Promise<LeavePromotionWorkspace> {
  const parsed = leavePromotionQuery.safeParse(Object.fromEntries(params));
  if (!parsed.success) throw invalid("사용촉진 조회 조건을 확인하세요.");
  return db.transaction(
    async (tx) => {
      const actor = await approvalActor(tx, ctx);
      const access = rights(ctx, actor);
      const view =
        parsed.data.view === "self" && !access.self
          ? "manage"
          : parsed.data.view;
      if (view === "manage" ? !access.manage : !access.self) throw denied();
      const day = await today(tx);
      const rows = await tx
        .select({
          id: entitlements.id,
          kind: entitlements.kind,
          policyCode: entitlements.policyCode,
          validFrom: entitlements.validFrom,
          validThrough: entitlements.validThrough,
          minutes: entitlements.minutes,
          offset: entitlements.manualOffsetMinutes,
          employeeId: employees.id,
          employeeNo: employees.employeeNo,
          name: employees.name,
          orgName: organizations.name,
        })
        .from(entitlements)
        .innerJoin(employees, eq(employees.id, entitlements.employeeId))
        .innerJoin(organizations, eq(organizations.id, employees.orgId))
        .where(
          and(
            isNull(employees.deletedAt),
            view === "self"
              ? eq(entitlements.employeeId, actor.employeeId!)
              : and(
                  gte(entitlements.validThrough, day),
                  access.all ? undefined : eq(employees.orgId, actor.orgId!),
                  actor.employeeId
                    ? ne(entitlements.employeeId, actor.employeeId)
                    : undefined,
                ),
          ),
        )
        .orderBy(
          view === "self"
            ? desc(entitlements.validThrough)
            : asc(entitlements.validThrough),
          asc(entitlements.id),
        )
        .limit(view === "self" ? 100 : 300);
      const ids = rows.map((row) => row.id);
      const used = await usage(tx, ids);
      const past = await history(tx, ids);
      const lots = rows.map((row): LeavePromotionLot => {
        const amount = used.get(row.id);
        const remainingMinutes = Math.max(
          0,
          row.minutes -
            row.offset -
            (amount?.pending ?? 0) -
            (amount?.used ?? 0),
        );
        const state = promotionState(row, past, day);
        const next = nextLeavePromotionAction({
          schedule: state.schedule,
          today: day,
          remainingMinutes,
          first: state.first,
          plan: state.plan,
          second: state.second,
        });
        return {
          entitlementId: row.id,
          rowVersion:
            past.states.find((item) => item.id === row.id)?.rowVersion ?? 0,
          employee: {
            id: row.employeeId,
            employeeNo: row.employeeNo,
            name: row.name,
            orgName: row.orgName,
          },
          kind: row.kind,
          policyCode: row.policyCode,
          validFrom: row.validFrom,
          validThrough: row.validThrough,
          minutes: row.minutes,
          remainingMinutes,
          schedule: state.schedule,
          notices: state.notices,
          plan: state.plan,
          status: state.status,
          nextAction: next.action,
          dueOn: next.dueOn,
        };
      });
      return {
        today: day,
        canManage: access.manage,
        canSelf: access.self,
        view,
        lots:
          view === "manage" && parsed.data.stage === "due"
            ? lots.filter((item) => dueActions.includes(item.nextAction))
            : lots,
      };
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}

export async function readLeaveExpiryBasis(
  ctx: ExecutionContext,
  params: URLSearchParams,
): Promise<LeaveExpiryBasisList> {
  const parsed = leaveExpiryBasisQuery.safeParse(Object.fromEntries(params));
  if (!parsed.success) throw invalid("미사용 연차 조회 기간을 확인하세요.");
  const query = parsed.data;
  return db.transaction(
    async (tx) => {
      const actor = await approvalActor(tx, ctx);
      const access = rights(ctx, actor);
      if (query.view === "manage" ? !access.manage : !access.self)
        throw denied();
      const day = await today(tx);
      const rows = await tx
        .select({
          id: entitlements.id,
          employeeId: entitlements.employeeId,
          employeeNo: employees.employeeNo,
          orgId: employees.orgId,
          kind: entitlements.kind,
          policyCode: entitlements.policyCode,
          validFrom: entitlements.validFrom,
          validThrough: entitlements.validThrough,
          minutes: entitlements.minutes,
          offset: entitlements.manualOffsetMinutes,
          schedule: sql<{
            kind: string;
            standardDailyMinutes?: number;
          } | null>`${reviews.snapshot}->'input'->'schedule'`,
        })
        .from(entitlements)
        .innerJoin(employees, eq(employees.id, entitlements.employeeId))
        .innerJoin(reviews, eq(reviews.id, entitlements.reviewId))
        .where(
          and(
            isNull(employees.deletedAt),
            gte(entitlements.validThrough, query.from),
            lte(entitlements.validThrough, query.to),
            lt(entitlements.validThrough, day),
            query.view === "self"
              ? eq(entitlements.employeeId, actor.employeeId!)
              : and(
                  query.employeeId
                    ? eq(entitlements.employeeId, query.employeeId)
                    : undefined,
                  access.all ? undefined : eq(employees.orgId, actor.orgId!),
                ),
          ),
        )
        .orderBy(asc(entitlements.validThrough), asc(entitlements.id))
        .limit(500);
      const ids = rows.map((row) => row.id);
      const used = await usage(tx, ids);
      const past = await history(tx, ids);
      const items = rows.map((row): LeaveExpiryBasis => {
        const amount = used.get(row.id) ?? { pending: 0, used: 0 };
        const state = promotionState(row, past, day);
        const daily =
          row.schedule?.kind === "FULL_TIME" &&
          row.schedule.standardDailyMinutes
            ? row.schedule.standardDailyMinutes
            : null;
        const basis = leaveExpiryBasis({
          minutes: row.minutes,
          manualOffsetMinutes: row.offset,
          usedMinutes: amount.used,
          pendingMinutes: amount.pending,
          dailyMinutes: daily,
          promotionStatus: state.status,
        });
        return {
          entitlementId: row.id,
          employeeId: row.employeeId,
          employeeNo: row.employeeNo,
          orgId: row.orgId,
          kind: row.kind,
          policyCode: row.policyCode,
          validFrom: row.validFrom,
          validThrough: row.validThrough,
          minutes: row.minutes,
          manualOffsetMinutes: row.offset,
          usedMinutes: amount.used,
          pendingMinutes: amount.pending,
          ...basis,
          dailyMinutes: daily,
          dailyMinutesSource: daily
            ? "ACCRUAL_REVIEW"
            : row.schedule?.kind === "PART_TIME"
              ? "PART_TIME_HOURS"
              : "UNKNOWN",
          promotion: {
            status: state.status,
            firstIssuedOn: state.first?.issuedOn ?? null,
            firstInWindow: state.first?.inWindow ?? null,
            planSubmittedOn: state.plan?.submittedOn ?? null,
            planOnTime: state.plan?.onTime ?? null,
            secondIssuedOn: state.second?.issuedOn ?? null,
            secondInWindow: state.second?.inWindow ?? null,
          },
          ruleVersion: leavePromotionRuleVersion,
        };
      });
      return { today: day, from: query.from, to: query.to, items };
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}

async function lockCase(tx: Tx, entitlementId: string, rowVersion: number) {
  const [state] = await tx
    .select()
    .from(cases)
    .where(eq(cases.entitlementId, entitlementId))
    .for("update");
  const past = await tx
    .select()
    .from(notices)
    .where(eq(notices.entitlementId, entitlementId));
  const first = past.find((item) => item.step === "FIRST");
  if (!state || !first)
    throw conflict(
      "1차 사용촉진을 받은 연차에서만 처리할 수 있습니다.",
      "LEAVE_PROMOTION_CONFLICT",
    );
  if (state.rowVersion !== rowVersion) throw stale();
  const [plan] = await tx
    .select()
    .from(plans)
    .where(eq(plans.entitlementId, entitlementId));
  return {
    state,
    first,
    second: past.find((item) => item.step === "SECOND"),
    plan,
  };
}

export async function changeLeavePromotion(
  ctx: ExecutionContext,
  raw: unknown,
): Promise<{ id: string; rowVersion?: number; readAt?: string }> {
  const parsed = leavePromotionCommand.safeParse(raw);
  if (!parsed.success) throw invalid("사용촉진 입력 내용을 확인하세요.");
  const cmd = parsed.data;
  const op = "leave.promotion." + cmd.action;
  return approvalWrite(ctx, op, async (tx, actor) => {
    const access = rights(ctx, actor);
    if (cmd.action === "acknowledge") {
      if (!access.self) throw denied();
      const [row] = await tx
        .select({ id: notices.id, employeeId: cases.employeeId })
        .from(notices)
        .innerJoin(cases, eq(cases.entitlementId, notices.entitlementId))
        .where(eq(notices.id, cmd.noticeId));
      if (!row || row.employeeId !== actor.employeeId) throw missing();
      return command(
        tx,
        ctx,
        actor,
        op,
        cmd.requestId,
        cmd,
        async () => {
          await tx
            .insert(reads)
            .values({
              noticeId: row.id,
              employeeId: row.employeeId,
              readBy: actor.id,
            })
            .onConflictDoNothing();
          const [read] = await tx
            .select({ readAt: reads.readAt })
            .from(reads)
            .where(eq(reads.noticeId, row.id));
          return { id: row.id, readAt: read.readAt.toISOString() };
        },
        ["readAt"],
      );
    }

    const managing =
      cmd.action === "issueFirst" || cmd.action === "issueSecond";
    if (managing ? !access.manage : !access.self) throw denied();
    const target = await lot(tx, cmd.entitlementId);
    if (
      !target ||
      (managing
        ? !access.all && target.orgId !== actor.orgId
        : target.employeeId !== actor.employeeId)
    )
      throw missing();
    // 본인 연차의 촉구와 지정은 다른 담당자가 처리한다.
    if (managing && target.employeeId === actor.employeeId) throw denied();
    return command(
      tx,
      ctx,
      actor,
      op,
      cmd.requestId,
      cmd,
      async () => {
        const day = await today(tx);
        if (day < target.validFrom || day > target.validThrough)
          throw conflict(
            "사용 기간 중인 연차에서만 처리할 수 있습니다.",
            "LEAVE_PROMOTION_CONFLICT",
          );
        const schedule = leavePromotionSchedule(
          target.kind,
          target.validFrom,
          target.validThrough,
        );
        const remaining = await remainingOf(tx, target);

        if (cmd.action === "issueFirst") {
          const inWindow =
            schedule.firstStart <= day && day <= schedule.firstEnd;
          if (!inWindow && !cmd.outsideReason)
            throw invalid(
              "법정 1차 촉구 기간 밖입니다. 발송 사유를 입력하세요.",
            );
          if (remaining <= 0)
            throw conflict(
              "미사용 연차가 없어 촉구할 수 없습니다.",
              "LEAVE_PROMOTION_CONFLICT",
            );
          const [opened] = await tx
            .insert(cases)
            .values({
              entitlementId: target.id,
              employeeId: target.employeeId,
              orgId: target.orgId,
            })
            .onConflictDoNothing()
            .returning({ id: cases.entitlementId });
          if (!opened)
            throw conflict(
              "이미 1차 사용촉진을 발송했습니다.",
              "LEAVE_PROMOTION_CONFLICT",
            );
          const [notice] = await tx
            .insert(notices)
            .values({
              entitlementId: target.id,
              step: "FIRST",
              issuedOn: day,
              windowStart: schedule.firstStart,
              windowEnd: schedule.firstEnd,
              planDueOn: planDueOn(day),
              remainingMinutes: remaining,
              inWindow,
              outsideReason: inWindow ? null : cmd.outsideReason,
              issuedBy: actor.id,
            })
            .returning({ id: notices.id });
          return { id: notice.id, rowVersion: 1 };
        }

        const current = await lockCase(tx, target.id, cmd.rowVersion);
        if (current.second)
          throw conflict(
            "이미 사용시기를 지정해 통보했습니다.",
            "LEAVE_PROMOTION_CONFLICT",
          );

        if (cmd.action === "submitPlan") {
          if (current.plan)
            throw conflict(
              "이미 사용 계획을 제출했습니다.",
              "LEAVE_PROMOTION_CONFLICT",
            );
          const entries = checkDates(cmd.entries, day, target.validThrough);
          const minutes = total(entries);
          if (minutes > remaining)
            throw invalid("남은 연차보다 많은 시간을 계획할 수 없습니다.");
          await tx.insert(plans).values({
            entitlementId: target.id,
            noticeId: current.first.id,
            entries,
            minutes,
            remainingMinutes: remaining,
            submittedOn: day,
            onTime: day <= current.first.planDueOn!,
            submittedBy: actor.id,
          });
          // 계획 제출은 1차 촉구를 받았다는 확인을 겸한다.
          await tx
            .insert(reads)
            .values({
              noticeId: current.first.id,
              employeeId: target.employeeId,
              readBy: actor.id,
            })
            .onConflictDoNothing();
        } else {
          const start = secondWindowStart(
            current.first.planDueOn!,
            current.plan,
          );
          const inWindow = start <= day && day <= schedule.secondDeadline;
          if (!inWindow && !cmd.outsideReason)
            throw invalid(
              "법정 2차 지정 기간 밖입니다. 발송 사유를 입력하세요.",
            );
          if (remaining <= 0)
            throw conflict(
              "미사용 연차가 없어 지정할 수 없습니다.",
              "LEAVE_PROMOTION_CONFLICT",
            );
          const required = secondRequiredMinutes(remaining, current.plan);
          if (!required)
            throw conflict(
              "제출한 사용 계획이 남은 연차를 모두 포함합니다.",
              "LEAVE_PROMOTION_CONFLICT",
            );
          const designations = checkDates(
            cmd.designations,
            day,
            target.validThrough,
          );
          const minutes = total(designations);
          if (minutes < required || minutes > remaining)
            throw invalid(
              "지정 시간은 계획하지 않은 잔여 이상, 남은 연차 이하로 입력하세요.",
            );
          await tx.insert(notices).values({
            entitlementId: target.id,
            step: "SECOND",
            issuedOn: day,
            windowStart: start,
            windowEnd: schedule.secondDeadline,
            remainingMinutes: remaining,
            requiredMinutes: required,
            designations,
            inWindow,
            outsideReason: inWindow ? null : cmd.outsideReason,
            issuedBy: actor.id,
          });
        }
        const rowVersion = current.state.rowVersion + 1;
        await tx
          .update(cases)
          .set({ rowVersion })
          .where(eq(cases.entitlementId, target.id));
        return { id: target.id, rowVersion };
      },
      cmd.action === "issueFirst"
        ? ["step", "remainingMinutes", "planDueOn", "inWindow"]
        : cmd.action === "submitPlan"
          ? ["plan", "rowVersion"]
          : ["step", "designations", "inWindow", "rowVersion"],
    );
  });
}
