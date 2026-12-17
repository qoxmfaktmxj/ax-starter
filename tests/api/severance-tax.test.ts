import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import type { SeveranceStoredDraft } from "../../packages/contracts/severance-workspace";
import { db } from "./harness";
import {
  changeSeverance,
  expectSeverance,
  invalidSeverance,
  payoutAccounts,
  readSeverance,
  RetireFixture,
  seedRetirement,
  severanceReused,
  type User,
} from "./fixtures/retirement";
import { documentNumber } from "../../packages/core/document-number";

const f = new RetireFixture("APISVT");
const settled = randomUUID(),
  pending = randomUUID(),
  lead = randomUUID();
const sorted = [randomUUID(), randomUUID()].sort();
const caseIds = { settled: sorted[0], pending: sorted[1] };
const closedMonth = "2091-03",
  lastDay = "2026-01-15";
let primary: User, alternate: User, boss: User;
function snapshot(finalized: boolean): SeveranceStoredDraft {
  return {
    hireDate: "2023-03-02",
    retiredOn: lastDay,
    sourceVersion: "a".repeat(64),
    payrollOrigins: [],
    evidence: {
      plan: "STATUTORY",
      continuityConfirmed: true,
      serviceEvidenceRef: "합성 근속 확인",
      scheduledMinutes4Weeks: 9600,
      stableWorkingHours: true,
      wagePeriods: [],
      excludedPeriods: [],
      bonus: null,
      annualLeaveAllowance: null,
      ordinaryDailyWage: null,
    },
    result: {
      status: finalized ? "CALCULATED" : "REVIEW_REQUIRED",
      serviceDays: 1051,
      eventDate: "2026-01-16",
      periodStart: "2025-10-16",
      periodEnd: lastDay,
      baseDays: 92,
      excludedDays: 0,
      averageDays: 92,
      ordinaryPeriodWages: "7080000",
      excludedWages: "0",
      bonusIncluded: "0.00",
      annualLeaveAllowanceIncluded: "0.00",
      averageDailyWage: "76956.52",
      ordinaryDailyWage: null,
      basis: "AVERAGE",
      grossWon: "7868434",
      issues: [],
      ruleVersion: "KR-STATUTORY-SEVERANCE-2026-12-v2",
    },
  };
}

beforeAll(async () => {
  expect(
    (
      await db.query("select id from finance_periods where month=$1", [
        closedMonth,
      ])
    ).rows,
  ).toEqual([]);
  await f.setup();
  f.accounts.push(...(await payoutAccounts()));
  await f.employee(lead, "2");
  primary = await f.actor("hr", "HR_ADMIN", "ALL");
  alternate = await f.actor("peer", "HR_ADMIN", "ALL");
  boss = await f.actor("manager", "ORG_MANAGER", "ORG", lead);
  for (const [person, caseId, finalized] of [
    [settled, caseIds.settled, true],
    [pending, caseIds.pending, false],
  ] as const) {
    await f.employee(
      person,
      finalized ? "0" : "1",
      lastDay,
      f.org,
      "2023-03-02",
    );
    await seedRetirement(primary.actorId, person, lastDay, true, [], caseId);
    await db.query(
      `insert into severance_cases(case_id,employee_id,snapshot,updated_by,finalized_by,finalized_at,row_version)
     values($1,$2,$3,$4,$5,$6,$7)`,
      [
        caseId,
        person,
        snapshot(finalized),
        primary.actorId,
        finalized ? primary.actorId : null,
        finalized ? "2026-01-16T09:00:00Z" : null,
        finalized ? 2 : 1,
      ],
    );
  }
  await db.query(
    `insert into finance_periods(month,evidence,reviewed_by,closed_by,closed_at) values($1,$2,$3,$4,now())`,
    [
      closedMonth,
      {
        journalCount: 0,
        ledgerCount: 0,
        debit: "0",
        credit: "0",
        accounts: [],
      },
      alternate.actorId,
      primary.actorId,
    ],
  );
});
afterAll(() => f.cleanup());

