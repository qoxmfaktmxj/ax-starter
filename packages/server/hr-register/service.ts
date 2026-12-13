import { likeContains } from "../../core/search";
import { createHash } from "node:crypto";
import { and, asc, desc, eq, ilike, isNull, or, sql } from "drizzle-orm";
import { z } from "zod";
import {
  hrRegisterQuery,
  type HrAssignment,
  type HrRegister,
  type HrRegisterCommand,
} from "../../contracts/hr-register";
import { can, policyForRole, type ExecutionContext } from "../../core/authz";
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
import { hrAppointments, hrBasis } from "./tables";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
const operation = "hr.register";
const permission = "hr.register.manage";
const historyPageSize = 20;
const seoulDate = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Seoul" });
const employeeFields = {
  id: employees.id,
  employeeNo: employees.employeeNo,
  name: employees.name,
  rowVersion: employees.rowVersion,
  hireDate: employees.hireDate,
  status: employees.status,
  orgId: employees.orgId,
  orgName: organizations.name,
  position: employees.position,
};

async function authorize(tx: Tx, ctx: ExecutionContext, lock: boolean) {
  if (
    ctx.principal.kind !== "user" ||
    ctx.dataScope !== "ALL" ||
    !can(ctx, permission)
  )
    throw new ApiError(
      403,
      "FORBIDDEN",
      "인사 기준과 발령을 관리할 권한이 없습니다",
    );

  const query = tx
    .select()
    .from(appUsers)
    .where(eq(appUsers.id, ctx.principal.actorId));
  const [actor] = await (lock ? query.for("no key update") : query);
  if (
    !actor?.active ||
    actor.authzVersion !== ctx.principal.authzVersion ||
    actor.dataScope !== "ALL" ||
    !policyForRole(actor.roleCode).permissions.has(permission)
  )
    throw new ApiError(
      403,
      "FORBIDDEN",
      "인사 기준과 발령을 관리할 권한이 없습니다",
    );

  return actor;
}

function historyQuery(tx: Tx, employeeId: string) {
  return tx
    .select({
      id: hrAppointments.id,
      effectiveDate: hrAppointments.effectiveDate,
      reason: hrAppointments.reason,
      before: hrAppointments.before,
      after: hrAppointments.after,
    })
    .from(hrAppointments)
    .where(eq(hrAppointments.employeeId, employeeId))
    .orderBy(
      desc(hrAppointments.effectiveDate),
      desc(hrAppointments.appliedAt),
      desc(hrAppointments.id),
    );
}

function assignmentOf(
  employee: { orgId: string; orgName: string; position: string },
  grade: string,
): HrAssignment {
  return {
    orgId: employee.orgId,
    orgName: employee.orgName,
    position: employee.position,
    grade,
  };
}

