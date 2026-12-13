import { randomUUID } from "node:crypto";
import {
  and,
  asc,
  count,
  desc,
  eq,
  gt,
  inArray,
  isNull,
  lte,
  ne,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import { z } from "zod";
import {
  orgChartQuery,
  reorganizationCommand,
  type OrgChart,
  type ReorganizationChange,
  type ReorganizationDetail,
  type ReorganizationDirectory,
  type ReorganizationStatus,
} from "../../contracts/reorganization";
import type { ExecutionContext } from "../../core/authz";
import { businessDate, businessTimeZone } from "../../core/time-zone";
import {
  applyPlan,
  chartNodes,
  diffRows,
  footprint,
  orgState,
  overlaps,
  revertPlan,
  validatePlan,
  type Linked,
  type OrgSnapshot,
  type OrgState,
} from "../../core/reorganization";
import {
  approvalActor,
  approvalWrite,
  command,
  requireGrant,
} from "../approvals/service";
import { serverTime } from "../attendance/service";
import { ApiError } from "../auth/context";
import { db } from "../db";
import {
  appUsers,
  auditEvents,
  employees,
  hrAppointments,
  hrBasis,
  organizations,
} from "../db/schema";
import { logger } from "../logger";
import {
  reorganizationChanges,
  reorganizations,
} from "./reorganization-tables";
import { requireOrgMaster } from "./service";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Plan = {
  id: string;
  title: string;
  effectiveOn: string;
  status: ReorganizationStatus;
  reasonId: string | null;
  rowVersion: number;
  failure: string | null;
  confirmedBy: string | null;
  changes: ReorganizationChange[];
  snapshots: Map<string, OrgSnapshot>;
};
type Population = {
  state: OrgState;
  hired: Map<string, string>;
  retired: Map<string, string | null>;
  labels: Map<string, string>;
  linked: Linked;
};

const invalid = (message: string) => new ApiError(422, "VALIDATION", message);
const conflict = (message: string) => new ApiError(409, "CONFLICT", message);
const missing = () =>
  new ApiError(404, "NOT_FOUND", "조직개편안을 찾을 수 없습니다.");
const lockHierarchy = (tx: Tx) =>
  tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended('org.master.hierarchy', 0))`,
  );
const previousDay = (day: string) =>
  new Date(Date.parse(day + "T00:00:00Z") - 86400000)
    .toISOString()
    .slice(0, 10);

async function loadPlans(tx: Tx, where: SQL | undefined): Promise<Plan[]> {
  const rows = await tx
    .select()
    .from(reorganizations)
    .where(where)
    .orderBy(
      asc(reorganizations.effectiveOn),
      asc(reorganizations.confirmedAt),
      asc(reorganizations.createdAt),
    );
  const lines = rows.length
    ? await tx
        .select()
        .from(reorganizationChanges)
        .where(
          inArray(
            reorganizationChanges.planId,
            rows.map((row) => row.id),
          ),
        )
        .orderBy(asc(reorganizationChanges.seq))
    : [];
  return rows.map((row) => {
    const own = lines.filter((line) => line.planId === row.id);
    const snapshots = new Map<string, OrgSnapshot>();
    for (const line of own)
      if (line.before) snapshots.set(line.change.orgId, line.before);
    return {
      id: row.id,
      title: row.title,
      effectiveOn: row.effectiveOn,
      status: row.status,
      reasonId: row.reasonId,
      rowVersion: row.rowVersion,
      failure: row.failure,
      confirmedBy: row.confirmedBy,
      changes: own.map((line) => line.change),
      snapshots,
    };
  });
}

async function population(tx: Tx): Promise<Population> {
  const units = await tx
    .select({
      id: organizations.id,
      code: organizations.code,
      name: organizations.name,
      parentId: organizations.parentId,
      closedOn: organizations.closedOn,
      managerId: organizations.managerEmployeeId,
    })
    .from(organizations);
  const people = await tx
    .select({
      id: employees.id,
      employeeNo: employees.employeeNo,
      name: employees.name,
      orgId: employees.orgId,
      hireDate: employees.hireDate,
      retiredOn: employees.retiredOn,
    })
    .from(employees)
    .where(
      and(
        isNull(employees.deletedAt),
        or(
          sql`${employees.retiredOn} is not null`,
          ne(employees.status, "RETIRED"),
        ),
      ),
    );
  const accounts = await tx
    .select({ employeeId: appUsers.employeeId, orgId: appUsers.orgId })
    .from(appUsers);
  return {
    state: orgState(
      units,
      people.map((person) => [person.id, person.orgId]),
    ),
    hired: new Map(people.map((person) => [person.id, person.hireDate])),
    retired: new Map(people.map((person) => [person.id, person.retiredOn])),
    labels: new Map(
      people.map((person) => [
        person.id,
        person.employeeNo + " " + person.name,
      ]),
    ),
    linked: {
      employees: new Set(
        accounts.flatMap((row) => (row.employeeId ? [row.employeeId] : [])),
      ),
      orgs: new Set(accounts.flatMap((row) => (row.orgId ? [row.orgId] : []))),
    },
  };
}

// 기준일에 재직하는 사원만 남긴다. 폐지 검증은 입사 예정자도 포함한다.
function on(pop: Population, state: OrgState, day: string, hiredOnly: boolean) {
  return orgState(
    [...state.units.values()],
    [...state.members].filter(([id]) => {
      const retired = pop.retired.get(id);
      return (
        (retired == null || retired >= day) &&
        (!hiredOnly || (pop.hired.get(id) ?? day) <= day)
      );
    }),
  );
}

async function stateAt(tx: Tx, pop: Population, asOf: string, today: string) {
  let state = pop.state;
  if (asOf < today) {
    const reversed = await tx
      .selectDistinctOn([hrAppointments.employeeId], {
        employeeId: hrAppointments.employeeId,
        before: hrAppointments.before,
      })
      .from(hrAppointments)
      .where(gt(hrAppointments.effectiveDate, asOf))
      .orderBy(
        hrAppointments.employeeId,
        asc(hrAppointments.effectiveDate),
        asc(hrAppointments.appliedAt),
        asc(hrAppointments.id),
      );
    state = orgState([...state.units.values()], state.members);
    for (const row of reversed)
      if (state.members.has(row.employeeId))
        state.members.set(row.employeeId, row.before.orgId);
    const applied = await loadPlans(
      tx,
      and(
        eq(reorganizations.status, "APPLIED"),
        gt(reorganizations.effectiveOn, asOf),
      ),
    );
    for (const plan of applied.reverse())
      state = revertPlan(state, plan.changes, (id) => plan.snapshots.get(id));
  }
  const pending = await loadPlans(
    tx,
    and(
      eq(reorganizations.status, "CONFIRMED"),
      lte(reorganizations.effectiveOn, asOf),
    ),
  );
  for (const plan of pending)
    state = applyPlan(state, plan.changes, plan.effectiveOn);
  return on(pop, state, asOf, true);
}

// 예약된 개편안을 효력일 순서로 다시 적용해 후보안과 이후 예약을 함께 검증한다.
async function timeline(
  tx: Tx,
  pop: Population,
  candidate: Plan | null,
  removed: Plan | null = null,
) {
  const others = (
    await loadPlans(tx, eq(reorganizations.status, "CONFIRMED"))
  ).filter((plan) => plan.id !== candidate?.id && plan.id !== removed?.id);
  const pivot = candidate ?? removed;
  const ordered = [...others];
  if (candidate)
    ordered.splice(
      others.filter((plan) => plan.effectiveOn <= candidate.effectiveOn).length,
      0,
      candidate,
    );
  const issues: string[] = [];
  const conflicts: string[] = [];
  const prints = new Map<Plan, ReturnType<typeof footprint>>();
  let state = pop.state;
  let before = state;
  let after = state;
  for (const plan of ordered) {
    const current = on(pop, state, plan.effectiveOn, false);
    const own = validatePlan(current, plan.changes, pop.linked, pop.labels);
    prints.set(plan, footprint(current, plan.changes));
    if (plan === candidate) {
      issues.push(...own);
      before = current;
    } else if (own.length && pivot && plan.effectiveOn >= pivot.effectiveOn)
      conflicts.push("이후 예약한 개편안과 맞지 않습니다: " + plan.title);
    state = applyPlan(current, plan.changes, plan.effectiveOn);
    if (plan === candidate) after = state;
  }
  const mine = candidate && prints.get(candidate);
  if (mine)
    for (const [plan, print] of prints)
      if (plan !== candidate && overlaps(mine, print))
        conflicts.push(
          "같은 부서나 사원을 바꾸는 다른 예약 개편안이 있습니다: " +
            plan.title,
        );
  return { issues, conflicts, before, after };
}

async function detail(
  tx: Tx,
  plan: Plan,
  today: string,
): Promise<ReorganizationDetail> {
  const pop = await population(tx);
  let before: OrgState;
  let after: OrgState;
  let issues: string[] = [];
  if (plan.status === "DRAFT" || plan.status === "CONFIRMED") {
    const result = await timeline(tx, pop, plan);
    ({ before, after } = result);
    issues = [...result.issues, ...result.conflicts];
    if (plan.status === "DRAFT" && plan.effectiveOn <= today)
      issues.unshift("효력일은 내일 이후로 지정하세요.");
  } else {
    before = await stateAt(tx, pop, previousDay(plan.effectiveOn), today);
    after = applyPlan(before, plan.changes, plan.effectiveOn);
  }
  const visible = (state: OrgState) =>
    chartNodes(on(pop, state, plan.effectiveOn, true));
  return {
    ...summary(plan),
    reasonId: plan.reasonId,
    changes: plan.changes,
    diff: diffRows(before, plan.changes, pop.labels),
    issues,
    before: visible(before),
    after: visible(after),
  };
}

function summary(plan: Plan) {
  return {
    id: plan.id,
    title: plan.title,
    effectiveOn: plan.effectiveOn,
    status: plan.status,
    changeCount: plan.changes.length,
    failure: plan.failure,
    rowVersion: plan.rowVersion,
  };
}

export async function readOrgChart(
  ctx: ExecutionContext,
  q: URLSearchParams,
): Promise<OrgChart> {
  const query = orgChartQuery.safeParse(Object.fromEntries(q));
  if (!query.success) throw invalid("기준일과 부서를 확인하세요.");
  return db.transaction(
    async (tx) => {
      requireOrgMaster(ctx, await approvalActor(tx, ctx));
      const today = businessDate(await serverTime(tx));
      const asOf = query.data.asOf ?? today;
      const pop = await population(tx);
      const state = await stateAt(tx, pop, asOf, today);
      const members = query.data.orgId
        ? [...state.members]
            .filter(([, orgId]) => orgId === query.data.orgId)
            .map(([id, orgId]) => {
              const [employeeNo, ...name] = (pop.labels.get(id) ?? "").split(
                " ",
              );
              return { id, employeeNo, name: name.join(" "), orgId };
            })
            .sort((a, b) => a.employeeNo.localeCompare(b.employeeNo))
        : [];
      return { today, asOf, departments: chartNodes(state), members };
    },
    { accessMode: "read only", isolationLevel: "repeatable read" },
  );
}

export async function readReorganizations(
  ctx: ExecutionContext,
  q: URLSearchParams,
): Promise<ReorganizationDirectory> {
  const query = z
    .strictObject({ id: z.uuid().optional() })
    .safeParse(Object.fromEntries(q));
  if (!query.success) throw invalid("조직개편안을 다시 선택하세요.");
  const id = query.data.id;
  return db.transaction(
    async (tx) => {
      requireOrgMaster(ctx, await approvalActor(tx, ctx));
      const today = businessDate(await serverTime(tx));
      const changeCount = tx
        .select({
          planId: reorganizationChanges.planId,
          total: count().as("total"),
        })
        .from(reorganizationChanges)
        .groupBy(reorganizationChanges.planId)
        .as("change_count");
      const plans = await tx
        .select({
          id: reorganizations.id,
          title: reorganizations.title,
          effectiveOn: reorganizations.effectiveOn,
          status: reorganizations.status,
          changeCount: sql<number>`coalesce(${changeCount.total}, 0)::int`,
          failure: reorganizations.failure,
          rowVersion: reorganizations.rowVersion,
        })
        .from(reorganizations)
        .leftJoin(changeCount, eq(changeCount.planId, reorganizations.id))
        .orderBy(desc(reorganizations.createdAt))
        .limit(100);
      const reasons = await tx
        .select({ id: hrBasis.id, name: hrBasis.name })
        .from(hrBasis)
        .where(eq(hrBasis.kind, "REASON"))
        .orderBy(asc(hrBasis.code));
      const [plan] = id ? await loadPlans(tx, eq(reorganizations.id, id)) : [];
      if (id && !plan) throw missing();
      return {
        today,
        plans,
        reasons,
        selected: plan ? await detail(tx, plan, today) : null,
      };
    },
    { accessMode: "read only", isolationLevel: "repeatable read" },
  );
}

export async function changeReorganization(
  ctx: ExecutionContext,
  raw: unknown,
) {
  const parsed = reorganizationCommand.safeParse(raw);
  if (!parsed.success) throw invalid("조직개편안 입력값을 확인하세요.");
  const input = parsed.data;
  const action = "org.reorganization." + input.action;
  return approvalWrite(ctx, action, async (tx, actor) => {
    requireOrgMaster(ctx, actor);
    return command(
      tx,
      ctx,
      actor,
      action,
      input.requestId,
      input,
      async () => {
        await lockHierarchy(tx);
        const now = await serverTime(tx);
        const today = businessDate(now);
        const [current] = input.id
          ? await tx
              .select()
              .from(reorganizations)
              .where(eq(reorganizations.id, input.id))
              .for("update")
          : [];
        if (input.id && !current) throw missing();
        if (current && current.rowVersion !== input.rowVersion)
          throw new ApiError(
            409,
            "VERSION_CONFLICT",
            "조직개편안이 변경되었습니다. 다시 조회하세요.",
          );
        const rowVersion = (current?.rowVersion ?? 0) + 1;
        const result = { id: current?.id ?? "", rowVersion };
        if (input.action === "save") {
          if (input.changes.some((change) => change.kind === "ASSIGN"))
            requireGrant(ctx, actor, "hr.register.manage");
          if (current && current.status !== "DRAFT")
            throw conflict("예약하거나 취소한 개편안은 수정할 수 없습니다.");
          if (input.reasonId) {
            const [reason] = await tx
              .select({ id: hrBasis.id })
              .from(hrBasis)
              .where(
                and(eq(hrBasis.id, input.reasonId), eq(hrBasis.kind, "REASON")),
              );
            if (!reason) throw invalid("발령 사유를 다시 선택하세요.");
          }
          const values = {
            title: input.title,
            effectiveOn: input.effectiveOn,
            reasonId: input.reasonId,
          };
          if (current) {
            await tx
              .update(reorganizations)
              .set({ ...values, rowVersion })
              .where(eq(reorganizations.id, current.id));
            await tx
              .delete(reorganizationChanges)
              .where(eq(reorganizationChanges.planId, current.id));
          } else {
            const [created] = await tx
              .insert(reorganizations)
              .values({ ...values, createdBy: actor.id })
              .returning({ id: reorganizations.id });
            result.id = created.id;
          }
          if (input.changes.length)
            await tx.insert(reorganizationChanges).values(
              input.changes.map((change, seq) => ({
                planId: result.id,
                seq,
                change,
              })),
            );
          return result;
        }
        const [plan] = await loadPlans(tx, eq(reorganizations.id, result.id));
        if (input.action === "confirm") {
          if (plan.status !== "DRAFT")
            throw conflict("작성 중인 개편안만 예약할 수 있습니다.");
          if (!plan.changes.length) throw invalid("변경 내용을 추가하세요.");
          if (plan.effectiveOn <= today)
            throw invalid("효력일은 내일 이후로 지정하세요.");
          if (plan.changes.some((change) => change.kind === "ASSIGN")) {
            requireGrant(ctx, actor, "hr.register.manage");
            if (!plan.reasonId)
              throw invalid("사원 이동에는 발령 사유를 선택하세요.");
          }
          const checked = await timeline(tx, await population(tx), plan);
          if (checked.issues.length) throw invalid(checked.issues[0]);
          if (checked.conflicts.length) throw conflict(checked.conflicts[0]);
          await tx
            .update(reorganizations)
            .set({
              status: "CONFIRMED",
              confirmedAt: now,
              confirmedBy: actor.id,
              rowVersion,
            })
            .where(eq(reorganizations.id, plan.id));
          return result;
        }
        if (plan.status === "CONFIRMED") {
          if (plan.effectiveOn <= today)
            throw conflict("효력일이 된 개편안은 취소할 수 없습니다.");
          if (plan.changes.some((change) => change.kind === "ASSIGN"))
            requireGrant(ctx, actor, "hr.register.manage");
          const checked = await timeline(tx, await population(tx), null, plan);
          if (checked.conflicts.length) throw conflict(checked.conflicts[0]);
        } else if (plan.status !== "DRAFT")
          throw conflict("작성 중이거나 예약한 개편안만 취소할 수 있습니다.");
        await tx
          .update(reorganizations)
          .set({
            status: "CANCELLED",
            cancelledAt: now,
            cancelledBy: actor.id,
            rowVersion,
          })
          .where(eq(reorganizations.id, plan.id));
        return result;
      },
      input.action === "save"
        ? ["title", "effectiveOn", "reasonId", "changes"]
        : ["status"],
    );
  });
}

async function applyOne(id: string): Promise<boolean> {
  return db.transaction(async (tx) => {
    await lockHierarchy(tx);
    const [row] = await tx
      .select({ status: reorganizations.status })
      .from(reorganizations)
      .where(eq(reorganizations.id, id))
      .for("update");
    if (row?.status !== "CONFIRMED") return false;
    const [plan] = await loadPlans(tx, eq(reorganizations.id, id));
    const now = await serverTime(tx);
    if (plan.effectiveOn > businessDate(now)) return false;
    const pop = await population(tx);
    const current = on(pop, pop.state, plan.effectiveOn, false);
    const issues = validatePlan(current, plan.changes, pop.linked, pop.labels);
    const moves = plan.changes.flatMap((change) =>
      change.kind === "ASSIGN" ? [change] : [],
    );
    const latest = moves.length
      ? await tx
          .selectDistinctOn([hrAppointments.employeeId], {
            employeeId: hrAppointments.employeeId,
            effectiveDate: hrAppointments.effectiveDate,
            grade: sql<string>`${hrAppointments.after}->>'grade'`,
          })
          .from(hrAppointments)
          .where(
            inArray(
              hrAppointments.employeeId,
              moves.map((move) => move.employeeId),
            ),
          )
          .orderBy(
            hrAppointments.employeeId,
            desc(hrAppointments.effectiveDate),
            desc(hrAppointments.appliedAt),
            desc(hrAppointments.id),
          )
      : [];
    for (const entry of latest)
      if (entry.effectiveDate > plan.effectiveOn)
        issues.push(
          "효력일 이후 발령이 먼저 적용된 사원이 있습니다: " +
            (pop.labels.get(entry.employeeId) ?? entry.employeeId),
        );
    const [reason] = plan.reasonId
      ? await tx.select().from(hrBasis).where(eq(hrBasis.id, plan.reasonId))
      : [];
    if (moves.length && (!reason || !plan.confirmedBy))
      issues.push("사원 이동에는 발령 사유를 선택하세요.");
    const audit = {
      actorId: plan.confirmedBy,
      correlationId: randomUUID(),
      action: "org.reorganization.apply",
      subjectIds: [plan.id],
      changedFields: ["status"],
      source: "worker",
    };
    if (issues.length) {
      await tx
        .update(reorganizations)
        .set({
          status: "FAILED",
          failure: issues.join(" ").slice(0, 300),
          rowVersion: plan.rowVersion + 1,
        })
        .where(eq(reorganizations.id, plan.id));
      await tx.insert(auditEvents).values({ ...audit, outcome: "FAILED" });
      return false;
    }
    const next = applyPlan(current, plan.changes, plan.effectiveOn);
    const ordered = [
      ...plan.changes.filter((change) => change.kind === "CREATE"),
      ...plan.changes.filter((change) => change.kind !== "CREATE"),
    ];
    for (const change of ordered) {
      if (change.kind === "CREATE") {
        await tx.insert(organizations).values({
          id: change.orgId,
          code: change.code,
          name: change.name,
          parentId: change.parentId,
        });
        continue;
      }
      if (change.kind === "ASSIGN") {
        const [person] = await tx
          .select({
            orgId: employees.orgId,
            position: employees.position,
          })
          .from(employees)
          .where(eq(employees.id, change.employeeId))
          .for("update");
        const grade =
          latest.find((entry) => entry.employeeId === change.employeeId)
            ?.grade ?? "";
        const assignment = (orgId: string, state: OrgState) => ({
          orgId,
          orgName: state.units.get(orgId)?.name ?? "",
          grade,
          position: person.position,
        });
        await tx.insert(hrAppointments).values({
          employeeId: change.employeeId,
          effectiveDate: plan.effectiveOn,
          reasonId: reason.id,
          reason: reason.name,
          before: assignment(person.orgId, current),
          after: assignment(change.orgId, next),
          actorId: plan.confirmedBy!,
          appliedAt: sql`clock_timestamp()`,
        });
        await tx
          .update(employees)
          .set({
            orgId: change.orgId,
            rowVersion: sql`${employees.rowVersion} + 1`,
            updatedAt: now,
          })
          .where(eq(employees.id, change.employeeId));
        continue;
      }
      const unit = current.units.get(change.orgId)!;
      await tx
        .update(reorganizationChanges)
        .set({
          before: {
            name: unit.name,
            parentId: unit.parentId,
            closedOn: unit.closedOn,
            managerId: unit.managerId,
          },
        })
        .where(
          and(
            eq(reorganizationChanges.planId, plan.id),
            sql`${reorganizationChanges.change}->>'orgId' = ${change.orgId}`,
            sql`${reorganizationChanges.change}->>'kind' <> 'ASSIGN'`,
          ),
        );
      await tx
        .update(organizations)
        .set({
          ...(change.kind === "RENAME" ? { name: change.name } : {}),
          ...(change.kind === "MOVE" ? { parentId: change.parentId } : {}),
          ...(change.kind === "CLOSE"
            ? { closedOn: plan.effectiveOn, managerEmployeeId: null }
            : {}),
          rowVersion: sql`${organizations.rowVersion} + 1`,
        })
        .where(eq(organizations.id, change.orgId));
    }
    await tx
      .update(reorganizations)
      .set({
        status: "APPLIED",
        appliedAt: now,
        rowVersion: plan.rowVersion + 1,
      })
      .where(eq(reorganizations.id, plan.id));
    await tx.insert(auditEvents).values({ ...audit, outcome: "SUCCESS" });
    return true;
  });
}

// 효력일이 된 예약 개편안을 부서와 사원 원장에 반영한다. Worker가 주기적으로 호출한다.
export async function applyDueReorganizations(): Promise<number> {
  const due = await db
    .select({ id: reorganizations.id })
    .from(reorganizations)
    .where(
      and(
        eq(reorganizations.status, "CONFIRMED"),
        lte(
          reorganizations.effectiveOn,
          sql`(clock_timestamp() at time zone ${businessTimeZone})::date`,
        ),
      ),
    )
    .orderBy(asc(reorganizations.effectiveOn), asc(reorganizations.confirmedAt))
    .limit(20);
  let applied = 0;
  for (const plan of due) {
    try {
      if (await applyOne(plan.id)) applied += 1;
    } catch (error) {
      logger.error(
        { errorType: error instanceof Error ? error.name : "unknown" },
        "reorganization_apply_failed",
      );
    }
  }
  return applied;
}
