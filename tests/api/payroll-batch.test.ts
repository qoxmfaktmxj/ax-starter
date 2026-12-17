import { randomUUID } from "node:crypto";
import { beforeAll, expect, it } from "vitest";
import { z } from "zod";
import type { WithholdingQuote } from "../../packages/contracts/payroll-withholding";
import { db, type Client } from "./harness";
import { seedKnownSalaryProfiles, payrollRequest } from "./fixtures/payroll";
import {
  payrollRunFixture,
  checkPayrollCommand,
  readPayroll,
  readPayrollRegister,
  writePayroll,
  reused,
} from "./fixtures/payroll-runs";

const f = payrollRunFixture("APIROW77", 4);
const { orgId, otherOrg } = f;
const [first, second, blocked, foreign] = f.people;
const month = "2025-08",
  later = "2025-09",
  collision = "2025-10",
  withholdMonth = "2026-02";
let manager: Awaited<ReturnType<typeof f.user>>,
  outsider: typeof manager,
  reviewer: typeof manager,
  closer: typeof manager;
beforeAll(async () => {
  const period = await db.query(
    "select id from finance_periods where month=any($1)",
    [[month, later, collision, withholdMonth]],
  );
  expect(period.rows, "이미 사용 중인 회계 기간").toEqual([]);
  for (const person of f.people)
    await f.add(
      person,
      "일괄 급여 검사 사원",
      person === foreign ? otherOrg : orgId,
    );
  await seedKnownSalaryProfiles(f.created);
  manager = await f.user("manager", "HR_ADMIN", "ORG");
  reviewer = await f.user("review", "FINANCE_MANAGER", "ALL");
  closer = await f.user("close", "PLATFORM_ADMIN", "ALL");
  outsider = await f.user(
    "member",
    "PURCHASE_REQUESTER",
    "SELF",
    orgId,
    first.id,
  );
  for (const period of [month, later, collision, withholdMonth])
    for (const person of [first, second])
      await f.close(person.id, period, manager.actorId);
});
const periodResult = z.strictObject({ id: z.uuid(), rowVersion: z.int() });
const reviewFinancePeriod = async (client: Client, body: unknown) =>
  periodResult.parse(
    await payrollRequest(client, "/api/finance/periods", body),
  );
const closeFinancePeriod = async (client: Client, body: unknown) =>
  periodResult.parse(
    await payrollRequest(client, "/api/finance/periods/close", body),
  );
const readWithholdingQuote = async (client: Client, body: unknown) =>
  (await payrollRequest(
    client,
    "/api/payroll/withholding",
    body,
  )) as WithholdingQuote;
const journals = async (ids: string[]) =>
  (await db.query("select id from finance_journals where id=any($1)", [ids]))
    .rows;
async function expectUnfinalized(ids: string[]) {
  const { rows } = await db.query(
    "select row_version,finalized_at from payroll_runs where id=any($1)",
    [ids],
  );
  expect(rows).toEqual(ids.map(() => ({ row_version: 1, finalized_at: null })));
}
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
  const ctx = manager.client;
  const self = outsider.client;
  const filter = new URLSearchParams({ orgId, month });
  await expect(readPayrollRegister(self, filter)).rejects.toMatchObject({
    status: 403,
  });
  await expect(
    readPayrollRegister(ctx, new URLSearchParams({ orgId: otherOrg, month })),
  ).rejects.toMatchObject({ status: 403 });
  await expect(
    readPayrollRegister(ctx, new URLSearchParams({ month })),
  ).resolves.toMatchObject({
    orgId: null,
    rows: [],
    organizations: [{ id: orgId }],
  });
  await expect(
    readPayrollRegister(ctx, new URLSearchParams({ orgId, month, page: "2" })),
  ).resolves.toMatchObject({ page: 2, rows: [], hasNext: false });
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
  expect(await journals([a.id, b.id])).toEqual([]);
  const result = await writePayroll(ctx, selection);
  await expect(
    writePayroll(ctx, {
      ...selection,
      rows: selection.rows.map((row) => ({
        ...row,
        employeeNo: " " + row.employeeNo + " ",
      })),
    }),
  ).resolves.toEqual(result);
  await expect(
    writePayroll(ctx, { ...selection, rows: [...selection.rows].reverse() }),
  ).rejects.toMatchObject(reused);
  await checkPayrollCommand(manager.actorId, selection, result);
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
  expect(await journals([a.id, b.id])).toHaveLength(2);
  expect(
    (await readPayrollRegister(ctx, filter)).rows.every(
      (row) => row.status === "finalized",
    ),
  ).toBe(true);
});

it("공통 회계 월마감이 먼저 확정되면 급여 초안과 전표 모두 그대로 유지된다", async () => {
  const ctx = manager.client;
  const accounting = reviewer.client;
  const approver = closer.client;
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
  expect(await journals([a.id, b.id])).toEqual([]);
  await expectUnfinalized([a.id, b.id]);
});

it("두 번째 전표 저장에서 충돌하면 첫 번째 전표와 급여 확정도 롤백된다", async () => {
  const ctx = manager.client;
  const ordered = [first, second].sort((a, b) => a.id.localeCompare(b.id));
  const a = await writePayroll(
    ctx,
    calculate(ordered[0].employeeNo, collision),
  );
  const b = await writePayroll(
    ctx,
    calculate(ordered[1].employeeNo, collision),
  );
  await db.query(
    "insert into finance_journals(id,posting_date,description,lines) values ($1,$2,'가상 중복 원천 ID','[]')",
    [b.id, collision + "-31"],
  );
  const command = batch(collision);
  await expect(writePayroll(ctx, command)).rejects.toMatchObject({
    code: "ALREADY_POSTED",
    message: expect.stringContaining(ordered[1].employeeNo),
  });
  expect(await journals([a.id])).toEqual([]);
  await expectUnfinalized([a.id, b.id]);
  expect(
    (
      await db.query(
        "select id from finance_ledger_entries where journal_id=any($1)",
        [[a.id, b.id]],
      )
    ).rows,
  ).toEqual([]);
  expect(
    (
      await db.query(
        "select result from command_results where actor_id=$1 and operation='payroll.finalizeBatch' and idempotency_key=$2",
        [manager.actorId, command.requestId],
      )
    ).rows,
  ).toEqual([]);
  expect(
    (
      await db.query(
        "select id from audit_events where actor_id=$1 and action='finance.source.post' and outcome='SUCCESS' and subject_ids->>0=any($2)",
        [manager.actorId, [a.id, b.id]],
      )
    ).rows,
  ).toEqual([]);
  await db.query(
    "delete from finance_journals where id=$1 and posted_at is null",
    [b.id],
  );
  await expect(writePayroll(ctx, command)).resolves.toEqual({
    id: command.requestId,
    finalizedIds: [a.id, b.id],
  });
});

it("지급일 공식 세액을 반영하고 가족 입력은 확정본과 본인 명세에 남기지 않는다", async () => {
  const ctx = manager.client;
  const self = outsider.client;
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
  await checkPayrollCommand(manager.actorId, change, run, quote);
  const [saved] = (
    await db.query("select snapshot from payroll_runs where id=$1", [run.id])
  ).rows;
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
