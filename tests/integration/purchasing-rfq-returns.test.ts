import { randomUUID } from "node:crypto";
import { and, eq, inArray, sql } from "drizzle-orm";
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
import { readLotWorkspace } from "../../packages/server/manufacturing/lot";
import { executeManufacturing } from "../../packages/server/manufacturing/service";
import {
  inventoryLotMovements,
  inventoryLots,
  inventoryLotTracking,
} from "../../packages/server/manufacturing/lot-tables";
import {
  manufacturingItems,
  manufacturingWarehouses,
  stockEntries,
  stockMovements,
} from "../../packages/server/manufacturing/tables";
import { inventoryDate } from "../../packages/server/manufacturing/valuation-post";
import {
  inventoryValuationBalances,
  inventoryValuationMovements,
  inventoryValuationSettings,
} from "../../packages/server/manufacturing/valuation-tables";
import {
  postPurchaseReturn,
  purchaseReturnWorkspace,
} from "../../packages/server/purchasing/returns";
import {
  applyRfqCommand,
  createRfq,
  rfqDetail,
  rfqWorkspace,
} from "../../packages/server/purchasing/rfq";
import {
  fulfillOrder,
  makeOrder,
  orderSource,
} from "../../packages/server/purchasing/service";
import {
  purchaseDebitNotes,
  purchaseReturns,
  purchaseRfqQuotes,
  purchaseRfqSuppliers,
  purchaseRfqs,
} from "../../packages/server/purchasing/tables";

const orgId = randomUUID();
const otherOrg = randomUUID();
const buyer = randomUUID();
const outsider = randomUUID();
const maker = randomUUID();
const finance = randomUUID();
const closer = randomUUID();
const actors = [buyer, outsider, maker, finance, closer];
const employeeId = randomUUID();
const warehouseId = randomUUID();
const supplierIds = [randomUUID(), randomUUID(), randomUUID()];
const purchaseItemIds = [randomUUID(), randomUUID()];
const stockItemIds = [randomUUID(), randomUUID()];
const approvals = [randomUUID(), randomUUID()];
const draftIds = [randomUUID(), randomUUID()];
const lineIds = [randomUUID(), randomUUID()];
const returnLineIds = [randomUUID(), randomUUID()];
const accounts = {
  inventoryAccountId: randomUUID(),
  receivedNotBilledAccountId: randomUUID(),
  cogsAccountId: randomUUID(),
  adjustmentAccountId: randomUUID(),
  priceVarianceAccountId: randomUUID(),
};
const invoiceIds: string[] = [];
const tag = orgId.slice(0, 8);
const codes = ["RF-A-" + tag, "RF-B-" + tag];
const today = inventoryDate.format(new Date());
const yesterday = inventoryDate.format(new Date(Date.now() - 86400000));
const nextMonth = inventoryDate.format(new Date(Date.now() + 30 * 86400000));
const month = today.slice(0, 7);
let periodInserted = false;

