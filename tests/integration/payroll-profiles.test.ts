import { randomUUID } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  payrollProfileQuery,
  type PayrollProfileCommand,
} from "../../packages/contracts/payroll-profiles";
import { seoulDate } from "../../packages/core/attendance";
import { monthEnd, shiftDay } from "../../packages/core/day-work";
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
  initializePayrollSalary,
  resolvePayrollSalary,
} from "../../packages/server/payroll-profiles/basis";
import {
  changePayrollProfile,
  getPayrollProfiles,
} from "../../packages/server/payroll-profiles/service";
import { payrollProfiles } from "../../packages/server/payroll-profiles/tables";
import { payrollRuns } from "../../packages/server/payroll/tables";

const orgId = randomUUID();
const otherOrgId = randomUUID();
const employeeId = randomUUID();
const newEmployeeId = randomUUID();
const adminId = randomUUID();
const outsiderId = randomUUID();
const code = employeeId.slice(0, 12).toUpperCase();
const employeeNo = code + "A";
const scopeIds = [adminId, outsiderId];

beforeAll(async () => {
  await db.transaction(async (tx) => {
    await tx.insert(organizations).values([
      { id: orgId, code: code + "A", name: "기본급 검증 조직" },
      { id: otherOrgId, code: code + "B", name: "외부 조직" },
    ]);
    await tx.insert(employees).values([
      {
        id: employeeId,
        orgId,
        employeeNo,
        name: "소급 검증 사원",
        hireDate: "2023-01-01",
        monthlySalary: "99999999",
      },
      {
        id: newEmployeeId,
        orgId,
        employeeNo: code + "B",
        name: "등록 기준 검증 사원",
        hireDate: "2023-01-01",
        monthlySalary: "3000000.50",
      },
    ]);
    await tx.insert(appUsers).values([
      {
        id: adminId,
        issuer: code,
        subject: "admin",
        roleCode: "HR_ADMIN",
        dataScope: "ALL",
      },
      {
        id: outsiderId,
        issuer: code,
        subject: "outsider",
        roleCode: "HR_ADMIN",
        dataScope: "ORG",
        orgId: otherOrgId,
      },
    ]);
  });
});

afterAll(async () => {
  await db.transaction(async (tx) => {
    await tx
      .delete(payrollProfiles)
      .where(inArray(payrollProfiles.employeeId, [employeeId, newEmployeeId]));
    await tx.delete(payrollRuns).where(eq(payrollRuns.employeeId, employeeId));
    await tx
      .delete(commandResults)
      .where(inArray(commandResults.actorId, scopeIds));
    await tx.delete(appUsers).where(inArray(appUsers.id, scopeIds));
    await tx
      .delete(employees)
      .where(inArray(employees.id, [employeeId, newEmployeeId]));
    await tx
      .delete(organizations)
      .where(inArray(organizations.id, [orgId, otherOrgId]));
  });
});

