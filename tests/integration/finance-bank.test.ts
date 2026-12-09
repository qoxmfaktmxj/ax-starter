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
  financeBankWorkspace,
  findFinanceBankCandidates,
  matchFinanceBankTransaction,
  saveFinanceBankTransaction,
} from "../../packages/server/finance/bank";
import {
  closeFinancePeriod,
  reviewFinancePeriod,
} from "../../packages/server/finance/periods";
import {
  financeReports,
  postFinanceJournal,
  saveFinanceAccount,
  saveFinanceJournal,
} from "../../packages/server/finance/service";
import {
  financeAccounts,
  financeBankTransactions,
  financeJournals,
  financeLedgerEntries,
  financePeriods,
} from "../../packages/server/finance/tables";

const financeId = randomUUID();
const peerId = randomUUID();
const limitedId = randomUUID();
const actorIds = [financeId, peerId, limitedId];
const accountIds: string[] = [];
const journalIds: string[] = [];

beforeAll(async () => {
  await db.insert(appUsers).values(
    actorIds.map((id) => ({
      id,
      issuer: "finance-bank-tests",
      subject: id,
      roleCode: "FINANCE_MANAGER",
      dataScope: id === limitedId ? "ORG" : "ALL",
    })),
  );
});

afterAll(async () => {
  await db.transaction(async (tx) => {
    await tx
      .delete(financePeriods)
      .where(inArray(financePeriods.reviewedBy, actorIds));
    if (accountIds.length)
      await tx
        .delete(financeBankTransactions)
        .where(inArray(financeBankTransactions.accountId, accountIds));
    if (journalIds.length) {
      await tx
        .delete(financeLedgerEntries)
        .where(inArray(financeLedgerEntries.journalId, journalIds));
      await tx
        .delete(financeJournals)
        .where(inArray(financeJournals.id, journalIds));
    }
    if (accountIds.length)
      await tx
        .delete(financeAccounts)
        .where(inArray(financeAccounts.id, accountIds));
    await tx
      .delete(commandResults)
      .where(inArray(commandResults.actorId, actorIds));
    await tx.delete(appUsers).where(inArray(appUsers.id, actorIds));
  });
});