export async function getHrRegister(
  ctx: ExecutionContext,
  query: z.infer<typeof hrRegisterQuery>,
): Promise<HrRegister> {
  return db.transaction(
    async (tx) => {
      await authorize(tx, ctx, false);
      const basis = await tx
        .select()
        .from(hrBasis)
        .orderBy(asc(hrBasis.kind), asc(hrBasis.code));
      const orgs = await tx
        .select({
          id: organizations.id,
          code: organizations.code,
          name: organizations.name,
        })
        .from(organizations)
        .where(isNull(organizations.closedOn))
        .orderBy(asc(organizations.code));
      const search = query.employee ? likeContains(query.employee) : "";
      const results = search
        ? await tx
            .select(employeeFields)
            .from(employees)
            .innerJoin(organizations, eq(organizations.id, employees.orgId))
            .where(
              and(
                isNull(employees.deletedAt),
                or(
                  ilike(employees.employeeNo, search),
                  ilike(employees.name, search),
                ),
              ),
            )
            .orderBy(asc(employees.employeeNo))
            .limit(50)
        : [];
      let selected: HrRegister["selected"] = null;
      let history: HrRegister["history"] = [];
      if (query.employeeId) {
        const [employee] = await tx
          .select(employeeFields)
          .from(employees)
          .innerJoin(organizations, eq(organizations.id, employees.orgId))
          .where(
            and(
              eq(employees.id, query.employeeId),
              isNull(employees.deletedAt),
            ),
          );
        if (!employee)
          throw new ApiError(404, "NOT_FOUND", "사원을 찾을 수 없습니다");
        history = await historyQuery(tx, employee.id)
          .limit(historyPageSize + 1)
          .offset((query.historyPage - 1) * historyPageSize);
        const [latest] =
          query.historyPage === 1
            ? history
            : await historyQuery(tx, employee.id).limit(1);
        const { id, employeeNo, name, rowVersion } = employee;
        selected = {
          id,
          employeeNo,
          name,
          rowVersion,
          assignment: assignmentOf(employee, latest?.after.grade ?? ""),
        };
      }
      return {
        effectiveDate: seoulDate.format(new Date()),
        basis,
        organizations: orgs,
        employees: results.map(
          ({ id, employeeNo, name, rowVersion, ...row }) => ({
            id,
            employeeNo,
            name,
            rowVersion,
            assignment: assignmentOf(row, ""),
          }),
        ),
        selected,
        history: history.slice(0, historyPageSize),
        hasNextHistoryPage: history.length > historyPageSize,
      };
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}

async function applyAppointment(
  tx: Tx,
  actorId: string,
  request: Extract<HrRegisterCommand, { action: "applyAppointment" }>,
) {
  const [employee] = await tx
    .select(employeeFields)
    .from(employees)
    .innerJoin(organizations, eq(organizations.id, employees.orgId))
    .where(
      and(eq(employees.id, request.employeeId), isNull(employees.deletedAt)),
    )
    .for("update", { of: employees });
  if (!employee)
    throw new ApiError(404, "NOT_FOUND", "사원을 찾을 수 없습니다");
  if (employee.status === "RETIRED")
    throw new ApiError(
      409,
      "RETIRED_EMPLOYEE",
      "퇴직 사원에게는 발령을 적용할 수 없습니다.",
    );
  if (employee.rowVersion !== request.rowVersion)
    throw new ApiError(
      409,
      "VERSION_CONFLICT",
      "다른 사용자가 사원을 변경했습니다. 다시 조회하세요",
    );

  const [latest] = await historyQuery(tx, employee.id).limit(1);
  if (
    request.effectiveDate > seoulDate.format(new Date()) ||
    request.effectiveDate < employee.hireDate ||
    (latest && request.effectiveDate < latest.effectiveDate)
  )
    throw new ApiError(
      422,
      "VALIDATION",
      "입사일과 최근 발령일 이후부터 오늘까지의 시행일을 선택하세요",
    );

  const [org] = await tx
    .select({ id: organizations.id, name: organizations.name })
    .from(organizations)
    .where(
      and(eq(organizations.id, request.orgId), isNull(organizations.closedOn)),
    );
  if (!org)
    throw new ApiError(422, "VALIDATION", "발령 조직을 다시 선택하세요");

  if (org.id !== employee.orgId) {
    const [linkedAccount] = await tx
      .select({ id: appUsers.id })
      .from(appUsers)
      .where(eq(appUsers.employeeId, employee.id))
      .limit(1);
    const [managedOrg] = await tx
      .select({ id: organizations.id })
      .from(organizations)
      .where(eq(organizations.managerEmployeeId, employee.id))
      .limit(1);
    if (linkedAccount || managedOrg)
      throw new ApiError(
        409,
        "LINKED_EMPLOYEE",
        "이동 전 사원의 계정 연결과 조직 책임자 지정을 해제하세요",
      );
  }

  const basis = await tx
    .select()
    .from(hrBasis)
    .where(
      or(
        eq(hrBasis.id, request.reasonId),
        request.gradeId ? eq(hrBasis.id, request.gradeId) : undefined,
        request.positionId ? eq(hrBasis.id, request.positionId) : undefined,
      ),
    );
  const reason = basis.find(
    (item) => item.id === request.reasonId && item.kind === "REASON",
  );
  const grade = basis.find(
    (item) => item.id === request.gradeId && item.kind === "GRADE",
  );
  const position = basis.find(
    (item) => item.id === request.positionId && item.kind === "POSITION",
  );
  if (
    !reason ||
    (request.gradeId && !grade) ||
    (request.positionId && !position)
  )
    throw new ApiError(
      422,
      "VALIDATION",
      "발령 사유, 직급, 직책을 다시 선택하세요",
    );

  const before = assignmentOf(employee, latest?.after.grade ?? "");
  const after = {
    orgId: org.id,
    orgName: org.name,
    grade: grade?.name ?? before.grade,
    position: position?.name ?? before.position,
  };
  const changedFields = (["orgId", "grade", "position"] as const).filter(
    (field) => before[field] !== after[field],
  );
  if (!changedFields.length)
    throw new ApiError(
      422,
      "VALIDATION",
      "변경할 조직, 직급 또는 직책을 선택하세요",
    );

  await tx
    .update(employees)
    .set({
      orgId: after.orgId,
      position: after.position,
      rowVersion: employee.rowVersion + 1,
      updatedAt: new Date(),
    })
    .where(eq(employees.id, employee.id));
  const [appointment] = await tx
    .insert(hrAppointments)
    .values({
      employeeId: employee.id,
      effectiveDate: request.effectiveDate,
      reasonId: reason.id,
      reason: reason.name,
      before,
      after,
      actorId,
      appliedAt: sql`clock_timestamp()`,
    })
    .returning({ id: hrAppointments.id });
  return {
    id: appointment.id,
    subjectIds: [employee.id, appointment.id],
    changedFields,
  };
}

export async function saveHrRegister(
  ctx: ExecutionContext,
  request: HrRegisterCommand,
): Promise<{ id: string }> {
  const action =
    request.action === "createBasis"
      ? "hr.register.basis.create"
      : "hr.register.appointment.apply";
  const hash = createHash("sha256")
    .update(JSON.stringify(request))
    .digest("hex");
  try {
    return await db.transaction(async (tx) => {
      const actor = await authorize(tx, ctx, true);
      const [prior] = await tx
        .select()
        .from(commandResults)
        .where(
          and(
            eq(commandResults.actorId, actor.id),
            eq(commandResults.operation, operation),
            eq(commandResults.idempotencyKey, request.requestId),
          ),
        );
      if (prior) {
        if (prior.authzVersion !== actor.authzVersion)
          throw new ApiError(403, "FORBIDDEN", "권한이 변경되었습니다");
        if (prior.payloadHash !== hash)
          throw new ApiError(
            409,
            "IDEMPOTENCY_KEY_REUSED",
            "같은 요청 ID에 다른 내용이 있습니다",
          );
        return prior.result as { id: string };
      }

      let change: { id: string; subjectIds: string[]; changedFields: string[] };
      if (request.action === "createBasis") {
        const [entry] = await tx
          .insert(hrBasis)
          .values({
            kind: request.kind,
            code: request.code,
            name: request.name,
          })
          .onConflictDoNothing()
          .returning({ id: hrBasis.id });
        if (!entry)
          throw new ApiError(
            409,
            "DUPLICATE_CODE",
            "같은 구분에 등록된 코드입니다",
          );
        change = {
          id: entry.id,
          subjectIds: [entry.id],
          changedFields: ["kind", "code", "name"],
        };
      } else {
        change = await applyAppointment(tx, actor.id, request);
      }
      const result = { id: change.id };
      await tx.insert(commandResults).values({
        actorId: actor.id,
        operation,
        idempotencyKey: request.requestId,
        payloadHash: hash,
        authzVersion: actor.authzVersion,
        httpStatus: 200,
        result,
      });
      await tx.insert(auditEvents).values({
        actorId: actor.id,
        correlationId: ctx.correlationId,
        action,
        outcome: "SUCCESS",
        subjectIds: change.subjectIds,
        changedFields: change.changedFields,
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
        request.action === "applyAppointment" ? [request.employeeId] : [],
      );
    throw error;
  }
}
