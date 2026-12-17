import { createHash } from "node:crypto";
import {
  and,
  asc,
  count,
  desc,
  eq,
  gte,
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
  benefitDecisionCommand,
  benefitPolicyCommand,
  benefitRequestCommand,
  benefitWithdrawCommand,
  type BenefitsWorkspace,
} from "../../contracts/benefits";
import { can, policyForRole, type ExecutionContext } from "../../core/authz";
import { businessDate } from "../../core/time-zone";
import { serverTime, type Tx } from "../attendance/service";
import { ApiError } from "../auth/context";
import { db } from "../db";
import { appUsers, auditEvents, employees, organizations } from "../db/schema";
import { payrollRuns } from "../payroll/tables";
import {
  benefitCommands,
  benefitPolicies as policies,
  benefitRequests as requests,
} from "./tables";
import {
  conflict,
  forbidden as _forbidden,
  notFound as _notFound,
} from "../errors";

const forbidden = () => _forbidden("복리후생 업무 권한을 확인하세요.");
const notFound = () => _notFound("복리후생 기준 또는 신청을 찾을 수 없습니다.");
const validation = (message: string) =>
  new ApiError(422, "VALIDATION", message);

async function identity(
  tx: Tx,
  ctx: ExecutionContext,
  write = false,
  lockEmployee = write,
) {
  if (ctx.principal.kind !== "user") throw forbidden();
  const query = tx
    .select()
    .from(appUsers)
    .where(eq(appUsers.id, ctx.principal.actorId));
  const [actor] = await (write ? query.for("share") : query);
  if (!actor?.active || actor.authzVersion !== ctx.principal.authzVersion)
    throw forbidden();
  const role = policyForRole(actor.roleCode).permissions;
  const hasSelf = can(ctx, "benefits.self") && role.has("benefits.self");
  const hasManage = can(ctx, "benefits.manage") && role.has("benefits.manage");
  const global = hasManage && actor.dataScope === "ALL";
  const employeeQuery =
    actor.employeeId && actor.orgId
      ? tx
          .select({
            id: employees.id,
            orgId: employees.orgId,
            status: employees.status,
          })
          .from(employees)
          .where(
            and(
              eq(employees.id, actor.employeeId),
              eq(employees.orgId, actor.orgId),
              isNull(employees.deletedAt),
            ),
          )
      : null;
  const [person] = employeeQuery
    ? await (lockEmployee ? employeeQuery.for("share") : employeeQuery)
    : [];
  const canManage =
    global ||
    Boolean(
      hasManage && actor.dataScope === "ORG" && person?.status === "ACTIVE",
    );
  if (!(hasSelf && person) && !canManage) throw forbidden();
  return {
    actorId: actor.id,
    employeeId: hasSelf ? person?.id : undefined,
    // 사원과 계정의 소속 반영 시점이 달라도 자기 신청은 심사할 수 없다.
    linkedEmployeeId: actor.employeeId ?? undefined,
    orgId: person?.orgId,
    canApply: hasSelf && person?.status === "ACTIVE",
    canManage,
    global,
  };
}

const scopedPolicies = (orgId: string) =>
  or(isNull(policies.orgId), eq(policies.orgId, orgId));
const pageSize = 20;
const pageQuery = z.coerce.number().int().positive().max(100000).catch(1);
function requestRows(tx: Tx, where: SQL | undefined, page: number) {
  return tx
    .select({
      id: requests.id,
      policyId: requests.policyId,
      benefitName: requests.benefitName,
      employeeName: employees.name,
      orgName: organizations.name,
      limitAmount: requests.limitAmount,
      budgetPeriod: requests.budgetPeriod,
      amount: requests.amount,
      description: requests.description,
      status: requests.status,
      approvedAmount: requests.approvedAmount,
      payrollKind: requests.payrollKind,
      payrollMonth: requests.payrollMonth,
      reason: requests.reason,
      rowVersion: requests.rowVersion,
      submittedAt: requests.submittedAt,
      decidedAt: requests.decidedAt,
    })
    .from(requests)
    .innerJoin(employees, eq(employees.id, requests.employeeId))
    .innerJoin(organizations, eq(organizations.id, requests.orgId))
    .where(where)
    .orderBy(desc(requests.submittedAt), desc(requests.id))
    .limit(pageSize)
    .offset((page - 1) * pageSize)
    .then((rows) =>
      rows.map(({ decidedAt, ...row }) => ({
        ...row,
        submittedAt: row.submittedAt.toISOString(),
        withdrawnAt:
          row.status === "WITHDRAWN"
            ? (decidedAt?.toISOString() ?? null)
            : null,
      })),
    );
}

