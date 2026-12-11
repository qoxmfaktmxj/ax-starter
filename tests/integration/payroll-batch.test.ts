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
  closeFinancePeriod,
  reviewFinancePeriod,
} from "../../packages/server/finance/periods";
import {
  financeJournals,
  financeLedgerEntries,
  financePeriods,
} from "../../packages/server/finance/tables";
import {
  readPayroll,
  readPayrollRegister,
  writePayroll,
} from "../../packages/server/payroll/service";
import {
  payrollItems,
  payrollRuns,
} from "../../packages/server/payroll/tables";
import { readWithholdingQuote } from "../../packages/server/payroll/withholding";

const orgId = randomUUID(),
  otherOrg = randomUUID();
const manager = randomUUID(),
  reviewer = randomUUID(),
  closer = randomUUID(),
  outsider = randomUUID();
const actors = [manager, reviewer, closer, outsider];
const people = ["01", "02", "03", "04"].map((suffix) => ({
  id: randomUUID(),
  employeeNo: "PB" + orgId.slice(0, 6) + suffix,
}));
const [first, second, blocked, foreign] = people;
const month = "2025-08",
  later = "2025-09",
  collision = "2025-10",
  withholdMonth = "2026-02";

beforeAll(async () => {
  await db.transaction(async (tx) => {
    await tx.insert(organizations).values(
      [orgId, otherOrg].map((id) => ({
        id,
        code: id.slice(0, 12),
        name: "일괄 급여 검사 조직",
      })),
    );
    await tx.insert(employees).values(
      people.map((person) => ({
        ...person,
        orgId: person.id === foreign.id ? otherOrg : orgId,
        name: "일괄 급여 검사 사원",
        hireDate: "2021-01-01",
        monthlySalary: "3200000",
      })),
    );
    await tx.insert(appUsers).values(
      [
        { id: manager, roleCode: "HR_ADMIN", dataScope: "ORG", orgId },
        { id: reviewer, roleCode: "FINANCE_MANAGER", dataScope: "ALL" },
        { id: closer, roleCode: "PLATFORM_ADMIN", dataScope: "ALL" },
        {
          id: outsider,
          roleCode: "PURCHASE_REQUESTER",
          dataScope: "SELF",
          orgId,
          employeeId: first.id,
        },
      ].map((actor) => ({
        ...actor,
        issuer: "payroll-batch-test",
        subject: actor.id,
      })),
    );
    await tx.insert(dayWorkClosures).values(
      [month, later, collision, withholdMonth].flatMap((period) =>
        [first, second].map((person) => ({
          orgId,
          employeeId: person.id,
          month: period,
          version: "a".repeat(64),
          closedBy: manager,
          days: [],
        })),
      ),
    );
    await seedKnownSalaryProfiles(
      tx,
      people.map((person) => person.id),
    );
  });
});
afterAll(async () => {
  await db.transaction(async (tx) => {
    const staff = people.map((person) => person.id);
    const runs = await tx
      .select({ id: payrollRuns.id })
      .from(payrollRuns)
      .where(inArray(payrollRuns.employeeId, staff));
    if (runs.length) {
      const ids = runs.map((run) => run.id);
      await tx
        .delete(financeLedgerEntries)
        .where(inArray(financeLedgerEntries.journalId, ids));
      await tx.delete(financeJournals).where(inArray(financeJournals.id, ids));
      await tx.delete(payrollRuns).where(inArray(payrollRuns.id, ids));
    }
    await tx
      .delete(financePeriods)
      .where(eq(financePeriods.reviewedBy, reviewer));
    await tx
      .delete(commandResults)
      .where(inArray(commandResults.actorId, actors));
    await tx
      .delete(dayWorkClosures)
      .where(inArray(dayWorkClosures.employeeId, staff));
    await tx.delete(payrollItems).where(eq(payrollItems.orgId, orgId));
    await tx.delete(appUsers).where(inArray(appUsers.id, actors));
    await deleteKnownSalaryProfiles(tx, staff);
    await tx.delete(employees).where(inArray(employees.id, staff));
    await tx
      .delete(organizations)
      .where(inArray(organizations.id, [orgId, otherOrg]));
  });
});

const review = (person: { employeeNo: string }, rowVersion = 1) => ({
  employeeNo: person.employeeNo,
  rowVersion,
  reviewed: true,
});
const calculate = (
  employeeNo: string,
  period: string,
  rowVersion: number | null = null,
) => ({
  employeeNo,
  action: "calculate",
  requestId: randomUUID(),
  month: period,
  payDate: period + "-25",
  rowVersion,
  statutoryVerification: "가상 세액 검증표 " + period,
  amounts: [],
});
const batch = (period: string) => ({
  orgId,
  month: period,
  action: "finalizeBatch",
  requestId: randomUUID(),
  rows: [review(second), review(first)],
});