it("퇴직소득세와 IRP 과세이연을 한 번만 확정하고 균형 전표와 감사를 남긴다", async () => {
  const hr = primary.client,
    secondHr = alternate.client,
    manager = boss.client;
  const settle = {
    action: "settle",
    requestId: randomUUID(),
    caseId: caseIds.settled,
    rowVersion: 2,
    reviewed: true,
    payout: {
      payoutDate: "2026-01-30",
      irpTransfer: { amount: "3000000", evidenceRef: "합성 IRP 계좌 확인서" },
    },
  };
  await expect(changeSeverance(manager, settle)).rejects.toMatchObject({
    status: 403,
  });
  await expect(
    changeSeverance(hr, {
      ...settle,
      payout: { payoutDate: settle.payout.payoutDate },
    }),
  ).rejects.toMatchObject(invalidSeverance);
  await expect(
    changeSeverance(hr, {
      ...settle,
      requestId: randomUUID(),
      caseId: caseIds.pending,
      rowVersion: 1,
    }),
  ).rejects.toMatchObject({ status: 409 });
  for (const payout of [
    { ...settle.payout, payoutDate: "2026-01-14" },
    {
      ...settle.payout,
      irpTransfer: { amount: "7868435", evidenceRef: "합성 초과 이전" },
    },
  ])
    await expect(
      changeSeverance(hr, { ...settle, requestId: randomUUID(), payout }),
    ).rejects.toMatchObject({ status: 422 });
  await expect(
    changeSeverance(hr, {
      ...settle,
      requestId: randomUUID(),
      payout: { ...settle.payout, payoutDate: closedMonth + "-10" },
    }),
  ).rejects.toMatchObject({ status: 409, code: "PERIOD_CLOSED" });
  await expect(
    changeSeverance(hr, { ...settle, requestId: randomUUID(), rowVersion: 1 }),
  ).rejects.toMatchObject({ status: 409 });

  const other = { ...settle, requestId: randomUUID() };
  const outcomes = await Promise.allSettled([
    changeSeverance(hr, settle, "settle"),
    changeSeverance(secondHr, other, "settle"),
  ]);
  const wins = outcomes.filter((result) => result.status === "fulfilled");
  expect(wins).toHaveLength(1);
  expect(outcomes.find((result) => result.status === "rejected")).toMatchObject(
    { reason: { status: 409 } },
  );
  const winner = outcomes[0].status === "fulfilled" ? hr : secondHr;
  const winning = outcomes[0].status === "fulfilled" ? settle : other;
  expect(
    await changeSeverance(winner, {
      ...winning,
      payout: {
        ...winning.payout,
        irpTransfer: {
          ...winning.payout.irpTransfer,
          evidenceRef: " 합성 IRP 계좌 확인서 ",
        },
      },
    }),
  ).toEqual(wins[0].value);
  const actor = winner === hr ? primary.actorId : alternate.actorId;
  await expectSeverance(actor, winning, wins[0].value);
  await expect(
    changeSeverance(winner, {
      ...winning,
      payout: { ...winning.payout, irpTransfer: null },
    }),
  ).rejects.toMatchObject(severanceReused);

  const detail = (await readSeverance(hr, caseIds.settled)).detail!;
  const settlement = detail.draft!.settlement!;
  expect(detail.draft!.rowVersion).toBe(3);
  expect(settlement).toMatchObject({
    payoutDate: "2026-01-30",
    irpTransfer: { amount: "3000000", evidenceRef: "합성 IRP 계좌 확인서" },
    journalNo: expect.stringMatching(/^JV-\d{8}$/),
    tax: {
      status: "CALCULATED",
      serviceYears: 3,
      retirementIncome: "7868434",
      serviceYearDeduction: "3000000",
      convertedSalary: "19473736",
      convertedSalaryDeduction: "14884241",
      taxBase: "4589495",
      convertedTax: "275369",
      incomeTax: "68842",
      localIncomeTax: "6884",
      irpTransfer: "3000000",
      deferredIncomeTax: "26247",
      deferredLocalIncomeTax: "2624",
      withheldIncomeTax: "42590",
      withheldLocalIncomeTax: "4250",
      cashPayout: "4821594",
    },
  });
  const { rows: entries } = await db.query(
    `select a.code,l.debit::text,l.credit::text from finance_ledger_entries l join finance_accounts a on a.id=l.account_id where journal_id=$1 order by l.ordinal`,
    [settlement.journalId],
  );
  expect(entries).toEqual([
    { code: "5110", debit: "7868434", credit: "0" },
    { code: "2300", debit: "0", credit: "46840" },
    { code: "2210", debit: "0", credit: "4821594" },
    { code: "2220", debit: "0", credit: "3000000" },
  ]);
  const {
    rows: [journal],
  } = await db.query(
    "select sequence,posting_date::text,posted_at from finance_journals where id=$1",
    [settlement.journalId],
  );
  expect(journal.posting_date).toBe("2026-01-30");
  expect(journal.posted_at).not.toBeNull();
  expect(settlement.journalNo).toBe(
    documentNumber("journal", journal.sequence),
  );

  await expect(
    changeSeverance(hr, { ...settle, requestId: randomUUID(), rowVersion: 3 }),
  ).rejects.toMatchObject({ status: 409 });
  await expect(
    changeSeverance(hr, {
      action: "calculate",
      requestId: randomUUID(),
      caseId: caseIds.settled,
      rowVersion: 3,
      evidence: snapshot(true).evidence,
    }),
  ).rejects.toMatchObject({ status: 409 });

  const { rows: audit } = await db.query(
    `select actor_id,correlation_id,action,subject_ids from audit_events where actor_id=any($1)
      and action in ('finance.source.post','severance.settle') and outcome='SUCCESS' order by action`,
    [[primary.actorId, alternate.actorId]],
  );
  expect(audit).toEqual([
    {
      actor_id: actor,
      correlation_id: expect.any(String),
      action: "finance.source.post",
      subject_ids: [settlement.journalId],
    },
    {
      actor_id: actor,
      correlation_id: audit[0].correlation_id,
      action: "severance.settle",
      subject_ids: [wins[0].value.id],
    },
  ]);
});
