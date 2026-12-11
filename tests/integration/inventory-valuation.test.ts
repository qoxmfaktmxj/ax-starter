import { randomUUID } from "node:crypto";
import { eq, inArray } from "drizzle-orm";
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
import { createPostedJournal } from "../../packages/server/finance/service";
import { postPurchaseInvoice } from "../../packages/server/finance/settlements";
import {
  financeAccounts,
  financeJournals,
  financeLedgerEntries,
  financeOpenItems,
  financePeriods,
} from "../../packages/server/finance/tables";
import { executeManufacturing } from "../../packages/server/manufacturing/service";
import {
  executePlanning,
  readPlanning,
} from "../../packages/server/manufacturing/planning";
import {
  openLotTracking,
  readLotOptions,
  readLotWorkspace,
} from "../../packages/server/manufacturing/lot";
import {
  inventoryLotMovements,
  inventoryLotOpenings,
  inventoryLots,
  inventoryLotTracking,
} from "../../packages/server/manufacturing/lot-tables";
import {
  manufacturingBoms,
  manufacturingItems,
  manufacturingOrders,
  manufacturingPlans,
  manufacturingWarehouses,
  stockEntries,
  stockMovements,
} from "../../packages/server/manufacturing/tables";
import {
  openInventoryValuation,
  readInventoryValuation,
} from "../../packages/server/manufacturing/valuation";
import { inventoryDate } from "../../packages/server/manufacturing/valuation-post";
import {
  inventoryValuationBalances,
  inventoryValuationMovements,
  inventoryValuationOpenings,
  inventoryValuationSettings,
} from "../../packages/server/manufacturing/valuation-tables";
import {
  applySalesCommand,
  readSalesReturnWorkspace,
  salesWorkspace,
} from "../../packages/server/sales/service";
import {
  salesReturnLines,
  salesReturns,
} from "../../packages/server/sales/return-tables";
import {
  salesCustomers,
  salesDocuments,
} from "../../packages/server/sales/tables";
import { applySubcontractCommand } from "../../packages/server/subcontract/service";
import {
  subcontractOperations,
  subcontractOrders,
} from "../../packages/server/subcontract/tables";

const orgId = randomUUID();
const otherOrg = randomUUID();
const maker = randomUUID();
const finance = randomUUID();
const reviewer = randomUUID();
const seller = randomUUID();
const sellerPeer = randomUUID();
const actors = [maker, finance, reviewer, seller, sellerPeer];
const employeeId = randomUUID();
const openingJournalId = randomUUID();
const periodId = randomUUID();
const invoiceIds: string[] = [];
const inventoryAccountId = randomUUID();
const receivedNotBilledAccountId = randomUUID();
const cogsAccountId = randomUUID();
const adjustmentAccountId = randomUUID();
const priceVarianceAccountId = randomUUID();
const equity = randomUUID();
const mapping = {
  inventoryAccountId,
  receivedNotBilledAccountId,
  cogsAccountId,
  adjustmentAccountId,
  priceVarianceAccountId,
};
const accounts = [...Object.values(mapping), equity];
const purchase = {
  item: randomUUID(),
  approval: randomUUID(),
  draft: randomUUID(),
  order: randomUUID(),
  supplier: randomUUID(),
  line: randomUUID(),
  receipt: randomUUID(),
};

beforeAll(async () => {
  await db.insert(organizations).values({
    id: otherOrg,
    code: otherOrg.slice(0, 18),
    name: "대사 검사 조직",
  });
  await db.insert(organizations).values({
    id: orgId,
    code: orgId.slice(0, 18),
    name: "재고 평가 검사 조직",
  });
  await db.insert(appUsers).values(
    actors.map((id) => ({
      id,
      issuer: "valuation-test",
      subject: id,
      orgId,
      roleCode:
        id === seller || id === sellerPeer
          ? "SALES_MANAGER"
          : id === maker
            ? "PRODUCTION_MANAGER"
            : "FINANCE_MANAGER",
      dataScope:
        id === seller || id === sellerPeer || id === maker ? "ORG" : "ALL",
    })),
  );
  await db.insert(employees).values({
    id: employeeId,
    orgId,
    employeeNo: employeeId.slice(0, 18),
    name: "검사 담당",
    hireDate: "2025-01-01",
  });
  const types = [
    "ASSET",
    "LIABILITY",
    "EXPENSE",
    "EXPENSE",
    "EXPENSE",
    "EQUITY",
  ] as const;
  await db.insert(financeAccounts).values(
    accounts.map((id, index) => ({
      id,
      code: "IV-" + id.slice(0, 8),
      name: "검사 계정 " + index,
      type: types[index],
    })),
  );
});

