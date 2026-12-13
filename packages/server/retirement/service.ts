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
  inArray,
  isNotNull,
  isNull,
  ne,
  or,
  sql,
} from "drizzle-orm";
import { z } from "zod";
import {
  retirementQuery,
  type RetirementCommand,
  type RetirementOverview,
} from "../../contracts/retirement";
import { dayBounds, stateAfter } from "../../core/attendance";
import { businessDate } from "../../core/time-zone";
import { can, policyForRole, type ExecutionContext } from "../../core/authz";
import { serverTime, type Tx } from "../attendance/service";
import { ApiError } from "../auth/context";
import { db } from "../db";
import {
  appUsers,
  attendancePunches,
  auditEvents,
  commandResults,
  dayWorkClosures,
  employees,
  organizations,
} from "../db/schema";
import { writeAudit } from "../employees/service";
import { leaveRequests } from "../leave/tables";
import { payrollRuns } from "../payroll/tables";
import { retirementCases, retirementItems } from "./tables";
import { conflict, forbidden, invalid, notFound } from "../errors";

const operation = "retirement.change";
const pageSize = 25;
const denied = () => forbidden("퇴직을 관리할 권한이 없습니다.");

async function authorize(
  tx: Tx,
  ctx: ExecutionContext,
  lockEmployeeId?: string,
) {
  if (
    ctx.principal.kind !== "user" ||
    ctx.dataScope !== "ALL" ||
    !can(ctx, "retirement.manage")
  )
    throw denied();
  const id = ctx.principal.actorId;
  const [actor] = lockEmployeeId
    ? (
        await tx
          .select()
          .from(appUsers)
          .where(
            or(eq(appUsers.id, id), eq(appUsers.employeeId, lockEmployeeId)),
          )
          .orderBy(asc(appUsers.id))
          .for("no key update")
      ).filter((row) => row.id === id)
    : await tx.select().from(appUsers).where(eq(appUsers.id, id));
  if (
    !actor?.active ||
    actor.authzVersion !== ctx.principal.authzVersion ||
    actor.dataScope !== "ALL" ||
    !policyForRole(actor.roleCode).permissions.has("retirement.manage")
  )
    throw denied();
  return actor;
}