it("기존 급여의 과거 효력을 추정하지 않고 날짜 구간, 예약 취소, 권한과 확정월을 보호한다", async () => {
  const admin = await resolveActorContext(adminId);
  const outsider = await resolveActorContext(outsiderId);
  const today = seoulDate(new Date());
  const overview = (asOf?: string) =>
    getPayrollProfiles(
      admin,
      payrollProfileQuery.parse({ employee: employeeNo, employeeId, asOf }),
    );
  const basis = (id: string, from: string, to: string) =>
    db.transaction((tx) => resolvePayrollSalary(tx, id, from, to));
  const schedule = (
    effectiveFrom: string,
    monthlySalary = "3000000",
  ): PayrollProfileCommand & { action: "schedule" } => ({
    action: "schedule",
    requestId: randomUUID(),
    employeeId,
    effectiveFrom,
    monthlySalary,
    reason: "검증 기본급",
    evidenceRef: "HR-PAY-2024",
  });

  expect((await overview()).employees).toEqual([
    expect.objectContaining({ id: employeeId }),
  ]);
  expect((await overview()).activeProfile).toBeNull();
  await expect(
    basis(employeeId, "2024-01-01", "2024-01-31"),
  ).resolves.toHaveProperty("reason");
  await db.transaction((tx) =>
    initializePayrollSalary(tx, {
      employeeId: newEmployeeId,
      orgId,
      monthlySalary: "3000000.50",
      hireDate: "2023-01-01",
      actorId: adminId,
    }),
  );
  await expect(
    basis(newEmployeeId, shiftDay(today, -30), today),
  ).resolves.toHaveProperty("reason");
  await expect(basis(newEmployeeId, today, today)).resolves.toMatchObject({
    basis: { monthlySalary: "3000000.50", effectiveFrom: today },
  });
  const correctedDate = shiftDay(monthEnd(today), 1);
  const correction = { ...schedule(correctedDate), employeeId: newEmployeeId };
  await expect(
    changePayrollProfile(admin, { ...correction, monthlySalary: "3000000.01" }),
  ).rejects.toMatchObject({
    issues: [expect.objectContaining({ path: ["monthlySalary"] })],
  });
  await expect(
    changePayrollProfile(admin, { ...correction, monthlySalary: "3000001.00" }),
  ).resolves.toMatchObject({ rowVersion: 1 });
  await expect(basis(newEmployeeId, today, today)).resolves.toMatchObject({
    basis: { monthlySalary: "3000000.50" },
  });
  await expect(
    basis(newEmployeeId, correctedDate, monthEnd(correctedDate)),
  ).resolves.toMatchObject({
    basis: { monthlySalary: "3000001.00" },
  });

  const first = await changePayrollProfile(admin, schedule("2024-03-01"));
  const second = await changePayrollProfile(
    admin,
    schedule("2024-03-16", "3300000"),
  );
  await expect(
    basis(employeeId, "2024-03-01", "2024-03-31"),
  ).resolves.toMatchObject({
    basis: {
      segments: [
        {
          profileId: first.id,
          from: "2024-03-01",
          to: "2024-03-15",
          monthlySalary: "3000000.00",
        },
        {
          profileId: second.id,
          from: "2024-03-16",
          to: "2024-03-31",
          monthlySalary: "3300000.00",
        },
      ],
    },
  });
  expect((await overview("2024-03-15")).activeProfile?.id).toBe(first.id);
  expect((await overview("2024-03-16")).activeProfile?.id).toBe(second.id);
  await expect(
    getPayrollProfiles(
      outsider,
      payrollProfileQuery.parse({ employee: employeeNo }),
    ),
  ).resolves.toMatchObject({ employees: [] });
  await expect(
    getPayrollProfiles(outsider, payrollProfileQuery.parse({ employeeId })),
  ).rejects.toMatchObject({ status: 404 });
  await expect(
    changePayrollProfile(outsider, schedule("2024-04-01")),
  ).rejects.toMatchObject({ status: 404 });
  const readOnly = {
    ...admin,
    fieldGrants: {
      ...admin.fieldGrants,
      salary: { read: true, write: false, export: false },
    },
  };
  await expect(
    getPayrollProfiles(readOnly, payrollProfileQuery.parse({ employeeId })),
  ).resolves.toMatchObject({ canWrite: false });
  await expect(
    changePayrollProfile(readOnly, schedule("2024-04-01")),
  ).rejects.toMatchObject({ status: 403 });

  const futureDate = shiftDay(today, 40);
  const future = schedule(futureDate, "4000000");
  const [a, b] = await Promise.all([
    changePayrollProfile(admin, future),
    changePayrollProfile(admin, future),
  ]);
  expect(a).toEqual(b);
  await expect(
    changePayrollProfile(admin, { ...future, monthlySalary: "5000000" }),
  ).rejects.toMatchObject({ status: 409 });
  await expect(
    changePayrollProfile(admin, { ...future, requestId: randomUUID() }),
  ).rejects.toMatchObject({ status: 409 });
  expect((await overview()).activeProfile?.id).toBe(second.id);
  expect((await overview(futureDate)).activeProfile).toMatchObject({
    id: a.id,
    canCancel: true,
  });
  const cancel = {
    action: "cancel",
    profileId: a.id,
    rowVersion: 1,
    requestId: randomUUID(),
    reason: "가상 예약 취소",
  } as const;
  await expect(changePayrollProfile(admin, cancel)).resolves.toEqual({
    id: a.id,
    rowVersion: 2,
  });
  await expect(changePayrollProfile(admin, cancel)).resolves.toEqual({
    id: a.id,
    rowVersion: 2,
  });
  await expect(
    changePayrollProfile(admin, { ...cancel, requestId: randomUUID() }),
  ).rejects.toMatchObject({ status: 409 });
  expect((await overview(futureDate)).history).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        id: a.id,
        status: "CANCELLED",
        canCancel: false,
        cancellationReason: "가상 예약 취소",
      }),
    ]),
  );
  await expect(
    basis(employeeId, futureDate, futureDate),
  ).resolves.toMatchObject({ basis: { profileId: second.id } });
  await expect(
    changePayrollProfile(admin, { ...future, requestId: randomUUID() }),
  ).resolves.toMatchObject({ rowVersion: 1 });
  await expect(
    changePayrollProfile(admin, {
      ...cancel,
      requestId: randomUUID(),
      profileId: second.id,
    }),
  ).rejects.toMatchObject({ status: 409 });

  const snapshot = {
    employeeNo,
    employeeName: "가상 사원",
    payDate: "2024-03-31",
    statutoryVerification: "가상 검증",
    benefits: [],
    attendance: {
      version: "legacy",
      closedAt: "2024-03-31T12:00:00.000Z",
      plannedMinutes: 0,
      workedMinutes: 0,
    },
    amounts: [],
    gross: "3300000",
    deductions: "0",
    net: "3300000",
  };
  const [finalized] = await db
    .insert(payrollRuns)
    .values({
      employeeId,
      orgId,
      month: "2024-03",
      snapshot,
      finalizedAt: new Date(),
    })
    .returning();
  await expect(
    changePayrollProfile(admin, schedule("2024-03-11", "3100000")),
  ).rejects.toMatchObject({
    status: 409,
    message: "확정 급여에 영향이 있습니다. 별도 차액 또는 정정으로 처리하세요.",
  });
  await expect(
    changePayrollProfile(admin, schedule("2024-04-01", "3100000")),
  ).resolves.toMatchObject({ rowVersion: 1 });
  const [stillFinal] = await db
    .select()
    .from(payrollRuns)
    .where(eq(payrollRuns.id, finalized.id));
  expect(stillFinal.snapshot).toEqual(snapshot);
  const audit = await db
    .select()
    .from(auditEvents)
    .where(
      and(
        eq(auditEvents.actorId, adminId),
        eq(auditEvents.action, "payroll.profile.cancel"),
        eq(auditEvents.outcome, "SUCCESS"),
      ),
    );
  expect(audit).toHaveLength(1);
  expect(audit[0].subjectIds).toEqual([employeeId, a.id]);
});
