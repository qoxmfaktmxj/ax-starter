import { randomUUID } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { resolveActorContext } from "../../packages/server/auth/context";
import { db } from "../../packages/server/db";
import {
  appUsers,
  auditEvents,
  commandResults,
} from "../../packages/server/db/schema";
import {
  closeFinancePeriod,
  readFinancePeriod,
  reviewFinancePeriod,
} from "../../packages/server/finance/periods";
import { assertFinancePostingOpen } from "../../packages/server/finance/posting-period";
import {
  createPostedJournal,
  financeReports,
  postFinanceJournal,
  postFinanceSource,
  postPayrollAccrual,
  saveFinanceJournal,
} from "../../packages/server/finance/service";
import {
  financeAccounts,
  financeJournals,
  financeLedgerEntries,
  financePeriods,
} from "../../packages/server/finance/tables";

const reviewerId = randomUUID();
const closerId = randomUUID();
const hrId = randomUUID();
const limitedId = randomUUID();
const actorIds = [reviewerId, closerId, hrId, limitedId];
const journalIds: string[] = [];
const fixtureAccounts: string[] = [];
const accounts = [
  { code: "1010", name: "검사 예금", type: "ASSET" },
  { code: "1100", name: "검사 채권", type: "ASSET" },
  { code: "1500", name: "검사 기계", type: "ASSET" },
  { code: "4100", name: "검사 매출", type: "INCOME" },
  { code: "5100", name: "검사 급여", type: "EXPENSE" },
  { code: "2200", name: "검사 미지급급여", type: "LIABILITY" },
  { code: "2300", name: "검사 예수금", type: "LIABILITY" },
] as const;

beforeAll(async () => {
  await db.insert(appUsers).values(
    [
      { id: reviewerId, roleCode: "FINANCE_MANAGER", dataScope: "ALL" },
      { id: closerId, roleCode: "PLATFORM_ADMIN", dataScope: "ALL" },
      { id: hrId, roleCode: "HR_ADMIN", dataScope: "ALL" },
      { id: limitedId, roleCode: "FINANCE_MANAGER", dataScope: "ORG" },
    ].map((user) => ({
      ...user,
      issuer: "finance-period-tests",
      subject: user.id,
    })),
  );
  const seeded = await db
    .insert(financeAccounts)
    .values([...accounts])
    .onConflictDoNothing({ target: financeAccounts.code })
    .returning({ id: financeAccounts.id });
  fixtureAccounts.push(...seeded.map(({ id }) => id));
});

afterAll(async () => {
  await db.transaction(async (tx) => {
    await tx
      .delete(financePeriods)
      .where(inArray(financePeriods.reviewedBy, actorIds));
    if (journalIds.length) {
      await tx
        .delete(financeLedgerEntries)
        .where(inArray(financeLedgerEntries.journalId, journalIds));
      await tx
        .delete(financeJournals)
        .where(inArray(financeJournals.id, journalIds));
    }
    if (fixtureAccounts.length)
      await tx
        .delete(financeAccounts)
        .where(inArray(financeAccounts.id, fixtureAccounts));
    await tx
      .delete(commandResults)
      .where(inArray(commandResults.actorId, actorIds));
    await tx.delete(appUsers).where(inArray(appUsers.id, actorIds));
  });
});

async function ledgerFields(postingDate: string) {
  const rows = await db
    .select()
    .from(financeAccounts)
    .where(inArray(financeAccounts.code, ["1010", "4100"]));
  const cash = rows.find(({ code }) => code === "1010")!;
  const income = rows.find(({ code }) => code === "4100")!;
  return {
    postingDate,
    description: "회계기간 검사",
    lines: [
      { accountId: cash.id, debit: "293", credit: "0" },
      { accountId: income.id, debit: "0", credit: "293" },
    ],
  };
}

