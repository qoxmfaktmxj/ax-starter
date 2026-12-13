import { createHash } from "node:crypto";
import {
  and,
  asc,
  desc,
  eq,
  inArray,
  isNull,
  sql,
  type SQL,
} from "drizzle-orm";
import { documentNumber } from "../../core/document-number";
import { db } from "../db";
import {
  appUsers,
  employees,
  approvalRequests as requests,
  approvalSteps as steps,
  policyVersions,
  commandResults,
  auditEvents,
} from "../db/schema";
import { ApiError } from "../auth/context";
import {
  can,
  policyForRole,
  type ExecutionContext,
  type Permission,
} from "../../core/authz";
import {
  decisionCommand,
  withdrawCommand,
  type ApprovalResult,
  type ApprovalBox,
  type ApprovalDetail,
  type ApprovalSummary,
  type ApprovalPage,
} from "../../contracts/approvals";
import { writeAudit } from "../employees/service";

export type ApprovalTx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Account = typeof appUsers.$inferSelect;
type Header = typeof requests.$inferSelect;
type Step = typeof steps.$inferSelect;
type Assignee = Pick<
  Step,
  "accountId" | "employeeId" | "requiredOrgId" | "name" | "label"
>;
export const notFound = () =>
  new ApiError(404, "NOT_FOUND", "신청서를 찾을 수 없습니다.");
export const conflict = () =>
  new ApiError(
    409,
    "VERSION_CONFLICT",
    "처리 상태가 바뀌었습니다. 다시 조회하세요.",
  );
