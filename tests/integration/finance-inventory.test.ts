import { randomUUID } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { resolveActorContext } from "../../packages/server/auth/context";
import { db } from "../../packages/server/db";
import {
  appUsers,
  approvalRequests,
  commandResults,
  employees,
  orderLines,
  organizations,
  purchaseDrafts,
  purchaseItems,
  purchaseLines,
  purchaseOrders,
  purchaseReceipts,
  purchaseSubmissions,
  suppliers,
} from "../../packages/server/db/schema";
import {
  inventoryLedgerBalance,
  postInventoryAccounting,
  verifyInventoryOpening,
} from "../../packages/server/finance/inventory";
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
  billableFinanceReceipts,
  postPurchaseInvoice,
} from "../../packages/server/finance/settlements";
import {
  financeAccounts,
  financeJournals,
  financeLedgerEntries,
  financeOpenItems,
  financePeriods,
} from "../../packages/server/finance/tables";
import {
  manufacturingItems,
  manufacturingWarehouses,
  stockEntries,
  stockMovements,
} from "../../packages/server/manufacturing/tables";
import {
  inventoryValuationMovements,
  inventoryValuationSettings,
} from "../../packages/server/manufacturing/valuation-tables";

const orgId = randomUUID();
const actorId = randomUUID();
const closerId = randomUUID();
const employeeId = randomUUID();
const supplierId = randomUUID();
const purchaseItemId = randomUUID();
const inventoryItemId = randomUUID();
const warehouseId = randomUUID();
const draftId = randomUUID();
const approvalId = randomUUID();
const orderId = randomUUID();
const sourceLineId = randomUUID();
const receiptIds = [randomUUID(), randomUUID()];
const journalIds: string[] = [];
const accountIds: string[] = [];
const entryIds: string[] = [];
const movementIds: string[] = [];
const prefix = BigInt("0x" + orgId.slice(0, 8))
  .toString()
  .padStart(10, "0");
const day = "2075-06-15";

beforeAll(async () => {
  await db.transaction(async (tx) => {
    await tx
      .insert(organizations)
      .values({ id: orgId, code: "IV" + prefix, name: "검사 재고 조직" });
    await tx.insert(employees).values({
      id: employeeId,
      employeeNo: "IV" + prefix,
      name: "검사 직원",
      orgId,
      hireDate: "2026-01-01",
    });
    await tx.insert(appUsers).values(
      [actorId, closerId].map((id) => ({
        id,
        issuer: "finance-inventory-tests",
        subject: id,
        orgId,
        roleCode: "FINANCE_MANAGER",
        dataScope: "ALL",
      })),
    );
    await tx
      .insert(suppliers)
      .values({ id: supplierId, code: "IV" + prefix, name: "검사 공급사" });
    await tx.insert(purchaseItems).values({
      id: purchaseItemId,
      code: "IV" + prefix,
      name: "검사 소재",
      unit: "개",
    });
    await tx.insert(manufacturingItems).values({
      id: inventoryItemId,
      orgId,
      code: "IV" + prefix,
      name: "검사 소재",
      unit: "개",
    });
    await tx
      .insert(manufacturingWarehouses)
      .values({ id: warehouseId, orgId, code: "WAREHOUSE", name: "검사 창고" });
    await tx
      .insert(purchaseDrafts)
      .values({ id: draftId, ownerId: actorId, lines: [] });
    await tx.insert(approvalRequests).values({
      id: approvalId,
      kind: "purchase",
      title: "검사 재고 구매",
      ownerId: actorId,
      employeeId,
      orgId,
      status: "APPROVED",
      organization: "검사 재고 조직",
      applicant: "검사 직원",
    });
    await tx.insert(purchaseSubmissions).values({ approvalId, draftId });
    await tx.insert(purchaseLines).values({
      approvalId,
      sourceLineId,
      ordinal: 1,
      id: purchaseItemId,
      code: "IV" + prefix,
      name: "검사 소재",
      unit: "개",
      quantity: 6,
    });
    await tx.insert(purchaseOrders).values({
      id: orderId,
      approvalId,
      supplierId,
      supplier: "검사 공급사",
      createdBy: actorId,
    });
    await tx
      .insert(orderLines)
      .values({ orderId, approvalId, sourceLineId, quantity: 6 });
    await tx.insert(purchaseReceipts).values(
      receiptIds.map((id) => ({
        id,
        orderId,
        sourceLineId,
        quantity: 3,
        location: "검사 창고",
        receivedBy: actorId,
        receivedAt: new Date(day + "T00:00:00Z"),
      })),
    );
  });
});

