import { likeContains } from "../../core/search";
import { createHash } from "node:crypto";
import {
  and,
  asc,
  desc,
  eq,
  gte,
  ilike,
  inArray,
  isNull,
  lt,
  or,
  sql,
} from "drizzle-orm";
import { z } from "zod";
import {
  leaveQuery,
  type LeaveBalance,
  type LeaveCommand,
  type LeaveOverview,
  type LeavePolicy,
  type LeaveStatus,
} from "../../contracts/leave";
import { businessDate } from "../../core/time-zone";
import {
  isOvernight,
  planClock,
  planMinutes,
  shiftDay,
} from "../../core/day-work";
import { can, policyForRole, type ExecutionContext } from "../../core/authz";
import { serverTime, type Tx } from "../attendance/service";
import {
  lockWorkCalendar,
  readEffectiveWorkSchedule,
} from "../attendance/schedule";
import { hasRegimeSettlement } from "../attendance/regime-plans";
import { workRegimeSettlements } from "../attendance/regime-tables";
import { ApiError } from "../auth/context";
import { db } from "../db";
import {
  appUsers,
  auditEvents,
  commandResults,
  dayWorkClosures,
  employees,
} from "../db/schema";
import { writeAudit } from "../employees/service";
import { leaveSegments, overlap, segmentMinutes } from "./calculation";
import {
  allocatedByLegacyPolicy,
  getStatutoryLots,
  statutoryTransfersFromLegacy,
} from "./accrual-ledger";
import { leaveStatutoryAllocations } from "./accrual-tables";
import {
  leaveCarryovers,
  leaveGrants,
  leavePolicies,
  leaveRequests,
} from "./tables";
import { conflict, forbidden, invalid, notFound } from "../errors";

const operation = "leave.change";
const liveStatuses = ["PENDING", "APPROVED"] as const;
const denied = () =>
  forbidden("휴가를 처리할 권한 또는 사원 연결을 확인하세요.");

async function authorize(tx: Tx, ctx: ExecutionContext, write: boolean) {
  if (ctx.principal.kind !== "user") throw denied();
  const query = tx
    .select()
    .from(appUsers)
    .where(eq(appUsers.id, ctx.principal.actorId));
  const [actor] = await (write ? query.for("no key update") : query);
  if (
    !actor?.active ||
    actor.authzVersion !== ctx.principal.authzVersion ||
    actor.dataScope !== ctx.dataScope
  )
    throw denied();
  const current = policyForRole(actor.roleCode).permissions;
  const canSelf =
    can(ctx, "leave.self") &&
    current.has("leave.self") &&
    !!actor.employeeId &&
    !!actor.orgId;
  const canManage =
    can(ctx, "leave.manage") &&
    current.has("leave.manage") &&
    (actor.dataScope === "ALL" || (actor.dataScope === "ORG" && !!actor.orgId));
  if (!canSelf && !canManage) throw denied();
  return { actor, canSelf, canManage, all: actor.dataScope === "ALL" };
}

