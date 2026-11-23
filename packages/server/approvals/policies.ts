import { and, asc, eq, isNull, inArray } from "drizzle-orm";
import { z } from "zod";
import { db } from "../db";
import {
  employees,
  organizations,
  appUsers,
  policyHeads,
  policySteps,
  policyVersions,
} from "../db/schema";
import type { ExecutionContext } from "../../core/authz";
import { policyForRole } from "../../core/authz";
import {
  policyKind,
  policyStep,
  policyEdit,
  type PolicyKind,
  type PolicyStep,
  type PolicyDirectory,
} from "../../contracts/approval-policies";
import {
  approvalActor,
  approvalWrite,
  command,
  requireGrant,
  conflict,
  type ApprovalTx,
} from "./service";
import { ApiError } from "../auth/context";
type Account = typeof appUsers.$inferSelect;
const invalid = (s: string) => new ApiError(422, "VALIDATION", s);
async function loadSteps(
  tx: ApprovalTx,
  versionId: string,
): Promise<PolicyStep[]> {
  const rows = await tx
    .select({
      source: policySteps.source,
      label: policySteps.label,
      employeeId: policySteps.employeeId,
    })
    .from(policySteps)
    .where(eq(policySteps.versionId, versionId))
    .orderBy(asc(policySteps.ordinal));
  return rows.map((r) => policyStep.parse(r));
}
async function resolveSteps(
  tx: ApprovalTx,
  actor: Account,
  steps: PolicyStep[],
) {
  if (!actor.active || !actor.orgId || !actor.employeeId)
    throw invalid("신청자의 사원과 조직 연결을 확인하세요.");
  const [org] = await tx
    .select()
    .from(organizations)
    .where(eq(organizations.id, actor.orgId))
    .for("share");
  const [applicant] = await tx
    .select()
    .from(employees)
    .where(
      and(
        eq(employees.id, actor.employeeId),
        eq(employees.orgId, actor.orgId),
        eq(employees.status, "ACTIVE"),
        isNull(employees.deletedAt),
      ),
    )
    .for("share");
  if (!applicant) throw invalid("신청자의 재직 상태와 소속을 확인하세요.");
  async function assignee(
    employeeId: string,
    label: string,
    requiredOrgId: string | null,
  ) {
    const [employee] = await tx
      .select()
      .from(employees)
      .where(
        and(
          eq(employees.id, employeeId),
          eq(employees.status, "ACTIVE"),
          isNull(employees.deletedAt),
        ),
      )
      .for("share");
    if (!employee || (requiredOrgId && employee.orgId !== requiredOrgId))
      throw invalid(label + "의 재직 상태와 소속을 확인하세요.");
    const accounts = await tx
      .select()
      .from(appUsers)
      .where(
        and(
          eq(appUsers.issuer, actor.issuer),
          eq(appUsers.employeeId, employeeId),
          eq(appUsers.active, 1),
        ),
      )
      .orderBy(appUsers.id)
      .for("share");
    const account = accounts[0];
    if (
      accounts.length !== 1 ||
      account.orgId !== employee.orgId ||
      !policyForRole(account.roleCode).permissions.has("approval.decide")
    )
      throw invalid(label + "의 결재 가능 계정을 확인하세요.");
    return {
      label,
      employeeId,
      accountId: account.id,
      name: employee.name,
      requiredOrgId,
    };
  }

  if (!org || !steps.length) throw invalid("결재선 설정이 필요합니다.");
  const line = [];
  const used = new Set([applicant.id]);
  for (const step of steps) {
    const manager = step.source === "ORG_MANAGER_OF_APPLICANT";
    const employeeId = manager ? org.managerEmployeeId : step.employeeId;
    if (!employeeId)
      throw invalid(step.label + " 담당자가 지정되지 않았습니다.");
    if (used.has(employeeId))
      throw invalid("신청자와 단계별 결재자는 서로 다른 사원이어야 합니다.");
    used.add(employeeId);
    line.push(await assignee(employeeId, step.label, manager ? org.id : null));
  }
  return {
    line,
    identity: {
      ownerId: actor.id,
      employeeId: applicant.id,
      orgId: org.id,
      applicant: applicant.name,
      organization: org.name,
    },
  };
}
export async function resolvePolicy(
  tx: ApprovalTx,
  actor: Account,
  kind: PolicyKind,
) {
  const [head] = await tx
    .select()
    .from(policyHeads)
    .where(eq(policyHeads.kind, kind))
    .for("share");
  if (!head?.versionId)
    throw invalid("적용된 결재선이 없습니다. 관리자에게 문의하세요.");
  return {
    ...(await resolveSteps(tx, actor, await loadSteps(tx, head.versionId))),
    policyVersionId: head.versionId,
  };
}
export async function getPolicies(
  ctx: ExecutionContext,
): Promise<PolicyDirectory> {
  return db.transaction(
    async (tx) => {
      const actor = await approvalActor(tx, ctx);
      requireGrant(ctx, actor, "approval.policy.manage");
      const policies = [];
      for (const kind of policyKind.options) {
        const [h] = await tx
          .select()
          .from(policyHeads)
          .where(eq(policyHeads.kind, kind));
        policies.push({
          kind,
          revision: h?.revision ?? 0,
          steps: h?.versionId ? await loadSteps(tx, h.versionId) : [],
        });
      }
      return {
        policies,
        employees: await tx
          .select({
            id: employees.id,
            name: employees.name,
            employeeNo: employees.employeeNo,
          })
          .from(employees)
          .where(
            and(eq(employees.status, "ACTIVE"), isNull(employees.deletedAt)),
          )
          .orderBy(employees.employeeNo),
        applicants: await tx
          .select({
            id: appUsers.id,
            subject: appUsers.subject,
            issuer: appUsers.issuer,
          })
          .from(appUsers)
          .where(eq(appUsers.active, 1))
          .orderBy(appUsers.subject, appUsers.issuer),
      };
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}
export async function previewPolicy(ctx: ExecutionContext, body: unknown) {
  const data = policyEdit.extend({ applicantId: z.uuid() }).parse(body);
  return db.transaction(async (tx) => {
    requireGrant(ctx, await approvalActor(tx, ctx), "approval.policy.manage");
    const [applicant] = await tx
      .select()
      .from(appUsers)
      .where(eq(appUsers.id, data.applicantId));
    if (!applicant) throw invalid("신청 계정을 확인하세요.");
    const { line } = await resolveSteps(tx, applicant, data.steps);
    return line.map(({ label, name }) => ({ label, name }));
  });
}
export async function publishPolicy(ctx: ExecutionContext, body: unknown) {
  const data = policyEdit.extend({ requestId: z.uuid() }).parse(body);
  return approvalWrite(ctx, "policy.publish", async (tx, actor) => {
    requireGrant(ctx, actor, "approval.policy.manage");
    return command(
      tx,
      ctx,
      actor,
      "policy.publish",
      data.requestId,
      data,
      async () => {
        await tx
          .insert(policyHeads)
          .values({ kind: data.kind })
          .onConflictDoNothing();
        const [h] = await tx
          .select()
          .from(policyHeads)
          .where(eq(policyHeads.kind, data.kind))
          .for("update");
        if (h.revision !== data.revision) throw conflict();
        const named = data.steps.flatMap((s) =>
          s.employeeId ? [s.employeeId] : [],
        );
        if (
          new Set(named).size !== named.length ||
          data.steps.filter((s) => s.source === "ORG_MANAGER_OF_APPLICANT")
            .length > 1
        )
          throw invalid("중복된 결재자 기준을 확인하세요.");
        if (named.length) {
          const active = await tx
            .select({ id: employees.id })
            .from(employees)
            .where(
              and(
                inArray(employees.id, named),
                eq(employees.status, "ACTIVE"),
                isNull(employees.deletedAt),
              ),
            )
            .for("share");
          if (active.length !== named.length)
            throw invalid("재직 중인 지정 사원을 선택하세요.");
        }
        const revision = h.revision + 1;
        const [version] = await tx
          .insert(policyVersions)
          .values({ kind: data.kind, version: revision, publishedBy: actor.id })
          .returning();
        await tx.insert(policySteps).values(
          data.steps.map((step, i) => ({
            ...step,
            versionId: version.id,
            ordinal: i + 1,
          })),
        );
        await tx
          .update(policyHeads)
          .set({ revision, versionId: version.id })
          .where(eq(policyHeads.kind, data.kind));
        return { id: version.id, revision };
      },
      ["policyVersion", "steps"],
    );
  });
}
