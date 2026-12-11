import {
  deleteKnownSalaryProfiles,
  seedKnownSalaryProfiles,
} from "./payroll-fixtures";
import { randomUUID } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { resolveActorContext } from "../../packages/server/auth/context";
import { db } from "../../packages/server/db";
import {
  appUsers,
  auditEvents,
  commandResults,
  dayWorkClosures,
  employees,
  financeAccounts,
  organizations,
} from "../../packages/server/db/schema";
import {
  financeJournals,
  financeLedgerEntries,
} from "../../packages/server/finance/tables";
import { readPayrollPayout } from "../../packages/server/payroll/payout";
import {
  readPayroll,
  writePayroll,
} from "../../packages/server/payroll/service";
import {
  payrollItems,
  payrollRuns,
} from "../../packages/server/payroll/tables";
import {
  readPayrollTaxProfiles,
  writePayrollTaxProfile,
} from "../../packages/server/payroll-tax-profiles/service";
import { payrollTaxProfiles } from "../../packages/server/payroll-tax-profiles/tables";

const org = randomUUID();
const other = randomUUID();
const manager = randomUUID();
const outsider = randomUUID();
const employee = randomUUID();
const people = [manager, outsider, employee];
const number = employee.slice(0, 15);
const month = "2026-03";
const payDate = "2026-03-25";
const mealAccount = "59" + String(Date.now()).slice(-8);
const target = { employeeNo: number, month };
const manage = new URLSearchParams({ mode: "manage", ...target });
const profiles = new URLSearchParams({ employeeId: employee });
const schedule = {
  action: "schedule",
  employeeId: employee,
  effectiveFrom: "2026-03-01",
  familyCount: 4,
  eligibleChildren: 2,
  rate: 100,
  mealExempt: true,
  reason: "가상 원천징수 신고서",
};

beforeAll(async () => {
  await db.transaction(async (tx) => {
    await tx.insert(organizations).values(
      [org, other].map((id) => ({
        id,
        code: id.slice(0, 16),
        name: "과세 프로필 검사 조직",
      })),
    );
    for (const id of people) {
      const orgId = id === outsider ? other : org;
      await tx.insert(employees).values({
        id,
        orgId,
        employeeNo: id.slice(0, 15),
        name: "과세 프로필 검사 사원",
        hireDate: "2021-01-01",
        monthlySalary: "3450000.00",
      });
      await tx.insert(appUsers).values({
        id,
        employeeId: id,
        orgId,
        issuer: "payroll-tax-test",
        subject: id,
        roleCode: id === employee ? "ORG_MANAGER" : "HR_ADMIN",
        dataScope: "ORG",
      });
    }
    await seedKnownSalaryProfiles(tx, people);
    await tx
      .insert(financeAccounts)
      .values({ code: mealAccount, name: "검사 식대", type: "EXPENSE" });
    await tx.insert(dayWorkClosures).values({
      orgId: org,
      employeeId: employee,
      month,
      version: "c".repeat(64),
      closedBy: manager,
      days: [],
    });
  });
});

afterAll(async () => {
  await db.transaction(async (tx) => {
    await tx
      .delete(commandResults)
      .where(inArray(commandResults.actorId, people));
    const runs = await tx
      .select({ id: payrollRuns.id })
      .from(payrollRuns)
      .where(eq(payrollRuns.employeeId, employee));
    const ids = runs.map(({ id }) => id);
    if (ids.length) {
      await tx
        .delete(financeLedgerEntries)
        .where(inArray(financeLedgerEntries.journalId, ids));
      await tx.delete(financeJournals).where(inArray(financeJournals.id, ids));
    }
    await tx.delete(payrollRuns).where(eq(payrollRuns.employeeId, employee));
    await tx.delete(payrollItems).where(eq(payrollItems.orgId, org));
    await tx
      .delete(payrollTaxProfiles)
      .where(inArray(payrollTaxProfiles.employeeId, people));
    await tx
      .delete(dayWorkClosures)
      .where(eq(dayWorkClosures.employeeId, employee));
    await tx.delete(appUsers).where(inArray(appUsers.id, people));
    await deleteKnownSalaryProfiles(tx, people);
    await tx.delete(employees).where(inArray(employees.id, people));
    await tx
      .delete(organizations)
      .where(inArray(organizations.id, [org, other]));
    await tx
      .delete(financeAccounts)
      .where(eq(financeAccounts.code, mealAccount));
  });
});