beforeAll(async () => {
  await db.transaction(async (tx) => {
    await tx.insert(organizations).values([
      { id: orgId, code: "RF" + tag, name: "견적 반품 검사 조직" },
      { id: otherOrg, code: "RO" + tag, name: "다른 검사 조직" },
    ]);
    await tx.insert(employees).values({
      id: employeeId,
      orgId,
      employeeNo: "RF" + tag,
      name: "검사 직원",
      hireDate: "2026-01-01",
    });
    await tx.insert(appUsers).values(
      actors.map((id) => ({
        id,
        issuer: "purchase-rfq-returns-test",
        subject: id,
        orgId: id === outsider ? otherOrg : orgId,
        roleCode:
          id === maker
            ? "PRODUCTION_MANAGER"
            : id === finance || id === closer
              ? "FINANCE_MANAGER"
              : "PURCHASER",
        dataScope: id === finance || id === closer ? "ALL" : "ORG",
      })),
    );
    await tx.insert(suppliers).values(
      supplierIds.map((id, index) => ({
        id,
        code: "RS" + index + tag,
        name: "검사 공급사 " + (index + 1),
      })),
    );
    await tx.insert(purchaseItems).values(
      purchaseItemIds.map((id, index) => ({
        id,
        code: codes[index],
        name: index ? "로트 소재" : "일반 소재",
        unit: "EA",
      })),
    );
    await tx.insert(manufacturingItems).values(
      stockItemIds.map((id, index) => ({
        id,
        orgId,
        code: codes[index],
        name: index ? "로트 소재" : "일반 소재",
        unit: "EA",
      })),
    );
    await tx.insert(manufacturingWarehouses).values({
      id: warehouseId,
      orgId,
      code: "RW" + tag,
      name: "검사 창고",
    });
    await tx.insert(inventoryLotTracking).values({
      orgId,
      itemId: stockItemIds[1],
      reference: "검사 로트 추적",
      openedBy: maker,
    });
    const types = ["ASSET", "LIABILITY", "EXPENSE", "EXPENSE", "EXPENSE"];
    await tx.insert(financeAccounts).values(
      Object.values(accounts).map((id, index) => ({
        id,
        code: "RF" + index + tag,
        name: "검사 계정 " + index,
        type: types[index] as "ASSET",
      })),
    );
    await tx.insert(inventoryValuationSettings).values({
      ...accounts,
      orgId,
      openedDate: today,
      openedBy: finance,
      reference: "검사 개시",
    });
    for (const [index, approvalId] of approvals.entries()) {
      await tx.insert(purchaseDrafts).values({
        id: draftIds[index],
        ownerId: buyer,
        lines: [],
      });
      await tx.insert(approvalRequests).values({
        id: approvalId,
        kind: "purchase",
        title: index ? "반품 검사 구매" : "견적 검사 구매",
        ownerId: buyer,
        employeeId,
        orgId,
        status: "APPROVED",
        organization: "견적 반품 검사 조직",
        applicant: "검사 직원",
      });
      await tx
        .insert(purchaseSubmissions)
        .values({ approvalId, draftId: draftIds[index] });
      const ids = index ? returnLineIds : lineIds;
      await tx.insert(purchaseLines).values(
        purchaseItemIds.map((itemId, n) => ({
          approvalId,
          sourceLineId: ids[n],
          ordinal: n + 1,
          id: itemId,
          code: codes[n],
          name: n ? "로트 소재" : "일반 소재",
          unit: "EA",
          quantity: n ? (index ? 5 : 4) : 10,
        })),
      );
    }
  });
});

