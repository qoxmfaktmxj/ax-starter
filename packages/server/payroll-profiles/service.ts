import { likeContains } from "../../core/search";
import { createHash } from "node:crypto";
import {
  and,
  asc,
  desc,
  eq,
  gt,
  gte,
  ilike,
  isNotNull,
  isNull,
  lte,
  or,
} from "drizzle-orm";
import { z } from "zod";
import {
  payrollProfileCommand,
  payrollProfileQuery,
  type PayrollProfile,
  type PayrollProfileCommand,
  type PayrollProfileOverview,
} from "../../contracts/payroll-profiles";
import { businessDate } from "../../core/time-zone";
import { can, policyForRole, type ExecutionContext } from "../../core/authz";
import { shiftDay } from "../../core/day-work";
import { serverTime, type Tx } from "../attendance/service";
import { ApiError } from "../auth/context";
import { db } from "../db";
import {
  appUsers,
  auditEvents,
  commandResults,
  employees,
  organizations,
} from "../db/schema";
import { writeAudit } from "../employees/service";
import { payrollRuns } from "../payroll/tables";
import { payrollProfiles } from "./tables";
import { conflict, forbidden, invalid, notFound } from "../errors";

const operation = "payroll.profile";
const pageSize = 25;
const denied = () =>
  forbidden("기본급 이력을 열람하거나 변경할 권한이 없습니다.");
const missing = () => notFound("기본급 이력을 찾을 수 없습니다.");

async function authorize(tx: Tx, ctx: ExecutionContext, write: boolean) {
  if (ctx.principal.kind !== "user" || !can(ctx, "payroll.manage"))
    throw denied();
  const query = tx
    .select()
    .from(appUsers)
    .where(eq(appUsers.id, ctx.principal.actorId));
  const [actor] = await (write ? query.for("no key update") : query);
  if (
    !actor?.active ||
    actor.authzVersion !== ctx.principal.authzVersion ||
    actor.dataScope !== ctx.dataScope ||
    (actor.dataScope !== "ALL" && (actor.dataScope !== "ORG" || !actor.orgId))
  )
    throw denied();
  const current = policyForRole(actor.roleCode);
  if (
    !current.permissions.has("payroll.manage") ||
    !ctx.fieldGrants.salary?.read ||
    !current.fieldGrants.salary?.read
  )
    throw denied();
  const canWrite =
    !!ctx.fieldGrants.salary.write && !!current.fieldGrants.salary.write;
  if (write && !canWrite) throw denied();
  return {
    actor,
    canWrite,
    orgId: actor.dataScope === "ORG" ? actor.orgId : null,
  };
}

const employeeDisplay = {
  id: employees.id,
  name: employees.name,
  employeeNo: employees.employeeNo,
  orgName: organizations.name,
};
const profileScope = (employeeId: string, orgId: string | null) =>
  and(
    eq(payrollProfiles.employeeId, employeeId),
    orgId ? eq(payrollProfiles.orgId, orgId) : undefined,
  );
function profileDTO(
  row: typeof payrollProfiles.$inferSelect,
  today: string,
  canWrite: boolean,
): PayrollProfile {
  const {
    id,
    effectiveFrom,
    monthlySalary,
    evidenceRef,
    reason,
    rowVersion,
    status,
    source,
    createdAt,
    cancelledAt,
    cancellationReason,
  } = row;
  return {
    id,
    effectiveFrom,
    monthlySalary,
    evidenceRef,
    reason,
    rowVersion,
    status,
    source,
    cancellationReason,
    canCancel:
      canWrite &&
      status === "ACTIVE" &&
      source === "HR" &&
      effectiveFrom > today,
    createdAt: createdAt.toISOString(),
    cancelledAt: cancelledAt?.toISOString() ?? null,
  };
}

