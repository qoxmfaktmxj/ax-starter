import { likeContains } from "../../core/search";
import { createHash } from "node:crypto";
import { and, asc, desc, eq, ilike, inArray, isNull, or } from "drizzle-orm";
import { z } from "zod";
import {
  personnelKinds,
  personnelQuery,
  type PersonnelCommand,
  type PersonnelKind,
  type PersonnelOverview,
} from "../../contracts/personnel";
import {
  can,
  policyForRole,
  type ExecutionContext,
  type Permission,
} from "../../core/authz";
import type { Tx } from "../attendance/service";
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
import { personnelRecords } from "./tables";
import { conflict, forbidden, notFound } from "../errors";

const operation = "personnel.change";
const pageSize = 20;
const sensitive: Partial<Record<PersonnelKind, Permission>> = {
  DISCIPLINE: "personnel.discipline",
  EMERGENCY_CONTACT: "personnel.contact",
  MILITARY: "personnel.military",
};
const selfKinds = personnelKinds.filter((kind) => kind !== "DISCIPLINE");
const denied = () =>
  forbidden("인사기록카드 열람 또는 처리 권한을 확인하세요.");
const missing = () => notFound("인사기록을 찾을 수 없습니다.");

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
  const granted = (permission: Permission) =>
    can(ctx, permission) && current.has(permission);
  const manage = actor.dataScope === "ALL" && granted("personnel.manage");
  const self = Boolean(
    actor.employeeId && actor.orgId && granted("personnel.self"),
  );
  if (!manage && !self) throw denied();
  const manageKinds = manage
    ? personnelKinds.filter(
        (kind) => !sensitive[kind] || granted(sensitive[kind]),
      )
    : [];
  return { actor, manage, self, manageKinds };
}

const employeeColumns = {
  id: employees.id,
  employeeNo: employees.employeeNo,
  name: employees.name,
  orgName: organizations.name,
  status: employees.status,
};

export async function getPersonnel(
  ctx: ExecutionContext,
  query: z.infer<typeof personnelQuery>,
): Promise<PersonnelOverview> {
  return db.transaction(
    async (tx) => {
      const { actor, manage, self, manageKinds } = await authorize(
        tx,
        ctx,
        false,
      );
      const [own] = self
        ? await tx
            .select(employeeColumns)
            .from(employees)
            .innerJoin(organizations, eq(organizations.id, employees.orgId))
            .where(
              and(
                eq(employees.id, actor.employeeId!),
                eq(employees.orgId, actor.orgId!),
                eq(employees.status, "ACTIVE"),
                isNull(employees.deletedAt),
              ),
            )
        : [];
      const view = !own && manage ? "manage" : query.view;
      if ((view === "manage" && !manage) || (view === "self" && !own))
        throw denied();
      if (view === "self" && query.employeeId && query.employeeId !== own.id)
        throw denied();
      const allowedKinds = view === "manage" ? manageKinds : selfKinds;
      if (!allowedKinds.includes(query.kind)) throw denied();

      const search = query.employee ? likeContains(query.employee) : "";
      const list =
        view === "manage" && search
          ? await tx
              .select(employeeColumns)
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
      const [target] =
        view === "manage" && query.employeeId
          ? await tx
              .select(employeeColumns)
              .from(employees)
              .innerJoin(organizations, eq(organizations.id, employees.orgId))
              .where(
                and(
                  eq(employees.id, query.employeeId),
                  isNull(employees.deletedAt),
                ),
              )
          : [];
      if (view === "manage" && query.employeeId && !target)
        throw notFound("사원을 찾을 수 없습니다.");
      const selected = view === "self" ? own : target;
      const records = selected
        ? await tx
            .select({
              id: personnelRecords.id,
              kind: personnelRecords.kind,
              details: personnelRecords.details,
              source: personnelRecords.source,
              status: personnelRecords.status,
              rowVersion: personnelRecords.rowVersion,
              approvedAt: personnelRecords.approvedAt,
            })
            .from(personnelRecords)
            .where(
              and(
                eq(personnelRecords.employeeId, selected.id),
                eq(personnelRecords.kind, query.kind),
                view === "self"
                  ? eq(personnelRecords.status, "APPROVED")
                  : undefined,
              ),
            )
            .orderBy(
              desc(personnelRecords.createdAt),
              desc(personnelRecords.id),
            )
            .limit(pageSize + 1)
            .offset((query.page - 1) * pageSize)
        : [];

      if (selected && sensitive[query.kind]) {
        await tx.insert(auditEvents).values({
          action: "personnel.sensitive_read." + query.kind.toLowerCase(),
          actorId: actor.id,
          correlationId: ctx.correlationId,
          outcome: "SUCCESS",
          subjectIds: [selected.id],
          source: "web",
        });
      }
      const summary = (employee: typeof selected) => ({
        id: employee.id,
        employeeNo: employee.employeeNo,
        name: employee.name,
        orgName: employee.orgName,
      });
      return {
        view,
        canManage: manage,
        canSelf: Boolean(own),
        allowedKinds,
        kind: query.kind,
        employees: list.map(summary),
        selected: selected ? summary(selected) : null,
        records: records.slice(0, pageSize).map((record) => ({
          ...record,
          approvedAt: record.approvedAt?.toISOString() ?? null,
        })),
        hasNextPage: records.length > pageSize,
        canChange:
          view === "manage" &&
          Boolean(
            selected &&
            selected.status !== "RETIRED" &&
            selected.id !== actor.employeeId,
          ),
      };
    },
    { isolationLevel: "repeatable read" },
  );
}

