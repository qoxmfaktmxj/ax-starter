import { randomUUID } from "node:crypto";
import { and, asc, eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import type { SeveranceStoredDraft } from "../../packages/contracts/severance-workspace";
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
  financeAccounts,
  financeJournals,
  financeLedgerEntries,
  financePeriods,
} from "../../packages/server/finance/tables";
import {
  changeSeverance,
  readSeverance,
} from "../../packages/server/retirement/severance";
import { severanceCases } from "../../packages/server/retirement/severance-tables";
import { retirementCases } from "../../packages/server/retirement/tables";

const hrId = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const secondHrId = randomUUID();
const managerId = randomUUID();
const org = randomUUID();
const settled = randomUUID();
const pending = randomUUID();
const people = [settled, pending, managerId];
const users = [secondHrId, managerId];
const caseIds = { settled: randomUUID(), pending: randomUUID() };
const closedMonth = "2091-03";
const lastDay = "2026-01-15";
const createdAccounts: string[] = [];
const createdJournals: string[] = [];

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
  const prefix = randomUUID().slice(0, 8);
  await db.transaction(async (tx) => {
    const accounts = await tx
      .insert(financeAccounts)
      .values([
        { code: "2210", name: "미지급퇴직금", type: "LIABILITY" },
        { code: "2220", name: "퇴직연금 이전 미지급금", type: "LIABILITY" },
        { code: "2300", name: "예수금", type: "LIABILITY" },
        { code: "5110", name: "퇴직급여", type: "EXPENSE" },
      ])
      .onConflictDoNothing({ target: financeAccounts.code })
      .returning({ id: financeAccounts.id });
    createdAccounts.push(...accounts.map(({ id }) => id));
    await tx
      .insert(organizations)
      .values({ id: org, code: prefix + "T", name: "합성 퇴직세 조직" });
    for (const [index, id] of people.entries())
      await tx.insert(employees).values({
        id,
        orgId: org,
        employeeNo: prefix + index,
        name: "합성 퇴직세 사원",
        hireDate: "2023-03-02",
        status: id === managerId ? "ACTIVE" : "RETIRED",
        retiredOn: id === managerId ? null : lastDay,
      });
    await tx.insert(appUsers).values([
      {
        id: secondHrId,
        issuer: "severance-tax-test",
        subject: secondHrId,
        roleCode: "HR_ADMIN",
        dataScope: "ALL",
      },
      {
        id: managerId,
        issuer: "severance-tax-test",
        subject: managerId,
        roleCode: "ORG_MANAGER",
        dataScope: "ORG",
        orgId: org,
        employeeId: managerId,
      },
    ]);
    for (const [key, employeeId] of [
      ["settled", settled],
      ["pending", pending],
    ] as const) {
      await tx.insert(retirementCases).values({
        id: caseIds[key],
        employeeId,
        employeeNo: prefix + key,
        employeeName: "합성 퇴직세 사원",
        orgName: "합성 퇴직세 조직",
        date: lastDay,
        status: "CONFIRMED",
        reason: "합성 퇴직",
        items: [],
        createdBy: hrId,
        confirmedBy: hrId,
        confirmedAt: new Date("2026-01-15T09:00:00Z"),
      });
      await tx.insert(severanceCases).values({
        caseId: caseIds[key],
        employeeId,
        snapshot: snapshot(key === "settled"),
        updatedBy: hrId,
        ...(key === "settled" && {
          finalizedBy: hrId,
          finalizedAt: new Date("2026-01-16T09:00:00Z"),
          rowVersion: 2,
        }),
      });
    }
    await tx.insert(financePeriods).values({
      month: closedMonth,
      evidence: {
        journalCount: 0,
        ledgerCount: 0,
        debit: "0",
        credit: "0",
        accounts: [],
      },
      reviewedBy: secondHrId,
      closedBy: hrId,
      closedAt: new Date(),
    });
  });
});