export function digest(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export async function approvalActor(
  tx: ApprovalTx,
  ctx: ExecutionContext,
  writing = false,
) {
  if (ctx.principal.kind !== "user")
    throw new ApiError(403, "FORBIDDEN", "사용자 계정이 필요합니다.");
  const id = ctx.principal.actorId;
  if (writing)
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${id}, 0))`,
    );
  const query = tx.select().from(appUsers).where(eq(appUsers.id, id));
  const [actor] = await (writing ? query.for("share") : query);
  if (!actor?.active || actor.authzVersion !== ctx.principal.authzVersion)
    throw new ApiError(403, "FORBIDDEN", "현재 업무 권한을 확인하세요.");
  return actor;
}
export function has(ctx: ExecutionContext, actor: Account, p: Permission) {
  return can(ctx, p) && policyForRole(actor.roleCode).permissions.has(p);
}
export function requireGrant(
  ctx: ExecutionContext,
  actor: Account,
  p: Permission,
) {
  if (!has(ctx, actor, p))
    throw new ApiError(403, "FORBIDDEN", "이 작업을 수행할 권한이 없습니다.");
}
export async function approvalWrite<T>(
  ctx: ExecutionContext,
  operation: string,
  body: (tx: ApprovalTx, actor: Account) => Promise<T>,
) {
  try {
    return await db.transaction(async (tx) =>
      body(tx, await approvalActor(tx, ctx, true)),
    );
  } catch (error) {
    if (ctx.principal.kind === "user")
      await writeAudit(
        ctx,
        operation,
        error instanceof ApiError && [403, 404].includes(error.status)
          ? "DENIED"
          : "FAILED",
        [],
      );
    throw error;
  }
}
export async function command<T extends { id: string }>(
  tx: ApprovalTx,
  ctx: ExecutionContext,
  actor: Account,
  operation: string,
  key: string,
  payload: unknown,
  apply: () => Promise<T>,
  changedFields: string[] = ["status", "steps"],
) {
  const hash = digest(payload);
  const [previous] = await tx
    .select()
    .from(commandResults)
    .where(
      and(
        eq(commandResults.actorId, actor.id),
        eq(commandResults.operation, operation),
        eq(commandResults.idempotencyKey, key),
      ),
    );
  if (previous) {
    if (previous.authzVersion !== actor.authzVersion)
      throw new ApiError(403, "FORBIDDEN", "권한이 변경되었습니다.");
    if (previous.payloadHash !== hash)
      throw new ApiError(
        409,
        "IDEMPOTENCY_KEY_REUSED",
        "같은 요청 ID의 내용이 다릅니다.",
      );
    return previous.result as T;
  }
  const result = await apply();
  await tx.insert(commandResults).values({
    actorId: actor.id,
    operation,
    idempotencyKey: key,
    payloadHash: hash,
    authzVersion: actor.authzVersion,
    httpStatus: 200,
    result,
  });
  await tx.insert(auditEvents).values({
    actorId: actor.id,
    correlationId: ctx.correlationId,
    action: operation,
    outcome: "SUCCESS",
    subjectIds: [result.id],
    changedFields,
    source: "web",
  });
  return result;
}
function result(h: Header): ApprovalResult {
  return {
    id: h.id,
    receipt: documentNumber("approvalReceipt", h.receipt),
    status: h.status,
    rowVersion: h.rowVersion,
  };
}
export async function createApproval(
  tx: ApprovalTx,
  header: Pick<
    Header,
    | "kind"
    | "title"
    | "ownerId"
    | "employeeId"
    | "orgId"
    | "organization"
    | "applicant"
  >,
  line: Assignee[],
  policyVersionId?: string,
) {
  if (!line.length)
    throw new ApiError(422, "VALIDATION", "결재자가 필요합니다.");
  const [h] = await tx
    .insert(requests)
    .values({ ...header, policyVersionId })
    .returning();
  await tx.insert(steps).values(
    line.map((step, i) => ({
      ...step,
      requestId: h.id,
      ordinal: i + 1,
      status: i === 0 ? ("PENDING" as const) : ("WAITING" as const),
    })),
  );
  return result(h);
}
// 신청 유형별 소유자 조회 권한. 결재 결정은 업무의 상세 테이블과 독립적이다.
const ownerGrants: Record<string, Permission> = {
  education: "education.draft",
  purchase: "purchase.request",
};
function ownedKinds(ctx: ExecutionContext, actor: Account) {
  return Object.keys(ownerGrants).filter((k) =>
    has(ctx, actor, ownerGrants[k]),
  );
}
async function eligibleEmployee(
  tx: ApprovalTx,
  actor: Account,
  writing = false,
) {
  if (!actor.employeeId || !actor.orgId) return null;
  const query = tx
    .select({ id: employees.id, orgId: employees.orgId })
    .from(employees)
    .where(
      and(
        eq(employees.id, actor.employeeId),
        eq(employees.orgId, actor.orgId),
        eq(employees.status, "ACTIVE"),
        isNull(employees.deletedAt),
      ),
    );
  const [e] = await (writing ? query.for("share") : query);
  return e ?? null;
}
const summary = (h: Header, currentStep: string | null): ApprovalSummary => ({
  ...result(h),
  kind: h.kind,
  title: h.title,
  applicant: h.applicant,
  organization: h.organization,
  submittedAt: h.submittedAt.toISOString(),
  currentStep,
});
export async function listApprovals(
  ctx: ExecutionContext,
  box: ApprovalBox,
  page: number,
  pageSize: 3 | 20 = 20,
): Promise<ApprovalPage> {
  return db.transaction(
    async (tx) => {
      const actor = await approvalActor(tx, ctx);
      let filter: SQL | undefined;
      if (box === "mine") {
        const kinds = ownedKinds(ctx, actor);
        if (!kinds.length)
          throw new ApiError(403, "FORBIDDEN", "신청 조회 권한이 없습니다.");
        filter = and(
          eq(requests.ownerId, actor.id),
          inArray(requests.kind, kinds),
        );
      } else {
        requireGrant(ctx, actor, "approval.decide");
        const e = await eligibleEmployee(tx, actor);
        if (!e) return { rows: [], hasNext: false };
        filter = sql`exists (select 1 from ${steps} where ${steps.requestId}=${requests.id} and ${steps.accountId}=${actor.id} and ${steps.employeeId}=${e.id} and (${steps.requiredOrgId} is null or ${steps.requiredOrgId}=${e.orgId}) and ${box === "pending" ? eq(steps.status, "PENDING") : eq(steps.actedBy, actor.id)})`;
      }
      const rows = await tx
        .select({ header: requests, currentStep: steps.label })
        .from(requests)
        .leftJoin(
          steps,
          and(eq(steps.requestId, requests.id), eq(steps.status, "PENDING")),
        )
        .where(filter)
        .orderBy(desc(requests.submittedAt), desc(requests.id))
        .offset((page - 1) * pageSize)
        .limit(pageSize + 1);
      return {
        rows: rows
          .slice(0, pageSize)
          .map((r) => summary(r.header, r.currentStep)),
        hasNext: rows.length > pageSize,
      };
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}
async function access(
  tx: ApprovalTx,
  ctx: ExecutionContext,
  actor: Account,
  id: string,
  writing = false,
) {
  const query = tx.select().from(requests).where(eq(requests.id, id));
  const [h] = await (writing ? query.for("update") : query);
  if (!h) throw notFound();
  const line = await tx
    .select()
    .from(steps)
    .where(eq(steps.requestId, id))
    .orderBy(asc(steps.ordinal));
  const owner =
    h.ownerId === actor.id && ownedKinds(ctx, actor).includes(h.kind);
  const e = has(ctx, actor, "approval.decide")
    ? await eligibleEmployee(tx, actor, writing)
    : null;
  const eligibleSteps = e
    ? line.filter(
        (s) =>
          s.accountId === actor.id &&
          s.employeeId === e.id &&
          (!s.requiredOrgId || s.requiredOrgId === e.orgId),
      )
    : [];
  const assigned =
    eligibleSteps.find((s) => s.status === "PENDING") ??
    eligibleSteps.find((s) => s.actedBy === actor.id);
  if (!owner && !assigned) throw notFound();
  return { h, line, owner, assigned };
}
export async function readApproval(
  tx: ApprovalTx,
  ctx: ExecutionContext,
  id: string,
): Promise<ApprovalDetail> {
  const actor = await approvalActor(tx, ctx);
  const { h, line, owner, assigned } = await access(tx, ctx, actor, id);
  const allowedActions: ApprovalDetail["allowedActions"] = [];
  if (owner && h.status === "PENDING") allowedActions.push("withdraw");
  if (owner && (h.status === "WITHDRAWN" || h.status === "REJECTED"))
    allowedActions.push("copy");
  if (assigned?.status === "PENDING" && h.status === "PENDING")
    allowedActions.push("decide");
  return {
    policyVersion: h.policyVersionId
      ? ((
          await tx
            .select({ v: policyVersions.version })
            .from(policyVersions)
            .where(eq(policyVersions.id, h.policyVersionId))
        )[0]?.v ?? null)
      : null,
    ...summary(h, line.find((s) => s.status === "PENDING")?.label ?? null),
    closedAt: h.closedAt?.toISOString() ?? null,
    allowedActions,
    steps: line.map((s) => ({
      ordinal: s.ordinal,
      label: s.label,
      name: s.name,
      status: s.status,
      actedAt: s.actedAt?.toISOString() ?? null,
      reason: s.reason,
    })),
  };
}
export async function transitionApproval(
  ctx: ExecutionContext,
  id: string,
  action: "decision" | "withdraw",
  body: unknown,
) {
  const input =
    action === "decision"
      ? { ...decisionCommand.parse(body), action: "decision" as const }
      : { ...withdrawCommand.parse(body), action: "withdraw" as const };
  const op = "approval." + action;
  return approvalWrite(ctx, op, async (tx, actor) => {
    if (action === "decision") requireGrant(ctx, actor, "approval.decide");
    const { h, line, owner, assigned } = await access(tx, ctx, actor, id, true);
    if (
      (action === "withdraw" && !owner) ||
      (action === "decision" && !assigned)
    )
      throw notFound();
    return command(
      tx,
      ctx,
      actor,
      op,
      input.requestId,
      { id, input },
      async () => {
        if (h.status !== "PENDING" || input.rowVersion !== h.rowVersion)
          throw conflict();
        const now = new Date();
        let status: Header["status"] = "WITHDRAWN";
        if (input.action === "decision") {
          if (assigned?.status !== "PENDING") throw conflict();
          const decision = input;
          await tx
            .update(steps)
            .set({
              status: decision.decision,
              actedAt: now,
              actedBy: actor.id,
              reason: decision.decision === "REJECTED" ? decision.reason : null,
            })
            .where(
              and(eq(steps.requestId, id), eq(steps.ordinal, assigned.ordinal)),
            );
          status = decision.decision;
          const next = line.find((s) => s.ordinal === assigned.ordinal + 1);
          if (status === "APPROVED" && next) {
            await tx
              .update(steps)
              .set({ status: "PENDING" })
              .where(
                and(eq(steps.requestId, id), eq(steps.ordinal, next.ordinal)),
              );
            status = "PENDING";
          }
        }
        if (status === "REJECTED" || status === "WITHDRAWN")
          await tx
            .update(steps)
            .set({ status: "SKIPPED" })
            .where(
              and(
                eq(steps.requestId, id),
                inArray(steps.status, ["PENDING", "WAITING"]),
              ),
            );
        const [updated] = await tx
          .update(requests)
          .set({
            status,
            rowVersion: h.rowVersion + 1,
            closedAt: status === "PENDING" ? null : now,
          })
          .where(eq(requests.id, id))
          .returning();
        return result(updated);
      },
    );
  });
}