export async function getPayrollProfiles(
  ctx: ExecutionContext,
  query: z.infer<typeof payrollProfileQuery>,
): Promise<PayrollProfileOverview> {
  return db.transaction(
    async (tx) => {
      const { actor, orgId, canWrite } = await authorize(tx, ctx, false);
      const today = businessDate(await serverTime(tx));
      const asOf = query.asOf ?? today;
      const scope = and(
        isNull(employees.deletedAt),
        orgId ? eq(employees.orgId, orgId) : undefined,
      );
      const search = query.employee ? likeContains(query.employee) : "";
      const employeeList = search
        ? await tx
            .select(employeeDisplay)
            .from(employees)
            .innerJoin(organizations, eq(organizations.id, employees.orgId))
            .where(
              and(
                scope,
                or(
                  ilike(employees.employeeNo, search),
                  ilike(employees.name, search),
                ),
              ),
            )
            .orderBy(asc(employees.employeeNo))
            .limit(50)
        : [];
      const [selected] = query.employeeId
        ? await tx
            .select(employeeDisplay)
            .from(employees)
            .innerJoin(organizations, eq(organizations.id, employees.orgId))
            .where(and(scope, eq(employees.id, query.employeeId)))
        : [];
      if (query.employeeId && !selected)
        throw notFound("사원을 찾을 수 없습니다.");
      if (!selected)
        return {
          today,
          asOf,
          employees: employeeList,
          selected: null,
          activeProfile: null,
          history: [],
          canWrite,
          hasNextPage: false,
        };
      const [active] = await tx
        .select()
        .from(payrollProfiles)
        .where(
          and(
            profileScope(selected.id, orgId),
            eq(payrollProfiles.status, "ACTIVE"),
            lte(payrollProfiles.effectiveFrom, asOf),
          ),
        )
        .orderBy(desc(payrollProfiles.effectiveFrom))
        .limit(1);
      const history = await tx
        .select()
        .from(payrollProfiles)
        .where(profileScope(selected.id, orgId))
        .orderBy(
          desc(payrollProfiles.effectiveFrom),
          desc(payrollProfiles.createdAt),
          desc(payrollProfiles.id),
        )
        .limit(pageSize + 1)
        .offset((query.page - 1) * pageSize);
      await tx.insert(auditEvents).values({
        actorId: actor.id,
        action: "payroll.profile.read",
        outcome: "SUCCESS",
        source: "web",
        correlationId: ctx.correlationId,
        subjectIds: [selected.id],
      });
      return {
        today,
        asOf,
        employees: employeeList,
        selected,
        canWrite,
        activeProfile: active ? profileDTO(active, today, canWrite) : null,
        history: history
          .slice(0, pageSize)
          .map((entry) => profileDTO(entry, today, canWrite)),
        hasNextPage: history.length > pageSize,
      };
    },
    { isolationLevel: "repeatable read" },
  );
}

async function protectFinalizedRuns(
  tx: Tx,
  employeeId: string,
  effectiveFrom: string,
) {
  const [next] = await tx
    .select({ effectiveFrom: payrollProfiles.effectiveFrom })
    .from(payrollProfiles)
    .where(
      and(
        profileScope(employeeId, null),
        eq(payrollProfiles.status, "ACTIVE"),
        gt(payrollProfiles.effectiveFrom, effectiveFrom),
      ),
    )
    .orderBy(asc(payrollProfiles.effectiveFrom))
    .limit(1);
  const [finalized] = await tx
    .select({ id: payrollRuns.id })
    .from(payrollRuns)
    .where(
      and(
        eq(payrollRuns.employeeId, employeeId),
        isNotNull(payrollRuns.finalizedAt),
        gte(payrollRuns.month, effectiveFrom.slice(0, 7)),
        next
          ? lte(payrollRuns.month, shiftDay(next.effectiveFrom, -1).slice(0, 7))
          : undefined,
      ),
    )
    .limit(1);
  if (finalized)
    throw conflict(
      "확정 급여에 영향이 있습니다. 별도 차액 또는 정정으로 처리하세요.",
      "PAYROLL_PROFILE_CONFLICT",
    );
}