export async function readBalance(
  tx: Tx,
  employeeId: string,
  policy: LeavePolicy,
  today: string,
): Promise<LeaveBalance> {
  const { id: policyId } = policy;
  const [grant] = await tx
    .select({
      total: sql<number>`coalesce(sum(${leaveGrants.minutes}), 0)`.mapWith(
        Number,
      ),
    })
    .from(leaveGrants)
    .where(
      and(
        eq(leaveGrants.employeeId, employeeId),
        eq(leaveGrants.policyId, policyId),
      ),
    );
  const [usage] = await tx
    .select({
      pending:
        sql<number>`coalesce(sum(${leaveRequests.minutes}) filter (where ${leaveRequests.status} = 'PENDING'), 0)`.mapWith(
          Number,
        ),
      used: sql<number>`coalesce(sum(${leaveRequests.minutes}) filter (where ${leaveRequests.status} = 'APPROVED'), 0)`.mapWith(
        Number,
      ),
      carryPending:
        sql<number>`coalesce(sum(${leaveRequests.carryMinutes}) filter (where ${leaveRequests.status} = 'PENDING'), 0)`.mapWith(
          Number,
        ),
      carryUsed:
        sql<number>`coalesce(sum(${leaveRequests.carryMinutes}) filter (where ${leaveRequests.status} = 'APPROVED'), 0)`.mapWith(
          Number,
        ),
    })
    .from(leaveRequests)
    .where(
      and(
        eq(leaveRequests.employeeId, employeeId),
        eq(leaveRequests.policyId, policyId),
        inArray(leaveRequests.status, liveStatuses),
      ),
    );
  const transfers = await tx
    .select()
    .from(leaveCarryovers)
    .where(
      and(
        eq(leaveCarryovers.employeeId, employeeId),
        or(
          eq(leaveCarryovers.sourcePolicyId, policyId),
          eq(leaveCarryovers.targetPolicyId, policyId),
        ),
      ),
    );
  const outgoing = transfers.find(
    (transfer) => transfer.sourcePolicyId === policyId,
  );
  const incoming = transfers.find(
    (transfer) => transfer.targetPolicyId === policyId,
  );
  const carriedIn = incoming?.minutes ?? 0;
  const carriedOut = outgoing?.minutes ?? 0;
  const carryUnused = carriedIn - usage.carryPending - usage.carryUsed;
  const carryExpired =
    incoming && today > incoming.validThrough ? carryUnused : 0;
  const allocated = await allocatedByLegacyPolicy(tx, employeeId, policyId);
  const transferred = await statutoryTransfersFromLegacy(
    tx,
    employeeId,
    policyId,
  );
  const statutoryAvailable =
    Number(today.slice(0, 4)) === policy.year
      ? (
          await getStatutoryLots(tx, employeeId, policy.code, today, today)
        ).reduce((sum, lot) => sum + lot.available, 0)
      : 0;
  const regularAvailable =
    grant.total -
    transferred -
    carriedOut -
    (usage.pending - usage.carryPending - allocated.pending) -
    (usage.used - usage.carryUsed - allocated.used);
  return {
    policyId,
    granted: grant.total,
    pending: usage.pending,
    used: usage.used,
    available:
      regularAvailable + carryUnused - carryExpired + statutoryAvailable,
    regularAvailable,
    carriedIn,
    carriedOut,
    carryExpired,
    carryPending: usage.carryPending,
    carryUsed: usage.carryUsed,
    carryValidThrough: incoming?.validThrough ?? null,
    statutoryAvailable,
    statutoryPending: allocated.pending,
    statutoryUsed: allocated.used,
  };
}