function budgetPeriod(cycle: "ONCE" | "ANNUAL" | "MONTHLY", date: string) {
  return cycle === "ONCE" ? null : date.slice(0, cycle === "ANNUAL" ? 4 : 7);
}
async function currentBudgetUsage(
  tx: Tx,
  employeeId: string,
  today: string,
  policyId?: string,
) {
  const rows = await tx
    .select({
      policyId: requests.policyId,
      pendingAmount:
        sql<number>`coalesce(sum(${requests.amount}) filter (where ${requests.status}='PENDING'),0)`.mapWith(
          Number,
        ),
      approvedTotal:
        sql<number>`coalesce(sum(${requests.approvedAmount}) filter (where ${requests.status}='APPROVED'),0)`.mapWith(
          Number,
        ),
    })
    .from(requests)
    .where(
      and(
        eq(requests.employeeId, employeeId),
        policyId ? eq(requests.policyId, policyId) : undefined,
        inArray(requests.status, ["PENDING", "APPROVED"]),
        or(
          isNull(requests.budgetPeriod),
          inArray(requests.budgetPeriod, [
            today.slice(0, 4),
            today.slice(0, 7),
          ]),
        ),
      ),
    )
    .groupBy(requests.policyId);
  return new Map(rows.map((row) => [row.policyId, row]));
}