it("조직 대장과 근태 마감 필터를 제한하고 검토본 일괄 확정을 재전송해도 전표가 한 번만 저장된다", async () => {
  const ctx = await resolveActorContext(manager);
  const self = await resolveActorContext(outsider);
  const filter = new URLSearchParams({ orgId, month });
  await expect(readPayrollRegister(self, filter)).rejects.toMatchObject({
    status: 403,
  });
  await expect(
    readPayrollRegister(ctx, new URLSearchParams({ orgId: otherOrg, month })),
  ).rejects.toMatchObject({ status: 403 });
  const uncalculated = await readPayrollRegister(ctx, filter);
  expect(
    uncalculated.rows.map(({ employeeNo, status }) => ({ employeeNo, status })),
  ).toEqual([
    { employeeNo: first.employeeNo, status: "uncalculated" },
    { employeeNo: second.employeeNo, status: "uncalculated" },
    { employeeNo: blocked.employeeNo, status: "blocked" },
  ]);
  filter.set("closedOnly", "1");
  expect((await readPayrollRegister(ctx, filter)).rows).toHaveLength(2);
  const a = await writePayroll(ctx, calculate(first.employeeNo, month));
  const b = await writePayroll(ctx, calculate(second.employeeNo, month));
  const selection = batch(month);
  await expect(
    writePayroll(ctx, { ...selection, rows: [review(first), review(first)] }),
  ).rejects.toMatchObject({ status: 422 });
  await expect(writePayroll(self, selection)).rejects.toMatchObject({
    status: 403,
  });
  await expect(
    writePayroll(ctx, { ...selection, rows: [review(first), review(foreign)] }),
  ).rejects.toMatchObject({ status: 404 });
  await expect(
    writePayroll(ctx, {
      ...selection,
      rows: [review(first), review(second, 2)],
    }),
  ).rejects.toMatchObject({
    status: 409,
    message: expect.stringContaining(second.employeeNo),
  });
  expect(
    await db
      .select()
      .from(financeJournals)
      .where(inArray(financeJournals.id, [a.id, b.id])),
  ).toEqual([]);
  const result = await writePayroll(ctx, selection);
  expect(result).toEqual({
    id: selection.requestId,
    finalizedIds: expect.arrayContaining([a.id, b.id]),
  });
  await expect(writePayroll(ctx, selection)).resolves.toEqual(result);
  await expect(
    writePayroll(ctx, { ...selection, rows: [review(second)] }),
  ).rejects.toMatchObject({ code: "IDEMPOTENCY_KEY_REUSED" });
  await expect(
    writePayroll(ctx, { ...selection, requestId: randomUUID() }),
  ).rejects.toMatchObject({ status: 409 });
  expect(
    await db
      .select()
      .from(financeJournals)
      .where(inArray(financeJournals.id, [a.id, b.id])),
  ).toHaveLength(2);
  expect(
    (await readPayrollRegister(ctx, filter)).rows.every(
      (row) => row.status === "finalized",
    ),
  ).toBe(true);
});

it("공통 회계 월마감이 먼저 확정되면 급여 초안과 전표 모두 그대로 유지된다", async () => {
  const ctx = await resolveActorContext(manager);
  const accounting = await resolveActorContext(reviewer);
  const approver = await resolveActorContext(closer);
  const a = await writePayroll(ctx, calculate(first.employeeNo, later));
  const b = await writePayroll(ctx, calculate(second.employeeNo, later));
  const reviewed = await reviewFinancePeriod(accounting, {
    month: later,
    requestId: randomUUID(),
  });
  await closeFinancePeriod(approver, {
    month: later,
    rowVersion: reviewed.rowVersion,
    requestId: randomUUID(),
  });
  await expect(
    readPayrollRegister(ctx, new URLSearchParams({ orgId, month: later })),
  ).resolves.toMatchObject({ financeClosed: true });
  await expect(writePayroll(ctx, batch(later))).rejects.toMatchObject({
    code: "PERIOD_CLOSED",
  });
  expect(
    await db
      .select()
      .from(financeJournals)
      .where(inArray(financeJournals.id, [a.id, b.id])),
  ).toEqual([]);
  expect(
    (
      await db
        .select()
        .from(payrollRuns)
        .where(inArray(payrollRuns.id, [a.id, b.id]))
    ).every((run) => run.finalizedAt === null),
  ).toBe(true);
});