it("validates bank attributes and matches posted lines once while retaining cutoff differences", async () => {
  const ctx = await resolveActorContext(financeId);
  const peer = await resolveActorContext(peerId);
  const limited = await resolveActorContext(limitedId);
  const prefix = BigInt("0x" + financeId.slice(0, 8))
    .toString()
    .padStart(10, "0");
  async function createAccount(suffix: string, isBank: boolean) {
    const account = await saveFinanceAccount(ctx, {
      requestId: randomUUID(),
      code: prefix + suffix,
      name: "은행 검사 " + suffix,
      type: "ASSET",
      active: true,
      isBank,
    });
    accountIds.push(account.id);
    return account;
  }
  const bank = await createAccount("01", true);
  const secondBank = await createAccount("02", true);
  const offset = await createAccount("03", false);
  const month = "2076-02";
  const period = { accountId: bank.id, from: month + "-02", to: month + "-05" };
  await expect(financeBankWorkspace(limited, period)).rejects.toMatchObject({
    status: 403,
  });
  await expect(saveFinanceBankTransaction(limited, {})).rejects.toMatchObject({
    status: 403,
  });
  await expect(matchFinanceBankTransaction(limited, {})).rejects.toMatchObject({
    status: 403,
  });

  const createJournal = async (
    description: string,
    accountId: string,
    postingDate: string,
    debit: string,
    credit: string,
  ) => {
    const draft = await saveFinanceJournal(ctx, {
      requestId: randomUUID(),
      postingDate,
      description,
      lines: [
        { accountId, debit, credit },
        { accountId: offset.id, debit: credit, credit: debit },
      ],
    });
    journalIds.push(draft.id);
    await postFinanceJournal(ctx, {
      id: draft.id,
      requestId: randomUUID(),
      rowVersion: draft.rowVersion,
    });
    const [entry] = await db
      .select()
      .from(financeLedgerEntries)
      .where(
        and(
          eq(financeLedgerEntries.journalId, draft.id),
          eq(financeLedgerEntries.accountId, accountId),
        ),
      );
    return entry.id;
  };
  const deposit = await createJournal(
    "검사 입금",
    bank.id,
    month + "-02",
    "500",
    "0",
  );
  const withdrawal = await createJournal(
    "검사 출금",
    bank.id,
    month + "-03",
    "0",
    "150",
  );
  const wrongBank = await createJournal(
    "검사 타 계정 입금",
    secondBank.id,
    month + "-02",
    "500",
    "0",
  );
  const oppositeDirection = await createJournal(
    "검사 방향 반대",
    bank.id,
    month + "-06",
    "0",
    "500",
  );
  const wrongAmount = await createJournal(
    "검사 금액 불일치",
    bank.id,
    month + "-07",
    "501",
    "0",
  );

  const depositInput = {
    accountId: bank.id,
    transactionDate: month + "-04",
    reference: "BANK-001",
    direction: "DEPOSIT",
    amount: "500",
    requestId: randomUUID(),
  };
  const item = await saveFinanceBankTransaction(ctx, depositInput);
  expect(await saveFinanceBankTransaction(ctx, depositInput)).toEqual(item);
  await expect(
    saveFinanceBankTransaction(ctx, {
      ...depositInput,
      requestId: randomUUID(),
    }),
  ).rejects.toMatchObject({ code: "DUPLICATE_BANK_REFERENCE" });
  const duplicate = await saveFinanceBankTransaction(ctx, {
    ...depositInput,
    reference: "BANK-002",
    requestId: randomUUID(),
  });
  const pay = await saveFinanceBankTransaction(ctx, {
    ...depositInput,
    transactionDate: month + "-05",
    reference: "BANK-003",
    direction: "WITHDRAWAL",
    amount: "150",
    requestId: randomUUID(),
  });
  await saveFinanceBankTransaction(ctx, {
    ...depositInput,
    transactionDate: month + "-01",
    reference: "BANK-004",
    amount: "25",
    requestId: randomUUID(),
  });
  await expect(
    saveFinanceBankTransaction(ctx, {
      ...depositInput,
      accountId: offset.id,
      requestId: randomUUID(),
    }),
  ).rejects.toMatchObject({ status: 422 });
  const candidates = await findFinanceBankCandidates(ctx, { id: item.id });
  expect(candidates.rows.map(({ id }) => id)).toEqual([deposit]);
  const candidateInput = {
    id: item.id,
    rowVersion: 1,
    requestId: randomUUID(),
  };
  for (const ledgerId of [
    wrongBank,
    withdrawal,
    oppositeDirection,
    wrongAmount,
    randomUUID(),
  ])
    await expect(
      matchFinanceBankTransaction(ctx, { ...candidateInput, ledgerId }),
    ).rejects.toMatchObject({ status: 422 });
  await expect(
    matchFinanceBankTransaction(ctx, {
      ...candidateInput,
      ledgerId: deposit,
      rowVersion: 2,
    }),
  ).rejects.toMatchObject({ status: 409 });

  const reviewed = await reviewFinancePeriod(ctx, {
    month,
    requestId: randomUUID(),
  });
  await closeFinancePeriod(peer, {
    month,
    requestId: randomUUID(),
    rowVersion: reviewed.rowVersion,
  });
  const before = await financeReports(ctx, period);
  const matchInputs = [
    { ...candidateInput, ledgerId: deposit },
    {
      ...candidateInput,
      id: duplicate.id,
      ledgerId: deposit,
      requestId: randomUUID(),
    },
  ];
  const results = await Promise.allSettled([
    matchFinanceBankTransaction(ctx, matchInputs[0]),
    matchFinanceBankTransaction(peer, matchInputs[1]),
  ]);
  expect(results.filter(({ status }) => status === "fulfilled")).toHaveLength(
    1,
  );
  expect(results.filter(({ status }) => status === "rejected")).toEqual([
    {
      status: "rejected",
      reason: expect.objectContaining({ code: "ALREADY_MATCHED" }),
    },
  ]);
  const winner = results[0].status === "fulfilled" ? 0 : 1;
  const successful = results[winner];
  expect(
    await matchFinanceBankTransaction(
      winner === 0 ? ctx : peer,
      matchInputs[winner],
    ),
  ).toEqual(successful.status === "fulfilled" ? successful.value : null);
  await matchFinanceBankTransaction(ctx, {
    id: pay.id,
    rowVersion: 1,
    ledgerId: withdrawal,
    requestId: randomUUID(),
  });

  const closed = await financeBankWorkspace(ctx, period);
  expect(closed.rows).toHaveLength(3);
  expect(closed.bankUnmatched).toEqual({
    count: 2,
    deposit: "525",
    withdrawal: "0",
    net: "525",
  });
  expect(closed.ledgerUnmatched).toEqual({
    count: 0,
    deposit: "0",
    withdrawal: "0",
    net: "0",
  });
  expect(closed).toMatchObject({ ledgerBalance: "350", difference: "525" });
  const cutoff = await financeBankWorkspace(ctx, {
    ...period,
    to: month + "-03",
  });
  expect(cutoff.bankUnmatched).toEqual({
    count: 1,
    deposit: "25",
    withdrawal: "0",
    net: "25",
  });
  expect(cutoff.ledgerUnmatched).toEqual({
    count: 2,
    deposit: "500",
    withdrawal: "150",
    net: "350",
  });
  expect(cutoff.difference).toBe("-325");
  expect(await financeReports(ctx, period)).toEqual(before);
  expect(
    await db
      .select()
      .from(auditEvents)
      .where(
        and(
          inArray(auditEvents.actorId, actorIds),
          eq(auditEvents.action, "finance.bank.match"),
          eq(auditEvents.outcome, "SUCCESS"),
        ),
      ),
  ).toHaveLength(2);
});