afterAll(async () => {
  await db.transaction(async (tx) => {
    if (periodInserted)
      await tx.delete(financePeriods).where(eq(financePeriods.month, month));
    const notes = await tx
      .select({ id: purchaseDebitNotes.id })
      .from(purchaseDebitNotes)
      .innerJoin(
        purchaseReturns,
        eq(purchaseReturns.id, purchaseDebitNotes.returnId),
      )
      .where(eq(purchaseReturns.orgId, orgId));
    const noteIds = notes.map((row) => row.id);
    if (noteIds.length)
      await tx
        .delete(purchaseDebitNotes)
        .where(inArray(purchaseDebitNotes.id, noteIds));
    await tx.delete(purchaseReturns).where(eq(purchaseReturns.orgId, orgId));
    const entries = await tx
      .select({ id: stockEntries.id })
      .from(stockEntries)
      .where(eq(stockEntries.orgId, orgId));
    const entryIds = entries.map((row) => row.id);
    const lotIds = tx
      .select({ id: inventoryLots.id })
      .from(inventoryLots)
      .where(eq(inventoryLots.orgId, orgId));
    await tx
      .delete(inventoryLotMovements)
      .where(inArray(inventoryLotMovements.lotId, lotIds));
    await tx.delete(inventoryLots).where(eq(inventoryLots.orgId, orgId));
    await tx
      .delete(inventoryLotTracking)
      .where(eq(inventoryLotTracking.orgId, orgId));
    await tx
      .delete(inventoryValuationMovements)
      .where(eq(inventoryValuationMovements.orgId, orgId));
    await tx
      .delete(inventoryValuationBalances)
      .where(eq(inventoryValuationBalances.orgId, orgId));
    await tx
      .delete(inventoryValuationSettings)
      .where(eq(inventoryValuationSettings.orgId, orgId));
    if (entryIds.length) {
      await tx
        .delete(stockMovements)
        .where(inArray(stockMovements.entryId, entryIds));
      await tx.delete(stockEntries).where(inArray(stockEntries.id, entryIds));
    }
    const journalIds = [...entryIds, ...invoiceIds, ...noteIds];
    if (journalIds.length) {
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
    const rfqIds = tx
      .select({ id: purchaseRfqs.id })
      .from(purchaseRfqs)
      .where(inArray(purchaseRfqs.approvalId, approvals));
    await tx
      .update(purchaseRfqs)
      .set({ status: "OPEN", selectedQuoteId: null, orderId: null })
      .where(inArray(purchaseRfqs.approvalId, approvals));
    await tx
      .delete(purchaseRfqQuotes)
      .where(inArray(purchaseRfqQuotes.rfqId, rfqIds));
    await tx
      .delete(purchaseRfqSuppliers)
      .where(inArray(purchaseRfqSuppliers.rfqId, rfqIds));
    await tx
      .delete(purchaseRfqs)
      .where(inArray(purchaseRfqs.approvalId, approvals));
    const orderIds = tx
      .select({ id: purchaseOrders.id })
      .from(purchaseOrders)
      .where(inArray(purchaseOrders.approvalId, approvals));
    await tx
      .delete(purchaseReceipts)
      .where(inArray(purchaseReceipts.orderId, orderIds));
    await tx
      .delete(orderLines)
      .where(inArray(orderLines.approvalId, approvals));
    await tx
      .delete(purchaseOrders)
      .where(inArray(purchaseOrders.approvalId, approvals));
    await tx
      .delete(purchaseLines)
      .where(inArray(purchaseLines.approvalId, approvals));
    await tx
      .delete(purchaseSubmissions)
      .where(inArray(purchaseSubmissions.approvalId, approvals));
    await tx
      .delete(approvalRequests)
      .where(inArray(approvalRequests.id, approvals));
    await tx.delete(purchaseDrafts).where(inArray(purchaseDrafts.id, draftIds));
    await tx
      .delete(purchaseItems)
      .where(inArray(purchaseItems.id, purchaseItemIds));
    await tx.delete(suppliers).where(inArray(suppliers.id, supplierIds));
    await tx
      .delete(manufacturingItems)
      .where(eq(manufacturingItems.orgId, orgId));
    await tx
      .delete(manufacturingWarehouses)
      .where(eq(manufacturingWarehouses.orgId, orgId));
    await tx
      .delete(financeAccounts)
      .where(inArray(financeAccounts.id, Object.values(accounts)));
    await tx
      .delete(commandResults)
      .where(inArray(commandResults.actorId, actors));
    await tx.delete(appUsers).where(inArray(appUsers.id, actors));
    await tx.delete(employees).where(eq(employees.id, employeeId));
    await tx
      .delete(organizations)
      .where(inArray(organizations.id, [orgId, otherOrg]));
  });
});

async function journalLines(id: string) {
  return db
    .select({
      accountId: financeLedgerEntries.accountId,
      debit: financeLedgerEntries.debit,
      credit: financeLedgerEntries.credit,
    })
    .from(financeLedgerEntries)
    .where(eq(financeLedgerEntries.journalId, id))
    .orderBy(financeLedgerEntries.ordinal);
}

async function stockValue(itemId: string) {
  const [row] = await db
    .select({
      quantity: inventoryValuationBalances.quantity,
      amount: inventoryValuationBalances.amount,
    })
    .from(inventoryValuationBalances)
    .where(
      and(
        eq(inventoryValuationBalances.orgId, orgId),
        eq(inventoryValuationBalances.itemId, itemId),
        eq(inventoryValuationBalances.warehouseId, warehouseId),
      ),
    );
  return {
    quantity: Number(row.quantity),
    amount: row.amount,
  };
}

it("공급사 3곳의 견적을 비교하고 만료 견적을 제외해 선정한 견적으로 발주를 만든다", async () => {
  const ctx = await resolveActorContext(buyer);
  const foreign = await resolveActorContext(outsider);
  const approvalId = approvals[0];
  await expect(
    createRfq(ctx, {
      requestId: randomUUID(),
      approvalId,
      supplierIds: [supplierIds[0]],
    }),
  ).rejects.toThrow();
  await expect(
    createRfq(foreign, {
      requestId: randomUUID(),
      approvalId,
      supplierIds: supplierIds.slice(0, 2),
    }),
  ).rejects.toMatchObject({ status: 404 });
  const create = { requestId: randomUUID(), approvalId, supplierIds };
  const rfq = await createRfq(ctx, create);
  expect(await createRfq(ctx, create)).toEqual(rfq);
  expect(rfq.number).toMatch(/^RFQ-\d{8}$/);
  expect((await rfqWorkspace(ctx, 1)).rows.map((row) => row.id)).toContain(
    rfq.id,
  );
  expect(
    (await rfqWorkspace(foreign, 1)).rows.map((row) => row.id),
  ).not.toContain(rfq.id);
  await expect(rfqDetail(foreign, rfq.id)).rejects.toMatchObject({
    status: 404,
  });

  let version = (await rfqDetail(ctx, rfq.id)).rowVersion;
  const quote = async (
    index: number,
    validUntil: string,
    prices: [string, string],
    lead: [number, number],
  ) => {
    const result = await applyRfqCommand(ctx, rfq.id, {
      action: "quote",
      requestId: randomUUID(),
      rowVersion: version,
      supplierId: supplierIds[index],
      validUntil,
      lines: lineIds.map((sourceLineId, n) => ({
        sourceLineId,
        unitPrice: prices[n],
        leadTimeDays: lead[n],
      })),
    });
    version = result.rowVersion;
    return result;
  };
  await quote(0, nextMonth, ["100", "500"], [7, 3]);
  await quote(1, nextMonth, ["90", "600"], [14, 10]);
  await quote(2, yesterday, ["80", "400"], [5, 5]);
  await expect(
    applyRfqCommand(ctx, rfq.id, {
      action: "quote",
      requestId: randomUUID(),
      rowVersion: version - 1,
      supplierId: supplierIds[0],
      validUntil: nextMonth,
      lines: lineIds.map((sourceLineId) => ({
        sourceLineId,
        unitPrice: "1",
        leadTimeDays: 1,
      })),
    }),
  ).rejects.toMatchObject({ status: 409 });
  await expect(
    applyRfqCommand(ctx, rfq.id, {
      action: "quote",
      requestId: randomUUID(),
      rowVersion: version,
      supplierId: randomUUID(),
      validUntil: nextMonth,
      lines: lineIds.map((sourceLineId) => ({
        sourceLineId,
        unitPrice: "1",
        leadTimeDays: 1,
      })),
    }),
  ).rejects.toMatchObject({ status: 422 });

  const detail = await rfqDetail(ctx, rfq.id);
  const bySupplier = (index: number) =>
    detail.quotes.find((row) => row.supplierId === supplierIds[index])!;
  expect(detail.lowestTotal).toBe("3000");
  expect(
    [0, 1, 2].map((index) => {
      const row = bySupplier(index);
      return [row.total, row.expired, row.lowest, row.leadTimeDays];
    }),
  ).toEqual([
    ["3000", false, true, 7],
    ["3300", false, false, 14],
    ["2400", true, false, 5],
  ]);
  expect(detail.lines.map((row) => row.lowestQuoteIds)).toEqual([
    [bySupplier(1).id],
    [bySupplier(0).id],
  ]);

  await expect(
    applyRfqCommand(ctx, rfq.id, {
      action: "select",
      requestId: randomUUID(),
      rowVersion: version,
      quoteId: bySupplier(2).id,
      reason: "단가 최저",
    }),
  ).rejects.toMatchObject({ status: 422, code: "QUOTE_EXPIRED" });
  await expect(
    applyRfqCommand(ctx, rfq.id, {
      action: "select",
      requestId: randomUUID(),
      rowVersion: version,
      quoteId: bySupplier(1).id,
    }),
  ).rejects.toMatchObject({ status: 422, code: "SELECTION_REASON_REQUIRED" });
  const select = () =>
    applyRfqCommand(ctx, rfq.id, {
      action: "select",
      requestId: randomUUID(),
      rowVersion: version,
      quoteId: bySupplier(1).id,
      reason: "1번 품목 단가와 품질 이력 우선",
    });
  version = (await select()).rowVersion;
  // 선정 후 다른 공급사 견적이 바뀌면 선정을 풀고 다시 비교한다.
  await quote(0, nextMonth, ["100", "500"], [6, 3]);
  expect(await rfqDetail(ctx, rfq.id)).toMatchObject({
    status: "OPEN",
    selectedQuoteId: null,
    selectionReason: null,
  });
  const selected = await select();
  const orderInput = {
    action: "order" as const,
    requestId: randomUUID(),
    rowVersion: selected.rowVersion,
  };
  const ordered = await applyRfqCommand(ctx, rfq.id, orderInput);
  expect(await applyRfqCommand(ctx, rfq.id, orderInput)).toEqual(ordered);
  const after = await rfqDetail(ctx, rfq.id);
  expect(after).toMatchObject({
    status: "ORDERED",
    selectedQuoteId: bySupplier(1).id,
    selectionReason: "1번 품목 단가와 품질 이력 우선",
  });
  expect(after.order?.number).toMatch(/^PO-\d{8}$/);
  const [po] = await db
    .select()
    .from(purchaseOrders)
    .where(eq(purchaseOrders.id, after.order!.id));
  expect(po.supplierId).toBe(supplierIds[1]);
  const source = await orderSource(ctx, approvalId);
  expect(source.lines.map((row) => row.remaining)).toEqual([0, 0]);
  expect(source.orders.map((row) => row.id)).toEqual([after.order!.id]);
  await expect(
    applyRfqCommand(ctx, rfq.id, {
      ...orderInput,
      requestId: randomUUID(),
      rowVersion: after.rowVersion,
    }),
  ).rejects.toMatchObject({ status: 409 });
  await expect(
    createRfq(ctx, { requestId: randomUUID(), approvalId, supplierIds }),
  ).rejects.toMatchObject({ status: 409 });
  const audits = await db
    .select({ action: auditEvents.action })
    .from(auditEvents)
    .where(
      and(
        eq(auditEvents.actorId, buyer),
        sql`${auditEvents.subjectIds} @> ${JSON.stringify([rfq.id])}::jsonb`,
      ),
    );
  expect(audits.map((row) => row.action)).toEqual(
    expect.arrayContaining([
      "purchase.rfq.create",
      "purchase.rfq.quote",
      "purchase.rfq.select",
      "purchase.rfq.order",
    ]),
  );
});

it("청구 후 반품은 채무를 줄이는 매입 반품 전표를, 미청구 반품은 청구 수량 감소를 남기고 경합 초과를 막는다", async () => {
  const ctx = await resolveActorContext(buyer);
  const foreign = await resolveActorContext(outsider);
  const makerCtx = await resolveActorContext(maker);
  const financeCtx = await resolveActorContext(finance);
  const approvalId = approvals[1];
  const order = await makeOrder(ctx, approvalId, {
    requestId: randomUUID(),
    supplierId: supplierIds[0],
    lines: returnLineIds.map((sourceLineId, n) => ({
      sourceLineId,
      quantity: n ? 5 : 10,
    })),
  });
  await fulfillOrder(ctx, approvalId, {
    action: "confirm",
    orderId: order.id,
    requestId: randomUUID(),
  });
  const receive = (n: number) =>
    fulfillOrder(ctx, approvalId, {
      action: "receive",
      orderId: order.id,
      requestId: randomUUID(),
      sourceLineId: returnLineIds[n],
      quantity: n ? 5 : 10,
      location: "검사 창고",
    });
  const plain = await receive(0);
  const lotted = await receive(1);
  const stock = (receiptId: string, input: object) =>
    executeManufacturing(makerCtx, {
      action: "purchaseReceipt",
      orgId,
      requestId: randomUUID(),
      receiptId,
      targetId: warehouseId,
      ...input,
    });
  await stock(plain.id, {
    valuation: { unitCost: "100", reference: "구매 단가 100" },
  });
  const returnInput = {
    requestId: randomUUID(),
    receiptId: lotted.id,
    quantity: 2,
    reason: "포장 불량",
  };
  await expect(postPurchaseReturn(ctx, returnInput)).rejects.toMatchObject({
    status: 409,
  });
  await stock(lotted.id, {
    valuation: { unitCost: "50", reference: "구매 단가 50" },
    lotAllocations: ["LA", "LB"].map((code, n) => ({
      itemId: stockItemIds[1],
      warehouseId,
      direction: "IN",
      quantity: n ? "2" : "3",
      newLot: { code: code + tag, manufacturedOn: today },
    })),
  });
  const invoice = await postPurchaseInvoice(financeCtx, {
    requestId: randomUUID(),
    receiptId: plain.id,
    postingDate: today,
    reference: "검사 매입 청구",
    unitPrice: "110",
  });
  invoiceIds.push(invoice.id);
  expect(invoice.amount).toBe("1100");

  await expect(
    postPurchaseReturn(foreign, {
      ...returnInput,
      receiptId: plain.id,
      quantity: 3,
    }),
  ).rejects.toMatchObject({ status: 404 });
  const first = {
    requestId: randomUUID(),
    receiptId: plain.id,
    quantity: 3,
    reason: "수입검사 불합격",
  };
  const returned = await postPurchaseReturn(ctx, first);
  expect(await postPurchaseReturn(ctx, first)).toEqual(returned);
  expect(returned.number).toMatch(/^PR-\d{8}$/);
  expect(await stockValue(stockItemIds[0])).toEqual({
    quantity: 7,
    amount: "700",
  });
  const [header] = await db
    .select()
    .from(purchaseReturns)
    .where(eq(purchaseReturns.id, returned.id));
  expect(header).toMatchObject({ cost: "300", invoiceId: invoice.id });
  expect(await journalLines(header.stockEntryId)).toEqual([
    {
      accountId: accounts.receivedNotBilledAccountId,
      debit: "300",
      credit: "0",
    },
    { accountId: accounts.inventoryAccountId, debit: "0", credit: "300" },
  ]);
  const [note] = await db
    .select()
    .from(purchaseDebitNotes)
    .where(eq(purchaseDebitNotes.returnId, returned.id));
  expect(note).toMatchObject({
    invoiceId: invoice.id,
    quantity: 3,
    unitPrice: "110",
    amount: "330",
    applied: "330",
  });
  const noteLines = await journalLines(note.id);
  expect(noteLines).toHaveLength(3);
  expect(noteLines).toEqual(
    expect.arrayContaining([
      {
        accountId: accounts.receivedNotBilledAccountId,
        debit: "0",
        credit: "300",
      },
      { accountId: accounts.priceVarianceAccountId, debit: "0", credit: "30" },
      expect.objectContaining({ debit: "330", credit: "0" }),
    ]),
  );
  const [payable] = await db
    .select()
    .from(financeOpenItems)
    .where(eq(financeOpenItems.id, invoice.id));
  expect(payable).toMatchObject({
    amount: "1100",
    credited: "330",
    rowVersion: 2,
  });

  await expect(
    postPurchaseReturn(ctx, { ...first, requestId: randomUUID(), quantity: 8 }),
  ).rejects.toMatchObject({ status: 409, code: "RETURN_EXCEEDS_RECEIPT" });
  const race = await Promise.allSettled(
    [0, 1].map(() =>
      postPurchaseReturn(ctx, {
        ...first,
        requestId: randomUUID(),
        quantity: 4,
      }),
    ),
  );
  expect(race.filter((row) => row.status === "fulfilled")).toHaveLength(1);
  expect(race.find((row) => row.status === "rejected")).toMatchObject({
    reason: { status: 409 },
  });
  expect(await stockValue(stockItemIds[0])).toEqual({
    quantity: 3,
    amount: "300",
  });
  const [afterRace] = await db
    .select()
    .from(financeOpenItems)
    .where(eq(financeOpenItems.id, invoice.id));
  expect(afterRace.credited).toBe("770");

  const workspace = await purchaseReturnWorkspace(ctx, 1);
  const lotRow = workspace.rows.find((row) => row.receiptId === lotted.id)!;
  expect(lotRow).toMatchObject({
    received: 5,
    returnable: 5,
    invoice: null,
    valuationAmount: "250",
  });
  expect(lotRow.lots.map((row) => row.returnable)).toEqual(["3", "2"]);
  expect(
    workspace.rows.find((row) => row.receiptId === plain.id),
  ).toMatchObject({ received: 10, returned: 7, returnable: 3 });
  expect(
    (await purchaseReturnWorkspace(foreign, 1)).rows.map(
      (row) => row.receiptId,
    ),
  ).not.toContain(plain.id);

  await expect(
    postPurchaseReturn(ctx, { ...returnInput, requestId: randomUUID() }),
  ).rejects.toMatchObject({ status: 422 });
  const [lotA, lotB] = lotRow.lots;
  await expect(
    postPurchaseReturn(ctx, {
      ...returnInput,
      requestId: randomUUID(),
      quantity: 3,
      lotAllocations: [{ lotId: lotB.lotId, quantity: "3" }],
    }),
  ).rejects.toMatchObject({ status: 409 });
  const lotReturn = await postPurchaseReturn(ctx, {
    ...returnInput,
    requestId: randomUUID(),
    lotAllocations: [{ lotId: lotA.lotId, quantity: "2" }],
  });
  const [lotHeader] = await db
    .select()
    .from(purchaseReturns)
    .where(eq(purchaseReturns.id, lotReturn.id));
  expect(lotHeader).toMatchObject({ cost: "100", invoiceId: null });
  // 로트 추적의 반품 수불은 원천 문서로 구매 반품 번호를 표시한다.
  const traced = (await readLotWorkspace(makerCtx, orgId, lotA.lotId)).trace!;
  expect(
    traced.movements.find((row) => row.kind === "PURCHASE_RETURN"),
  ).toMatchObject({ sourceReference: lotReturn.number });
  expect(await stockValue(stockItemIds[1])).toEqual({
    quantity: 3,
    amount: "150",
  });
  expect(
    (await billableFinanceReceipts(financeCtx, 1)).rows.find(
      (row) => row.id === lotted.id,
    ),
  ).toMatchObject({ quantity: 3, valuationAmount: "150" });
  const lotInvoice = await postPurchaseInvoice(financeCtx, {
    requestId: randomUUID(),
    receiptId: lotted.id,
    postingDate: today,
    reference: "검사 로트 청구",
    unitPrice: "60",
  });
  invoiceIds.push(lotInvoice.id);
  expect(lotInvoice.amount).toBe("180");
  expect(await journalLines(lotInvoice.id)).toEqual(
    expect.arrayContaining([
      {
        accountId: accounts.receivedNotBilledAccountId,
        debit: "150",
        credit: "0",
      },
      { accountId: accounts.priceVarianceAccountId, debit: "30", credit: "0" },
    ]),
  );

  const [period] = await db
    .insert(financePeriods)
    .values({
      month,
      evidence: {
        journalCount: 0,
        ledgerCount: 0,
        debit: "0",
        credit: "0",
        accounts: [],
      },
      reviewedBy: finance,
      closedBy: closer,
      closedAt: new Date(),
    })
    .onConflictDoNothing()
    .returning({ id: financePeriods.id });
  periodInserted = Boolean(period);
  if (periodInserted) {
    await expect(
      postPurchaseReturn(ctx, {
        ...first,
        requestId: randomUUID(),
        quantity: 1,
      }),
    ).rejects.toMatchObject({ code: "PERIOD_CLOSED" });
    await db.delete(financePeriods).where(eq(financePeriods.id, period.id));
    periodInserted = false;
  }
  const audits = await db
    .select({ id: auditEvents.id })
    .from(auditEvents)
    .where(
      and(
        eq(auditEvents.actorId, buyer),
        eq(auditEvents.action, "purchase.return.create"),
        eq(auditEvents.outcome, "SUCCESS"),
      ),
    );
  expect(audits.length).toBeGreaterThanOrEqual(3);
});