afterAll(async () => {
  await db.transaction(async (tx) => {
    await tx
      .delete(financePeriods)
      .where(eq(financePeriods.reviewedBy, actorId));
    if (journalIds.length)
      await tx
        .delete(financeOpenItems)
        .where(inArray(financeOpenItems.id, journalIds));
    if (movementIds.length)
      await tx
        .delete(inventoryValuationMovements)
        .where(inArray(inventoryValuationMovements.movementId, movementIds));
    await tx
      .delete(inventoryValuationSettings)
      .where(eq(inventoryValuationSettings.orgId, orgId));
    if (entryIds.length) {
      await tx
        .delete(stockMovements)
        .where(inArray(stockMovements.entryId, entryIds));
      await tx.delete(stockEntries).where(inArray(stockEntries.id, entryIds));
    }
    if (journalIds.length) {
      await tx
        .delete(financeLedgerEntries)
        .where(inArray(financeLedgerEntries.journalId, journalIds));
      await tx
        .delete(financeJournals)
        .where(inArray(financeJournals.id, journalIds));
    }
    await tx
      .delete(purchaseReceipts)
      .where(inArray(purchaseReceipts.id, receiptIds));
    await tx.delete(orderLines).where(eq(orderLines.orderId, orderId));
    await tx.delete(purchaseOrders).where(eq(purchaseOrders.id, orderId));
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
    await tx.delete(purchaseItems).where(eq(purchaseItems.id, purchaseItemId));
    await tx.delete(suppliers).where(eq(suppliers.id, supplierId));
    await tx
      .delete(manufacturingItems)
      .where(eq(manufacturingItems.id, inventoryItemId));
    await tx
      .delete(manufacturingWarehouses)
      .where(eq(manufacturingWarehouses.id, warehouseId));
    if (accountIds.length)
      await tx
        .delete(financeAccounts)
        .where(inArray(financeAccounts.id, accountIds));
    await tx
      .delete(commandResults)
      .where(inArray(commandResults.actorId, [actorId, closerId]));
    await tx.delete(appUsers).where(inArray(appUsers.id, [actorId, closerId]));
    await tx.delete(employees).where(eq(employees.id, employeeId));
    await tx.delete(organizations).where(eq(organizations.id, orgId));
  });
});