it("과세 프로필은 급여 권한, 조직 범위, 요청 ID, 행 버전을 서버에서 판정한다", async () => {
  const managerCtx = await resolveActorContext(manager);
  const outsiderCtx = await resolveActorContext(outsider);
  const employeeCtx = await resolveActorContext(employee);
  const readOnly = {
    ...managerCtx,
    fieldGrants: { salary: { read: true, write: false, export: false } },
  };
  const requestId = randomUUID();
  await expect(
    writePayrollTaxProfile(employeeCtx, { ...schedule, requestId }),
  ).rejects.toMatchObject({ status: 403 });
  await expect(
    writePayrollTaxProfile(readOnly, { ...schedule, requestId }),
  ).rejects.toMatchObject({ status: 403 });
  await expect(
    writePayrollTaxProfile(outsiderCtx, { ...schedule, requestId }),
  ).rejects.toMatchObject({ status: 404 });
  await expect(
    writePayrollTaxProfile(managerCtx, {
      ...schedule,
      requestId,
      eligibleChildren: 4,
    }),
  ).rejects.toMatchObject({ status: 422 });
  const created = await writePayrollTaxProfile(managerCtx, {
    ...schedule,
    requestId,
  });
  await expect(
    writePayrollTaxProfile(managerCtx, { ...schedule, requestId }),
  ).resolves.toEqual(created);
  await expect(
    writePayrollTaxProfile(managerCtx, { ...schedule, requestId, rate: 120 }),
  ).rejects.toMatchObject({ code: "IDEMPOTENCY_KEY_REUSED" });
  await expect(
    writePayrollTaxProfile(managerCtx, {
      ...schedule,
      requestId: randomUUID(),
    }),
  ).rejects.toMatchObject({ status: 409 });

  await expect(
    readPayrollTaxProfiles(employeeCtx, profiles),
  ).rejects.toMatchObject({ status: 403 });
  await expect(
    readPayrollTaxProfiles(outsiderCtx, profiles),
  ).rejects.toMatchObject({ status: 404 });
  await expect(
    readPayrollTaxProfiles(readOnly, profiles),
  ).resolves.toMatchObject({
    canWrite: false,
    active: { id: created.id, canCancel: false },
  });
  await expect(
    readPayrollTaxProfiles(
      managerCtx,
      new URLSearchParams({ employeeId: employee, asOf: "2026-02-28" }),
    ),
  ).resolves.toMatchObject({ active: null, history: [{ id: created.id }] });

  const later = await writePayrollTaxProfile(managerCtx, {
    ...schedule,
    requestId: randomUUID(),
    effectiveFrom: "2026-04-01",
    familyCount: 2,
    eligibleChildren: 0,
  });
  const cancel = {
    action: "cancel",
    requestId: randomUUID(),
    profileId: later.id,
    rowVersion: later.rowVersion + 1,
    reason: "가상 신고서 철회",
  };
  await expect(
    writePayrollTaxProfile(managerCtx, cancel),
  ).rejects.toMatchObject({ status: 409 });
  await expect(
    writePayrollTaxProfile(outsiderCtx, {
      ...cancel,
      requestId: randomUUID(),
      rowVersion: later.rowVersion,
    }),
  ).rejects.toMatchObject({ status: 404 });
  await expect(
    writePayrollTaxProfile(managerCtx, {
      ...cancel,
      requestId: randomUUID(),
      rowVersion: later.rowVersion,
    }),
  ).resolves.toEqual({ id: later.id, rowVersion: later.rowVersion + 1 });
  const audits = await db
    .select({ action: auditEvents.action, outcome: auditEvents.outcome })
    .from(auditEvents)
    .where(
      and(
        eq(auditEvents.actorId, manager),
        inArray(auditEvents.action, [
          "payroll.taxProfile.schedule",
          "payroll.taxProfile.cancel",
          "payroll.taxProfile.read",
        ]),
      ),
    );
  expect(audits).toEqual(
    expect.arrayContaining([
      { action: "payroll.taxProfile.schedule", outcome: "SUCCESS" },
      { action: "payroll.taxProfile.schedule", outcome: "FAILED" },
      { action: "payroll.taxProfile.cancel", outcome: "SUCCESS" },
      { action: "payroll.taxProfile.read", outcome: "SUCCESS" },
    ]),
  );
});

