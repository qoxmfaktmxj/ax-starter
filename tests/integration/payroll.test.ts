import {
  deleteKnownSalaryProfiles,
  seedKnownSalaryProfiles,
} from "./payroll-fixtures";
import { randomUUID } from "node:crypto";
import { eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { resolveActorContext } from "../../packages/server/auth/context";
import {
  benefitPolicies,
  benefitRequests,
} from "../../packages/server/benefits/tables";
import { db } from "../../packages/server/db";
import {
  financeJournals,
  financeLedgerEntries,
} from "../../packages/server/finance/tables";
import {
  appUsers,
  commandResults,
  dayWorkClosures,
  employees,
  organizations,
} from "../../packages/server/db/schema";
import {
  readPayroll,
  writePayroll,
} from "../../packages/server/payroll/service";
import {
  payrollItems,
  payrollRuns,
} from "../../packages/server/payroll/tables";

const org = randomUUID();
const other = randomUUID();
const admin = randomUUID();
const employee = randomUUID();
const outsider = randomUUID();
const accounts = [admin, employee, outsider];
const number = employee.slice(0, 15);
const month = "2025-04";
const target = { employeeNo: number, month };
const manage = new URLSearchParams({ mode: "manage", ...target });
const self = new URLSearchParams({ mode: "self", ...target });

beforeAll(async () => {
  await db.transaction(async (tx) => {
    await tx.insert(organizations).values(
      [org, other].map((id) => ({
        id,
        code: id.slice(0, 16),
        name: "급여 검사 조직",
      })),
    );
    for (const id of accounts) {
      const orgId = id === outsider ? other : org;
      await tx.insert(employees).values({
        id,
        orgId,
        employeeNo: id.slice(0, 15),
        name: "급여 검사 사원",
        hireDate: "2021-01-01",
        monthlySalary: "3200000.00",
      });
      await tx.insert(appUsers).values({
        id,
        employeeId: id,
        orgId,
        issuer: "payroll-test",
        subject: id,
        roleCode: id === employee ? "ORG_MANAGER" : "HR_ADMIN",
        dataScope: "ORG",
      });
    }
    await seedKnownSalaryProfiles(tx, accounts);
  });
});

afterAll(async () => {
  await db.transaction(async (tx) => {
    await tx
      .delete(commandResults)
      .where(inArray(commandResults.actorId, accounts));
    const [run] = await tx
      .select({ id: payrollRuns.id })
      .from(payrollRuns)
      .where(eq(payrollRuns.employeeId, employee));
    if (run) {
      await tx
        .delete(financeLedgerEntries)
        .where(eq(financeLedgerEntries.journalId, run.id));
      await tx.delete(financeJournals).where(eq(financeJournals.id, run.id));
    }
    await tx.delete(payrollRuns).where(eq(payrollRuns.employeeId, employee));
    await tx.delete(payrollItems).where(eq(payrollItems.orgId, org));
    await tx
      .delete(benefitRequests)
      .where(eq(benefitRequests.employeeId, employee));
    await tx.delete(benefitPolicies).where(eq(benefitPolicies.orgId, org));
    await tx
      .delete(dayWorkClosures)
      .where(eq(dayWorkClosures.employeeId, employee));
    await tx.delete(appUsers).where(inArray(appUsers.id, accounts));
    await deleteKnownSalaryProfiles(tx, accounts);
    await tx.delete(employees).where(inArray(employees.id, accounts));
    await tx
      .delete(organizations)
      .where(inArray(organizations.id, [org, other]));
  });
});

it("마감된 근태를 연결하고 확정한 명세서만 본인에게 표시한다", async () => {
  const payrollAdmin = await resolveActorContext(admin);
  const employeeCtx = await resolveActorContext(employee);
  const outsiderCtx = await resolveActorContext(outsider);
  const draft = {
    ...target,
    action: "calculate",
    requestId: randomUUID(),
    rowVersion: null,
    payDate: "2025-04-25",
    statutoryVerification: "가상 원천징수 검증표 2025-04 v1",
    amounts: [
      { code: "ALLOW", amount: "150000", reason: "가상 식대 지급" },
      { code: "TAX", amount: "50000", reason: "가상 원천징수 자료 확인" },
    ],
  };
  await expect(readPayroll(outsiderCtx, manage)).rejects.toMatchObject({
    status: 404,
  });
  await expect(readPayroll(employeeCtx, manage)).rejects.toMatchObject({
    status: 403,
  });
  await expect(writePayroll(payrollAdmin, draft)).rejects.toMatchObject({
    status: 409,
  });
  for (const [code, name, kind] of [
    ["ALLOW", "식대", "earning"],
    ["TAX", "근로소득세", "statutoryDeduction"],
  ]) {
    await writePayroll(payrollAdmin, {
      action: "saveItem",
      requestId: randomUUID(),
      employeeNo: number,
      code,
      name,
      kind,
      enabled: true,
      rowVersion: null,
    });
  }
  await db.insert(dayWorkClosures).values({
    orgId: org,
    employeeId: employee,
    month,
    version: "a".repeat(64),
    closedBy: admin,
    days: [
      {
        date: "2025-04-15",
        plan: null,
        scheduled: true,
        planned: 480,
        workedMs: 420 * 60_000,
        first: null,
        last: null,
        status: "complete",
        events: [],
      },
    ],
  });

  const result = await writePayroll(payrollAdmin, draft);
  await expect(writePayroll(payrollAdmin, draft)).resolves.toEqual(result);
  await expect(
    writePayroll(payrollAdmin, { ...draft, payDate: "2025-04-26" }),
  ).rejects.toMatchObject({ code: "IDEMPOTENCY_KEY_REUSED" });
  await expect(readPayroll(employeeCtx, self)).resolves.toMatchObject({
    statement: null,
  });
  await expect(readPayroll(payrollAdmin, manage)).resolves.toMatchObject({
    statement: {
      status: "calculated",
      gross: "3350000",
      deductions: "50000",
      net: "3300000",
      attendance: { plannedMinutes: 480, workedMinutes: 420 },
    },
  });

  await db
    .update(dayWorkClosures)
    .set({ version: "b".repeat(64) })
    .where(eq(dayWorkClosures.employeeId, employee));
  await expect(
    writePayroll(payrollAdmin, {
      ...target,
      action: "finalize",
      reviewed: true,
      requestId: randomUUID(),
      rowVersion: 1,
    }),
  ).rejects.toMatchObject({ status: 409 });
  await writePayroll(payrollAdmin, {
    ...draft,
    requestId: randomUUID(),
    rowVersion: 1,
  });
  const [policy] = await db
    .insert(benefitPolicies)
    .values({
      orgId: org,
      code: "LUNCH",
      name: "복리후생 지원",
      payrollKind: "earning",
      limitAmount: 50000,
      startsOn: "2025-01-01",
      endsOn: "2025-12-31",
    })
    .returning();
  await db.insert(benefitRequests).values({
    policyId: policy.id,
    policyVersion: policy.rowVersion,
    benefitName: policy.name,
    employeeId: employee,
    orgId: org,
    limitAmount: 50000,
    amount: 25000,
    description: "가상 복리후생",
    status: "APPROVED",
    approvedAmount: 25000,
    decidedAt: new Date("2025-04-22T10:00:00Z"),
    decidedBy: admin,
    payrollMonth: month,
    payrollKind: "earning",
  });
  const finalize = {
    ...target,
    action: "finalize",
    reviewed: true,
    requestId: randomUUID(),
    rowVersion: 2,
  };
  await expect(writePayroll(payrollAdmin, finalize)).rejects.toMatchObject({
    status: 409,
  });
  await writePayroll(payrollAdmin, {
    ...draft,
    requestId: randomUUID(),
    rowVersion: 2,
  });
  await writePayroll(payrollAdmin, { ...finalize, rowVersion: 3 });
  await expect(
    writePayroll(payrollAdmin, { ...finalize, rowVersion: 3 }),
  ).resolves.toEqual(result);
  const [journal] = await db
    .select()
    .from(financeJournals)
    .where(eq(financeJournals.id, result.id));
  expect(journal).toMatchObject({ postingDate: "2025-04-30" });
  expect(journal.lines).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ debit: "3375000", credit: "0" }),
      expect.objectContaining({ debit: "0", credit: "3325000" }),
      expect.objectContaining({ debit: "0", credit: "50000" }),
    ]),
  );
  await expect(
    writePayroll(payrollAdmin, {
      ...draft,
      requestId: randomUUID(),
      rowVersion: 4,
    }),
  ).rejects.toMatchObject({ status: 409 });

  await db
    .update(employees)
    .set({
      monthlySalary: "3900000",
      name: "변경된 이름",
      status: "RETIRED",
      retiredOn: "2025-04-27",
    })
    .where(eq(employees.id, employee));
  const afterRetirement = new URLSearchParams({
    mode: "manage",
    employeeNo: number,
    month: "2025-05",
  });
  await expect(
    readPayroll(payrollAdmin, afterRetirement),
  ).resolves.toMatchObject({ afterRetirementMonth: true });
  await expect(
    writePayroll(payrollAdmin, {
      ...draft,
      requestId: randomUUID(),
      month: "2025-05",
      payDate: "2025-05-25",
    }),
  ).rejects.toMatchObject({
    status: 409,
    message: "퇴직월 이후의 급여는 처리할 수 없습니다.",
  });
  await expect(readPayroll(employeeCtx, self)).resolves.toMatchObject({
    statement: {
      employeeName: "급여 검사 사원",
      status: "finalized",
      net: "3325000",
      rowVersion: 4,
    },
  });
  await expect(readPayroll(outsiderCtx, self)).resolves.toMatchObject({
    statement: null,
  });
});