export async function getRetirement(
  ctx: ExecutionContext,
  query: z.infer<typeof retirementQuery>,
): Promise<RetirementOverview> {
  return db.transaction(
    async (tx) => {
      await authorize(tx, ctx);
      const items = await tx
        .select()
        .from(retirementItems)
        .orderBy(asc(retirementItems.code));
      const search = query.employee ? likeContains(query.employee) : "";
      const people = search
        ? await tx
            .select({
              id: employees.id,
              name: employees.name,
              employeeNo: employees.employeeNo,
              orgName: organizations.name,
            })
            .from(employees)
            .innerJoin(organizations, eq(organizations.id, employees.orgId))
            .where(
              and(
                isNull(employees.deletedAt),
                ne(employees.status, "RETIRED"),
                or(
                  ilike(employees.employeeNo, search),
                  ilike(employees.name, search),
                ),
              ),
            )
            .orderBy(asc(employees.employeeNo))
            .limit(50)
        : [];
      const rows = await tx
        .select({
          id: retirementCases.id,
          employeeNo: retirementCases.employeeNo,
          employeeName: retirementCases.employeeName,
          orgName: retirementCases.orgName,
          date: retirementCases.date,
          status: retirementCases.status,
          rowVersion: retirementCases.rowVersion,
          confirmedAt: retirementCases.confirmedAt,
        })
        .from(retirementCases)
        .orderBy(desc(retirementCases.createdAt), desc(retirementCases.id))
        .limit(pageSize + 1)
        .offset((query.page - 1) * pageSize);
      const [selected] = query.caseId
        ? await tx
            .select({
              id: retirementCases.id,
              employeeNo: retirementCases.employeeNo,
              employeeName: retirementCases.employeeName,
              orgName: retirementCases.orgName,
              date: retirementCases.date,
              reason: retirementCases.reason,
              status: retirementCases.status,
              rowVersion: retirementCases.rowVersion,
              items: retirementCases.items,
              confirmedAt: retirementCases.confirmedAt,
            })
            .from(retirementCases)
            .where(eq(retirementCases.id, query.caseId))
        : [];
      if (query.caseId && !selected)
        throw notFound("퇴직 처리 건을 찾을 수 없습니다.");
      return {
        today: businessDate(await serverTime(tx)),
        items,
        employees: people,
        cases: rows.slice(0, pageSize).map((row) => ({
          ...row,
          confirmedAt: row.confirmedAt?.toISOString() ?? null,
        })),
        selected: selected
          ? {
              ...selected,
              confirmedAt: selected.confirmedAt?.toISOString() ?? null,
            }
          : null,
        hasNextPage: rows.length > pageSize,
      };
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}

async function lockEmployee(tx: Tx, id: string) {
  const [row] = await tx
    .select({
      id: employees.id,
      employeeNo: employees.employeeNo,
      name: employees.name,
      orgName: organizations.name,
      hireDate: employees.hireDate,
      status: employees.status,
      rowVersion: employees.rowVersion,
    })
    .from(employees)
    .innerJoin(organizations, eq(organizations.id, employees.orgId))
    .where(and(eq(employees.id, id), isNull(employees.deletedAt)))
    .for("update", { of: employees });
  if (!row) throw notFound("사원을 찾을 수 없습니다.");
  return row;
}

async function confirm(
  tx: Tx,
  row: typeof retirementCases.$inferSelect,
  actor: typeof appUsers.$inferSelect,
  clock: Date,
) {
  if (row.date > businessDate(clock))
    throw invalid("오늘 또는 이전 퇴직일만 확정할 수 있습니다.");
  if (row.items.some((item) => item.required && !item.checkedAt))
    throw conflict("모든 필수 체크리스트를 완료하세요.", "RETIREMENT_CONFLICT");
  const employee = await lockEmployee(tx, row.employeeId);
  if (employee.status === "RETIRED" || row.date < employee.hireDate)
    throw conflict(
      "사원의 재직 상태와 입사일을 확인하세요.",
      "RETIREMENT_CONFLICT",
    );
  const accounts = await tx
    .select({ id: appUsers.id })
    .from(appUsers)
    .where(eq(appUsers.employeeId, employee.id))
    .orderBy(asc(appUsers.id))
    .for("no key update");
  if (
    actor.employeeId === employee.id ||
    accounts.some((account) => account.id === actor.id)
  )
    throw conflict(
      "퇴직을 확정하는 본인 계정은 비활성화할 수 없습니다.",
      "RETIREMENT_CONFLICT",
    );
  const [org] = await tx
    .select({ id: organizations.id })
    .from(organizations)
    .where(eq(organizations.managerEmployeeId, employee.id))
    .limit(1);
  if (org)
    throw conflict(
      "조직 책임자를 먼저 재배정하거나 해제하세요.",
      "RETIREMENT_CONFLICT",
    );

  const [punch] = await tx
    .select({ at: attendancePunches.at, kind: attendancePunches.kind })
    .from(attendancePunches)
    .where(eq(attendancePunches.employeeId, employee.id))
    .orderBy(desc(attendancePunches.at), desc(attendancePunches.seq))
    .limit(1);
  if (
    punch &&
    (punch.at >= dayBounds(row.date).end || stateAfter(punch.kind) !== "off")
  )
    throw conflict(
      "퇴직일 이후 타각이 있거나 마지막 근무 타각이 끝나지 않았습니다.",
      "RETIREMENT_CONFLICT",
    );
  const closures = await tx
    .select({ days: dayWorkClosures.days })
    .from(dayWorkClosures)
    .where(
      and(
        eq(dayWorkClosures.employeeId, employee.id),
        gte(dayWorkClosures.month, row.date.slice(0, 7)),
      ),
    );
  if (
    closures.some((closure) =>
      closure.days.some(
        (day) =>
          day.date > row.date &&
          (day.scheduled ||
            day.workedMs ||
            day.leaveMinutes ||
            day.events.length),
      ),
    )
  )
    throw conflict(
      "퇴직일 이후 이미 마감된 근태 내역을 확인하세요.",
      "RETIREMENT_CONFLICT",
    );

  const [leave] = await tx
    .select({ id: leaveRequests.id })
    .from(leaveRequests)
    .where(
      and(
        eq(leaveRequests.employeeId, employee.id),
        gt(leaveRequests.date, row.date),
        inArray(leaveRequests.status, ["PENDING", "APPROVED"]),
      ),
    )
    .limit(1);
  if (leave)
    throw conflict(
      "퇴직일 이후의 휴가 신청이나 승인을 먼저 취소하세요.",
      "RETIREMENT_CONFLICT",
    );
  const [payroll] = await tx
    .select({ employeeId: payrollRuns.employeeId })
    .from(payrollRuns)
    .where(
      and(
        eq(payrollRuns.employeeId, employee.id),
        gt(payrollRuns.month, row.date.slice(0, 7)),
        isNotNull(payrollRuns.finalizedAt),
      ),
    )
    .limit(1);
  if (payroll)
    throw conflict(
      "퇴직월 이후 이미 확정된 급여를 확인하세요.",
      "RETIREMENT_CONFLICT",
    );

  await tx
    .update(employees)
    .set({
      status: "RETIRED",
      retiredOn: row.date,
      rowVersion: employee.rowVersion + 1,
      updatedAt: clock,
    })
    .where(eq(employees.id, employee.id));
  if (accounts.length) {
    await tx
      .update(appUsers)
      .set({
        active: 0,
        authzVersion: sql`${appUsers.authzVersion} + 1`,
        rowVersion: sql`${appUsers.rowVersion} + 1`,
      })
      .where(
        inArray(
          appUsers.id,
          accounts.map((account) => account.id),
        ),
      );
  }
  await tx
    .update(retirementCases)
    .set({
      status: "CONFIRMED",
      rowVersion: row.rowVersion + 1,
      confirmedBy: actor.id,
      confirmedAt: clock,
      employeeNo: employee.employeeNo,
      employeeName: employee.name,
      orgName: employee.orgName,
    })
    .where(eq(retirementCases.id, row.id));
  return [row.id, employee.id, ...accounts.map((account) => account.id)];
}

async function apply(
  tx: Tx,
  actor: typeof appUsers.$inferSelect,
  command: RetirementCommand,
) {
  if (command.action === "createItem") {
    const [item] = await tx
      .insert(retirementItems)
      .values({
        code: command.code,
        title: command.title,
        required: command.required,
      })
      .onConflictDoNothing()
      .returning({ id: retirementItems.id });
    if (!item)
      throw conflict(
        "이미 등록된 체크리스트 코드입니다.",
        "RETIREMENT_CONFLICT",
      );
    return {
      id: item.id,
      subjectIds: [item.id],
      fields: ["code", "title", "required"],
    };
  }
  if (command.action === "createCase") {
    const employee = await lockEmployee(tx, command.employeeId);
    if (employee.status === "RETIRED" || command.date < employee.hireDate)
      throw invalid("퇴직 대상의 재직 상태와 입사일을 확인하세요.");
    const items = await tx
      .select()
      .from(retirementItems)
      .orderBy(asc(retirementItems.code));
    if (!items.length)
      throw conflict(
        "퇴직 체크리스트 기준을 먼저 등록하세요.",
        "RETIREMENT_CONFLICT",
      );
    const [row] = await tx
      .insert(retirementCases)
      .values({
        employeeId: employee.id,
        employeeNo: employee.employeeNo,
        employeeName: employee.name,
        orgName: employee.orgName,
        date: command.date,
        reason: command.reason,
        createdBy: actor.id,
        items: items.map((item) => ({
          ...item,
          checkedBy: null,
          checkedAt: null,
        })),
      })
      .onConflictDoNothing()
      .returning({ id: retirementCases.id });
    if (!row)
      throw conflict(
        "이미 등록된 퇴직 처리 건이 있습니다.",
        "RETIREMENT_CONFLICT",
      );
    return {
      id: row.id,
      subjectIds: [row.id, employee.id],
      fields: ["date", "status"],
    };
  }
  const [row] = await tx
    .select()
    .from(retirementCases)
    .where(eq(retirementCases.id, command.caseId))
    .for("update");
  if (!row) throw notFound("퇴직 처리 건을 찾을 수 없습니다.");
  if (row.rowVersion !== command.rowVersion)
    throw conflict(
      "퇴직 처리 건이 변경되었습니다. 다시 조회하세요.",
      "RETIREMENT_CONFLICT",
    );
  if (row.status !== "DRAFT")
    throw conflict(
      "진행 중인 퇴직 처리 건만 변경할 수 있습니다.",
      "RETIREMENT_CONFLICT",
    );
  if (command.action === "confirm") {
    const subjectIds = await confirm(tx, row, actor, await serverTime(tx));
    return {
      id: row.id,
      subjectIds,
      fields: ["status", "retiredOn", "active", "authzVersion"],
    };
  }
  if (command.action === "cancel") {
    await tx
      .update(retirementCases)
      .set({ status: "CANCELLED", rowVersion: row.rowVersion + 1 })
      .where(eq(retirementCases.id, row.id));
    return {
      id: row.id,
      subjectIds: [row.id, row.employeeId],
      fields: ["status"],
    };
  }
  if (command.action !== "checkItem")
    throw invalid("퇴직 처리 명령을 확인하세요.");
  const item = row.items.find((entry) => entry.id === command.itemId);
  if (!item) throw invalid("이 퇴직 처리 건의 체크리스트 항목이 아닙니다.");
  const checkedAt = command.checked
    ? (await serverTime(tx)).toISOString()
    : null;
  const items = row.items.map((entry) =>
    entry.id === item.id
      ? { ...entry, checkedBy: command.checked ? actor.id : null, checkedAt }
      : entry,
  );
  await tx
    .update(retirementCases)
    .set({ items, rowVersion: row.rowVersion + 1 })
    .where(eq(retirementCases.id, row.id));
  return {
    id: row.id,
    subjectIds: [row.id, row.employeeId, item.id],
    fields: ["items"],
  };
}

export async function changeRetirement(
  ctx: ExecutionContext,
  command: RetirementCommand,
): Promise<{ id: string }> {
  const action = "retirement." + command.action;
  const hash = createHash("sha256")
    .update(JSON.stringify(command))
    .digest("hex");
  try {
    return await db.transaction(async (tx) => {
      const current = await authorize(tx, ctx);
      const [target] =
        command.action === "confirm"
          ? await tx
              .select({ employeeId: retirementCases.employeeId })
              .from(retirementCases)
              .where(eq(retirementCases.id, command.caseId))
          : [];
      const actor = target
        ? await authorize(tx, ctx, target.employeeId)
        : (
            await tx
              .select()
              .from(appUsers)
              .where(eq(appUsers.id, current.id))
              .for("no key update")
          )[0];
      if (!actor.active || actor.authzVersion !== current.authzVersion)
        throw denied();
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
            "RETIREMENT_CONFLICT",
          );
        return prior.result as { id: string };
      }
      const change = await apply(tx, actor, command);
      const result = { id: change.id };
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
        correlationId: ctx.correlationId,
        outcome: "SUCCESS",
        subjectIds: change.subjectIds,
        changedFields: change.fields,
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
