import {
  and,
  desc,
  eq,
  inArray,
  isNotNull,
  isNull,
  lte,
  sql,
} from "drizzle-orm";
import {
  payrollTaxProfileCommand,
  payrollTaxProfileQuery,
  type PayrollTaxProfile,
  type PayrollTaxProfileOverview,
  type PayrollTaxProfileSummary,
} from "../../contracts/payroll-tax-profiles";
import { businessDate } from "../../core/time-zone";
import { policyForRole, type ExecutionContext } from "../../core/authz";
import {
  approvalActor,
  approvalWrite,
  command,
  type ApprovalTx,
} from "../approvals/service";
import { db } from "../db";
import { auditEvents, employees } from "../db/schema";
import {
  payrollForbidden as forbidden,
  requireManager,
  type PayrollActor,
} from "../payroll/access";
import { payrollRuns } from "../payroll/tables";
import { payrollTaxProfiles } from "./tables";
import { conflict, invalid, notFound } from "../errors";

type Row = typeof payrollTaxProfiles.$inferSelect;
const historySize = 50;
const missing = () => notFound("과세 프로필을 찾을 수 없습니다.");
export const taxProfileScopeIssue =
  "다른 조직에서 등록한 과세 프로필입니다. 현재 조직에서 과세 프로필을 다시 등록하세요.";

function scopedOrg(actor: PayrollActor) {
  if (actor.dataScope === "ORG" && !actor.orgId) throw forbidden();
  return actor.dataScope === "ORG" ? actor.orgId : null;
}

export function taxProfileSummary(row: Row): PayrollTaxProfileSummary {
  const { effectiveFrom, familyCount, eligibleChildren, rate, mealExempt } =
    row;
  return { effectiveFrom, familyCount, eligibleChildren, rate, mealExempt };
}

// 지급일에 효력이 있는 활성 과세 프로필. 조직 범위 판단은 호출자가 한다.
export async function taxProfileAt(
  tx: ApprovalTx,
  employeeId: string,
  date: string,
) {
  const [row] = await tx
    .select()
    .from(payrollTaxProfiles)
    .where(
      and(
        eq(payrollTaxProfiles.employeeId, employeeId),
        eq(payrollTaxProfiles.status, "ACTIVE"),
        lte(payrollTaxProfiles.effectiveFrom, date),
      ),
    )
    .orderBy(desc(payrollTaxProfiles.effectiveFrom))
    .limit(1);
  return row;
}

async function usedByFinalizedPayroll(tx: ApprovalTx, ids: string[]) {
  if (!ids.length) return new Set<string>();
  const profileId = sql<string>`${payrollRuns.snapshot}->'withholdingEvidence'->>'taxProfileId'`;
  const rows = await tx
    .select({ id: profileId })
    .from(payrollRuns)
    .where(and(isNotNull(payrollRuns.finalizedAt), inArray(profileId, ids)));
  return new Set(rows.map(({ id }) => id));
}

function profileView(
  row: Row,
  canWrite: boolean,
  used: Set<string>,
): PayrollTaxProfile {
  return {
    ...taxProfileSummary(row),
    id: row.id,
    reason: row.reason,
    rowVersion: row.rowVersion,
    status: row.status,
    canCancel: canWrite && row.status === "ACTIVE" && !used.has(row.id),
    createdAt: row.createdAt.toISOString(),
    cancelledAt: row.cancelledAt?.toISOString() ?? null,
    cancellationReason: row.cancellationReason,
  };
}

async function scopedEmployee(
  tx: ApprovalTx,
  employeeId: string,
  orgId: string | null,
  write: boolean,
) {
  const query = tx
    .select({
      id: employees.id,
      orgId: employees.orgId,
      hireDate: employees.hireDate,
      retiredOn: employees.retiredOn,
    })
    .from(employees)
    .where(
      and(
        eq(employees.id, employeeId),
        isNull(employees.deletedAt),
        orgId ? eq(employees.orgId, orgId) : undefined,
      ),
    );
  const [employee] = await (write ? query.for("update") : query);
  if (!employee) throw notFound("사원을 찾을 수 없습니다.");
  return employee;
}