it("지급일 과세 프로필로 소득세와 지방소득세를 계산하고 항목별 계정으로 전기한다", async () => {
  const managerCtx = await resolveActorContext(manager);
  const employeeCtx = await resolveActorContext(employee);
  const item = (code: string, name: string, kind: string, extra = {}) => ({
    action: "saveItem",
    requestId: randomUUID(),
    employeeNo: number,
    code,
    name,
    kind,
    enabled: true,
    rowVersion: null,
    ...extra,
  });
  await expect(
    writePayroll(
      managerCtx,
      item("TAX", "근로소득세", "statutoryDeduction", { accountCode: "2200" }),
    ),
  ).rejects.toMatchObject({ status: 422 });
  await expect(
    writePayroll(
      managerCtx,
      item("TAX", "근로소득세", "statutoryDeduction", { nonTaxable: "MEAL" }),
    ),
  ).rejects.toMatchObject({ status: 422 });
  await writePayroll(
    managerCtx,
    item("TAX", "근로소득세", "statutoryDeduction"),
  );
  await writePayroll(
    managerCtx,
    item("LOCAL_TAX", "지방소득세", "statutoryDeduction"),
  );
  await writePayroll(
    managerCtx,
    item("MEAL", "식대", "earning", {
      accountCode: mealAccount,
      nonTaxable: "MEAL",
    }),
  );
  await expect(readPayroll(managerCtx, manage)).resolves.toMatchObject({
    taxProfile: {
      effectiveFrom: "2026-03-01",
      familyCount: 4,
      eligibleChildren: 2,
      rate: 100,
      mealExempt: true,
    },
    items: expect.arrayContaining([
      expect.objectContaining({
        code: "MEAL",
        accountCode: mealAccount,
        nonTaxable: "MEAL",
      }),
    ]),
  });

  const calculate = {
    ...target,
    action: "calculate",
    requestId: randomUUID(),
    rowVersion: null,
    payDate,
    statutoryVerification: "",
    withholding: {
      source: "profile",
      itemCode: "TAX",
      localTaxItemCode: "LOCAL_TAX",
    },
    amounts: [{ code: "MEAL", amount: "250000", reason: "가상 식대" }],
  };
  await expect(
    writePayroll(managerCtx, {
      ...calculate,
      requestId: randomUUID(),
      withholding: { ...calculate.withholding, localTaxItemCode: "TAX" },
    }),
  ).rejects.toMatchObject({ status: 422 });
  const result = await writePayroll(managerCtx, calculate);
  await expect(writePayroll(managerCtx, calculate)).resolves.toEqual(result);
  // 지급 3,700,000원 중 비과세 식대 한도 200,000원을 빼면 과세 월급 3,500,000원이다.
  // 2026-03-01 세액표, 가족 4명, 자녀 2명, 100%: 소득세 3,510원, 지방소득세 350원.
  const calculated = await readPayroll(managerCtx, manage);
  expect(calculated).toMatchObject({
    withholdingEvidence: {
      source: "profile",
      itemCode: "TAX",
      incomeTax: "3510",
      taxableMonthly: "3500000",
      nonTaxableAmount: "200000",
      effectiveFrom: "2026-03-01",
      rate: 100,
    },
    localIncomeTaxEvidence: {
      itemCode: "LOCAL_TAX",
      incomeTaxItemCode: "TAX",
      incomeTax: "3510",
      amount: "350",
    },
    statement: {
      status: "calculated",
      gross: "3700000",
      deductions: "3860",
      net: "3696140",
      rowVersion: 1,
    },
  });
  if (calculated.mode !== "manage") throw Error("관리 화면이어야 합니다.");
  expect(calculated.statement?.amounts).toEqual([
    expect.objectContaining({ code: "BASE", accountCode: "5100" }),
    expect.objectContaining({ code: "MEAL", accountCode: mealAccount }),
    expect.objectContaining({
      code: "TAX",
      amount: "3510",
      accountCode: "2300",
    }),
    expect.objectContaining({
      code: "LOCAL_TAX",
      amount: "350",
      accountCode: "2310",
    }),
  ]);

  const manual = {
    ...calculate,
    requestId: randomUUID(),
    rowVersion: 1,
    withholding: {
      inputs: {
        taxableMonthly: "3500000",
        familyCount: 3,
        eligibleChildren: 1,
        rate: 100,
        regularResidentMain: true,
      },
      itemCode: "TAX",
      localTaxItemCode: "LOCAL_TAX",
      expectedTax: "",
      sourceSha256:
        "7b5acca8405fc40ddcc8524db65f067eb5eff267b5a8c2d1b2fde2c129490346",
    },
  };
  const { quoteWithholding } =
    await import("../../packages/server/payroll/withholding");
  manual.withholding.expectedTax = quoteWithholding(
    payDate,
    manual.withholding.inputs as never,
  ).incomeTax;
  await expect(writePayroll(managerCtx, manual)).rejects.toMatchObject({
    status: 422,
  });
  await writePayroll(managerCtx, {
    ...manual,
    withholding: { ...manual.withholding, overrideReason: "가상 수정 신고" },
  });
  await expect(readPayroll(managerCtx, manage)).resolves.toMatchObject({
    withholdingEvidence: {
      source: "manual",
      overrideReason: "가상 수정 신고",
      taxProfileId: expect.any(String),
    },
    statement: { rowVersion: 2 },
  });
  await writePayroll(managerCtx, {
    ...calculate,
    requestId: randomUUID(),
    rowVersion: 2,
  });

  const changed = await writePayrollTaxProfile(managerCtx, {
    ...schedule,
    requestId: randomUUID(),
    effectiveFrom: "2026-03-10",
    familyCount: 1,
    eligibleChildren: 0,
  });
  const finalize = {
    ...target,
    action: "finalize",
    reviewed: true,
    requestId: randomUUID(),
    rowVersion: 3,
  };
  await expect(writePayroll(managerCtx, finalize)).rejects.toMatchObject({
    status: 409,
    message: "과세 프로필이 변경되었습니다. 다시 계산하세요.",
  });
  await writePayrollTaxProfile(managerCtx, {
    action: "cancel",
    requestId: randomUUID(),
    profileId: changed.id,
    rowVersion: changed.rowVersion,
    reason: "가상 입력 오류",
  });
  const finalized = await writePayroll(managerCtx, {
    ...finalize,
    requestId: randomUUID(),
  });
  expect(finalized).toEqual({ id: result.id });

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
    .where(eq(financeLedgerEntries.journalId, result.id))
    .orderBy(financeLedgerEntries.ordinal);
  expect(ledger).toEqual([
    { code: "5100", debit: "3450000", credit: "0" },
    { code: mealAccount, debit: "250000", credit: "0" },
    { code: "2200", debit: "0", credit: "3696140" },
    { code: "2300", debit: "0", credit: "3510" },
    { code: "2310", debit: "0", credit: "350" },
  ]);
  await expect(
    readPayrollPayout(managerCtx, new URLSearchParams({ orgId: org, month })),
  ).resolves.toMatchObject({
    totals: { unmatched: 0, ledgerPayable: "3696140" },
    rows: [{ employeeNo: number, reconciliation: "matched" }],
  });

  const before = await db
    .select({ snapshot: payrollRuns.snapshot })
    .from(payrollRuns)
    .where(eq(payrollRuns.id, result.id));
  const overview = await readPayrollTaxProfiles(managerCtx, profiles);
  const used = overview.history.find(
    (row) => row.effectiveFrom === "2026-03-01" && row.status === "ACTIVE",
  )!;
  expect(used.canCancel).toBe(false);
  await expect(
    writePayrollTaxProfile(managerCtx, {
      action: "cancel",
      requestId: randomUUID(),
      profileId: used.id,
      rowVersion: used.rowVersion,
      reason: "확정 후 취소 시도",
    }),
  ).rejects.toMatchObject({ status: 409 });
  await writePayrollTaxProfile(managerCtx, {
    ...schedule,
    requestId: randomUUID(),
    effectiveFrom: "2026-03-02",
    familyCount: 1,
    eligibleChildren: 0,
    mealExempt: false,
  });
  await writePayroll(
    managerCtx,
    item("MEAL", "식대", "earning", {
      rowVersion: 1,
      accountCode: null,
      nonTaxable: null,
    }),
  );
  const after = await db
    .select({ snapshot: payrollRuns.snapshot })
    .from(payrollRuns)
    .where(eq(payrollRuns.id, result.id));
  expect(after).toEqual(before);
  await expect(readPayroll(managerCtx, manage)).resolves.toMatchObject({
    withholdingEvidence: { incomeTax: "3510", taxableMonthly: "3500000" },
    statement: { status: "finalized", net: "3696140" },
  });

  const self = await readPayroll(
    employeeCtx,
    new URLSearchParams({ mode: "self", month }),
  );
  expect(self).toMatchObject({
    mode: "self",
    taxProfile: {
      effectiveFrom: "2026-03-02",
      familyCount: 1,
      eligibleChildren: 0,
      rate: 100,
      mealExempt: false,
    },
    statement: {
      status: "finalized",
      amounts: expect.arrayContaining([
        expect.objectContaining({ code: "LOCAL_TAX", amount: "350" }),
      ]),
    },
  });
  expect(JSON.stringify(self)).not.toContain("가상 원천징수 신고서");
  expect(self).not.toHaveProperty("withholdingEvidence");
});
