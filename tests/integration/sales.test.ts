import { randomUUID } from "node:crypto";
import { eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { resolveActorContext } from "../../packages/server/auth/context";
import { db } from "../../packages/server/db";
import {
  appUsers,
  auditEvents,
  commandResults,
} from "../../packages/server/db/schema";
import {
  financeAccounts,
  financeJournals,
  financeLedgerEntries,
  financeOpenItems,
} from "../../packages/server/finance/tables";
import {
  manufacturingItems,
  manufacturingWarehouses,
  stockEntries,
  stockMovements,
} from "../../packages/server/manufacturing/tables";
import {
  applySalesCommand,
  salesWorkspace,
} from "../../packages/server/sales/service";
import {
  salesCustomers,
  salesDocuments,
  salesOpportunities,
} from "../../packages/server/sales/tables";

const orgId = "11111111-1111-4111-8111-111111111111";
const outside = "22222222-2222-4222-8222-222222222222";
const seller = randomUUID();
const teammate = randomUUID();
const otherOrg = randomUUID();
const visitor = randomUUID();
const itemId = randomUUID();
const otherItemId = randomUUID();
const warehouseId = randomUUID();
const receiptId = randomUUID();
const splitReceiptId = randomUUID();
const key = randomUUID().slice(0, 8).toUpperCase();
const ownerId = "00000000-0000-4000-8000-000000000001";
const nextOwnerId = "00000000-0000-4000-8000-000000000002";
const actors = [seller, teammate, otherOrg, visitor];

beforeAll(async () => {
  await db.insert(appUsers).values(
    actors.map((id) => ({
      id,
      issuer: "sales-test",
      subject: id,
      orgId: id === otherOrg ? outside : orgId,
      roleCode: id === visitor ? "PURCHASER" : "SALES_MANAGER",
      dataScope: "ORG",
    })),
  );
  await db.insert(manufacturingItems).values([
    { id: itemId, orgId, code: key, name: "가상 제품", unit: "EA" },
    { id: otherItemId, orgId, code: key + "-2", name: "가상 부품", unit: "EA" },
  ]);
  await db
    .insert(manufacturingWarehouses)
    .values({ id: warehouseId, orgId, code: key, name: "가상 창고" });
  await db
    .insert(financeAccounts)
    .values([
      { code: "1100", name: "매출채권", type: "ASSET" },
      { code: "4100", name: "매출", type: "INCOME" },
    ])
    .onConflictDoNothing();
});

afterAll(async () => {
  await db.transaction(async (tx) => {
    const docs = await tx
      .select()
      .from(salesDocuments)
      .where(inArray(salesDocuments.createdBy, actors))
      .orderBy(salesDocuments.number);
    const ids = docs.map((doc) => doc.id);
    await tx
      .delete(salesOpportunities)
      .where(inArray(salesOpportunities.documentId, ids));
    await tx.delete(financeOpenItems).where(inArray(financeOpenItems.id, ids));
    await tx
      .delete(financeLedgerEntries)
      .where(inArray(financeLedgerEntries.journalId, ids));
    await tx.delete(financeJournals).where(inArray(financeJournals.id, ids));
    await tx
      .delete(stockMovements)
      .where(inArray(stockMovements.itemId, [itemId, otherItemId]));
    await tx
      .delete(stockEntries)
      .where(inArray(stockEntries.salesDeliveryId, ids));
    await tx
      .delete(stockEntries)
      .where(inArray(stockEntries.id, [receiptId, splitReceiptId]));
    for (const doc of docs.reverse())
      await tx.delete(salesDocuments).where(eq(salesDocuments.id, doc.id));
    await tx
      .delete(salesCustomers)
      .where(inArray(salesCustomers.createdBy, actors));
    await tx
      .delete(commandResults)
      .where(inArray(commandResults.actorId, actors));
    await tx
      .delete(manufacturingItems)
      .where(inArray(manufacturingItems.id, [itemId, otherItemId]));
    await tx
      .delete(manufacturingWarehouses)
      .where(eq(manufacturingWarehouses.id, warehouseId));
    await tx.delete(appUsers).where(inArray(appUsers.id, actors));
  });
});

it("거래처부터 청구까지 재고와 회계에 한 번만 반영한다", async () => {
  const ctx = await resolveActorContext(seller);
  const peer = await resolveActorContext(teammate);
  const foreign = await resolveActorContext(otherOrg);
  const denied = await resolveActorContext(visitor);
  const register = {
    requestId: randomUUID(),
    orgId,
    action: "customer",
    code: key,
    name: "가상 거래처",
  };
  await expect(salesWorkspace(denied, {})).rejects.toMatchObject({
    status: 403,
  });
  await expect(applySalesCommand(denied, register)).rejects.toMatchObject({
    status: 403,
  });
  await expect(salesWorkspace(foreign, { orgId })).rejects.toMatchObject({
    status: 404,
  });
  await expect(applySalesCommand(foreign, register)).rejects.toMatchObject({
    status: 404,
  });

  const customer = await applySalesCommand(ctx, register);
  expect(await applySalesCommand(ctx, register)).toEqual(customer);
  await expect(
    applySalesCommand(ctx, { ...register, name: "다른 이름" }),
  ).rejects.toMatchObject({ code: "IDEMPOTENCY_KEY_REUSED" });
  const opportunity = await applySalesCommand(ctx, {
    action: "opportunity",
    requestId: randomUUID(),
    orgId,
    customerId: customer.id,
    ownerId,
    title: "가상 영업 기회",
  });
  await expect(
    applySalesCommand(foreign, {
      action: "opportunity",
      requestId: randomUUID(),
      orgId: outside,
      customerId: customer.id,
      ownerId,
      title: "조직 외 고객",
    }),
  ).rejects.toMatchObject({ status: 404 });
  const updateOpportunity = {
    action: "opportunity.update",
    requestId: randomUUID(),
    orgId,
    sourceId: opportunity.id,
    ownerId: nextOwnerId,
    stage: "OPEN",
    rowVersion: 1,
  };
  await applySalesCommand(ctx, updateOpportunity);
  await expect(
    applySalesCommand(peer, { ...updateOpportunity, requestId: randomUUID() }),
  ).rejects.toMatchObject({ status: 409 });
  const lostOpportunity = await applySalesCommand(ctx, {
    action: "opportunity",
    requestId: randomUUID(),
    orgId,
    customerId: customer.id,
    ownerId,
    title: "가상 실주 기회",
  });
  await applySalesCommand(ctx, {
    ...updateOpportunity,
    requestId: randomUUID(),
    sourceId: lostOpportunity.id,
    stage: "LOST",
    lossReason: "예산 취소",
  });
  await expect(
    applySalesCommand(peer, {
      action: "quotation",
      requestId: randomUUID(),
      orgId,
      sourceId: lostOpportunity.id,
      lines: [{ itemId, quantity: "3", unitPrice: "1200" }],
    }),
  ).rejects.toMatchObject({ status: 409 });
  const quotation = await applySalesCommand(ctx, {
    action: "quotation",
    requestId: randomUUID(),
    orgId,
    sourceId: opportunity.id,
    lines: [{ itemId, quantity: "3", unitPrice: "1200" }],
  });
  await expect(
    applySalesCommand(ctx, {
      action: "invoice",
      requestId: randomUUID(),
      orgId,
      sourceId: quotation.id,
    }),
  ).rejects.toMatchObject({ status: 404 });
  const requestOrder = {
    action: "order",
    requestId: randomUUID(),
    orgId,
    sourceId: quotation.id,
  };
  const concurrentOrders = await Promise.allSettled([
    applySalesCommand(ctx, requestOrder),
    applySalesCommand(peer, { ...requestOrder, requestId: randomUUID() }),
  ]);
  expect(
    concurrentOrders.filter((result) => result.status === "fulfilled"),
  ).toHaveLength(1);
  expect(
    concurrentOrders.find((result) => result.status === "rejected"),
  ).toMatchObject({
    reason: { status: 409 },
  });
  const order = concurrentOrders.find(
    (result) => result.status === "fulfilled",
  )?.value;
  expect(order).toBeDefined();
  const deliver = {
    action: "delivery",
    requestId: randomUUID(),
    orgId,
    sourceId: order!.id,
    warehouseId,
  };
  await expect(applySalesCommand(ctx, deliver)).rejects.toMatchObject({
    code: "MANUFACTURING_CONFLICT",
  });
  expect(
    await db
      .select()
      .from(salesDocuments)
      .where(eq(salesDocuments.sourceId, order!.id)),
  ).toEqual([]);
  await db
    .insert(stockEntries)
    .values({ id: receiptId, orgId, kind: "RECEIPT" });
  await db
    .insert(stockMovements)
    .values({ entryId: receiptId, itemId, warehouseId, quantity: "5" });
  const deliveryRequests = [
    [ctx, deliver],
    [peer, { ...deliver, requestId: randomUUID() }],
  ] as const;
  const deliveryResults = await Promise.allSettled(
    deliveryRequests.map(([actor, payload]) =>
      applySalesCommand(actor, payload),
    ),
  );
  const deliveryIndex = deliveryResults.findIndex(
    (entry) => entry.status === "fulfilled",
  );
  expect(
    deliveryResults.filter((entry) => entry.status === "fulfilled"),
  ).toHaveLength(1);
  expect(
    deliveryResults.find((entry) => entry.status === "rejected"),
  ).toMatchObject({ reason: { status: 409 } });
  const [deliveryActor, deliveryPayload] = deliveryRequests[deliveryIndex];
  const delivery = await applySalesCommand(deliveryActor, deliveryPayload);
  expect(deliveryResults[deliveryIndex]).toMatchObject({ value: delivery });
  const ledger = await db
    .select({ quantity: stockMovements.quantity })
    .from(stockEntries)
    .innerJoin(stockMovements, eq(stockEntries.id, stockMovements.entryId))
    .where(eq(stockEntries.salesDeliveryId, delivery.id));
  expect(ledger).toEqual([{ quantity: "-3.000000" }]);

  const bill = {
    action: "invoice",
    requestId: randomUUID(),
    orgId,
    sourceId: delivery.id,
  };
  const invoices = [
    [ctx, bill],
    [peer, { ...bill, requestId: randomUUID() }],
  ] as const;
  const invoiceResults = await Promise.allSettled(
    invoices.map(([actor, payload]) => applySalesCommand(actor, payload)),
  );
  const invoiceIndex = invoiceResults.findIndex(
    (entry) => entry.status === "fulfilled",
  );
  expect(
    invoiceResults.filter((entry) => entry.status === "fulfilled"),
  ).toHaveLength(1);
  expect(
    invoiceResults.find((entry) => entry.status === "rejected"),
  ).toMatchObject({ reason: { status: 409 } });
  const [invoiceActor, invoicePayload] = invoices[invoiceIndex];
  const invoice = await applySalesCommand(invoiceActor, invoicePayload);
  expect(invoiceResults[invoiceIndex]).toMatchObject({ value: invoice });
  expect(
    await db
      .select()
      .from(financeOpenItems)
      .where(eq(financeOpenItems.id, invoice.id)),
  ).toHaveLength(1);
  const postings = await db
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
    .where(eq(financeLedgerEntries.journalId, invoice.id))
    .orderBy(financeLedgerEntries.ordinal);
  expect(postings).toEqual([
    { code: "1100", debit: "3600", credit: "0" },
    { code: "4100", debit: "0", credit: "3600" },
  ]);
  const workspace = await salesWorkspace(peer, {});
  expect(
    workspace.documents.find((doc) => doc.id === opportunity.id)?.pipeline,
  ).toMatchObject({
    ownerId: nextOwnerId,
    stage: "QUOTED",
    rowVersion: 2,
  });
  expect(
    workspace.documents.find((doc) => doc.id === lostOpportunity.id)?.pipeline,
  ).toMatchObject({
    stage: "LOST",
    lossReason: "예산 취소",
  });
  const lost = await salesWorkspace(peer, { opportunity: "LOST" });
  expect(lost.documents.map((doc) => doc.id)).toContain(lostOpportunity.id);
  expect(lost.documents.every((doc) => doc.pipeline?.stage === "LOST")).toBe(
    true,
  );
  expect(
    workspace.documents.find((doc) => doc.id === invoice.id),
  ).toMatchObject({
    kind: "invoice",
    sourceNumber: delivery.number,
    total: "3600",
    warehouseId,
  });
  const audit = await db
    .select()
    .from(auditEvents)
    .where(inArray(auditEvents.actorId, [seller, teammate]));
  expect(
    audit.filter(
      (event) =>
        event.action === "sales.invoice" && event.outcome === "SUCCESS",
    ),
  ).toHaveLength(1);
  expect(
    audit.filter(
      (event) =>
        event.action === "sales.delivery" && event.outcome === "FAILED",
    ),
  ).toHaveLength(2);
});

it("부분 납품과 청구의 원천 품목별 잔량을 잠금 안에서 대사한다", async () => {
  const ctx = await resolveActorContext(seller);
  const peer = await resolveActorContext(teammate);
  const foreign = await resolveActorContext(otherOrg);
  const payload = (input: object) => ({
    ...input,
    orgId,
    requestId: randomUUID(),
  });
  const submit = (input: object) => applySalesCommand(ctx, payload(input));
  await db
    .insert(stockEntries)
    .values({ id: splitReceiptId, orgId, kind: "RECEIPT" });
  await db.insert(stockMovements).values([
    { entryId: splitReceiptId, itemId, warehouseId, quantity: "8" },
    {
      entryId: splitReceiptId,
      itemId: otherItemId,
      warehouseId,
      quantity: "2",
    },
  ]);
  const customer = await submit({
    action: "customer",
    code: "SPLIT-" + key,
    name: "부분이행 가상 거래처",
  });
  const lead = await submit({
    action: "opportunity",
    customerId: customer.id,
    ownerId,
    title: "부분 이행",
  });
  const quote = await submit({
    action: "quotation",
    sourceId: lead.id,
    lines: [
      { itemId, quantity: "6", unitPrice: "1100" },
      { itemId: otherItemId, quantity: "2", unitPrice: "350" },
    ],
  });
  const order = await submit({ action: "order", sourceId: quote.id });
  const ship = { action: "delivery", sourceId: order.id, warehouseId };
  const firstRequest = payload({ ...ship, lines: [{ itemId, quantity: "2" }] });
  const delivery = await applySalesCommand(ctx, firstRequest);
  await expect(applySalesCommand(ctx, firstRequest)).resolves.toEqual(delivery);
  await expect(applySalesCommand(foreign, payload(ship))).rejects.toMatchObject(
    { status: 404 },
  );
  const task = { ...ship, lines: [{ itemId, quantity: "3" }] };
  const shipments = await Promise.allSettled([
    submit(task),
    applySalesCommand(peer, payload(task)),
  ]);
  expect(shipments.filter((row) => row.status === "fulfilled")).toHaveLength(1);
  expect(shipments.find((row) => row.status === "rejected")).toMatchObject({
    reason: { status: 409 },
  });
  const remaining = (await salesWorkspace(ctx, {})).documents.find(
    (row) => row.id === order.id,
  );
  expect(remaining?.remainingLines).toMatchObject([
    { itemId, quantity: "1" },
    { itemId: otherItemId, quantity: "2" },
  ]);
  const finalShipment = await submit(ship);
  await expect(submit(ship)).rejects.toMatchObject({ status: 409 });

  const bill = {
    action: "invoice",
    sourceId: delivery.id,
    lines: [{ itemId, quantity: "1" }],
  };
  const billRequest = payload(bill);
  const invoice = await applySalesCommand(ctx, billRequest);
  await expect(applySalesCommand(ctx, billRequest)).resolves.toEqual(invoice);
  await expect(
    submit({ ...bill, lines: [{ itemId: otherItemId, quantity: "1" }] }),
  ).rejects.toMatchObject({ status: 409 });
  const invoices = await Promise.allSettled([
    submit(bill),
    applySalesCommand(peer, payload(bill)),
  ]);
  const otherInvoice = invoices.find((row) => row.status === "fulfilled");
  expect(invoices.filter((row) => row.status === "fulfilled")).toHaveLength(1);
  expect(invoices.find((row) => row.status === "rejected")).toMatchObject({
    reason: { status: 409 },
  });
  await expect(
    submit({ action: "invoice", sourceId: delivery.id }),
  ).rejects.toMatchObject({ status: 409 });
  const legacy = await submit({
    action: "invoice",
    sourceId: finalShipment.id,
  });

  const register = await salesWorkspace(ctx, {});
  expect(new Set(register.documents.map((row) => row.id)).size).toBe(
    register.documents.length,
  );
  expect(register.documents.find((row) => row.id === order.id)).toMatchObject({
    nextNumber: delivery.number,
    nextNumbers: expect.arrayContaining([
      delivery.number,
      finalShipment.number,
    ]),
    remainingLines: [],
    total: "7300",
  });
  expect(
    register.documents.find((row) => row.id === delivery.id),
  ).toMatchObject({
    remainingLines: [],
    nextNumbers: [invoice.number, otherInvoice?.value.number],
    total: "2200",
  });
  expect(register.documents.find((row) => row.id === legacy.id)).toMatchObject({
    sourceNumber: finalShipment.number,
    total: "1800",
    lines: [
      { itemId, quantity: "1", unitPrice: "1100" },
      { itemId: otherItemId, quantity: "2", unitPrice: "350" },
    ],
  });
  const openItems = await db
    .select({ amount: financeOpenItems.amount })
    .from(financeOpenItems)
    .where(
      inArray(financeOpenItems.id, [
        invoice.id,
        otherInvoice!.value.id,
        legacy.id,
      ]),
    );
  expect(openItems.map((row) => row.amount).sort()).toEqual([
    "1100",
    "1100",
    "1800",
  ]);
  const stock = await db
    .select({
      deliveryId: stockEntries.salesDeliveryId,
      itemId: stockMovements.itemId,
      quantity: stockMovements.quantity,
    })
    .from(stockEntries)
    .innerJoin(stockMovements, eq(stockMovements.entryId, stockEntries.id))
    .where(
      inArray(stockEntries.salesDeliveryId, [
        delivery.id,
        finalShipment.id,
        invoice.id,
        legacy.id,
      ]),
    );
  expect(stock).toEqual(
    expect.arrayContaining([
      { deliveryId: delivery.id, itemId, quantity: "-2.000000" },
      { deliveryId: finalShipment.id, itemId, quantity: "-1.000000" },
      {
        deliveryId: finalShipment.id,
        itemId: otherItemId,
        quantity: "-2.000000",
      },
    ]),
  );
  expect(stock).toHaveLength(3);
});
