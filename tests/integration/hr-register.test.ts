import { randomUUID } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  hrRegisterCommand,
  type HrBasisKind,
} from "../../packages/contracts/hr-register";
import { resolveActorContext } from "../../packages/server/auth/context";
import { db } from "../../packages/server/db";
import {
  appUsers,
  auditEvents,
  commandResults,
  employees,
  organizations,
} from "../../packages/server/db/schema";
import {
  getHrRegister,
  saveHrRegister,
} from "../../packages/server/hr-register/service";
import {
  hrAppointments,
  hrBasis,
} from "../../packages/server/hr-register/tables";

const adminId = randomUUID();
const managerId = randomUUID();
const employeeId = randomUUID();
const orgId = randomUUID();
const targetOrgId = randomUUID();
const code = employeeId.slice(0, 12).toUpperCase();
const empty = { employee: "", historyPage: 1 };

beforeAll(async () => {
  await db.transaction(async (tx) => {
    await tx.insert(organizations).values([
      { id: orgId, code: code + "-A", name: "본사" },
      { id: targetOrgId, code: code + "-B", name: "연구소" },
    ]);
    await tx.insert(employees).values({
      id: employeeId,
      employeeNo: code,
      name: "가상 발령 대상",
      hireDate: "2022-01-01",
      orgId,
      position: "담당",
    });
    await tx.insert(appUsers).values([
      {
        id: adminId,
        issuer: code,
        subject: "admin",
        roleCode: "HR_ADMIN",
        dataScope: "ALL",
      },
      {
        id: managerId,
        issuer: code,
        subject: "manager",
        roleCode: "ORG_MANAGER",
        dataScope: "ORG",
        orgId,
        employeeId,
      },
    ]);
  });
});

afterAll(async () => {
  await db.transaction(async (tx) => {
    await tx
      .delete(hrAppointments)
      .where(eq(hrAppointments.employeeId, employeeId));
    await tx
      .delete(commandResults)
      .where(inArray(commandResults.actorId, [adminId, managerId]));
    await tx.delete(hrBasis).where(eq(hrBasis.code, code));
    await tx.delete(appUsers).where(inArray(appUsers.id, [adminId, managerId]));
    await tx.delete(employees).where(eq(employees.id, employeeId));
    await tx
      .delete(organizations)
      .where(inArray(organizations.id, [orgId, targetOrgId]));
  });
});

describe("인사 기준과 발령", () => {
  it("현재 권한을 확인하고 발령, 원장, 감사 기록을 함께 저장한다", async () => {
    const admin = await resolveActorContext(adminId);
    const manager = await resolveActorContext(managerId);
    await expect(getHrRegister(manager, empty)).rejects.toMatchObject({
      status: 403,
    });
    const basis = (kind: HrBasisKind, name: string) =>
      hrRegisterCommand.parse({
        action: "createBasis",
        kind,
        code: code.toLowerCase(),
        name,
        requestId: randomUUID(),
      });
    const reason = basis("REASON", "승진");
    const { id: reasonId } = await saveHrRegister(admin, reason);
    await expect(saveHrRegister(admin, reason)).resolves.toEqual({
      id: reasonId,
    });
    await expect(
      saveHrRegister(admin, { ...reason, requestId: randomUUID() }),
    ).rejects.toMatchObject({ code: "DUPLICATE_CODE" });
    await expect(
      saveHrRegister(manager, basis("GRADE", "선임")),
    ).rejects.toMatchObject({ status: 403 });
    const { id: gradeId } = await saveHrRegister(admin, basis("GRADE", "선임"));
    const { id: positionId } = await saveHrRegister(
      admin,
      basis("POSITION", "팀장"),
    );

    const register = await getHrRegister(admin, {
      ...empty,
      employeeId,
      employee: code,
    });
    expect(register.employees.map((row) => row.id)).toEqual([employeeId]);
    expect(register.history).toEqual([]);
    const rowVersion = register.selected!.rowVersion;
    const appointment = {
      action: "applyAppointment" as const,
      requestId: randomUUID(),
      employeeId,
      effectiveDate: register.effectiveDate,
      orgId: targetOrgId,
      positionId,
      gradeId,
      reasonId,
      rowVersion,
    };

    await expect(saveHrRegister(admin, appointment)).rejects.toMatchObject({
      code: "LINKED_EMPLOYEE",
    });
    await db
      .update(appUsers)
      .set({ employeeId: null })
      .where(eq(appUsers.id, managerId));
    await expect(
      saveHrRegister(admin, { ...appointment, reasonId: gradeId }),
    ).rejects.toMatchObject({ status: 422 });

    const concurrent = await Promise.allSettled([
      saveHrRegister(admin, appointment),
      saveHrRegister(admin, { ...appointment, requestId: randomUUID() }),
    ]);
    const successful = concurrent.find(
      (result) => result.status === "fulfilled",
    );
    expect(
      concurrent.filter((result) => result.status === "fulfilled"),
    ).toHaveLength(1);
    expect(
      concurrent.find((result) => result.status === "rejected"),
    ).toMatchObject({ reason: { code: "VERSION_CONFLICT" } });
    const applied = await getHrRegister(admin, { ...empty, employeeId });
    expect(applied.selected).toMatchObject({
      rowVersion: rowVersion + 1,
      assignment: { orgId: targetOrgId, grade: "선임", position: "팀장" },
    });
    expect(applied.history).toEqual([
      expect.objectContaining({
        reason: "승진",
        before: { orgId, orgName: "본사", position: "담당", grade: "" },
        after: {
          orgId: targetOrgId,
          orgName: "연구소",
          position: "팀장",
          grade: "선임",
        },
      }),
    ]);
    expect(successful).toMatchObject({ value: { id: applied.history[0].id } });

    const [entry] = await db
      .select()
      .from(employees)
      .where(eq(employees.id, employeeId));
    expect(entry).toMatchObject({
      orgId: targetOrgId,
      position: "팀장",
      rowVersion: rowVersion + 1,
    });
    const audit = await db
      .select()
      .from(auditEvents)
      .where(
        and(
          eq(auditEvents.actorId, adminId),
          eq(auditEvents.action, "hr.register.appointment.apply"),
          eq(auditEvents.outcome, "SUCCESS"),
        ),
      );
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({
      subjectIds: [employeeId, applied.history[0].id],
      changedFields: ["orgId", "grade", "position"],
    });

    await db
      .update(appUsers)
      .set({ authzVersion: 2 })
      .where(eq(appUsers.id, adminId));
    await expect(getHrRegister(admin, empty)).rejects.toMatchObject({
      status: 403,
    });
  });
});
