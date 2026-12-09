import { randomUUID } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { resolveActorContext } from "../../packages/server/auth/context";
import { db } from "../../packages/server/db";
import {
  appUsers,
  approvalRequests,
  auditEvents,
  commandResults,
  employees,
  orderLines,
  purchaseDrafts,
  purchaseItems,
  purchaseLines,
  purchaseOrders,
  purchaseReceipts,
  purchaseSubmissions,
  suppliers,
} from "../../packages/server/db/schema";
import {
  financeWorkspace,
  financeReports,
  postFinanceJournal,
  postFinanceSource,
  saveFinanceAccount,
  saveFinanceJournal,
} from "../../packages/server/finance/service";
import {
  financeAccounts,
  financeJournals,
  financeLedgerEntries,
  financeOpenItems,
  financePeriods,
  financeSettlements,
} from "../../packages/server/finance/tables";
import {
  billableFinanceReceipts,
  financeOpenItemList,
  financeSettlementHistory,
  postPurchaseInvoice,
  settleFinanceItem,
} from "../../packages/server/finance/settlements";
import {
  closeFinancePeriod,
  reviewFinancePeriod,
} from "../../packages/server/finance/periods";

const adminId = randomUUID();
const limitedId = randomUUID();
const outsideId = randomUUID();
const closerId = randomUUID();
const actorIds = [adminId, closerId, limitedId, outsideId];
const codePrefix = String(BigInt("0x" + adminId.slice(0, 8))).padStart(10, "0");
const accountIds: string[] = [];
const journalIds: string[] = [];

beforeAll(async () => {
  await db.insert(appUsers).values([
    {
      id: adminId,
      issuer: "finance-test",
      subject: adminId,
      roleCode: "FINANCE_MANAGER",
      dataScope: "ALL",
    },
    {
      id: closerId,
      issuer: "finance-test",
      subject: closerId,
      roleCode: "PLATFORM_ADMIN",
      dataScope: "ALL",
    },
    {
      id: limitedId,
      issuer: "finance-test",
      subject: limitedId,
      roleCode: "FINANCE_MANAGER",
      dataScope: "ORG",
    },
    {
      id: outsideId,
      issuer: "finance-test",
      subject: outsideId,
      roleCode: "ORG_MANAGER",
      dataScope: "ORG",
    },
  ]);
});

