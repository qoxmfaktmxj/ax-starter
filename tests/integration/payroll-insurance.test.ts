import {
  deleteKnownSalaryProfiles,
  seedKnownSalaryProfiles,
} from "./payroll-fixtures";
import { randomUUID } from "node:crypto";
import { eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { resolveActorContext } from "../../packages/server/auth/context";
import { db } from "../../packages/server/db";
import {
  appUsers,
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
import { payrollInsuranceNotices } from "../../packages/server/payroll/insurance-tables";
import { readPayrollPayout } from "../../packages/server/payroll/payout";
import {
  readPayroll,
  readPayrollRegister,
  writePayroll,
} from "../../packages/server/payroll/service";
import {
  payrollItems,
  payrollRuns,
} from "../../packages/server/payroll/tables";

const orgId = randomUUID(),
  otherOrg = randomUUID(),
  hr = randomUUID(),
  staff = randomUUID(),
  outsider = randomUUID();
const ids = [hr, staff, outsider];
const employeeNo = "IN" + staff.slice(0, 12);
const month = "2025-03";
const manage = new URLSearchParams({ mode: "manage", employeeNo, month });
const request = () => ({ requestId: randomUUID() });

beforeAll(async () => {
  await db.transaction(async (tx) => {
    await tx.insert(organizations).values(
      [orgId, otherOrg].map((id) => ({
        id,
        code: id.slice(0, 12),
        name: "보험 고지 검사 조직",
      })),
    );
    await tx.insert(employees).values(
      ids.map((id) => ({
        id,
        orgId: id === outsider ? otherOrg : orgId,
        employeeNo: id === staff ? employeeNo : id.slice(0, 16),
        name: "합성 보험 검사 사원",
        hireDate: "2022-01-01",
        monthlySalary: "3200000",
      })),
    );
    await tx.insert(appUsers).values(
      ids.map((id) => ({
        id,
        employeeId: id,
        orgId: id === outsider ? otherOrg : orgId,
        issuer: "payroll-insurance-int",
        subject: id,
        roleCode: id === staff ? "PURCHASE_REQUESTER" : "HR_ADMIN",
        dataScope: id === staff ? "SELF" : "ORG",
      })),
    );
    await tx.insert(dayWorkClosures).values({
      orgId,
      employeeId: staff,
      month,
      days: [],
      version: "c".repeat(64),
      closedBy: hr,
    });
    await seedKnownSalaryProfiles(tx, ids);
  });
});
afterAll(async () => {
  await db.transaction(async (tx) => {
    const runs = await tx
      .select({ id: payrollRuns.id })
      .from(payrollRuns)
      .where(eq(payrollRuns.employeeId, staff));
    if (runs.length) {
      const journalIds = runs.map((run) => run.id);
      await tx
        .delete(financeLedgerEntries)
        .where(inArray(financeLedgerEntries.journalId, journalIds));
      await tx
        .delete(financeJournals)
        .where(inArray(financeJournals.id, journalIds));
    }
    await tx.delete(payrollRuns).where(eq(payrollRuns.employeeId, staff));
    await tx
      .delete(payrollInsuranceNotices)
      .where(eq(payrollInsuranceNotices.employeeId, staff));
    await tx.delete(payrollItems).where(eq(payrollItems.orgId, orgId));
    await tx.delete(commandResults).where(inArray(commandResults.actorId, ids));
    await tx
      .delete(dayWorkClosures)
      .where(eq(dayWorkClosures.employeeId, staff));
    await tx.delete(appUsers).where(inArray(appUsers.id, ids));
    await deleteKnownSalaryProfiles(tx, ids);
    await tx.delete(employees).where(inArray(employees.id, ids));
    await tx
      .delete(organizations)
      .where(inArray(organizations.id, [orgId, otherOrg]));
  });
});

it("확인 보험 고지를 선택하고 이전 버전 확정을 거절하며 음수 순공제를 대사한다", async () => {
  const manager = await resolveActorContext(hr);
  const employee = await resolveActorContext(staff);
  const foreign = await resolveActorContext(outsider);
  const pension = {
    ...request(),
    action: "saveInsuranceNotice",
    employeeNo,
    month,
    kind: "pension",
    rowVersion: null,
    confirmed: true,
    basisAmount: "1500000",
    reference: "합성 연금 고지서",
    ordinaryAmount: "70000",
    adjustments: [
      {
        sourceMonth: "2025-01",
        amount: "-200000",
        reference: "합성 정산번호 P1",
      },
    ],
  };
  await expect(writePayroll(employee, pension)).rejects.toMatchObject({
    status: 403,
  });
  await expect(writePayroll(foreign, pension)).rejects.toMatchObject({
    status: 404,
  });
  await expect(
    writePayroll(manager, {
      ...pension,
      adjustments: [
        { sourceMonth: "2025-04", amount: "-200000", reference: "가상" },
      ],
    }),
  ).rejects.toMatchObject({ status: 422 });
  const first = await writePayroll(manager, pension);
  const health = await writePayroll(manager, {
    ...pension,
    ...request(),
    kind: "health",
    basisAmount: "850000",
    ordinaryAmount: "30000",
    adjustments: [],
    reference: "합성 건강보험 고지서",
  });
  await expect(writePayroll(manager, pension)).resolves.toEqual(first);
  await expect(readPayroll(manager, manage)).resolves.toMatchObject({
    insuranceNotices: expect.arrayContaining([
      expect.objectContaining({
        id: first.id,
        totalAmount: "-130000",
        basisAmount: "1500000",
        rowVersion: 1,
      }),
      expect.objectContaining({
        id: health.id,
        totalAmount: "30000",
        basisAmount: "850000",
        rowVersion: 1,
      }),
    ]),
  });
  for (const [code, name] of [
    ["PEN_NOTICE", "국민연금"],
    ["HLT_NOTICE", "건강보험"],
    ["MANUAL_TAX", "가상 수기 원천세"],
  ])
    await writePayroll(manager, {
      ...request(),
      action: "saveItem",
      employeeNo,
      code,
      name,
      kind: "statutoryDeduction",
      enabled: true,
      rowVersion: null,
    });
  const prepare = {
    ...request(),
    action: "calculate",
    employeeNo,
    month,
    rowVersion: null,
    payDate: "2025-04-05",
    statutoryVerification: "",
    amounts: [],
    insurance: [
      { noticeId: first.id, itemCode: "PEN_NOTICE" },
      { noticeId: health.id, itemCode: "HLT_NOTICE" },
    ],
  };
  await expect(
    writePayroll(manager, {
      ...prepare,
      amounts: [
        { code: "PEN_NOTICE", amount: "1000", reason: "같은 항목 중복" },
      ],
    }),
  ).rejects.toMatchObject({ status: 422 });
  await expect(
    writePayroll(manager, {
      ...prepare,
      insurance: [
        ...prepare.insurance,
        { noticeId: first.id, itemCode: "MANUAL_TAX" },
      ],
    }),
  ).rejects.toMatchObject({ status: 422 });
  const run = await writePayroll(manager, prepare);
  const second = await writePayroll(manager, {
    ...pension,
    ...request(),
    rowVersion: 1,
    adjustments: [
      {
        sourceMonth: "2025-01",
        amount: "-250000",
        reference: "합성 정산번호 P2",
      },
    ],
  });
  expect(second.id).not.toBe(first.id);
  const finalized = {
    ...request(),
    action: "finalize",
    employeeNo,
    month,
    rowVersion: 1,
    reviewed: true,
  };
  await expect(writePayroll(manager, finalized)).rejects.toMatchObject({
    status: 409,
  });
  const register = await readPayrollRegister(
    manager,
    new URLSearchParams({ orgId, month }),
  );
  expect(register.rows).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ employeeNo, status: "stale" }),
    ]),
  );
  await expect(
    writePayroll(manager, { ...prepare, ...request(), rowVersion: 1 }),
  ).rejects.toMatchObject({ status: 409 });
  const recalc = {
    ...prepare,
    ...request(),
    rowVersion: 1,
    insurance: [
      { noticeId: second.id, itemCode: "PEN_NOTICE" },
      { noticeId: health.id, itemCode: "HLT_NOTICE" },
    ],
    amounts: [
      { code: "MANUAL_TAX", amount: "10000", reason: "가상 수기 세금" },
    ],
  };
  await expect(writePayroll(manager, recalc)).rejects.toMatchObject({
    status: 422,
  });
  await expect(
    writePayroll(manager, {
      ...recalc,
      statutoryVerification: "가상 원천세 검증",
    }),
  ).resolves.toEqual(run);
  await writePayroll(manager, { ...finalized, rowVersion: 2 });
  await expect(
    writePayroll(manager, { ...pension, ...request(), rowVersion: 2 }),
  ).rejects.toMatchObject({ status: 409, code: "PAYROLL_INSURANCE_FINALIZED" });
  expect(
    await db
      .select()
      .from(payrollInsuranceNotices)
      .where(eq(payrollInsuranceNotices.employeeId, staff)),
  ).toHaveLength(3);
  const [saved] = await db
    .select()
    .from(payrollRuns)
    .where(eq(payrollRuns.id, run.id));
  expect(saved.snapshot).toMatchObject({
    deductions: "-140000",
    net: "3340000",
    insuranceEvidence: expect.arrayContaining([
      expect.objectContaining({
        notice: expect.objectContaining({
          id: second.id,
          rowVersion: 2,
          ordinaryAmount: "70000",
          totalAmount: "-180000",
        }),
      }),
    ]),
  });
  const self = await readPayroll(
    employee,
    new URLSearchParams({ mode: "self", month }),
  );
  expect(self).toMatchObject({
    statement: {
      status: "finalized",
      net: "3340000",
      amounts: expect.arrayContaining([
        expect.objectContaining({
          code: "PEN_NOTICE",
          amount: "-180000",
          reason: "사회보험 고지 반영",
        }),
      ]),
    },
  });
  expect(JSON.stringify(self)).not.toMatch(
    /insuranceEvidence|insuranceNotices|합성 정산번호|basisAmount/,
  );

  const ledger = await db
    .select({
      code: financeAccounts.code,
      debit: financeLedgerEntries.debit,
      credit: financeLedgerEntries.credit,
    })
    .from(financeLedgerEntries)
    .innerJoin(
      financeAccounts,
      eq(financeAccounts.id, financeLedgerEntries.accountId),
    )
    .where(eq(financeLedgerEntries.journalId, run.id))
    .orderBy(financeLedgerEntries.ordinal);
  expect(ledger).toEqual([
    { code: "5100", debit: "3200000", credit: "0" },
    { code: "2200", debit: "0", credit: "3340000" },
    { code: "2300", debit: "140000", credit: "0" },
  ]);
  expect(
    await readPayrollPayout(manager, new URLSearchParams({ orgId, month })),
  ).toMatchObject({
    mayDownload: true,
    totals: { unmatched: 0, deductions: "-140000", ledgerPayable: "3340000" },
    rows: [{ employeeNo, net: "3340000", reconciliation: "matched" }],
  });
});