afterAll(async () => {
  await db.transaction(async (tx) => {
    await tx
      .delete(severanceCases)
      .where(inArray(severanceCases.employeeId, people));
    if (createdJournals.length) {
      await tx
        .delete(financeLedgerEntries)
        .where(inArray(financeLedgerEntries.journalId, createdJournals));
      await tx
        .delete(financeJournals)
        .where(inArray(financeJournals.id, createdJournals));
    }
    if (createdAccounts.length)
      await tx
        .delete(financeAccounts)
        .where(inArray(financeAccounts.id, createdAccounts));
    await tx
      .delete(financePeriods)
      .where(eq(financePeriods.month, closedMonth));
    await tx
      .delete(retirementCases)
      .where(inArray(retirementCases.employeeId, people));
    await tx
      .delete(commandResults)
      .where(inArray(commandResults.actorId, users));
    await tx.delete(appUsers).where(inArray(appUsers.id, users));
    await tx.delete(employees).where(inArray(employees.id, people));
    await tx.delete(organizations).where(eq(organizations.id, org));
  });
});

it("확정 퇴직금의 퇴직소득세와 IRP 과세이연을 한 번만 확정하고 균형 전표를 남긴다", async () => {
  const hr = await resolveActorContext(hrId);
  const secondHr = await resolveActorContext(secondHrId);
  const manager = await resolveActorContext(managerId);
  const salaryReadOnly = {
    ...hr,
    fieldGrants: {
      ...hr.fieldGrants,
      salary: { read: true, write: false, export: false },
    },
  };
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
  await expect(changeSeverance(salaryReadOnly, settle)).rejects.toMatchObject({
    status: 403,
  });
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
    changeSeverance(hr, settle),
    changeSeverance(secondHr, other),
  ]);
  const wins = outcomes.filter((result) => result.status === "fulfilled");
  expect(wins).toHaveLength(1);
  expect(outcomes.find((result) => result.status === "rejected")).toMatchObject(
    { reason: { status: 409 } },
  );
  const winner = outcomes[0].status === "fulfilled" ? hr : secondHr;
  const winning = outcomes[0].status === "fulfilled" ? settle : other;
  expect(await changeSeverance(winner, winning)).toEqual(wins[0].value);
  await expect(
    changeSeverance(winner, {
      ...winning,
      payout: { ...winning.payout, irpTransfer: null },
    }),
  ).rejects.toMatchObject({ status: 409, code: "IDEMPOTENCY_KEY_REUSED" });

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
  createdJournals.push(settlement.journalId);
  const entries = await db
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
    .where(eq(financeLedgerEntries.journalId, settlement.journalId))
    .orderBy(asc(financeLedgerEntries.ordinal));
  expect(entries).toEqual([
    { code: "5110", debit: "7868434", credit: "0" },
    { code: "2300", debit: "0", credit: "46840" },
    { code: "2210", debit: "0", credit: "4821594" },
    { code: "2220", debit: "0", credit: "3000000" },
  ]);
  const [journal] = await db
    .select()
    .from(financeJournals)
    .where(eq(financeJournals.id, settlement.journalId));
  expect(journal).toMatchObject({ postingDate: "2026-01-30" });
  expect(journal.postedAt).not.toBeNull();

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

  const audit = await db
    .select({ action: auditEvents.action, subjectIds: auditEvents.subjectIds })
    .from(auditEvents)
    .where(
      and(
        inArray(auditEvents.action, [
          "severance.settle",
          "finance.source.post",
        ]),
        eq(auditEvents.outcome, "SUCCESS"),
        inArray(auditEvents.correlationId, [
          hr.correlationId,
          secondHr.correlationId,
        ]),
      ),
    );
  expect(audit.map(({ action }) => action).sort()).toEqual([
    "finance.source.post",
    "severance.settle",
  ]);
  expect(
    audit.find(({ action }) => action === "finance.source.post")?.subjectIds,
  ).toEqual([settlement.journalId]);
});