it("reconciles the existing opening voucher and clears valued receipts without duplicating stock assets", async () => {
  const ctx = await resolveActorContext(actorId);
  const definitions = [
    { code: "01", name: "재고자산", type: "ASSET" },
    { code: "02", name: "미청구매입", type: "LIABILITY" },
    { code: "03", name: "매출원가", type: "EXPENSE" },
    { code: "04", name: "재고조정", type: "EXPENSE" },
    { code: "05", name: "매입가격차이", type: "EXPENSE" },
    { code: "06", name: "기초 자본", type: "EQUITY" },
  ] as const;
  for (const definition of definitions) {
    const saved = await saveFinanceAccount(ctx, {
      ...definition,
      code: prefix + definition.code,
      requestId: randomUUID(),
      active: true,
    });
    accountIds.push(saved.id);
  }
  const [
    inventoryAccountId,
    receivedNotBilledAccountId,
    cogsAccountId,
    adjustmentAccountId,
    priceVarianceAccountId,
    equity,
  ] = accountIds;
  const config = {
    inventoryAccountId,
    receivedNotBilledAccountId,
    cogsAccountId,
    adjustmentAccountId,
    priceVarianceAccountId,
  };
  const opening = await saveFinanceJournal(ctx, {
    requestId: randomUUID(),
    postingDate: day,
    description: "검사 기초 재고",
    lines: [
      { accountId: inventoryAccountId, debit: "700", credit: "0" },
      { accountId: equity, debit: "0", credit: "700" },
    ],
  });
  journalIds.push(opening.id);
  await postFinanceJournal(ctx, {
    requestId: randomUUID(),
    id: opening.id,
    rowVersion: opening.rowVersion,
  });
  const openingInput = {
    ...config,
    effectiveDate: day,
    amount: "700",
    journalId: opening.id,
  };
  await expect(
    db.transaction((tx) =>
      verifyInventoryOpening(tx, { ...openingInput, journalId: randomUUID() }),
    ),
  ).rejects.toMatchObject({ status: 422 });
  await expect(
    db.transaction((tx) =>
      verifyInventoryOpening(tx, { ...openingInput, amount: "701" }),
    ),
  ).rejects.toMatchObject({ status: 422 });
  await db.transaction(async (tx) => {
    expect(await verifyInventoryOpening(tx, openingInput)).toEqual({
      journalId: opening.id,
      amount: "700",
    });
    await tx.insert(inventoryValuationSettings).values({
      ...config,
      orgId,
      openedDate: day,
      openedBy: actorId,
      reference: "검사 개시 재고",
      openingJournalId: opening.id,
    });
  });
  expect(
    await db.transaction((tx) =>
      inventoryLedgerBalance(tx, inventoryAccountId, day),
    ),
  ).toBe("700");
  const manual = saveFinanceJournal(ctx, {
    requestId: randomUUID(),
    postingDate: day,
    description: "검사 직접 전기",
    lines: opening.lines,
  });
  await expect(manual).rejects.toMatchObject({ status: 422 });

  const requestIds = [randomUUID(), randomUUID()];
  for (const [index, receiptId] of receiptIds.entries()) {
    const input = {
      requestId: requestIds[index],
      receiptId,
      postingDate: day,
      reference: "검사 매입 " + index,
      unitPrice: index ? "90" : "110",
    };
    await expect(postPurchaseInvoice(ctx, input)).rejects.toMatchObject({
      status: 422,
    });
    expect((await billableFinanceReceipts(ctx, 1)).rows).toContainEqual(
      expect.objectContaining({ id: receiptId, valuationStatus: "WAITING" }),
    );
    const entryId = randomUUID();
    const movementId = randomUUID();
    entryIds.push(entryId);
    movementIds.push(movementId);
    journalIds.push(entryId);
    await db.transaction(async (tx) => {
      await tx.insert(stockEntries).values({
        id: entryId,
        orgId,
        kind: "PURCHASE_RECEIPT",
        purchaseReceiptId: receiptId,
        createdAt: new Date(day + "T00:00:00Z"),
      });
      await tx.insert(stockMovements).values({
        id: movementId,
        entryId,
        itemId: inventoryItemId,
        warehouseId,
        quantity: "3",
      });
      const journal = await postInventoryAccounting(tx, ctx, {
        id: entryId,
        postingDate: day,
        description: "검사 구매 입고 " + index,
        amount: "300",
        kind: "PURCHASE_RECEIPT",
        accounts: config,
      });
      await tx.insert(inventoryValuationMovements).values({
        orgId,
        movementId,
        journalId: journal?.id,
        amount: "300",
        quantityAfter: "3",
        amountAfter: "300",
      });
    });
    expect((await billableFinanceReceipts(ctx, 1)).rows).toContainEqual(
      expect.objectContaining({
        id: receiptId,
        valuationStatus: "VALUED",
        valuationAmount: "300",
      }),
    );
    await expect(
      postPurchaseInvoice(ctx, { ...input, accountId: inventoryAccountId }),
    ).rejects.toMatchObject({ status: 422 });
    const invoice = await postPurchaseInvoice(ctx, input);
    journalIds.push(invoice.id);
    expect(await postPurchaseInvoice(ctx, input)).toEqual(invoice);
    const rows = await db
      .select()
      .from(financeLedgerEntries)
      .where(
        and(
          eq(financeLedgerEntries.journalId, invoice.id),
          eq(financeLedgerEntries.accountId, priceVarianceAccountId),
        ),
      );
    expect(rows).toMatchObject(
      index ? [{ credit: "30", debit: "0" }] : [{ debit: "30", credit: "0" }],
    );
  }
  const report = await financeReports(ctx, { from: day, to: day });
  expect(report.trial).toContainEqual(
    expect.objectContaining({ id: inventoryAccountId, closingDebit: "1300" }),
  );
  expect(report.trial).toContainEqual(
    expect.objectContaining({
      id: receivedNotBilledAccountId,
      debit: "600",
      credit: "600",
      closingCredit: "0",
    }),
  );
  expect(report.statements.difference).toBe("0");
  const reviewed = await reviewFinancePeriod(ctx, {
    month: "2075-06",
    requestId: randomUUID(),
  });
  await closeFinancePeriod(await resolveActorContext(closerId), {
    month: "2075-06",
    requestId: randomUUID(),
    rowVersion: reviewed.rowVersion,
  });
  for (const kind of ["SALE", "NO_GL"] as const)
    await expect(
      db.transaction((tx) =>
        postInventoryAccounting(tx, ctx, {
          id: randomUUID(),
          postingDate: day,
          description: "검사 마감 재고",
          kind,
          amount: kind === "NO_GL" ? "0" : "300",
          accounts: config,
        }),
      ),
    ).rejects.toMatchObject({ code: "PERIOD_CLOSED" });
});