export async function getLeaveOverview(
  ctx: ExecutionContext,
  query: z.infer<typeof leaveQuery>,
): Promise<LeaveOverview> {
  return db.transaction(
    async (tx) => {
      const { actor, canSelf, canManage, all } = await authorize(
        tx,
        ctx,
        false,
      );
      const view =
        query.view === "self" && !canSelf && canManage ? "manage" : query.view;
      if (view === "manage" && !canManage) throw denied();
      const today = businessDate(await serverTime(tx));
      const year = query.year ?? Number(today.slice(0, 4));
      const policies = await tx
        .select()
        .from(leavePolicies)
        .where(eq(leavePolicies.year, year))
        .orderBy(asc(leavePolicies.code));
      const search = query.employee ? likeContains(query.employee) : "";
      const targets =
        view === "manage" && search
          ? await tx
              .select({
                id: employees.id,
                name: employees.name,
                employeeNo: employees.employeeNo,
              })
              .from(employees)
              .where(
                and(
                  isNull(employees.deletedAt),
                  !all && actor.orgId
                    ? eq(employees.orgId, actor.orgId)
                    : undefined,
                  or(
                    ilike(employees.employeeNo, search),
                    ilike(employees.name, search),
                  ),
                ),
              )
              .orderBy(asc(employees.employeeNo))
              .limit(50)
          : [];
      const balances: LeaveBalance[] = [];
      const [self] =
        canSelf && actor.employeeId && actor.orgId
          ? await tx
              .select({ id: employees.id, retiredOn: employees.retiredOn })
              .from(employees)
              .where(
                and(
                  eq(employees.id, actor.employeeId),
                  eq(employees.orgId, actor.orgId),
                  isNull(employees.deletedAt),
                ),
              )
          : [];
      const balanceTarget =
        view === "self"
          ? self
          : query.employeeId
            ? (
                await tx
                  .select({ id: employees.id, retiredOn: employees.retiredOn })
                  .from(employees)
                  .where(
                    and(
                      eq(employees.id, query.employeeId),
                      isNull(employees.deletedAt),
                      !all && actor.orgId
                        ? eq(employees.orgId, actor.orgId)
                        : undefined,
                    ),
                  )
              )[0]
            : undefined;
      if (query.employeeId && view === "manage" && !balanceTarget)
        throw denied();
      const carryOptions: LeaveOverview["carryOptions"] = [];
      const carryHistory: LeaveOverview["carryHistory"] = [];
      if (balanceTarget) {
        for (const policy of policies)
          balances.push(await readBalance(tx, balanceTarget.id, policy, today));
        if (policies.length) {
          const policyIds = policies.map((policy) => policy.id);
          const transfers = await tx
            .select()
            .from(leaveCarryovers)
            .where(
              and(
                eq(leaveCarryovers.employeeId, balanceTarget.id),
                or(
                  inArray(leaveCarryovers.sourcePolicyId, policyIds),
                  inArray(leaveCarryovers.targetPolicyId, policyIds),
                ),
              ),
            )
            .orderBy(
              desc(leaveCarryovers.executedAt),
              desc(leaveCarryovers.id),
            );
          for (const transfer of transfers) {
            const source = policies.find(
              (policy) => policy.id === transfer.sourcePolicyId,
            );
            const target = policies.find(
              (policy) => policy.id === transfer.targetPolicyId,
            );
            const policy = source ?? target;
            if (!policy) continue;
            carryHistory.push({
              id: transfer.id,
              code: policy.code,
              sourceYear: source ? year : year - 1,
              targetYear: target ? year : year + 1,
              minutes: transfer.minutes,
              limitMinutes: transfer.limitMinutes,
              validThrough: transfer.validThrough,
            });
          }
        }
        if (
          view === "manage" &&
          all &&
          !balanceTarget.retiredOn &&
          Number(today.slice(0, 4)) === year
        ) {
          const priorPolicies = await tx
            .select()
            .from(leavePolicies)
            .where(eq(leavePolicies.year, year - 1));
          for (const targetPolicy of policies) {
            const sourcePolicy = priorPolicies.find(
              (policy) => policy.code === targetPolicy.code,
            );
            if (!sourcePolicy) continue;
            const source = await readBalance(
              tx,
              balanceTarget.id,
              sourcePolicy,
              today,
            );
            carryOptions.push({ sourcePolicy, targetPolicy, source });
          }
        }
      }
      const entries =
        view === "manage" || self
          ? await tx
              .select({
                id: leaveRequests.id,
                rowVersion: leaveRequests.rowVersion,
                employeeId: leaveRequests.employeeId,
                employeeName: employees.name,
                policyId: leaveRequests.policyId,
                date: leaveRequests.date,
                start: leaveRequests.start,
                end: leaveRequests.end,
                startDayOffset: leaveRequests.startDayOffset,
                endDayOffset: leaveRequests.endDayOffset,
                minutes: leaveRequests.minutes,
                carryMinutes: leaveRequests.carryMinutes,
                status: leaveRequests.status,
                reason: leaveRequests.reason,
                actorId: leaveRequests.actorId,
                requestOrgId: leaveRequests.orgId,
                currentOrgId: employees.orgId,
                closed: sql<boolean>`exists (
        select 1 from ${dayWorkClosures}
        where ${dayWorkClosures.employeeId} = ${leaveRequests.employeeId}
          and ${dayWorkClosures.month} in (
            left(${leaveRequests.date}::text, 7),
            left((${leaveRequests.date} + ${leaveRequests.endDayOffset})::text, 7)
          )
      ) or exists (
        select 1 from ${workRegimeSettlements}
        where ${workRegimeSettlements.employeeId} = ${leaveRequests.employeeId}
          and ${workRegimeSettlements.from} <= ${leaveRequests.date}
          and ${workRegimeSettlements.to} >= ${leaveRequests.date}
      )`,
              })
              .from(leaveRequests)
              .innerJoin(employees, eq(employees.id, leaveRequests.employeeId))
              .where(
                and(
                  isNull(employees.deletedAt),
                  view === "manage" && query.employeeId
                    ? eq(leaveRequests.employeeId, query.employeeId)
                    : undefined,
                  gte(leaveRequests.date, year + "-01-01"),
                  lt(leaveRequests.date, year + 1 + "-01-01"),
                  view === "self"
                    ? eq(leaveRequests.employeeId, self!.id)
                    : !all
                      ? and(
                          eq(leaveRequests.orgId, actor.orgId!),
                          eq(employees.orgId, actor.orgId!),
                        )
                      : undefined,
                ),
              )
              .orderBy(desc(leaveRequests.requestedAt), desc(leaveRequests.id))
              .limit(100)
          : [];
      return {
        year,
        today,
        policies,
        balances,
        carryOptions,
        carryHistory,
        employees: targets,
        canManage,
        canRequest: Boolean(self),
        canCreatePolicy: canManage && all,
        entries: entries.map(
          ({ actorId, requestOrgId, currentOrgId, closed, ...item }) => ({
            ...item,
            canDecide:
              view === "manage" &&
              !closed &&
              item.status === "PENDING" &&
              item.employeeId !== actor.employeeId &&
              actorId !== actor.id &&
              requestOrgId === currentOrgId,
            canCancel:
              !closed &&
              liveStatuses.some((status) => status === item.status) &&
              (view === "manage" || item.employeeId === actor.employeeId),
          }),
        ),
      };
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}

async function lockEmployee(tx: Tx, employeeId: string) {
  const [row] = await tx
    .select({
      id: employees.id,
      orgId: employees.orgId,
      hireDate: employees.hireDate,
      retiredOn: employees.retiredOn,
    })
    .from(employees)
    .where(and(eq(employees.id, employeeId), isNull(employees.deletedAt)))
    .for("update");
  if (!row) throw notFound("사원을 찾을 수 없습니다.");
  return row;
}

// 익일 휴가는 다음 날 달력월의 근태에도 반영되므로 두 달을 모두 확인한다.
async function ensureOpenMonth(
  tx: Tx,
  employeeId: string,
  date: string,
  endDayOffset = 0,
) {
  const [closed] = await tx
    .select({ month: dayWorkClosures.month })
    .from(dayWorkClosures)
    .where(
      and(
        eq(dayWorkClosures.employeeId, employeeId),
        inArray(dayWorkClosures.month, [
          date.slice(0, 7),
          shiftDay(date, endDayOffset).slice(0, 7),
        ]),
      ),
    )
    .limit(1);
  if (closed)
    throw conflict(
      "근태가 마감된 월의 휴가는 변경할 수 없습니다.",
      "LEAVE_CONFLICT",
    );
  if (await hasRegimeSettlement(tx, employeeId, date))
    throw conflict(
      "근무제 정산이 확정된 날짜의 휴가는 변경할 수 없습니다.",
      "LEAVE_CONFLICT",
    );
}

async function calculate(
  tx: Tx,
  employeeId: string,
  orgId: string,
  date: string,
  start: string,
  end: string,
  startDayOffset: 0 | 1 = 0,
  endDayOffset: 0 | 1 = 0,
) {
  if (planClock(start, startDayOffset) >= planClock(end, endDayOffset))
    throw invalid("종료 시각은 시작 시각보다 늦어야 합니다.");
  await lockWorkCalendar(tx, orgId);
  const { plan, regime } = await readEffectiveWorkSchedule(
    tx,
    employeeId,
    orgId,
    date,
  );
  if ((startDayOffset || endDayOffset) && !isOvernight(plan))
    throw invalid(
      "익일 시각은 익일 퇴근 근무표가 있는 날짜만 선택할 수 있습니다.",
    );
  const segments = leaveSegments(
    plan,
    date,
    start,
    end,
    startDayOffset,
    endDayOffset,
  );
  const coveredMinutes = segmentMinutes(segments);
  if (!coveredMinutes)
    throw invalid("근무표의 예정 근로시간에 포함되는 구간을 선택하세요.");
  const minutes =
    plan && regime?.standardDayMinutes && coveredMinutes === planMinutes(plan)
      ? regime.standardDayMinutes
      : coveredMinutes;
  return { minutes, segments };
}

async function apply(
  tx: Tx,
  access: Awaited<ReturnType<typeof authorize>>,
  cmd: LeaveCommand,
) {
  const { actor, canManage, canSelf, all } = access;
  if (cmd.action === "createPolicy") {
    if (!canManage || !all) throw denied();
    const [row] = await tx
      .insert(leavePolicies)
      .values({
        year: cmd.year,
        code: cmd.code,
        name: cmd.name,
        unit: cmd.unit,
      })
      .onConflictDoNothing()
      .returning({ id: leavePolicies.id });
    if (!row)
      throw conflict(
        "같은 연도에 이미 등록된 휴가 코드입니다.",
        "LEAVE_CONFLICT",
      );
    return {
      id: row.id,
      subjectIds: [row.id],
      changed: ["year", "code", "name", "unit"],
    };
  }

  if (cmd.action === "carry") {
    if (!canManage || !all) throw denied();
    const employee = await lockEmployee(tx, cmd.employeeId);
    if (employee.retiredOn)
      throw conflict(
        "퇴직 사원에게 휴가를 이월할 수 없습니다.",
        "LEAVE_CONFLICT",
      );
    const policies = await tx
      .select()
      .from(leavePolicies)
      .where(
        inArray(leavePolicies.id, [cmd.sourcePolicyId, cmd.targetPolicyId]),
      );
    const source = policies.find((policy) => policy.id === cmd.sourcePolicyId);
    const target = policies.find((policy) => policy.id === cmd.targetPolicyId);
    const today = businessDate(await serverTime(tx));
    if (
      !source ||
      !target ||
      source.code !== target.code ||
      source.year + 1 !== target.year ||
      target.year !== Number(today.slice(0, 4))
    )
      throw invalid("같은 코드의 전년도 기준과 현재 연도 기준을 선택하세요.");
    if (cmd.validThrough < today || cmd.validThrough > target.year + "-12-31")
      throw invalid("이월 유효기한은 오늘부터 대상 연도 말일까지입니다.");
    if (cmd.minutes > cmd.limitMinutes)
      throw invalid("이월할 시간이 입력한 한도를 초과합니다.");
    const remaining = await readBalance(tx, employee.id, source, today);
    if (remaining.carriedOut)
      throw conflict(
        "이 직원의 해당 전년도 휴가는 이미 이월했습니다.",
        "LEAVE_CONFLICT",
      );
    if (cmd.minutes > remaining.regularAvailable)
      throw conflict(
        "이월 가능한 전년도 부여 잔액이 부족합니다.",
        "LEAVE_CONFLICT",
      );
    const [transfer] = await tx
      .insert(leaveCarryovers)
      .values({
        employeeId: employee.id,
        sourcePolicyId: source.id,
        targetPolicyId: target.id,
        minutes: cmd.minutes,
        limitMinutes: cmd.limitMinutes,
        validThrough: cmd.validThrough,
        actorId: actor.id,
      })
      .onConflictDoNothing()
      .returning({ id: leaveCarryovers.id });
    if (!transfer)
      throw conflict(
        "이 직원의 해당 전년도 휴가는 이미 이월했습니다.",
        "LEAVE_CONFLICT",
      );
    return {
      id: transfer.id,
      subjectIds: [employee.id, source.id, target.id, transfer.id],
      changed: [
        "sourcePolicyId",
        "targetPolicyId",
        "minutes",
        "limitMinutes",
        "validThrough",
      ],
    };
  }

  if (cmd.action === "grant" || cmd.action === "request") {
    if (cmd.action === "grant" && !canManage) throw denied();
    if (cmd.action === "request" && (!canSelf || !actor.employeeId))
      throw denied();
    const employee = await lockEmployee(
      tx,
      cmd.action === "grant" ? cmd.employeeId : actor.employeeId!,
    );
    if ((cmd.action === "request" || !all) && employee.orgId !== actor.orgId)
      throw denied();
    const [policy] = await tx
      .select()
      .from(leavePolicies)
      .where(eq(leavePolicies.id, cmd.policyId));
    if (!policy) throw invalid("휴가 기준을 다시 선택하세요.");
    if (cmd.action === "grant") {
      if (employee.retiredOn)
        throw conflict(
          "퇴직 사원에게 휴가를 부여할 수 없습니다.",
          "LEAVE_CONFLICT",
        );
      const [row] = await tx
        .insert(leaveGrants)
        .values({
          policyId: policy.id,
          employeeId: employee.id,
          actorId: actor.id,
          minutes: cmd.minutes,
        })
        .returning({ id: leaveGrants.id });
      return {
        id: row.id,
        subjectIds: [employee.id, row.id],
        changed: ["minutes"],
      };
    }
    if (
      Number(cmd.date.slice(0, 4)) !== policy.year ||
      cmd.date < employee.hireDate ||
      (employee.retiredOn && cmd.date > employee.retiredOn)
    )
      throw invalid("휴가 기준 연도의 입사일 이후 날짜를 선택하세요.");
    const startDayOffset = cmd.startDayOffset ?? 0,
      endDayOffset = cmd.endDayOffset ?? 0;
    await ensureOpenMonth(tx, employee.id, cmd.date, endDayOffset);
    const computed = await calculate(
      tx,
      employee.id,
      employee.orgId,
      cmd.date,
      cmd.start,
      cmd.end,
      startDayOffset,
      endDayOffset,
    );
    if (computed.minutes % policy.unit !== 0)
      throw invalid("휴가 시간은 기준 사용 단위의 배수여야 합니다.");
    const existing = await tx
      .select({ segments: leaveRequests.segments })
      .from(leaveRequests)
      .where(
        and(
          eq(leaveRequests.employeeId, employee.id),
          eq(leaveRequests.date, cmd.date),
          inArray(leaveRequests.status, liveStatuses),
        ),
      );
    if (existing.some((row) => overlap(row.segments, computed.segments)))
      throw conflict(
        "이미 신청하거나 승인된 휴가와 시간이 겹칩니다.",
        "LEAVE_CONFLICT",
      );
    const today = businessDate(await serverTime(tx));
    const balance = await readBalance(tx, employee.id, policy, today);
    const fromCarry =
      balance.carryValidThrough && cmd.date <= balance.carryValidThrough
        ? balance.carriedIn -
          balance.carryPending -
          balance.carryUsed -
          balance.carryExpired
        : 0;
    const lots = await getStatutoryLots(
      tx,
      employee.id,
      policy.code,
      cmd.date,
      today,
    );
    if (
      computed.minutes >
      balance.regularAvailable +
        fromCarry +
        lots.reduce((sum, lot) => sum + lot.available, 0)
    )
      throw conflict("신청 가능한 휴가 잔액이 부족합니다.", "LEAVE_CONFLICT");
    const sources = [
      ...lots,
      ...(fromCarry > 0 && balance.carryValidThrough
        ? [
            {
              id: null,
              available: fromCarry,
              validThrough: balance.carryValidThrough,
            },
          ]
        : []),
    ].sort((left, right) =>
      left.validThrough.localeCompare(right.validThrough),
    );
    let unallocated = computed.minutes;
    let carryMinutes = 0;
    const statutory: { entitlementId: string; minutes: number }[] = [];
    for (const source of sources) {
      const minutes = Math.min(unallocated, source.available);
      if (!minutes) continue;
      if (source.id) statutory.push({ entitlementId: source.id, minutes });
      else carryMinutes = minutes;
      unallocated -= minutes;
    }
    const [row] = await tx
      .insert(leaveRequests)
      .values({
        policyId: policy.id,
        employeeId: employee.id,
        actorId: actor.id,
        orgId: employee.orgId,
        date: cmd.date,
        start: cmd.start,
        end: cmd.end,
        startDayOffset,
        endDayOffset,
        reason: cmd.reason,
        carryMinutes,
        ...computed,
      })
      .returning({ id: leaveRequests.id });
    if (statutory.length)
      await tx
        .insert(leaveStatutoryAllocations)
        .values(statutory.map((part) => ({ ...part, requestId: row.id })));
    return {
      id: row.id,
      subjectIds: [employee.id, row.id],
      changed: [
        "minutes",
        "status",
        ...(carryMinutes ? ["carryMinutes"] : []),
        ...(statutory.length ? ["statutoryAllocations"] : []),
      ],
    };
  }

  if (!(cmd.action === "cancel" ? canManage || canSelf : canManage))
    throw denied();
  const [prior] = await tx
    .select({ employeeId: leaveRequests.employeeId })
    .from(leaveRequests)
    .where(eq(leaveRequests.id, cmd.leaveId));
  if (!prior) throw notFound("휴가 신청을 찾을 수 없습니다.");
  const employee = await lockEmployee(tx, prior.employeeId);
  const [row] = await tx
    .select()
    .from(leaveRequests)
    .where(eq(leaveRequests.id, cmd.leaveId));
  const managed =
    canManage &&
    (all || (employee.orgId === actor.orgId && row.orgId === actor.orgId));
  const own =
    canSelf &&
    employee.id === actor.employeeId &&
    employee.orgId === actor.orgId;
  if (
    !(cmd.action === "cancel"
      ? managed || own
      : managed && !own && row.actorId !== actor.id)
  )
    throw denied();
  if (row.rowVersion !== cmd.rowVersion)
    throw conflict(
      "휴가 상태가 변경되었습니다. 다시 조회하세요.",
      "LEAVE_CONFLICT",
    );
  if (
    cmd.action === "cancel"
      ? !liveStatuses.some((status) => row.status === status)
      : row.status !== "PENDING"
  )
    throw conflict("현재 휴가 상태에서 처리할 수 없습니다.", "LEAVE_CONFLICT");
  await ensureOpenMonth(tx, employee.id, row.date, row.endDayOffset);
  if (cmd.action === "approve") {
    if (employee.retiredOn && row.date > employee.retiredOn)
      throw conflict(
        "퇴직일 이후 휴가는 승인할 수 없습니다.",
        "LEAVE_CONFLICT",
      );
    if (employee.orgId !== row.orgId)
      throw conflict(
        "사원의 소속이 바뀌었습니다. 신청을 다시 등록하세요.",
        "LEAVE_CONFLICT",
      );
    const computed = await calculate(
      tx,
      employee.id,
      employee.orgId,
      row.date,
      row.start,
      row.end,
      row.startDayOffset as 0 | 1,
      row.endDayOffset as 0 | 1,
    );
    if (
      computed.minutes !== row.minutes ||
      computed.segments.length !== row.segments.length ||
      computed.segments.some(
        (segment, index) =>
          segment.start !== row.segments[index].start ||
          segment.end !== row.segments[index].end,
      )
    )
      throw conflict(
        "근무표가 변경되었습니다. 신청을 다시 등록하세요.",
        "LEAVE_CONFLICT",
      );
  }
  const status: LeaveStatus =
    cmd.action === "cancel"
      ? "CANCELLED"
      : cmd.action === "approve"
        ? "APPROVED"
        : "REJECTED";
  await tx
    .update(leaveRequests)
    .set({ status, rowVersion: row.rowVersion + 1 })
    .where(eq(leaveRequests.id, row.id));
  return { id: row.id, subjectIds: [employee.id, row.id], changed: ["status"] };
}

export async function changeLeave(
  ctx: ExecutionContext,
  command: LeaveCommand,
): Promise<{ id: string }> {
  const hash = createHash("sha256")
    .update(JSON.stringify(command))
    .digest("hex");
  const action = "leave." + command.action;
  try {
    return await db.transaction(async (tx) => {
      const access = await authorize(tx, ctx, true);
      if (command.action === "carry" && (!access.canManage || !access.all))
        throw denied();
      const [existing] = await tx
        .select()
        .from(commandResults)
        .where(
          and(
            eq(commandResults.actorId, access.actor.id),
            eq(commandResults.operation, operation),
            eq(commandResults.idempotencyKey, command.requestId),
          ),
        );
      if (existing) {
        if (existing.authzVersion !== access.actor.authzVersion) throw denied();
        if (existing.payloadHash !== hash)
          throw conflict(
            "요청 ID가 다른 내용에 사용되었습니다.",
            "LEAVE_CONFLICT",
          );
        return existing.result as { id: string };
      }
      const change = await apply(tx, access, command);
      const result = { id: change.id };
      await tx.insert(commandResults).values({
        actorId: access.actor.id,
        operation,
        idempotencyKey: command.requestId,
        payloadHash: hash,
        authzVersion: access.actor.authzVersion,
        httpStatus: 200,
        result,
      });
      await tx.insert(auditEvents).values({
        actorId: access.actor.id,
        action,
        correlationId: ctx.correlationId,
        outcome: "SUCCESS",
        subjectIds: change.subjectIds,
        changedFields: change.changed,
        source: "web",
      });
      return result;
    });
  } catch (error) {
    if (ctx.principal.kind === "user")
      await writeAudit(
        ctx,
        action,
        error instanceof ApiError && error.status === 403 ? "DENIED" : "FAILED",
      );
    throw error;
  }
}