afterAll(async () => {
  await db.transaction(async (tx) => {
    await tx
      .delete(financePeriods)
      .where(inArray(financePeriods.reviewedBy, actorIds));
    if (journalIds.length) {
      await tx
        .delete(financeSettlements)
        .where(inArray(financeSettlements.id, journalIds));
      await tx
        .delete(financeOpenItems)
        .where(inArray(financeOpenItems.id, journalIds));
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

it("posts sales and receipt-based purchase invoices, settles partial balances, and rejects duplicates", async () => {
  const ctx = await resolveActorContext(adminId);
  const chart = [
    { code: "1010", name: "검사 계좌", type: "ASSET" },
    { code: "1100", name: "검사 외상매출금", type: "ASSET" },
    { code: "2100", name: "검사 외상매입금", type: "LIABILITY" },
    { code: "4100", name: "검사 매출", type: "INCOME" },
  ] as const;
  const created = await db
    .insert(financeAccounts)
    .values([...chart])
    .onConflictDoNothing({ target: financeAccounts.code })
    .returning();
  accountIds.push(...created.map(({ id }) => id));
  const expense = await saveFinanceAccount(ctx, {
    requestId: randomUUID(),
    code: codePrefix + "25",
    name: "검사 운반비",
    type: "EXPENSE",
    active: true,
  });
  accountIds.push(expense.id);
  const [employee] = await db.select().from(employees).limit(1);
  const approvalId = randomUUID();
  const draftId = randomUUID();
  const poId = randomUUID();
  const supplierId = randomUUID();
  const itemId = randomUUID();
  const lineId = randomUUID();
  const receiptId = randomUUID();
  const secondReceipt = randomUUID();
  await db.transaction(async (tx) => {
    await tx.insert(purchaseItems).values({
      id: itemId,
      code: "F-" + itemId,
      name: "검사 자재",
      unit: "개",
    });
    await tx
      .insert(suppliers)
      .values({ id: supplierId, code: "F-" + supplierId, name: "검사 공급사" });
    await tx
      .insert(purchaseDrafts)
      .values({ id: draftId, ownerId: adminId, lines: [] });
    await tx.insert(approvalRequests).values({
      id: approvalId,
      title: "매입 검사",
      kind: "purchase",
      ownerId: adminId,
      employeeId: employee.id,
      orgId: employee.orgId,
      applicant: "검사 신청자",
      organization: "검사 조직",
      status: "APPROVED",
    });
    await tx.insert(purchaseSubmissions).values({ approvalId, draftId });
    await tx.insert(purchaseLines).values({
      approvalId,
      sourceLineId: lineId,
      ordinal: 1,
      id: itemId,
      code: "F-" + itemId,
      name: "검사 자재",
      unit: "개",
      quantity: 4,
    });
    await tx.insert(purchaseOrders).values({
      id: poId,
      approvalId,
      supplierId,
      supplier: "검사 공급사",
      createdBy: adminId,
      confirmedAt: new Date("2095-04-01T00:00:00Z"),
    });
    await tx
      .insert(orderLines)
      .values({ orderId: poId, approvalId, sourceLineId: lineId, quantity: 4 });
    await tx.insert(purchaseReceipts).values(
      [receiptId, secondReceipt].map((id, index) => ({
        id,
        orderId: poId,
        sourceLineId: lineId,
        quantity: index === 0 ? 3 : 1,
        receivedBy: adminId,
        location: "검사 창고",
        receivedAt: new Date("2095-04-01T00:00:00Z"),
      })),
    );
  });
  try {
    expect((await billableFinanceReceipts(ctx, 1)).rows).toContainEqual(
      expect.objectContaining({ id: receiptId, quantity: 3 }),
    );
    const purchase = {
      requestId: randomUUID(),
      postingDate: "2095-04-01",
      receiptId,
      accountId: expense.id,
      reference: "검사 매입",
      unitPrice: "70",
    };
    const payable = await postPurchaseInvoice(ctx, purchase);
    journalIds.push(payable.id);
    expect(await postPurchaseInvoice(ctx, purchase)).toEqual(payable);
    expect(payable.amount).toBe("210");
    await expect(
      postPurchaseInvoice(ctx, { ...purchase, requestId: randomUUID() }),
    ).rejects.toMatchObject({ status: 409 });
    expect(
      (await billableFinanceReceipts(ctx, 1)).rows.some(
        ({ id }) => id === receiptId,
      ),
    ).toBe(false);

    const receivable = await db.transaction((tx) =>
      postFinanceSource(tx, ctx, {
        kind: "SALES_INVOICE",
        id: randomUUID(),
        postingDate: "2095-04-01",
        description: "검사 매출",
        amount: "450",
        partyId: randomUUID(),
        partyName: "검사 고객",
        reference: "검사 매출",
      }),
    );
    journalIds.push(receivable.id);

    const settlement = {
      requestId: randomUUID(),
      id: receivable.id,
      rowVersion: 1,
      postingDate: "2095-04-02",
      description: "검사 매출 수납",
      amount: "250",
    };
    await expect(
      settleFinanceItem(ctx, {
        ...settlement,
        amount: "451",
        requestId: randomUUID(),
      }),
    ).rejects.toMatchObject({ status: 422 });
    const received = await settleFinanceItem(ctx, settlement);
    journalIds.push(received.id);
    expect(await settleFinanceItem(ctx, settlement)).toEqual(received);
    await expect(
      settleFinanceItem(ctx, { ...settlement, requestId: randomUUID() }),
    ).rejects.toMatchObject({ status: 409 });

    const paid = await settleFinanceItem(ctx, {
      requestId: randomUUID(),
      id: payable.id,
      rowVersion: 1,
      postingDate: "2095-04-02",
      description: "검사 매입 지급",
      amount: "210",
    });
    journalIds.push(paid.id);
    const branches = (await financeOpenItemList(ctx, {})).rows;
    expect(branches).toContainEqual(
      expect.objectContaining({
        id: receivable.id,
        side: "AR",
        paid: "250",
        balance: "200",
      }),
    );
    expect(branches).toContainEqual(
      expect.objectContaining({
        id: payable.id,
        side: "AP",
        paid: "210",
        balance: "0",
      }),
    );
    expect(
      (
        await financeOpenItemList(ctx, { side: "AP", openOnly: "true" })
      ).rows.some(({ id }) => id === payable.id),
    ).toBe(false);
    expect(await financeSettlementHistory(ctx, receivable.id)).toEqual([
      expect.objectContaining({ id: received.id, amount: "250" }),
    ]);
    const reports = await financeReports(ctx, {
      from: "2095-04-01",
      to: "2095-04-02",
    });
    expect(reports.ledger).toContainEqual(
      expect.objectContaining({
        number: received.number,
        accountCode: "1100",
        credit: "250",
      }),
    );
    expect(reports.ledger).toContainEqual(
      expect.objectContaining({
        number: paid.number,
        accountCode: "2100",
        debit: "210",
      }),
    );
    expect(reports.totals.debit).toBe(reports.totals.credit);
    const reviewed = await reviewFinancePeriod(ctx, {
      month: "2095-04",
      requestId: randomUUID(),
    });
    await closeFinancePeriod(await resolveActorContext(closerId), {
      month: "2095-04",
      rowVersion: reviewed.rowVersion,
      requestId: randomUUID(),
    });
    await expect(
      postPurchaseInvoice(ctx, {
        ...purchase,
        receiptId: secondReceipt,
        requestId: randomUUID(),
      }),
    ).rejects.toMatchObject({ code: "PERIOD_CLOSED" });
    await expect(
      settleFinanceItem(ctx, {
        ...settlement,
        amount: "1",
        rowVersion: 2,
        requestId: randomUUID(),
      }),
    ).rejects.toMatchObject({ code: "PERIOD_CLOSED" });
    const afterClose = await financeOpenItemList(ctx, {});
    expect(afterClose.rows).toContainEqual(
      expect.objectContaining({
        id: receivable.id,
        rowVersion: 2,
        paid: "250",
        balance: "200",
      }),
    );
    expect((await billableFinanceReceipts(ctx, 1)).rows).toContainEqual(
      expect.objectContaining({ id: secondReceipt }),
    );
  } finally {
    await db.transaction(async (tx) => {
      await tx
        .delete(financeSettlements)
        .where(inArray(financeSettlements.itemId, journalIds));
      await tx
        .delete(financeOpenItems)
        .where(eq(financeOpenItems.receiptId, receiptId));
      await tx
        .delete(purchaseReceipts)
        .where(inArray(purchaseReceipts.id, [receiptId, secondReceipt]));
      await tx.delete(orderLines).where(eq(orderLines.orderId, poId));
      await tx.delete(purchaseOrders).where(eq(purchaseOrders.id, poId));
      await tx
        .delete(purchaseLines)
        .where(eq(purchaseLines.approvalId, approvalId));
      await tx
        .delete(purchaseSubmissions)
        .where(eq(purchaseSubmissions.approvalId, approvalId));
      await tx
        .delete(approvalRequests)
        .where(eq(approvalRequests.id, approvalId));
      await tx.delete(purchaseDrafts).where(eq(purchaseDrafts.id, draftId));
      await tx.delete(purchaseItems).where(eq(purchaseItems.id, itemId));
      await tx.delete(suppliers).where(eq(suppliers.id, supplierId));
    });
  }
});

it("revalidates the actor, permission and full scope", async () => {
  for (const id of [limitedId, outsideId]) {
    const ctx = await resolveActorContext(id);
    await expect(financeWorkspace(ctx, 1)).rejects.toMatchObject({
      status: 403,
    });
    await expect(saveFinanceAccount(ctx, {})).rejects.toMatchObject({
      status: 403,
    });
  }
});

it("posts a balanced draft once, rejects stale edits, and reconciles the ledger and trial balance", async () => {
  const ctx = await resolveActorContext(adminId);
  const bankInput = {
    requestId: randomUUID(),
    code: codePrefix + "11",
    name: "검사 보통예금",
    type: "ASSET",
    active: true,
  };
  const bank = await saveFinanceAccount(ctx, bankInput);
  accountIds.push(bank.id);
  expect(await saveFinanceAccount(ctx, bankInput)).toEqual(bank);
  await expect(
    saveFinanceAccount(ctx, { ...bankInput, requestId: randomUUID() }),
  ).rejects.toMatchObject({ status: 409 });
  const capital = await saveFinanceAccount(ctx, {
    requestId: randomUUID(),
    code: codePrefix + "12",
    name: "검사 자본금",
    type: "EQUITY",
    active: true,
  });
  accountIds.push(capital.id);

  const lines = (value: string, credit = value) => [
    { accountId: bank.id, debit: value, credit: "0" },
    { accountId: capital.id, debit: "0", credit },
  ];
  const reportFilter = { from: "2094-04-01", to: "2094-04-30" };
  const first = await saveFinanceJournal(ctx, {
    requestId: randomUUID(),
    postingDate: "2094-03-31",
    description: "검사 기초 자본",
    lines: lines("293"),
  });
  journalIds.push(first.id);
  await postFinanceJournal(ctx, {
    id: first.id,
    rowVersion: first.rowVersion,
    requestId: randomUUID(),
  });

  const fields = { postingDate: "2094-04-01", description: "검사 추가 납입" };
  const draft = await saveFinanceJournal(ctx, {
    ...fields,
    requestId: randomUUID(),
    lines: lines("200", "199"),
  });
  journalIds.push(draft.id);
  await expect(
    postFinanceJournal(ctx, {
      id: draft.id,
      rowVersion: draft.rowVersion,
      requestId: randomUUID(),
    }),
  ).rejects.toMatchObject({ status: 422 });
  expect(
    (await financeReports(ctx, reportFilter)).ledger.filter((row) =>
      accountIds.includes(row.accountId),
    ),
  ).toEqual([]);

  const revision = {
    ...fields,
    id: draft.id,
    rowVersion: draft.rowVersion,
    requestId: randomUUID(),
    lines: lines("9007199254740993"),
  };
  const revised = await saveFinanceJournal(ctx, revision);
  expect(await saveFinanceJournal(ctx, revision)).toEqual(revised);
  await expect(
    saveFinanceJournal(ctx, { ...revision, requestId: randomUUID() }),
  ).rejects.toMatchObject({ status: 409 });
  const posting = {
    id: revised.id,
    rowVersion: revised.rowVersion,
    requestId: randomUUID(),
  };
  const [posted, repeated] = await Promise.all([
    postFinanceJournal(ctx, posting),
    postFinanceJournal(ctx, posting),
  ]);
  expect(posted).toMatchObject({ status: "POSTED" });
  expect(repeated).toEqual(posted);
  await expect(
    postFinanceJournal(ctx, {
      ...posting,
      rowVersion: posted.rowVersion,
      requestId: randomUUID(),
    }),
  ).rejects.toMatchObject({ status: 409 });

  const reports = await financeReports(ctx, {
    ...reportFilter,
    accountId: bank.id,
  });
  expect(reports.ledger).toEqual([
    expect.objectContaining({
      number: posted.number,
      accountId: bank.id,
      debit: "9007199254740993",
      credit: "0",
    }),
  ]);
  expect(reports.trial).toContainEqual(
    expect.objectContaining({
      id: bank.id,
      openingDebit: "293",
      debit: "9007199254740993",
      closingDebit: "9007199254741286",
    }),
  );
  expect(reports.trial).toContainEqual(
    expect.objectContaining({
      id: capital.id,
      openingCredit: "293",
      credit: "9007199254740993",
      closingCredit: "9007199254741286",
    }),
  );
  expect(reports.totals.openingDebit).toBe(reports.totals.openingCredit);
  expect(reports.totals.debit).toBe(reports.totals.credit);
  expect(reports.totals.closingDebit).toBe(reports.totals.closingCredit);
  expect(reports.statements.difference).toBe("0");
  expect(reports.statements.groups.ASSET.accounts).toContainEqual(
    expect.objectContaining({ code: bank.code, balance: "9007199254741286" }),
  );
  expect(
    await db
      .select()
      .from(auditEvents)
      .where(
        and(
          eq(auditEvents.actorId, adminId),
          eq(auditEvents.action, "finance.journal.post"),
          eq(auditEvents.outcome, "SUCCESS"),
        ),
      ),
  ).toHaveLength(2);
});