async function apply(
  tx: Tx,
  access: Awaited<ReturnType<typeof authorize>>,
  cmd: PersonnelCommand,
) {
  const { actor, manageKinds } = access;
  const [target] =
    cmd.action !== "create"
      ? await tx
          .select({
            id: personnelRecords.id,
            employeeId: personnelRecords.employeeId,
            kind: personnelRecords.kind,
          })
          .from(personnelRecords)
          .where(
            and(
              eq(personnelRecords.id, cmd.recordId),
              inArray(personnelRecords.kind, manageKinds),
            ),
          )
      : [];
  if (cmd.action !== "create" && !target) throw missing();
  const kind = cmd.action === "create" ? cmd.details.kind : target.kind;
  if (!manageKinds.includes(kind)) throw denied();
  const employeeId =
    cmd.action === "create" ? cmd.employeeId : target.employeeId;
  const [employee] = await tx
    .select({ id: employees.id, status: employees.status })
    .from(employees)
    .where(and(eq(employees.id, employeeId), isNull(employees.deletedAt)))
    .for("update");
  if (!employee) throw notFound("사원을 찾을 수 없습니다.");
  if (employee.id === actor.employeeId)
    throw forbidden("관리자가 본인의 인사기록을 처리할 수 없습니다.");
  if (employee.status === "RETIRED")
    throw conflict(
      "퇴직 사원의 인사기록은 읽기 전용입니다.",
      "PERSONNEL_CONFLICT",
    );

  if (cmd.action === "create") {
    const [row] = await tx
      .insert(personnelRecords)
      .values({
        employeeId,
        kind,
        details: cmd.details,
        source: cmd.source,
        createdBy: actor.id,
      })
      .returning({ id: personnelRecords.id });
    return { id: row.id, employeeId, fields: ["kind", "source", "status"] };
  }
  const [row] = await tx
    .select()
    .from(personnelRecords)
    .where(eq(personnelRecords.id, cmd.recordId))
    .for("update");
  if (!row) throw missing();
  if (row.rowVersion !== cmd.rowVersion)
    throw conflict(
      "인사기록이 변경되었습니다. 다시 조회하세요.",
      "PERSONNEL_CONFLICT",
    );
  if (row.status !== "DRAFT")
    throw conflict(
      "작성 중인 인사기록만 변경할 수 있습니다.",
      "PERSONNEL_CONFLICT",
    );
  const now = new Date();
  const values: Partial<typeof personnelRecords.$inferInsert> = {
    rowVersion: row.rowVersion + 1,
    updatedAt: now,
  };
  if (cmd.action === "update") {
    if (cmd.details.kind !== row.kind)
      throw conflict(
        "인사기록 분류는 변경할 수 없습니다.",
        "PERSONNEL_CONFLICT",
      );
    values.details = cmd.details;
    values.source = cmd.source;
  } else if (cmd.action === "approve") {
    values.status = "APPROVED";
    values.approvedBy = actor.id;
    values.approvedAt = now;
  } else {
    values.status = "DISCARDED";
  }
  await tx
    .update(personnelRecords)
    .set(values)
    .where(eq(personnelRecords.id, row.id));
  return {
    id: row.id,
    employeeId,
    fields: cmd.action === "update" ? ["details", "source"] : ["status"],
  };
}

export async function changePersonnel(
  ctx: ExecutionContext,
  cmd: PersonnelCommand,
): Promise<{ id: string }> {
  const action = "personnel." + cmd.action;
  const hash = createHash("sha256").update(JSON.stringify(cmd)).digest("hex");
  try {
    return await db.transaction(async (tx) => {
      const access = await authorize(tx, ctx, true);
      if (!access.manage) throw denied();
      if (
        (cmd.action === "create" || cmd.action === "update") &&
        !access.manageKinds.includes(cmd.details.kind)
      )
        throw denied();
      if (cmd.action === "approve" || cmd.action === "discard") {
        const [record] = await tx
          .select({ kind: personnelRecords.kind })
          .from(personnelRecords)
          .where(
            and(
              eq(personnelRecords.id, cmd.recordId),
              inArray(personnelRecords.kind, access.manageKinds),
            ),
          );
        if (!record) throw missing();
      }
      const { actor } = access;
      const [prior] = await tx
        .select()
        .from(commandResults)
        .where(
          and(
            eq(commandResults.actorId, actor.id),
            eq(commandResults.operation, operation),
            eq(commandResults.idempotencyKey, cmd.requestId),
          ),
        );
      if (prior) {
        if (prior.authzVersion !== actor.authzVersion) throw denied();
        if (prior.payloadHash !== hash)
          throw conflict(
            "요청 ID가 다른 내용에 사용되었습니다.",
            "PERSONNEL_CONFLICT",
          );
        return prior.result as { id: string };
      }
      const change = await apply(tx, access, cmd);
      const result = { id: change.id };
      await tx.insert(commandResults).values({
        actorId: actor.id,
        operation,
        idempotencyKey: cmd.requestId,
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
        subjectIds: [change.employeeId, change.id],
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