afterAll(async () => {
  await db.delete(financePeriods).where(eq(financePeriods.id, periodId));
  const stock = await db
    .select({ id: stockEntries.id })
    .from(stockEntries)
    .where(eq(stockEntries.orgId, orgId));
  const stockIds = stock.map((row) => row.id);
  const returns = db
    .select({ id: salesReturns.id })
    .from(salesReturns)
    .where(eq(salesReturns.orgId, orgId));
  await db
    .delete(salesReturnLines)
    .where(inArray(salesReturnLines.returnId, returns));
  await db.delete(salesReturns).where(eq(salesReturns.orgId, orgId));
  const lotIds = db
    .select({ id: inventoryLots.id })
    .from(inventoryLots)
    .where(eq(inventoryLots.orgId, orgId));
  await db
    .delete(inventoryLotMovements)
    .where(inArray(inventoryLotMovements.lotId, lotIds));
  await db
    .delete(inventoryLotOpenings)
    .where(inArray(inventoryLotOpenings.lotId, lotIds));
  await db.delete(inventoryLots).where(eq(inventoryLots.orgId, orgId));
  await db
    .delete(inventoryLotTracking)
    .where(eq(inventoryLotTracking.orgId, orgId));
  const subcontract = db
    .select({ id: subcontractOrders.id })
    .from(subcontractOrders)
    .where(eq(subcontractOrders.orgId, orgId));
  await db
    .delete(subcontractOperations)
    .where(inArray(subcontractOperations.orderId, subcontract));
  await db.delete(subcontractOrders).where(eq(subcontractOrders.orgId, orgId));
  await db
    .delete(inventoryValuationMovements)
    .where(eq(inventoryValuationMovements.orgId, orgId));
  await db
    .delete(inventoryValuationOpenings)
    .where(eq(inventoryValuationOpenings.orgId, orgId));
  await db
    .delete(inventoryValuationBalances)
    .where(eq(inventoryValuationBalances.orgId, orgId));
  await db
    .delete(inventoryValuationSettings)
    .where(eq(inventoryValuationSettings.orgId, orgId));
  await db
    .delete(stockMovements)
    .where(inArray(stockMovements.entryId, stockIds));
  await db.delete(stockEntries).where(eq(stockEntries.orgId, orgId));
  const journalIds = [openingJournalId, ...stockIds, ...invoiceIds];
  await db
    .delete(financeOpenItems)
    .where(inArray(financeOpenItems.id, journalIds));
  await db
    .delete(financeLedgerEntries)
    .where(inArray(financeLedgerEntries.journalId, journalIds));
  await db
    .delete(financeJournals)
    .where(inArray(financeJournals.id, journalIds));
  await db.delete(financeAccounts).where(inArray(financeAccounts.id, accounts));
  await db
    .delete(manufacturingPlans)
    .where(eq(manufacturingPlans.orgId, orgId));
  const sales = await db
    .select({ id: salesDocuments.id })
    .from(salesDocuments)
    .where(eq(salesDocuments.orgId, orgId))
    .orderBy(salesDocuments.number);
  for (const doc of sales.reverse())
    await db.delete(salesDocuments).where(eq(salesDocuments.id, doc.id));
  await db.delete(salesCustomers).where(eq(salesCustomers.orgId, orgId));
  await db
    .delete(manufacturingOrders)
    .where(eq(manufacturingOrders.orgId, orgId));
  await db.delete(manufacturingBoms).where(eq(manufacturingBoms.orgId, orgId));
  await db
    .delete(manufacturingItems)
    .where(eq(manufacturingItems.orgId, orgId));
  await db
    .delete(manufacturingWarehouses)
    .where(eq(manufacturingWarehouses.orgId, orgId));
  await db
    .delete(purchaseReceipts)
    .where(eq(purchaseReceipts.id, purchase.receipt));
  await db.delete(orderLines).where(eq(orderLines.orderId, purchase.order));
  await db.delete(purchaseOrders).where(eq(purchaseOrders.id, purchase.order));
  await db.delete(suppliers).where(eq(suppliers.id, purchase.supplier));
  await db
    .delete(purchaseLines)
    .where(eq(purchaseLines.approvalId, purchase.approval));
  await db.delete(purchaseItems).where(eq(purchaseItems.id, purchase.item));
  await db
    .delete(purchaseSubmissions)
    .where(eq(purchaseSubmissions.approvalId, purchase.approval));
  await db.delete(purchaseDrafts).where(eq(purchaseDrafts.id, purchase.draft));
  await db
    .delete(approvalRequests)
    .where(eq(approvalRequests.id, purchase.approval));
  await db
    .delete(commandResults)
    .where(inArray(commandResults.actorId, actors));
  await db.delete(appUsers).where(inArray(appUsers.id, actors));
  await db.delete(employees).where(eq(employees.id, employeeId));
  await db
    .delete(organizations)
    .where(inArray(organizations.id, [orgId, otherOrg]));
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

it("개시 대사, GRNI, 이동평균, 생산 원가와 판매 원가를 수량/회계 원장에 한 번 반영한다", async () => {
  const makerCtx = await resolveActorContext(maker);
  const financeCtx = await resolveActorContext(finance);
  const financePeer = await resolveActorContext(reviewer);
  const salesCtx = await resolveActorContext(seller);
  const payload = (input: object) => ({
    ...input,
    orgId,
    requestId: randomUUID(),
  });
  const make = (input: object) =>
    executeManufacturing(makerCtx, payload(input));
  const rawCode = "M-" + orgId.slice(0, 8);
  const { id: raw } = await make({
    action: "item",
    code: rawCode,
    name: "소재",
    unit: "EA",
  });
  const { id: finished } = await make({
    action: "item",
    code: "FG",
    name: "완제품",
    unit: "EA",
  });
  const { id: source } = await make({
    action: "warehouse",
    code: "S",
    name: "구매 창고",
  });
  const { id: target } = await make({
    action: "warehouse",
    code: "T",
    name: "생산 창고",
  });
  const receipt = {
    action: "movement",
    kind: "RECEIPT",
    itemId: raw,
    targetId: source,
  };
  const legacy = await make({ ...receipt, quantity: "11" });
  const [legacyBuyer] = await db
    .insert(salesCustomers)
    .values({
      orgId,
      code: "LEGACY",
      name: "개시 전 거래처",
      createdBy: seller,
    })
    .returning();
  const legacySale = {
    orgId,
    createdBy: seller,
    customerId: legacyBuyer.id,
    customerName: legacyBuyer.name,
    title: "개시 전 출고",
    total: "20",
    lines: [
      {
        itemId: raw,
        code: rawCode,
        name: "소재",
        unit: "EA",
        quantity: "2",
        unitPrice: "10",
      },
    ],
  };
  const [legacyLead] = await db
    .insert(salesDocuments)
    .values({ ...legacySale, kind: "opportunity" })
    .returning();
  const [legacyQuote] = await db
    .insert(salesDocuments)
    .values({ ...legacySale, kind: "quotation", sourceId: legacyLead.id })
    .returning();
  const [legacyOrder] = await db
    .insert(salesDocuments)
    .values({ ...legacySale, kind: "order", sourceId: legacyQuote.id })
    .returning();
  const legacyDelivery = await applySalesCommand(
    salesCtx,
    payload({
      action: "delivery",
      sourceId: legacyOrder.id,
      warehouseId: source,
    }),
  );
  const legacyBack = {
    action: "return",
    sourceId: legacyDelivery.id,
    warehouseId: source,
    reason: "개시 전 수량 복귀",
    lines: [{ itemId: raw, invoiceId: null, quantity: "1" }],
  };
  const recorded = await applySalesCommand(salesCtx, payload(legacyBack));
  const [legacyHeader] = await db
    .select()
    .from(salesReturns)
    .where(eq(salesReturns.id, recorded.id));
  expect(await journalLines(legacyHeader.stockEntryId)).toEqual([]);
  await expect(
    readInventoryValuation(makerCtx, orgId, 1),
  ).rejects.toMatchObject({ status: 403 });
  expect(await readInventoryValuation(financeCtx, orgId, 1)).toMatchObject({
    active: false,
    balances: [
      { itemId: raw, warehouseId: source, quantity: "10.000000", amount: null },
    ],
  });

  const today = inventoryDate.format(new Date());
  await db.transaction((tx) =>
    createPostedJournal(
      tx,
      {
        id: openingJournalId,
        postingDate: today,
        description: "확인된 기존 재고자산",
      },
      [
        { accountId: inventoryAccountId, debit: "100", credit: "0" },
        { accountId: equity, debit: "0", credit: "100" },
      ],
    ),
  );
  const open = {
    ...mapping,
    action: "open",
    reference: "대사표 A-1",
    openingJournalId,
  };
  const candidates = await readInventoryValuation(financeCtx, orgId, 1);
  expect(candidates.openingJournals).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        id: openingJournalId,
        accountId: inventoryAccountId,
        amount: "100",
      }),
    ]),
  );
  const initial = {
    itemId: raw,
    warehouseId: source,
    quantity: "10",
    amount: "100",
  };
  await expect(
    openInventoryValuation(
      financeCtx,
      payload({ ...open, balances: [{ ...initial, quantity: "9" }] }),
    ),
  ).rejects.toMatchObject({ status: 409 });
  await expect(
    openInventoryValuation(
      financeCtx,
      payload({ ...open, balances: [{ ...initial, amount: "90" }] }),
    ),
  ).rejects.toMatchObject({ status: 422 });
  const opening = payload({ ...open, balances: [initial] });
  const opening2 = payload({ ...open, balances: [initial] });
  const results = await Promise.allSettled([
    openInventoryValuation(financeCtx, opening),
    openInventoryValuation(financePeer, opening2),
  ]);
  expect(
    results.filter((result) => result.status === "fulfilled"),
  ).toHaveLength(1);
  const result = results[0].status === "fulfilled" ? results[0] : results[1];
  expect(result.status).toBe("fulfilled");
  await expect(
    results[0].status === "fulfilled"
      ? openInventoryValuation(financeCtx, opening)
      : openInventoryValuation(financePeer, opening2),
  ).resolves.toEqual({ id: orgId });
  await expect(
    openInventoryValuation(financeCtx, {
      ...payload(open),
      orgId: otherOrg,
      openingJournalId: undefined,
      balances: [],
    }),
  ).rejects.toMatchObject({ status: 409 });
  expect(
    (await readInventoryValuation(financeCtx, otherOrg, 1)).accounts.some(
      (row) => row.id === adjustmentAccountId,
    ),
  ).toBe(false);
  expect(await journalLines(legacy.id)).toEqual([]);
  await expect(
    applySalesCommand(salesCtx, payload(legacyBack)),
  ).rejects.toThrow("원출고 평가원가");
  expect((await readInventoryValuation(financeCtx, orgId, 1)).entries).toEqual(
    [],
  );
  await expect(make({ ...receipt, quantity: "3" })).rejects.toMatchObject({
    status: 400,
  });
  expect(() =>
    make({
      ...receipt,
      quantity: "3",
      valuation: { unitCost: "0", reference: "근거 없음" },
    }),
  ).toThrow("0원 취득 사유");

  await db.insert(approvalRequests).values({
    id: purchase.approval,
    orgId,
    ownerId: maker,
    employeeId,
    status: "APPROVED",
    kind: "PURCHASE",
    title: "구매 검사",
    applicant: "검사",
    organization: "검사 조직",
  });
  await db
    .insert(purchaseDrafts)
    .values({ id: purchase.draft, ownerId: maker, lines: [] });
  await db
    .insert(purchaseSubmissions)
    .values({ approvalId: purchase.approval, draftId: purchase.draft });
  await db
    .insert(purchaseItems)
    .values({ id: purchase.item, code: rawCode, name: "소재", unit: "EA" });
  await db.insert(purchaseLines).values({
    id: purchase.item,
    approvalId: purchase.approval,
    sourceLineId: purchase.line,
    ordinal: 0,
    code: rawCode,
    name: "소재",
    unit: "EA",
    quantity: 2,
  });
  await db.insert(suppliers).values({
    id: purchase.supplier,
    code: purchase.supplier.slice(0, 8),
    name: "검사 공급사",
  });
  await db.insert(purchaseOrders).values({
    id: purchase.order,
    approvalId: purchase.approval,
    supplierId: purchase.supplier,
    supplier: "검사 공급사",
    createdBy: maker,
    confirmedAt: new Date(),
  });
  await db.insert(orderLines).values({
    orderId: purchase.order,
    approvalId: purchase.approval,
    sourceLineId: purchase.line,
    quantity: 2,
  });
  await db.insert(purchaseReceipts).values({
    id: purchase.receipt,
    orderId: purchase.order,
    sourceLineId: purchase.line,
    receivedBy: maker,
    quantity: 2,
    location: "구매 창고",
  });

  const bill = {
    receiptId: purchase.receipt,
    postingDate: today,
    unitPrice: "24",
    reference: "거래명세 1",
  };
  await expect(
    postPurchaseInvoice(financeCtx, payload(bill)),
  ).rejects.toMatchObject({ status: 422 });
  const purchaseStock = payload({
    action: "purchaseReceipt",
    receiptId: purchase.receipt,
    targetId: source,
    valuation: { unitCost: "20", reference: "구매계약 1" },
  });
  const purchased = await executeManufacturing(makerCtx, purchaseStock);
  await expect(executeManufacturing(makerCtx, purchaseStock)).resolves.toEqual(
    purchased,
  );
  await expect(make(purchaseStock)).rejects.toMatchObject({ status: 409 });
  expect(await journalLines(purchased.id)).toEqual([
    { accountId: inventoryAccountId, debit: "40", credit: "0" },
    { accountId: receivedNotBilledAccountId, debit: "0", credit: "40" },
  ]);
  const payable = await postPurchaseInvoice(financeCtx, payload(bill));
  invoiceIds.push(payable.id);
  expect(await journalLines(payable.id)).toEqual(
    expect.arrayContaining([
      { accountId: receivedNotBilledAccountId, debit: "40", credit: "0" },
      { accountId: priceVarianceAccountId, debit: "8", credit: "0" },
    ]),
  );
  await make({
    ...receipt,
    quantity: "3",
    valuation: { unitCost: "10.000000", reference: "입고 명세 2" },
  });
  const transfer = {
    action: "movement",
    kind: "TRANSFER",
    sourceId: source,
    targetId: target,
    itemId: raw,
    quantity: "5",
  };
  const moved = await make(transfer);
  expect(await journalLines(moved.id)).toEqual([]);

  const { id: bomId } = await make({
    action: "bom",
    code: "FG",
    productId: finished,
    materials: [{ itemId: raw, quantity: "2" }],
  });
  const { id: orderId } = await make({
    action: "workOrder",
    code: "WO",
    sourceId: target,
    targetId: target,
    bomId,
    quantity: "2",
  });
  const produced = await make({
    action: "production",
    orderId,
    rowVersion: 1,
    quantity: "2",
  });
  expect(await journalLines(produced.id)).toEqual([]);
  const gratis = await make({
    action: "item",
    code: "FREE",
    name: "무상 입고",
    unit: "EA",
  });
  await openLotTracking(
    makerCtx,
    payload({
      action: "open",
      itemId: gratis.id,
      balances: [],
      reference: "무상 품목 추적 개시",
    }),
  );
  const freeReceipt = {
    ...receipt,
    itemId: gratis.id,
    quantity: "1",
    lotAllocations: [
      {
        itemId: gratis.id,
        warehouseId: source,
        direction: "IN",
        quantity: "1",
        newLot: { code: "FREE-LOT", manufacturedOn: today },
      },
    ],
  };
  await expect(make(freeReceipt)).rejects.toMatchObject({ status: 400 });
  expect(
    (await readLotOptions(makerCtx, orgId, { purpose: "manufacturing" })).lots,
  ).toEqual([]);
  await make({
    ...freeReceipt,
    valuation: { unitCost: "0", zeroCost: true, reference: "무상 샘플 확인서" },
  });
  expect(
    (await readLotOptions(makerCtx, orgId, { purpose: "manufacturing" }))
      .balances,
  ).toMatchObject([{ warehouseId: source, quantity: "1.000000" }]);

  const [customer] = await db
    .insert(salesCustomers)
    .values({ orgId, code: "TEST", name: "검사 거래처", createdBy: seller })
    .returning();
  const lines = [
    {
      itemId: finished,
      code: "FG",
      name: "완제품",
      unit: "EA",
      quantity: "1",
      unitPrice: "100",
    },
  ];
  const meta = {
    orgId,
    customerId: customer.id,
    customerName: customer.name,
    title: "납품 검사",
    createdBy: seller,
    total: "100",
    lines,
  };
  const [lead] = await db
    .insert(salesDocuments)
    .values({ ...meta, kind: "opportunity" })
    .returning();
  const [offer] = await db
    .insert(salesDocuments)
    .values({ ...meta, kind: "quotation", sourceId: lead.id })
    .returning();
  const [sale] = await db
    .insert(salesDocuments)
    .values({ ...meta, kind: "order", sourceId: offer.id })
    .returning();
  const command = payload({
    action: "delivery",
    sourceId: sale.id,
    warehouseId: target,
  });
  const delivery = await applySalesCommand(salesCtx, command);
  await expect(applySalesCommand(salesCtx, command)).resolves.toEqual(delivery);
  const [saleStock] = await db
    .select()
    .from(stockEntries)
    .where(eq(stockEntries.salesDeliveryId, delivery.id));
  expect(await journalLines(saleStock.id)).toEqual([
    { accountId: cogsAccountId, debit: "23", credit: "0" },
    { accountId: inventoryAccountId, debit: "0", credit: "23" },
  ]);
  const invoice = await applySalesCommand(
    salesCtx,
    payload({ action: "invoice", sourceId: delivery.id }),
  );
  invoiceIds.push(invoice.id);
  expect(await journalLines(invoice.id)).not.toEqual(
    expect.arrayContaining([
      expect.objectContaining({ accountId: cogsAccountId }),
    ]),
  );

  const valuation = await readInventoryValuation(financeCtx, orgId, 1);
  expect(valuation.totalAmount).toBe("147");
  expect(valuation.balances).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        itemId: raw,
        warehouseId: source,
        quantity: "10.000000",
        amount: "113",
      }),
      expect.objectContaining({
        itemId: raw,
        warehouseId: target,
        quantity: "1.000000",
        amount: "11",
      }),
      expect.objectContaining({
        itemId: finished,
        warehouseId: target,
        quantity: "1.000000",
        amount: "23",
      }),
    ]),
  );
  expect(
    valuation.entries
      .filter((entry) => entry.entryId === produced.id)
      .map((entry) => entry.amount)
      .sort(),
  ).toEqual(["-46", "46"]);
  expect(valuation.entries.some((entry) => entry.entryId === legacy.id)).toBe(
    false,
  );
  expect(
    valuation.entries.find((entry) => entry.itemId === gratis.id),
  ).toMatchObject({
    amount: "0",
    journalId: null,
    reference: "무상 샘플 확인서",
  });

  const outsourced = await applySubcontractCommand(
    makerCtx,
    payload({
      action: "order",
      quantity: "1",
      supplierId: purchase.supplier,
      bomId,
      sourceId: source,
      targetId: target,
    }),
  );
  await applySubcontractCommand(
    makerCtx,
    payload({
      action: "send",
      quantity: "1",
      orderId: outsourced.id,
      rowVersion: 1,
    }),
  );
  await applySubcontractCommand(
    makerCtx,
    payload({
      action: "receive",
      quantity: "1",
      orderId: outsourced.id,
      rowVersion: 2,
    }),
  );
  const outsourcedValuation = await readInventoryValuation(
    financeCtx,
    orgId,
    1,
  );
  expect(outsourcedValuation.totalAmount).toBe("147");
  const outsourcedEntries = outsourcedValuation.entries.filter((entry) =>
    entry.kind.startsWith("SUBCONTRACT"),
  );
  expect(outsourcedEntries.map((entry) => entry.amount).sort()).toEqual([
    "-23",
    "-23",
    "23",
    "23",
  ]);
  expect(outsourcedEntries.every((entry) => entry.journalId === null)).toBe(
    true,
  );
  const issued = await make({
    action: "movement",
    kind: "ISSUE",
    sourceId: target,
    itemId: raw,
    quantity: "1",
  });
  expect(await journalLines(issued.id)).toEqual([
    { accountId: adjustmentAccountId, debit: "11", credit: "0" },
    { accountId: inventoryAccountId, debit: "0", credit: "11" },
  ]);
  expect((await readInventoryValuation(financeCtx, orgId, 1)).totalAmount).toBe(
    "136",
  );

  const partialItem = await make({
    action: "item",
    code: "PARTIAL",
    name: "부분 납품 검사품",
    unit: "EA",
  });
  const partialBom = await make({
    action: "bom",
    code: "PARTIAL",
    productId: partialItem.id,
    materials: [{ itemId: raw, quantity: "1" }],
  });
  await openLotTracking(
    makerCtx,
    payload({
      action: "open",
      itemId: partialItem.id,
      balances: [],
      reference: "부분납품 검사용 로트",
    }),
  );
  await make({
    action: "movement",
    kind: "RECEIPT",
    targetId: target,
    itemId: partialItem.id,
    quantity: "10",
    valuation: { unitCost: "20", reference: "부분납품 원가 근거" },
    lotAllocations: [
      {
        itemId: partialItem.id,
        warehouseId: target,
        direction: "IN",
        quantity: "10",
        newLot: { code: "PARTIAL", manufacturedOn: today },
      },
    ],
  });
  const partialLine = {
    itemId: partialItem.id,
    code: "PARTIAL",
    name: "부분 납품 검사품",
    unit: "EA",
    quantity: "10",
    unitPrice: "100",
  };
  const partialMeta = {
    ...meta,
    title: "부분납품 검사",
    total: "1000",
    lines: [partialLine],
  };
  const [partialLead] = await db
    .insert(salesDocuments)
    .values({ ...partialMeta, kind: "opportunity" })
    .returning();
  const [partialOffer] = await db
    .insert(salesDocuments)
    .values({ ...partialMeta, kind: "quotation", sourceId: partialLead.id })
    .returning();
  const [partialOrder] = await db
    .insert(salesDocuments)
    .values({ ...partialMeta, kind: "order", sourceId: partialOffer.id })
    .returning();
  const lotScope = {
    purpose: "sales",
    sourceId: partialOrder.id,
    warehouseId: target,
  } as const;
  const [lot] = (
    await readLotOptions(salesCtx, orgId, {
      ...lotScope,
      itemIds: [partialItem.id],
    })
  ).lots;
  expect(lot).toMatchObject({ code: "PARTIAL" });
  await expect(
    readLotOptions(salesCtx, otherOrg, lotScope),
  ).rejects.toMatchObject({ status: 403 });
  await expect(
    readLotOptions(salesCtx, orgId, { ...lotScope, itemIds: [gratis.id] }),
  ).rejects.toMatchObject({ status: 404 });
  const demand = {
    kind: "SALES",
    orderId: partialOrder.id,
    lines: [{ itemId: partialItem.id, bomId: partialBom.id }],
  };
  const plan = await executePlanning(
    makerCtx,
    payload({
      action: "create",
      code: "PARTIAL",
      sourceId: source,
      targetId: target,
      demand,
    }),
  );

  const partialDelivery = async (quantity: string) =>
    applySalesCommand(
      salesCtx,
      payload({
        action: "delivery",
        sourceId: partialOrder.id,
        warehouseId: target,
        lines: [{ itemId: partialItem.id, quantity }],
        lotAllocations: [
          {
            itemId: partialItem.id,
            warehouseId: target,
            direction: "OUT",
            quantity,
            lotId: lot.id,
          },
        ],
      }),
    );
  const firstPart = await partialDelivery("4");
  expect(
    (await readLotOptions(salesCtx, orgId, lotScope)).balances,
  ).toMatchObject([{ lotId: lot.id, quantity: "6.000000" }]);
  await expect(
    executePlanning(
      makerCtx,
      payload({ action: "convert", planId: plan.id, rowVersion: 1 }),
    ),
  ).rejects.toMatchObject({ status: 409 });
  await executePlanning(
    makerCtx,
    payload({ action: "refresh", planId: plan.id, rowVersion: 1 }),
  );
  expect(
    (await readPlanning(makerCtx, orgId)).plans.find(({ id }) => id === plan.id)
      ?.calculation.products,
  ).toMatchObject([{ itemId: partialItem.id, demand: "6", onHand: "6" }]);
  await executePlanning(
    makerCtx,
    payload({ action: "cancel", planId: plan.id, rowVersion: 2 }),
  );
  expect(
    (await readPlanning(makerCtx, orgId)).salesOrders.find(
      ({ id }) => id === partialOrder.id,
    )?.lines,
  ).toEqual([{ itemId: partialItem.id, quantity: "6" }]);
  const secondPart = await partialDelivery("6");
  expect(
    (await readPlanning(makerCtx, orgId)).salesOrders.some(
      ({ id }) => id === partialOrder.id,
    ),
  ).toBe(false);
  expect((await readLotOptions(salesCtx, orgId, lotScope)).balances).toEqual(
    [],
  );
  for (const [part, amount] of [
    [firstPart, "80"],
    [secondPart, "120"],
  ] as const) {
    const [stock] = await db
      .select()
      .from(stockEntries)
      .where(eq(stockEntries.salesDeliveryId, part.id));
    expect(await journalLines(stock.id)).toEqual([
      { accountId: cogsAccountId, debit: amount, credit: "0" },
      { accountId: inventoryAccountId, debit: "0", credit: amount },
    ]);
  }
  const [ar, revenue] = await Promise.all(
    ["1100", "4100"].map(async (code) => {
      const [account] = await db
        .select({ id: financeAccounts.id })
        .from(financeAccounts)
        .where(eq(financeAccounts.code, code));
      return account.id;
    }),
  );
  const valuationBeforeBilling = await readInventoryValuation(
    financeCtx,
    orgId,
    1,
  );
  for (const [part, quantity] of [
    [firstPart, "2"],
    [firstPart, "2"],
    [secondPart, "6"],
  ] as const) {
    const invoiceCommand = payload({
      action: "invoice",
      sourceId: part.id,
      lines: [{ itemId: partialItem.id, quantity }],
    });
    const billed = await applySalesCommand(salesCtx, invoiceCommand);
    invoiceIds.push(billed.id);
    expect(await applySalesCommand(salesCtx, invoiceCommand)).toEqual(billed);
    const amount = (BigInt(quantity) * 100n).toString();
    expect(await journalLines(billed.id)).toEqual([
      { accountId: ar, debit: amount, credit: "0" },
      { accountId: revenue, debit: "0", credit: amount },
    ]);
    const [open] = await db
      .select()
      .from(financeOpenItems)
      .where(eq(financeOpenItems.id, billed.id));
    expect(open).toMatchObject({ amount, paid: "0" });
  }
  expect(await readInventoryValuation(financeCtx, orgId, 1)).toEqual(
    valuationBeforeBilling,
  );
  await make({
    action: "movement",
    kind: "RECEIPT",
    targetId: target,
    itemId: partialItem.id,
    quantity: "3",
    valuation: { unitCost: "33.333333", reference: "100원 원가" },
    lotAllocations: [
      {
        itemId: partialItem.id,
        warehouseId: target,
        direction: "IN",
        quantity: "3",
        newLot: { code: "ROUNDING", manufacturedOn: today },
      },
    ],
  });
  const roundMeta = {
    ...partialMeta,
    total: "300",
    lines: [{ ...partialLine, quantity: "3" }],
  };
  const [roundLead] = await db
    .insert(salesDocuments)
    .values({ ...roundMeta, kind: "opportunity" })
    .returning();
  const [roundQuote] = await db
    .insert(salesDocuments)
    .values({ ...roundMeta, kind: "quotation", sourceId: roundLead.id })
    .returning();
  const [roundOrder] = await db
    .insert(salesDocuments)
    .values({ ...roundMeta, kind: "order", sourceId: roundQuote.id })
    .returning();
  const roundLot = (
    await readLotOptions(makerCtx, orgId, { purpose: "manufacturing" })
  ).lots.find((row) => row.code === "ROUNDING")!;
  const roundDelivery = await applySalesCommand(
    salesCtx,
    payload({
      action: "delivery",
      sourceId: roundOrder.id,
      warehouseId: target,
      lotAllocations: [
        {
          itemId: partialItem.id,
          warehouseId: target,
          direction: "OUT",
          quantity: "3",
          lotId: roundLot.id,
        },
      ],
    }),
  );
  const roundInvoice = await applySalesCommand(
    salesCtx,
    payload({
      action: "invoice",
      sourceId: roundDelivery.id,
      lines: [{ itemId: partialItem.id, quantity: "1" }],
    }),
  );
  invoiceIds.push(roundInvoice.id);
  const reverseLot = {
    itemId: partialItem.id,
    warehouseId: target,
    direction: "IN",
    quantity: "1",
    lotId: roundLot.id,
  };
  const reverse = {
    action: "return",
    sourceId: roundDelivery.id,
    warehouseId: target,
    reason: "실물 회수",
    lines: [{ itemId: partialItem.id, invoiceId: null, quantity: "1" }],
    lotAllocations: [reverseLot],
  };
  await expect(
    applySalesCommand(
      salesCtx,
      payload({
        ...reverse,
        lotAllocations: [{ ...reverseLot, lotId: lot.id }],
      }),
    ),
  ).rejects.toMatchObject({ status: 409 });
  const firstReturnRequest = payload(reverse);
  const firstReturn = await applySalesCommand(salesCtx, firstReturnRequest);
  await expect(
    applySalesCommand(salesCtx, firstReturnRequest),
  ).resolves.toEqual(firstReturn);
  const afterUnbilled = (await salesWorkspace(salesCtx, {})).documents.find(
    (row) => row.id === roundDelivery.id,
  );
  expect(afterUnbilled?.remainingLines).toMatchObject([{ quantity: "1" }]);
  const secondReturn = await applySalesCommand(
    salesCtx,
    payload({
      ...reverse,
      lines: [
        { itemId: partialItem.id, invoiceId: roundInvoice.id, quantity: "1" },
      ],
    }),
  );
  expect(
    (await salesWorkspace(salesCtx, {})).documents.find(
      (row) => row.id === roundDelivery.id,
    )?.remainingLines,
  ).toMatchObject([{ quantity: "1" }]);
  const peer = await resolveActorContext(sellerPeer);
  const attempts = await Promise.allSettled([
    applySalesCommand(salesCtx, payload(reverse)),
    applySalesCommand(peer, payload(reverse)),
  ]);
  expect(attempts.filter((row) => row.status === "fulfilled")).toHaveLength(1);
  expect(attempts.find((row) => row.status === "rejected")).toMatchObject({
    reason: { status: 409 },
  });
  const lastReturn = attempts.find((row) => row.status === "fulfilled")!.value;
  for (const [returnDoc, cost] of [
    [firstReturn, "33"],
    [secondReturn, "34"],
    [lastReturn, "33"],
  ] as const) {
    const [header] = await db
      .select()
      .from(salesReturns)
      .where(eq(salesReturns.id, returnDoc.id));
    expect(await journalLines(header.stockEntryId)).toEqual([
      { accountId: inventoryAccountId, debit: cost, credit: "0" },
      { accountId: cogsAccountId, debit: "0", credit: cost },
    ]);
  }
  const returnRegister = await readSalesReturnWorkspace(
    salesCtx,
    orgId,
    roundDelivery.id,
  );
  expect(returnRegister.lines[0]).toMatchObject({
    returnable: "0",
    unbilled: "0",
    lots: [],
  });
  expect(
    returnRegister.returns.find((row) => row.id === secondReturn.id)?.lines,
  ).toMatchObject([{ invoiceId: roundInvoice.id, quantity: "1" }]);
  expect(
    (await readPlanning(makerCtx, orgId)).salesOrders.some(
      (row) => row.id === roundOrder.id,
    ),
  ).toBe(false);
  const beforeClose = await readInventoryValuation(financeCtx, orgId, 1);
  expect(
    beforeClose.balances.find(
      (row) => row.itemId === partialItem.id && row.warehouseId === target,
    ),
  ).toMatchObject({ quantity: "3.000000", amount: "100" });
  const restoredLot = await readLotWorkspace(makerCtx, orgId, roundLot.id);
  expect(
    restoredLot.balances.find((row) => row.lotId === roundLot.id),
  ).toMatchObject({ warehouseId: target, quantity: "3.000000" });
  expect(
    restoredLot.trace?.movements.filter((row) => row.kind === "SALES_RETURN"),
  ).toHaveLength(3);
  const finishedBalance = beforeClose.balances.find(
    (row) => row.itemId === finished && row.warehouseId === target,
  );
  await openLotTracking(
    makerCtx,
    payload({
      action: "open",
      itemId: finished,
      reference: "기존 완제품 실사",
      balances: [
        {
          warehouseId: target,
          quantity: finishedBalance!.quantity,
          lot: { code: "OPEN-FG", manufacturedOn: today },
        },
      ],
    }),
  );
  await expect(
    applySalesCommand(
      salesCtx,
      payload({
        action: "return",
        sourceId: delivery.id,
        warehouseId: target,
        reason: "개시 전 출고",
        lines: [{ itemId: finished, invoiceId: invoice.id, quantity: "1" }],
      }),
    ),
  ).rejects.toThrow("원본 로트");

  await db.insert(financePeriods).values({
    id: periodId,
    month: today.slice(0, 7),
    evidence: {
      journalCount: 0,
      ledgerCount: 0,
      debit: "0",
      credit: "0",
      accounts: [],
    },
    reviewedBy: finance,
    closedBy: reviewer,
    closedAt: new Date(),
  });
  await expect(make({ ...transfer, quantity: "1" })).rejects.toMatchObject({
    status: 409,
  });
  const originalInvoice = (
    await readSalesReturnWorkspace(salesCtx, orgId, firstPart.id)
  ).lines[0].invoices[0].id;
  await expect(
    applySalesCommand(
      salesCtx,
      payload({
        ...reverse,
        sourceId: firstPart.id,
        lines: [
          { itemId: partialItem.id, invoiceId: originalInvoice, quantity: "1" },
        ],
        lotAllocations: [{ ...reverseLot, lotId: lot.id }],
      }),
    ),
  ).rejects.toMatchObject({ code: "PERIOD_CLOSED" });
  expect((await readInventoryValuation(financeCtx, orgId, 1)).balances).toEqual(
    beforeClose.balances,
  );
});
