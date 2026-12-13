import {
  deleteKnownSalaryProfiles,
  seedKnownSalaryProfiles,
} from "./payroll-fixtures";
import { randomUUID } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import ExcelJS from "exceljs";
import { afterAll, beforeAll, expect, it } from "vitest";
import { resolveActorContext } from "../../packages/server/auth/context";
import { db } from "../../packages/server/db";
import {
  appUsers,
  auditEvents,
  commandResults,
  dayWorkClosures,
  employees,
  organizations,
} from "../../packages/server/db/schema";
import {
  financeAccounts,
  financeJournals,
  financeLedgerEntries,
} from "../../packages/server/finance/tables";
import {
  downloadPayrollPayout,
  readPayrollPayout,
} from "../../packages/server/payroll/payout";
import { writePayroll } from "../../packages/server/payroll/service";
import {
  payrollItems,
  payrollRuns,
} from "../../packages/server/payroll/tables";

const orgId = randomUUID(),
  otherOrg = randomUUID();
const manager = randomUUID(),
  outsider = randomUUID(),
  employeeActor = randomUUID();
const actors = [manager, outsider, employeeActor];
const month = "2025-11";
const staff = [orgId, orgId, orgId, otherOrg].map((orgId, index) => ({
  id: randomUUID(),
  orgId,
  employeeNo: "000" + manager.slice(0, 6) + index,
  name: index ? "지급 검사 사원" : "=1+1",
}));
const [a, b, draft, foreign] = staff;
const filter = new URLSearchParams({ orgId, month });

beforeAll(async () => {
  await db.transaction(async (tx) => {
    await tx.insert(organizations).values(
      [orgId, otherOrg].map((id) => ({
        id,
        code: id.slice(0, 12),
        name: "급여 지급 대사 검사 조직",
      })),
    );
    await tx.insert(employees).values(
      staff.map((person) => ({
        ...person,
        hireDate: "2021-01-01",
        monthlySalary: "3000000",
      })),
    );
    await tx.insert(appUsers).values(
      [
        { id: manager, roleCode: "HR_ADMIN", dataScope: "ORG", orgId },
        {
          id: outsider,
          roleCode: "HR_ADMIN",
          dataScope: "ORG",
          orgId: otherOrg,
        },
        {
          id: employeeActor,
          roleCode: "PURCHASE_REQUESTER",
          dataScope: "SELF",
          orgId,
          employeeId: a.id,
        },
      ].map((actor) => ({
        ...actor,
        issuer: "payroll-payout-test",
        subject: actor.id,
      })),
    );
    await tx.insert(dayWorkClosures).values(
      staff.map((person) => ({
        orgId: person.orgId,
        employeeId: person.id,
        month,
        days: [],
        version: "a".repeat(64),
        closedBy: manager,
      })),
    );
    await seedKnownSalaryProfiles(
      tx,
      staff.map((person) => person.id),
    );
  });
});

afterAll(async () => {
  await db.transaction(async (tx) => {
    const employeesIds = staff.map((person) => person.id);
    const runs = await tx
      .select({ id: payrollRuns.id })
      .from(payrollRuns)
      .where(inArray(payrollRuns.employeeId, employeesIds));
    if (runs.length) {
      const ids = runs.map((run) => run.id);
      await tx
        .delete(financeLedgerEntries)
        .where(inArray(financeLedgerEntries.journalId, ids));
      await tx.delete(financeJournals).where(inArray(financeJournals.id, ids));
      await tx.delete(payrollRuns).where(inArray(payrollRuns.id, ids));
    }
    await tx.delete(payrollItems).where(eq(payrollItems.orgId, orgId));
    await tx
      .delete(commandResults)
      .where(inArray(commandResults.actorId, actors));
    await tx
      .delete(dayWorkClosures)
      .where(inArray(dayWorkClosures.employeeId, employeesIds));
    await tx.delete(appUsers).where(inArray(appUsers.id, actors));
    await deleteKnownSalaryProfiles(tx, employeesIds);
    await tx.delete(employees).where(inArray(employees.id, employeesIds));
    await tx
      .delete(organizations)
      .where(inArray(organizations.id, [orgId, otherOrg]));
  });
});