export async function readBenefits(
  ctx: ExecutionContext,
  historyPage: string | null = null,
  inboxPage: string | null = null,
): Promise<BenefitsWorkspace> {
  return db.transaction(
    async (tx) => {
      const actor = await identity(tx, ctx);
      const today = businessDate(await serverTime(tx));
      const available =
        actor.canApply && actor.orgId && actor.employeeId
          ? await tx
              .select()
              .from(policies)
              .where(
                and(
                  scopedPolicies(actor.orgId),
                  eq(policies.active, true),
                  lte(policies.startsOn, today),
                  gte(policies.endsOn, today),
                ),
              )
              .orderBy(asc(policies.name), asc(policies.code))
          : [];
      const usage =
        available.length && actor.employeeId
          ? await currentBudgetUsage(tx, actor.employeeId, today)
          : new Map<string, { pendingAmount: number; approvedTotal: number }>();
      const manageable = actor.canManage
        ? await tx
            .select()
            .from(policies)
            .where(actor.global ? undefined : eq(policies.orgId, actor.orgId!))
            .orderBy(asc(policies.name), asc(policies.code))
        : [];
      const historyWhere = actor.employeeId
        ? eq(requests.employeeId, actor.employeeId)
        : undefined;
      const inboxScope = actor.global
        ? undefined
        : and(
            eq(requests.orgId, actor.orgId!),
            eq(employees.orgId, actor.orgId!),
          );
      const inboxWhere = and(
        eq(requests.status, "PENDING"),
        inboxScope,
        actor.linkedEmployeeId
          ? ne(requests.employeeId, actor.linkedEmployeeId)
          : undefined,
      );
      const historyCount = historyWhere
        ? (
            await tx
              .select({ total: count() })
              .from(requests)
              .where(historyWhere)
          )[0].total
        : 0;
      const inboxCount = actor.canManage
        ? (
            await tx
              .select({ total: count() })
              .from(requests)
              .innerJoin(employees, eq(employees.id, requests.employeeId))
              .where(inboxWhere)
          )[0].total
        : 0;
      const historyPageCount = Math.max(1, Math.ceil(historyCount / pageSize));
      const inboxPageCount = Math.max(1, Math.ceil(inboxCount / pageSize));
      return {
        today,
        canApply: actor.canApply,
        canManage: actor.canManage,
        canManageGlobal: actor.global,
        organizations: actor.canManage
          ? await tx
              .select({ id: organizations.id, name: organizations.name })
              .from(organizations)
              .where(
                actor.global ? undefined : eq(organizations.id, actor.orgId!),
              )
              .orderBy(asc(organizations.name))
          : [],
        policies: available.flatMap((policy) => {
          const used = usage.get(policy.id);
          if (policy.cycle === "ONCE" && used) return [];
          const pendingAmount = used?.pendingAmount ?? 0,
            approvedTotal = used?.approvedTotal ?? 0;
          return [
            {
              ...policy,
              pendingAmount,
              approvedTotal,
              availableAmount: Math.max(
                0,
                policy.limitAmount - pendingAmount - approvedTotal,
              ),
            },
          ];
        }),
        manageablePolicies: manageable,
        history: historyWhere
          ? await requestRows(
              tx,
              historyWhere,
              Math.min(historyPageCount, pageQuery.parse(historyPage)),
            )
          : [],
        inbox: actor.canManage
          ? await requestRows(
              tx,
              inboxWhere,
              Math.min(inboxPageCount, pageQuery.parse(inboxPage)),
            )
          : [],
        historyPageCount,
        inboxPageCount,
      };
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}

async function perform(
  tx: Tx,
  ctx: ExecutionContext,
  actorId: string,
  command: { requestId: string },
  action: string,
  targetId: string,
  resultId: string,
  run: () => Promise<string[]>,
) {
  const signature = createHash("sha256")
    .update(JSON.stringify([targetId, command]))
    .digest("hex");
  const [newCommand] = await tx
    .insert(benefitCommands)
    .values({
      requestId: command.requestId,
      actorId,
      action,
      signature,
      resultId,
    })
    .onConflictDoNothing()
    .returning();
  if (!newCommand) {
    const [saved] = await tx
      .select()
      .from(benefitCommands)
      .where(eq(benefitCommands.requestId, command.requestId));
    if (
      !saved ||
      saved.actorId !== actorId ||
      saved.action !== action ||
      saved.signature !== signature
    ) {
      throw conflict("이미 사용한 요청 번호입니다.");
    }
    return { id: saved.resultId };
  }
  const changedFields = await run();
  await tx.insert(auditEvents).values({
    actorId,
    correlationId: ctx.correlationId,
    action,
    outcome: "SUCCESS",
    source: "web",
    subjectIds: [resultId],
    changedFields,
  });
  return { id: resultId };
}

export async function saveBenefitPolicy(ctx: ExecutionContext, raw: unknown) {
  const parsed = benefitPolicyCommand.safeParse(raw);
  if (!parsed.success)
    throw validation("지원항목, 한도, 유효기간을 확인하세요.");
  const cmd = parsed.data;
  return db.transaction(async (tx) => {
    const actor = await identity(tx, ctx, true);
    if (!actor.canManage || (!actor.global && cmd.orgId !== actor.orgId))
      throw forbidden();
    if (cmd.orgId) {
      const [org] = await tx
        .select({ id: organizations.id })
        .from(organizations)
        .where(eq(organizations.id, cmd.orgId))
        .for("key share");
      if (!org) throw validation("대상 조직을 확인하세요.");
    }
    let existing: typeof policies.$inferSelect | undefined;
    if (cmd.id) {
      [existing] = await tx
        .select()
        .from(policies)
        .where(eq(policies.id, cmd.id))
        .for("update");
      if (!existing || (!actor.global && existing.orgId !== actor.orgId))
        throw notFound();
    }
    const id = cmd.id ?? crypto.randomUUID();
    return perform(
      tx,
      ctx,
      actor.actorId,
      cmd,
      "benefits.policy.save",
      cmd.id ?? "",
      id,
      async () => {
        const {
          orgId,
          code,
          name,
          limitAmount,
          startsOn,
          endsOn,
          active,
          payrollKind,
        } = cmd;
        if (existing && (existing.code !== code || existing.orgId !== orgId)) {
          throw validation("등록한 지원항목의 코드와 대상 조직은 고정됩니다.");
        }
        const cycle = cmd.cycle ?? existing?.cycle ?? "ONCE";
        if (existing && existing.cycle !== cycle)
          throw validation("등록한 지원항목의 한도 주기는 변경할 수 없습니다.");
        const values = {
          cycle,
          orgId,
          code,
          name,
          limitAmount,
          startsOn,
          endsOn,
          active,
          payrollKind,
        };
        if (existing) {
          if (existing.rowVersion !== cmd.rowVersion)
            throw conflict("기준이 변경되었습니다. 목록을 다시 조회하세요.");
          if (cycle !== "ONCE" && limitAmount < existing.limitAmount) {
            const today = businessDate(await serverTime(tx));
            const period = budgetPeriod(cycle, today)!;
            const [over] = await tx
              .select({ employeeId: requests.employeeId })
              .from(requests)
              .where(
                and(
                  eq(requests.policyId, id),
                  eq(requests.budgetPeriod, period),
                  inArray(requests.status, ["PENDING", "APPROVED"]),
                ),
              )
              .groupBy(requests.employeeId)
              .having(
                sql`sum(case when ${requests.status}='PENDING' then ${requests.amount} else ${requests.approvedAmount} end) > ${limitAmount}`,
              )
              .limit(1);
            if (over)
              throw conflict(
                "이번 기간의 심사 중 금액과 승인 누계보다 한도를 낮출 수 없습니다.",
              );
          }
          await tx
            .update(policies)
            .set({
              ...values,
              rowVersion: existing.rowVersion + 1,
            })
            .where(eq(policies.id, id));
        } else {
          const [created] = await tx
            .insert(policies)
            .values({ ...values, id })
            .onConflictDoNothing()
            .returning({ id: policies.id });
          if (!created)
            throw conflict("해당 범위에 이미 같은 지원항목 코드가 있습니다.");
        }
        return Object.keys(values);
      },
    );
  });
}

export async function submitBenefit(ctx: ExecutionContext, raw: unknown) {
  const parsed = benefitRequestCommand.safeParse(raw);
  if (!parsed.success)
    throw validation("지원항목, 신청 금액, 신청 사유를 확인하세요.");
  const cmd = parsed.data;
  return db.transaction(async (tx) => {
    const actor = await identity(tx, ctx, true);
    if (!actor.canApply || !actor.employeeId || !actor.orgId) throw forbidden();
    const { actorId, employeeId, orgId } = actor;
    const [policy] = await tx
      .select()
      .from(policies)
      .where(and(eq(policies.id, cmd.policyId), scopedPolicies(orgId)))
      .for("share");
    if (!policy) throw notFound();
    const id = crypto.randomUUID();
    return perform(
      tx,
      ctx,
      actorId,
      cmd,
      "benefits.request.submit",
      cmd.policyId,
      id,
      async () => {
        if (cmd.policyVersion !== policy.rowVersion)
          throw conflict(
            "선택한 기준이 변경되었습니다. 목록을 다시 조회하세요.",
          );
        const at = await serverTime(tx);
        const today = businessDate(at);
        if (!policy.active || today < policy.startsOn || today > policy.endsOn)
          throw validation("신청 가능한 기간을 확인하세요.");
        if (cmd.amount > policy.limitAmount)
          throw validation("신청 금액은 지원 한도 이하여야 합니다.");
        const period = budgetPeriod(policy.cycle, today);
        if (period) {
          await tx.execute(
            sql`select pg_advisory_xact_lock(hashtextextended(${"benefits.budget/" + employeeId + "/" + policy.id + "/" + period},0))`,
          );
          const used = (
            await currentBudgetUsage(tx, employeeId, today, policy.id)
          ).get(policy.id);
          if (
            cmd.amount +
              (used?.pendingAmount ?? 0) +
              (used?.approvedTotal ?? 0) >
            policy.limitAmount
          )
            throw conflict("신청 금액이 이번 기간의 남은 한도를 초과합니다.");
        }
        const [created] = await tx
          .insert(requests)
          .values({
            id,
            employeeId,
            orgId,
            policyId: policy.id,
            policyVersion: policy.rowVersion,
            benefitName: policy.name,
            budgetPeriod: period,
            limitAmount: policy.limitAmount,
            payrollKind: policy.payrollKind,
            amount: cmd.amount,
            description: cmd.description,
            submittedAt: at,
          })
          .onConflictDoNothing()
          .returning({ id: requests.id });
        if (!created)
          throw conflict("이 지원항목에 접수 또는 승인된 신청이 있습니다.");
        return ["status", "policyId", "amount", "description"];
      },
    );
  });
}

export async function decideBenefit(
  ctx: ExecutionContext,
  id: string,
  raw: unknown,
) {
  const parsed = benefitDecisionCommand.safeParse(raw);
  if (!parsed.success)
    throw validation("승인 금액 또는 반려 사유를 확인하세요.");
  const cmd = parsed.data;
  return db.transaction(async (tx) => {
    const actor = await identity(tx, ctx, true, false);
    if (!actor.canManage) throw forbidden();
    const [target] = await tx
      .select({ employeeId: requests.employeeId })
      .from(requests)
      .where(
        and(
          eq(requests.id, id),
          actor.global ? undefined : eq(requests.orgId, actor.orgId!),
        ),
      );
    if (!target) throw notFound();
    if (target.employeeId === actor.linkedEmployeeId) throw forbidden();
    const employeeIds = actor.linkedEmployeeId
      ? [target.employeeId, actor.linkedEmployeeId]
      : [target.employeeId];
    const lockedEmployees = await tx
      .select({
        id: employees.id,
        orgId: employees.orgId,
        status: employees.status,
      })
      .from(employees)
      .where(
        and(inArray(employees.id, employeeIds), isNull(employees.deletedAt)),
      )
      .orderBy(asc(employees.id))
      .for("update");
    const person = lockedEmployees.find(
      (employee) => employee.id === target.employeeId,
    );
    if (!actor.global) {
      const reviewer = lockedEmployees.find(
        (employee) => employee.id === actor.linkedEmployeeId,
      );
      if (
        !reviewer ||
        reviewer.status !== "ACTIVE" ||
        reviewer.orgId !== actor.orgId
      )
        throw forbidden();
      if (person?.orgId !== actor.orgId) throw notFound();
    }
    const [row] = await tx
      .select()
      .from(requests)
      .where(
        and(
          eq(requests.id, id),
          actor.global ? undefined : eq(requests.orgId, actor.orgId!),
        ),
      )
      .for("update");
    if (!row) throw notFound();
    return perform(
      tx,
      ctx,
      actor.actorId,
      cmd,
      "benefits.request.decide",
      id,
      id,
      async () => {
        if (row.status !== "PENDING" || row.rowVersion !== cmd.rowVersion)
          throw conflict("이미 처리되었거나 변경된 신청입니다.");
        if (cmd.decision === "APPROVED" && cmd.approvedAmount > row.amount)
          throw validation("승인 금액은 신청 금액 이하여야 합니다.");
        const payrollMonth =
          cmd.decision === "APPROVED" ? cmd.payrollMonth : null;
        if (cmd.decision === "APPROVED" && row.payrollKind) {
          if (
            !payrollMonth ||
            payrollMonth < businessDate(row.submittedAt).slice(0, 7)
          )
            throw validation("신청 월 또는 이후의 급여 반영 월을 선택하세요.");
          if (person?.orgId !== row.orgId)
            throw conflict(
              "신청 이후 소속이 변경되었습니다. 반려 후 현재 소속에서 다시 신청해야 합니다.",
            );
          const [run] = await tx
            .select({ finalizedAt: payrollRuns.finalizedAt })
            .from(payrollRuns)
            .where(
              and(
                eq(payrollRuns.employeeId, row.employeeId),
                eq(payrollRuns.month, payrollMonth),
              ),
            );
          if (run?.finalizedAt)
            throw conflict(
              "이미 확정된 급여입니다. 이후 반영 월을 선택하세요.",
            );
        } else if (payrollMonth) {
          throw validation(
            "급여 반영 대상 신청에만 반영 월을 지정할 수 있습니다.",
          );
        }
        await tx
          .update(requests)
          .set({
            status: cmd.decision,
            approvedAmount:
              cmd.decision === "APPROVED" ? cmd.approvedAmount : null,
            reason: cmd.decision === "REJECTED" ? cmd.reason : null,
            payrollMonth,
            rowVersion: row.rowVersion + 1,
            decidedAt: sql`clock_timestamp()`,
            decidedBy: actor.actorId,
          })
          .where(eq(requests.id, id));
        return [
          "status",
          cmd.decision === "APPROVED" ? "approvedAmount" : "reason",
          ...(payrollMonth ? ["payrollMonth"] : []),
        ];
      },
    );
  });
}

export async function withdrawBenefit(
  ctx: ExecutionContext,
  id: string,
  raw: unknown,
) {
  const parsed = benefitWithdrawCommand.safeParse(raw);
  if (!parsed.success) throw validation("회수할 신청 정보를 확인하세요.");
  const cmd = parsed.data;
  return db.transaction(async (tx) => {
    const actor = await identity(tx, ctx, true);
    if (!actor.employeeId) throw forbidden();
    const [request] = await tx
      .select({ status: requests.status, rowVersion: requests.rowVersion })
      .from(requests)
      .where(
        and(eq(requests.id, id), eq(requests.employeeId, actor.employeeId)),
      )
      .for("update");
    if (!request) throw notFound();
    return perform(
      tx,
      ctx,
      actor.actorId,
      cmd,
      "benefits.request.withdraw",
      id,
      id,
      async () => {
        if (
          request.status !== "PENDING" ||
          request.rowVersion !== cmd.rowVersion
        )
          throw conflict(
            "회수하려는 신청 상태가 변경되었습니다. 다시 조회하세요.",
          );
        await tx
          .update(requests)
          .set({
            status: "WITHDRAWN",
            rowVersion: request.rowVersion + 1,
            decidedAt: sql`clock_timestamp()`,
            decidedBy: actor.actorId,
          })
          .where(eq(requests.id, id));
        return ["status", "decidedAt", "decidedBy"];
      },
    );
  });
}