export async function changePayrollProfile(
  ctx: ExecutionContext,
  input: PayrollProfileCommand,
): Promise<{ id: string; rowVersion: number }> {
  const command = payrollProfileCommand.parse(input);
  const action = operation + "." + command.action;
  const hash = createHash("sha256")
    .update(JSON.stringify(command))
    .digest("hex");
  try {
    return await db.transaction(async (tx) => {
      const { actor, orgId } = await authorize(tx, ctx, true);
      const [record] =
        command.action === "cancel"
          ? await tx
              .select()
              .from(payrollProfiles)
              .where(
                and(
                  eq(payrollProfiles.id, command.profileId),
                  orgId ? eq(payrollProfiles.orgId, orgId) : undefined,
                ),
              )
          : [];
      if (command.action === "cancel" && !record) throw missing();
      const employeeId =
        command.action === "schedule" ? command.employeeId : record.employeeId;
      const [employee] = await tx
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
        )
        .for("update");
      if (!employee) throw notFound("사원을 찾을 수 없습니다.");
      const [prior] = await tx
        .select()
        .from(commandResults)
        .where(
          and(
            eq(commandResults.actorId, actor.id),
            eq(commandResults.operation, operation),
            eq(commandResults.idempotencyKey, command.requestId),
          ),
        );
      if (prior) {
        if (prior.authzVersion !== actor.authzVersion) throw denied();
        if (prior.payloadHash !== hash)
          throw conflict(
            "요청 ID가 다른 내용에 사용되었습니다.",
            "PAYROLL_PROFILE_CONFLICT",
          );
        return prior.result as { id: string; rowVersion: number };
      }

      let result: { id: string; rowVersion: number };
      let changedFields: string[];
      if (command.action === "schedule") {
        const { effectiveFrom, monthlySalary, evidenceRef, reason } = command;
        if (
          effectiveFrom < employee.hireDate ||
          (employee.retiredOn && effectiveFrom > employee.retiredOn)
        )
          throw invalid("입사일과 마지막 재직일 사이의 효력일을 입력하세요.");
        await protectFinalizedRuns(tx, employee.id, effectiveFrom);
        const [inserted] = await tx
          .insert(payrollProfiles)
          .values({
            employeeId,
            orgId: employee.orgId,
            effectiveFrom,
            monthlySalary,
            evidenceRef,
            reason,
            source: "HR",
            createdBy: actor.id,
          })
          .onConflictDoNothing()
          .returning({
            id: payrollProfiles.id,
            rowVersion: payrollProfiles.rowVersion,
          });
        if (!inserted)
          throw conflict(
            "이 사원의 같은 효력일에 이미 활성 기본급이 있습니다.",
            "PAYROLL_PROFILE_CONFLICT",
          );
        result = inserted;
        changedFields = [
          "effectiveFrom",
          "monthlySalary",
          "evidenceRef",
          "reason",
        ];
      } else {
        const [locked] = await tx
          .select()
          .from(payrollProfiles)
          .where(
            and(
              eq(payrollProfiles.id, command.profileId),
              profileScope(employee.id, orgId),
            ),
          )
          .for("update");
        if (!locked) throw missing();
        if (locked.rowVersion !== command.rowVersion)
          throw conflict(
            "기본급 이력이 변경되었습니다. 다시 조회하세요.",
            "PAYROLL_PROFILE_CONFLICT",
          );
        const now = await serverTime(tx);
        if (
          locked.status !== "ACTIVE" ||
          locked.source !== "HR" ||
          locked.effectiveFrom <= businessDate(now)
        )
          throw conflict(
            "효력일 전의 활성 예약만 취소할 수 있습니다.",
            "PAYROLL_PROFILE_CONFLICT",
          );
        await protectFinalizedRuns(tx, employee.id, locked.effectiveFrom);
        await tx
          .update(payrollProfiles)
          .set({
            status: "CANCELLED",
            rowVersion: locked.rowVersion + 1,
            cancelledAt: now,
            cancelledBy: actor.id,
            cancellationReason: command.reason,
          })
          .where(eq(payrollProfiles.id, locked.id));
        result = { id: locked.id, rowVersion: locked.rowVersion + 1 };
        changedFields = ["status", "cancellationReason"];
      }
      await tx.insert(commandResults).values({
        actorId: actor.id,
        operation,
        idempotencyKey: command.requestId,
        payloadHash: hash,
        authzVersion: actor.authzVersion,
        httpStatus: 200,
        result,
      });
      await tx.insert(auditEvents).values({
        actorId: actor.id,
        action,
        outcome: "SUCCESS",
        source: "web",
        correlationId: ctx.correlationId,
        subjectIds: [employee.id, result.id],
        changedFields,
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