it("확정 급여와 전표를 대조하고 현재 귀속 조직 및 출력 권한과 재조회 버전을 검사한다", async () => {
  const owner = await resolveActorContext(manager);
  const other = await resolveActorContext(outsider);
  const self = await resolveActorContext(employeeActor);
  const employeeNo = a.employeeNo;
  await expect(readPayrollPayout(self, filter)).rejects.toMatchObject({
    status: 403,
  });
  await expect(readPayrollPayout(other, filter)).rejects.toMatchObject({
    status: 403,
  });
  const empty = await readPayrollPayout(owner, filter);
  expect(empty).toMatchObject({
    totals: { count: 0, net: "0" },
    mayDownload: false,
  });
  await expect(
    downloadPayrollPayout(
      owner,
      new URLSearchParams({ orgId, month, version: empty.version }),
    ),
  ).rejects.toMatchObject({ code: "PAYOUT_EMPTY" });
  await writePayroll(owner, {
    action: "saveItem",
    employeeNo,
    requestId: randomUUID(),
    rowVersion: null,
    code: "PAYOUT_TAX",
    name: "가상 공제",
    kind: "statutoryDeduction",
    enabled: true,
  });

  async function calculate(
    person: { employeeNo: string },
    ctx = owner,
    withDeduction = false,
  ) {
    return writePayroll(ctx, {
      action: "calculate",
      requestId: randomUUID(),
      employeeNo: person.employeeNo,
      month,
      rowVersion: null,
      payDate: "2025-11-25",
      statutoryVerification: "가상 외부 확인",
      amounts: withDeduction
        ? [{ code: "PAYOUT_TAX", amount: "50000", reason: "가상 납부명세" }]
        : [],
    });
  }
  async function finalize(person: { employeeNo: string }, ctx = owner) {
    return writePayroll(ctx, {
      action: "finalize",
      requestId: randomUUID(),
      employeeNo: person.employeeNo,
      month,
      rowVersion: 1,
      reviewed: true,
    });
  }

  const first = await calculate(a, owner, true);
  await calculate(b);
  await calculate(draft);
  await calculate(foreign, other);
  await finalize(foreign, other);
  await finalize(a);
  const earlier = await readPayrollPayout(owner, filter);
  expect(earlier).toMatchObject({
    mayDownload: true,
    totals: {
      count: 1,
      net: "2950000",
      ledgerPayable: "2950000",
      unmatched: 0,
    },
    rows: [
      {
        employeeNo: a.employeeNo,
        employeeName: a.name,
        net: "2950000",
        ledgerPayable: "2950000",
        journalNo: expect.stringMatching(/^JV-/),
        postingDate: "2025-11-30",
        reconciliation: "matched",
      },
    ],
  });

  await finalize(b);
  await db
    .update(employees)
    .set({ orgId: otherOrg })
    .where(eq(employees.id, a.id));
  const obsolete = new URLSearchParams({
    orgId,
    month,
    version: earlier.version,
  });
  await expect(downloadPayrollPayout(owner, obsolete)).rejects.toMatchObject({
    code: "PAYOUT_CHANGED",
  });
  const current = await readPayrollPayout(owner, filter);
  expect(current.rows.map((row) => row.employeeNo)).toEqual([
    a.employeeNo,
    b.employeeNo,
  ]);
  expect(current.totals).toMatchObject({
    count: 2,
    net: "5950000",
    ledgerPayable: "5950000",
  });
  const currentParams = new URLSearchParams({
    orgId,
    month,
    version: current.version,
  });
  await expect(
    downloadPayrollPayout(other, currentParams),
  ).rejects.toMatchObject({ status: 403 });
  const viewOnly = {
    ...owner,
    fieldGrants: {
      ...owner.fieldGrants,
      salary: { read: true, write: true, export: false },
    },
  };
  await expect(readPayrollPayout(viewOnly, filter)).resolves.toMatchObject({
    mayDownload: false,
  });
  await expect(
    downloadPayrollPayout(viewOnly, currentParams),
  ).rejects.toMatchObject({ status: 403 });
  await expect(
    downloadPayrollPayout(self, currentParams),
  ).rejects.toMatchObject({ status: 403 });

  const bytes = await downloadPayrollPayout(owner, currentParams);
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(Uint8Array.from(bytes).buffer);
  const sheet = workbook.getWorksheet("급여 지급 대사표")!;
  expect(sheet.getCell("D6").value).toBe(5950000);
  expect(sheet.getCell("A9").value).toBe(a.employeeNo);
  // 사원명 "=1+1"은 수식으로 해석되지 않도록 작은따옴표를 붙여 저장한다.
  expect(sheet.getCell("B9").value).toBe("'=1+1");
  expect(sheet.getCell("F9").value).toBe(2950000);
  expect(sheet.getCell("G9").value).toBe(current.rows[0].journalNo);
  expect(sheet.getCell("I10").value).toBe(3000000);
  const audits = await db
    .select()
    .from(auditEvents)
    .where(
      and(
        eq(auditEvents.actorId, manager),
        eq(auditEvents.action, "payroll.payout.export"),
        eq(auditEvents.outcome, "SUCCESS"),
      ),
    );
  expect(audits).toHaveLength(1);
  expect(audits[0].subjectIds).toEqual(
    expect.arrayContaining([orgId, first.id]),
  );

  const [cash] = await db
    .select({ id: financeAccounts.id })
    .from(financeAccounts)
    .where(eq(financeAccounts.code, "1010"));
  await db.insert(financeLedgerEntries).values({
    journalId: first.id,
    ordinal: 9,
    accountId: cash.id,
    debit: "1",
    credit: "0",
  });
  const discrepancy = await readPayrollPayout(owner, filter);
  expect(discrepancy).toMatchObject({
    mayDownload: false,
    totals: { unmatched: 1 },
    rows: [{ reconciliation: "mismatch" }, { reconciliation: "matched" }],
  });
  await expect(
    downloadPayrollPayout(
      owner,
      new URLSearchParams({ orgId, month, version: discrepancy.version }),
    ),
  ).rejects.toMatchObject({ code: "PAYOUT_NOT_RECONCILED" });
});