export async function readPayrollTaxProfiles(
  ctx: ExecutionContext,
  params: URLSearchParams,
): Promise<PayrollTaxProfileOverview> {
  const parsed = payrollTaxProfileQuery.safeParse(Object.fromEntries(params));
  if (!parsed.success) throw invalid("사원과 기준일을 확인하세요.");
  return db.transaction(
    async (tx) => {
      const actor = await approvalActor(tx, ctx);
      requireManager(ctx, actor);
      const orgId = scopedOrg(actor);
      const canWrite =
        !!ctx.fieldGrants.salary?.write &&
        !!policyForRole(actor.roleCode).fieldGrants.salary?.write;
      const employee = await scopedEmployee(
        tx,
        parsed.data.employeeId,
        orgId,
        false,
      );
      const today = businessDate(new Date());
      const asOf = parsed.data.asOf ?? today;
      const scope = and(
        eq(payrollTaxProfiles.employeeId, employee.id),
        orgId ? eq(payrollTaxProfiles.orgId, orgId) : undefined,
      );
      const [active] = await tx
        .select()
        .from(payrollTaxProfiles)
        .where(
          and(
            scope,
            eq(payrollTaxProfiles.status, "ACTIVE"),
            lte(payrollTaxProfiles.effectiveFrom, asOf),
          ),
        )
        .orderBy(desc(payrollTaxProfiles.effectiveFrom))
        .limit(1);
      const history = await tx
        .select()
        .from(payrollTaxProfiles)
        .where(scope)
        .orderBy(
          desc(payrollTaxProfiles.effectiveFrom),
          desc(payrollTaxProfiles.createdAt),
        )
        .limit(historySize);
      const used = await usedByFinalizedPayroll(
        tx,
        (active ? [...history, active] : history).map(({ id }) => id),
      );
      await tx.insert(auditEvents).values({
        actorId: actor.id,
        action: "payroll.taxProfile.read",
        correlationId: ctx.correlationId,
        outcome: "SUCCESS",
        subjectIds: [employee.id],
        source: "web",
      });
      return {
        today,
        asOf,
        employeeId: employee.id,
        active: active ? profileView(active, canWrite, used) : null,
        history: history.map((row) => profileView(row, canWrite, used)),
        canWrite,
      };
    },
    { isolationLevel: "repeatable read" },
  );
}

export async function writePayrollTaxProfile(
  ctx: ExecutionContext,
  input: unknown,
) {
  const parsed = payrollTaxProfileCommand.safeParse(input);
  if (!parsed.success)
    throw invalid(
      "효력일, 본인을 포함한 공제대상가족 수, 그보다 적은 적격 자녀 수, 원천징수 비율과 사유를 확인하세요.",
    );
  const data = parsed.data;
  const action = "payroll.taxProfile." + data.action;
  return approvalWrite(ctx, action, async (tx, actor) => {
    requireManager(ctx, actor, true);
    const orgId = scopedOrg(actor);
    const [record] =
      data.action === "cancel"
        ? await tx
            .select()
            .from(payrollTaxProfiles)
            .where(
              and(
                eq(payrollTaxProfiles.id, data.profileId),
                orgId ? eq(payrollTaxProfiles.orgId, orgId) : undefined,
              ),
            )
        : [];
    if (data.action === "cancel" && !record) throw missing();
    const employee = await scopedEmployee(
      tx,
      data.action === "schedule" ? data.employeeId : record.employeeId,
      orgId,
      true,
    );
    return command(
      tx,
      ctx,
      actor,
      action,
      data.requestId,
      data,
      async () => {
        if (data.action === "schedule") {
          if (
            data.effectiveFrom < employee.hireDate ||
            (employee.retiredOn && data.effectiveFrom > employee.retiredOn)
          )
            throw invalid("입사일과 마지막 재직일 사이의 효력일을 입력하세요.");
          const [created] = await tx
            .insert(payrollTaxProfiles)
            .values({
              employeeId: employee.id,
              orgId: employee.orgId,
              effectiveFrom: data.effectiveFrom,
              familyCount: data.familyCount,
              eligibleChildren: data.eligibleChildren,
              rate: data.rate,
              mealExempt: data.mealExempt,
              reason: data.reason,
              createdBy: actor.id,
            })
            .onConflictDoNothing()
            .returning({
              id: payrollTaxProfiles.id,
              rowVersion: payrollTaxProfiles.rowVersion,
            });
          if (!created)
            throw conflict(
              "같은 효력일에 활성 과세 프로필이 있습니다. 기존 프로필을 취소하고 다시 등록하세요.",
              "PAYROLL_TAX_PROFILE_CONFLICT",
            );
          return created;
        }
        const [locked] = await tx
          .select()
          .from(payrollTaxProfiles)
          .where(eq(payrollTaxProfiles.id, record.id))
          .for("update");
        if (locked.rowVersion !== data.rowVersion)
          throw conflict(
            "과세 프로필이 변경되었습니다. 다시 조회하세요.",
            "PAYROLL_TAX_PROFILE_CONFLICT",
          );
        if (locked.status !== "ACTIVE")
          throw conflict(
            "이미 취소한 과세 프로필입니다.",
            "PAYROLL_TAX_PROFILE_CONFLICT",
          );
        if ((await usedByFinalizedPayroll(tx, [locked.id])).size)
          throw conflict(
            "확정 급여에 사용한 과세 프로필은 취소할 수 없습니다. 새 효력일로 등록하세요.",
            "PAYROLL_TAX_PROFILE_CONFLICT",
          );
        const [cancelled] = await tx
          .update(payrollTaxProfiles)
          .set({
            status: "CANCELLED",
            rowVersion: locked.rowVersion + 1,
            cancelledAt: new Date(),
            cancelledBy: actor.id,
            cancellationReason: data.reason,
          })
          .where(eq(payrollTaxProfiles.id, locked.id))
          .returning({
            id: payrollTaxProfiles.id,
            rowVersion: payrollTaxProfiles.rowVersion,
          });
        return cancelled;
      },
      data.action === "schedule"
        ? [
            "effectiveFrom",
            "familyCount",
            "eligibleChildren",
            "rate",
            "mealExempt",
          ]
        : ["status", "cancellationReason"],
    );
  });
}