it("separates review and closing permissions, blocks drafts, and reconciles the closed period", async () => {
  const reviewer = await resolveActorContext(reviewerId);
  const closer = await resolveActorContext(closerId);
  const month = "2089-04";
  for (const id of [hrId, limitedId]) {
    const ctx = await resolveActorContext(id);
    await expect(readFinancePeriod(ctx, month)).rejects.toMatchObject({
      status: 403,
    });
    await expect(
      reviewFinancePeriod(ctx, { month, requestId: randomUUID() }),
    ).rejects.toMatchObject({ status: 403 });
  }
  const fields = await ledgerFields(month + "-30");
  const draft = await saveFinanceJournal(reviewer, {
    requestId: randomUUID(),
    ...fields,
  });
  journalIds.push(draft.id);
  const reviewInput = { month, requestId: randomUUID() };
  await expect(
    reviewFinancePeriod(reviewer, reviewInput),
  ).rejects.toMatchObject({ code: "DRAFTS_REMAIN" });
  const postingInput = {
    id: draft.id,
    rowVersion: draft.rowVersion,
    requestId: randomUUID(),
  };
  const posted = await postFinanceJournal(reviewer, postingInput);
  const reviewed = await reviewFinancePeriod(reviewer, reviewInput);
  expect(await reviewFinancePeriod(reviewer, reviewInput)).toEqual(reviewed);
  const approval = {
    month,
    requestId: randomUUID(),
    rowVersion: reviewed.rowVersion,
  };
  await expect(closeFinancePeriod(reviewer, approval)).rejects.toMatchObject({
    code: "SEPARATION_REQUIRED",
  });
  expect((await readFinancePeriod(closer, month)).canClose).toBe(true);
  const closed = await closeFinancePeriod(closer, approval);
  expect(await closeFinancePeriod(closer, approval)).toEqual(closed);
  expect(await postFinanceJournal(reviewer, postingInput)).toEqual(posted);
  await expect(
    reviewFinancePeriod(reviewer, { month, requestId: randomUUID() }),
  ).rejects.toMatchObject({ code: "PERIOD_CLOSED" });
  await expect(
    saveFinanceJournal(reviewer, { requestId: randomUUID(), ...fields }),
  ).rejects.toMatchObject({ code: "PERIOD_CLOSED" });
  const nextPeriod = await saveFinanceJournal(reviewer, {
    requestId: randomUUID(),
    ...fields,
    postingDate: "2089-05-01",
  });
  journalIds.push(nextPeriod.id);
  await expect(
    saveFinanceJournal(reviewer, {
      requestId: randomUUID(),
      id: nextPeriod.id,
      rowVersion: nextPeriod.rowVersion,
      ...fields,
    }),
  ).rejects.toMatchObject({ code: "PERIOD_CLOSED" });
  const state = await readFinancePeriod(closer, month);
  expect(state).toMatchObject({
    status: "CLOSED",
    reviewedBy: reviewerId,
    closedBy: closerId,
    canClose: false,
    draftCount: 0,
  });
  expect(state.current).toEqual(state.reviewed);
  const report = await financeReports(closer, {
    from: month + "-01",
    to: month + "-30",
  });
  expect(state.current).toMatchObject({
    journalCount: 1,
    ledgerCount: 2,
    debit: report.totals.debit,
    credit: report.totals.credit,
  });
  expect(state.current.accounts).toEqual(
    report.trial
      .filter((row) => row.debit !== "0" || row.credit !== "0")
      .map(({ code, debit, credit }) => ({ code, debit, credit })),
  );
  expect(report.statements.difference).toBe("0");

  const source = {
    id: randomUUID(),
    postingDate: fields.postingDate,
    description: "마감 검사",
  };
  const fixedAsset = {
    kind: "ASSET_ACQUISITION",
    ...source,
    amount: "293",
    debitAccountId: fields.lines[1].accountId,
    creditAccountId: fields.lines[0].accountId,
  } as const;
  const assetAccount = await db.query.financeAccounts.findFirst({
    where: eq(financeAccounts.code, "1500"),
  });
  expect(assetAccount).toBeDefined();
  await expect(
    db.transaction((tx) =>
      postFinanceSource(tx, closer, {
        ...fixedAsset,
        debitAccountId: assetAccount!.id,
      }),
    ),
  ).rejects.toMatchObject({ code: "PERIOD_CLOSED" });
  await expect(
    db.transaction((tx) =>
      postFinanceSource(tx, closer, {
        ...source,
        kind: "SALES_INVOICE",
        amount: "293",
        partyId: randomUUID(),
        partyName: "검사 고객",
        reference: "마감 판매 검사",
      }),
    ),
  ).rejects.toMatchObject({ code: "PERIOD_CLOSED" });
  await expect(
    db.transaction((tx) =>
      postPayrollAccrual(tx, closer, {
        ...source,
        gross: "293",
        deduction: "93",
        net: "200",
      }),
    ),
  ).rejects.toMatchObject({ code: "PERIOD_CLOSED" });
  expect(
    await db.query.financeJournals.findFirst({
      where: eq(financeJournals.id, source.id),
    }),
  ).toBeUndefined();
  expect(
    await db
      .select()
      .from(auditEvents)
      .where(
        and(
          eq(auditEvents.actorId, closerId),
          eq(auditEvents.action, "finance.period.close"),
          eq(auditEvents.outcome, "SUCCESS"),
        ),
      ),
  ).toHaveLength(1);
});

function gate() {
  let release = () => {};
  const waiting = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { waiting, release };
}

it("serializes posting with closing and requires re-review when the ledger changes", async () => {
  const reviewer = await resolveActorContext(reviewerId);
  const closer = await resolveActorContext(closerId);
  const month = "2089-06";
  const reviewed = await reviewFinancePeriod(reviewer, {
    month,
    requestId: randomUUID(),
  });
  const fields = await ledgerFields(month + "-30");
  const hold = gate();
  const locked = gate();
  const id = randomUUID();
  journalIds.push(id);
  const posting = db.transaction(async (tx) => {
    await assertFinancePostingOpen(tx, fields.postingDate);
    locked.release();
    await hold.waiting;
    return createPostedJournal(tx, { ...fields, id }, fields.lines);
  });
  await Promise.race([locked.waiting, posting]);
  const closing = closeFinancePeriod(closer, {
    month,
    rowVersion: reviewed.rowVersion,
    requestId: randomUUID(),
  });
  hold.release();
  await expect(closing).rejects.toMatchObject({ code: "REVIEW_STALE" });
  await expect(posting).resolves.toMatchObject({ id, status: "POSTED" });
  const again = await reviewFinancePeriod(reviewer, {
    month,
    requestId: randomUUID(),
  });
  await closeFinancePeriod(closer, {
    month,
    rowVersion: again.rowVersion,
    requestId: randomUUID(),
  });
  await expect(
    db.transaction((tx) =>
      createPostedJournal(tx, { ...fields, id: randomUUID() }, fields.lines),
    ),
  ).rejects.toMatchObject({ code: "PERIOD_CLOSED" });
});