it("두 번째 전표 저장에서 충돌하면 첫 번째 전표와 급여 확정도 롤백된다", async () => {
  const ctx = await resolveActorContext(manager);
  const ordered = [first, second].sort((a, b) => a.id.localeCompare(b.id));
  const a = await writePayroll(
    ctx,
    calculate(ordered[0].employeeNo, collision),
  );
  const b = await writePayroll(
    ctx,
    calculate(ordered[1].employeeNo, collision),
  );
  await db.insert(financeJournals).values({
    id: b.id,
    postingDate: collision + "-31",
    description: "가상 중복 원천 ID",
    lines: [],
  });
  const command = batch(collision);
  await expect(writePayroll(ctx, command)).rejects.toMatchObject({
    code: "ALREADY_POSTED",
    message: expect.stringContaining(ordered[1].employeeNo),
  });
  expect(
    await db.select().from(financeJournals).where(eq(financeJournals.id, a.id)),
  ).toEqual([]);
  const runs = await db
    .select()
    .from(payrollRuns)
    .where(inArray(payrollRuns.id, [a.id, b.id]));
  expect(
    runs.every((run) => run.rowVersion === 1 && run.finalizedAt === null),
  ).toBe(true);
  await db.delete(financeJournals).where(eq(financeJournals.id, b.id));
  await expect(writePayroll(ctx, command)).resolves.toEqual({
    id: command.requestId,
    finalizedIds: [a.id, b.id],
  });
});

it("지급일 공식 세액을 반영하고 가족 입력은 확정본과 본인 명세에 남기지 않는다", async () => {
  const ctx = await resolveActorContext(manager);
  const self = await resolveActorContext(outsider);
  const employeeNo = first.employeeNo;
  const payDate = "2026-03-01";
  const inputs = {
    taxableMonthly: "3500000",
    familyCount: 4,
    eligibleChildren: 2,
    rate: 100,
    regularResidentMain: true,
  };
  await expect(
    readWithholdingQuote(self, { payDate, inputs }),
  ).rejects.toMatchObject({ status: 403 });
  const quote = await readWithholdingQuote(ctx, { payDate, inputs });
  expect(quote).toMatchObject({ incomeTax: "3510", effectiveFrom: payDate });
  for (const [code, name, kind] of [
    ["WITHHOLDING_NTS", "근로소득세", "statutoryDeduction"],
    ["WITHHOLDING_INS", "가상 보험료", "statutoryDeduction"],
    ["WITHHOLDING_PAY", "가상 정기수당", "earning"],
  ])
    await writePayroll(ctx, {
      action: "saveItem",
      requestId: randomUUID(),
      employeeNo,
      code,
      name,
      kind,
      enabled: true,
      rowVersion: null,
    });
  const change = {
    ...calculate(employeeNo, withholdMonth),
    payDate,
    statutoryVerification: "가상 보험료 납부내역",
    amounts: [
      { code: "WITHHOLDING_PAY", amount: "300000", reason: "정기수당" },
      { code: "WITHHOLDING_INS", amount: "5000", reason: "보험료 확인" },
    ],
    withholding: {
      inputs,
      itemCode: "WITHHOLDING_NTS",
      expectedTax: quote.incomeTax,
      sourceSha256: quote.sourceSha256,
    },
  };
  await expect(
    writePayroll(ctx, {
      ...change,
      withholding: { ...change.withholding, expectedTax: "20180" },
    }),
  ).rejects.toMatchObject({ status: 409 });
  await expect(
    writePayroll(ctx, { ...change, statutoryVerification: "" }),
  ).rejects.toMatchObject({ status: 422 });
  await expect(
    writePayroll(ctx, {
      ...change,
      amounts: [
        ...change.amounts,
        { code: "WITHHOLDING_NTS", amount: "1000", reason: "중복" },
      ],
    }),
  ).rejects.toMatchObject({ status: 422 });
  const run = await writePayroll(ctx, change);
  expect(await writePayroll(ctx, change)).toEqual(run);
  const [saved] = await db
    .select()
    .from(payrollRuns)
    .where(eq(payrollRuns.id, run.id));
  expect(saved.snapshot).toMatchObject({
    net: "3491490",
    withholdingEvidence: {
      itemCode: "WITHHOLDING_NTS",
      incomeTax: "3510",
      effectiveFrom: payDate,
    },
  });
  expect(JSON.stringify(saved.snapshot)).not.toMatch(
    /familyCount|eligibleChildren|taxableMonthly/,
  );
  await writePayroll(ctx, {
    action: "finalize",
    requestId: randomUUID(),
    employeeNo,
    month: withholdMonth,
    rowVersion: 1,
    reviewed: true,
  });
  const mine = await readPayroll(
    self,
    new URLSearchParams({ mode: "self", month: withholdMonth }),
  );
  expect(mine).toMatchObject({
    statement: { net: "3491490", status: "finalized" },
  });
  expect(JSON.stringify(mine)).not.toMatch(
    /familyCount|eligibleChildren|withholdingEvidence|sourceSha256/,
  );
});
