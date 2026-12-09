import { randomUUID } from "node:crypto";
import { eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import type { LotAllocation } from "../../packages/contracts/inventory-lot";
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
  openLotTracking,
  readLotOptions,
  readLotWorkspace,
} from "../../packages/server/manufacturing/lot";
import {
  inventoryLotLinks,
  inventoryLotMovements,
  inventoryLotOpenings,
  inventoryLotTracking,
  inventoryLots,
} from "../../packages/server/manufacturing/lot-tables";
import {
  executeManufacturing,
  manufacturingSnapshot,
} from "../../packages/server/manufacturing/service";
import {
  manufacturingBoms,
  manufacturingItems,
  manufacturingOrders,
  manufacturingWarehouses,
  stockEntries,
  stockMovements,
} from "../../packages/server/manufacturing/tables";
import { applySalesCommand } from "../../packages/server/sales/service";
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
const outside = randomUUID();
const maker = randomUUID();
const peer = randomUUID();
const seller = randomUUID();
const foreign = randomUUID();
const staff = [maker, peer, seller, foreign];
const employee = randomUUID();
const purchase = {
  item: randomUUID(),
  approval: randomUUID(),
  draft: randomUUID(),
  order: randomUUID(),
  supplier: randomUUID(),
  line: randomUUID(),
  receipt: randomUUID(),
};
const code = "RAW-" + purchase.item.slice(0, 8);
const manufacturedOn = "2020-01-01";

beforeAll(async () => {
  await db.insert(organizations).values(
    [orgId, outside].map((id) => ({
      id,
      code: id.slice(0, 18),
      name: "로트 추적 검사 조직",
    })),
  );
  await db.insert(appUsers).values(
    staff.map((id) => ({
      id,
      issuer: "lot-trace-test",
      subject: id,
      orgId: id === foreign ? outside : orgId,
      roleCode: id === seller ? "SALES_MANAGER" : "PRODUCTION_MANAGER",
      dataScope: "ORG",
    })),
  );
  await db.insert(employees).values({
    id: employee,
    orgId,
    employeeNo: employee.slice(0, 18),
    name: "로트 검사",
    hireDate: "2020-01-01",
  });
  await db
    .insert(purchaseItems)
    .values({ id: purchase.item, code, name: "구매 자재", unit: "EA" });
  await db.insert(approvalRequests).values({
    id: purchase.approval,
    orgId,
    ownerId: maker,
    employeeId: employee,
    status: "APPROVED",
    kind: "PURCHASE",
    title: "로트 구매 검사",
    applicant: "검사",
    organization: "로트 추적 검사 조직",
  });
  await db
    .insert(purchaseDrafts)
    .values({ id: purchase.draft, ownerId: maker, lines: [] });
  await db
    .insert(purchaseSubmissions)
    .values({ approvalId: purchase.approval, draftId: purchase.draft });
  await db.insert(purchaseLines).values({
    id: purchase.item,
    approvalId: purchase.approval,
    sourceLineId: purchase.line,
    ordinal: 0,
    code,
    name: "구매 자재",
    unit: "EA",
    quantity: 3,
  });
  await db.insert(suppliers).values({
    id: purchase.supplier,
    code: purchase.supplier.slice(0, 8),
    name: "로트 공급사",
  });
  await db.insert(purchaseOrders).values({
    id: purchase.order,
    approvalId: purchase.approval,
    supplierId: purchase.supplier,
    supplier: "로트 공급사",
    createdBy: maker,
    confirmedAt: new Date(),
  });
  await db.insert(orderLines).values({
    orderId: purchase.order,
    approvalId: purchase.approval,
    sourceLineId: purchase.line,
    quantity: 3,
  });
  await db.insert(purchaseReceipts).values({
    id: purchase.receipt,
    orderId: purchase.order,
    sourceLineId: purchase.line,
    quantity: 3,
    location: "현장",
    receivedBy: maker,
  });
});

afterAll(async () => {
  const orgs = [orgId, outside];
  const lotIds = db
    .select({ id: inventoryLots.id })
    .from(inventoryLots)
    .where(inArray(inventoryLots.orgId, orgs));
  const entryIds = db
    .select({ id: stockEntries.id })
    .from(stockEntries)
    .where(inArray(stockEntries.orgId, orgs));
  await db
    .delete(inventoryLotLinks)
    .where(inArray(inventoryLotLinks.entryId, entryIds));
  await db
    .delete(inventoryLotMovements)
    .where(inArray(inventoryLotMovements.lotId, lotIds));
  await db
    .delete(inventoryLotOpenings)
    .where(inArray(inventoryLotOpenings.lotId, lotIds));
  await db.delete(inventoryLots).where(inArray(inventoryLots.orgId, orgs));
  await db
    .delete(inventoryLotTracking)
    .where(inArray(inventoryLotTracking.orgId, orgs));
  const subcontract = db
    .select({ id: subcontractOrders.id })
    .from(subcontractOrders)
    .where(inArray(subcontractOrders.orgId, orgs));
  await db
    .delete(subcontractOperations)
    .where(inArray(subcontractOperations.orderId, subcontract));
  await db
    .delete(subcontractOrders)
    .where(inArray(subcontractOrders.orgId, orgs));
  await db
    .delete(stockMovements)
    .where(inArray(stockMovements.entryId, entryIds));
  await db.delete(stockEntries).where(inArray(stockEntries.orgId, orgs));
  const sale = await db
    .select({ id: salesDocuments.id })
    .from(salesDocuments)
    .where(eq(salesDocuments.orgId, orgId))
    .orderBy(salesDocuments.number);
  for (const doc of sale.reverse())
    await db.delete(salesDocuments).where(eq(salesDocuments.id, doc.id));
  await db.delete(salesCustomers).where(eq(salesCustomers.orgId, orgId));
  await db
    .delete(manufacturingOrders)
    .where(inArray(manufacturingOrders.orgId, orgs));
  await db
    .delete(manufacturingBoms)
    .where(inArray(manufacturingBoms.orgId, orgs));
  await db
    .delete(manufacturingItems)
    .where(inArray(manufacturingItems.orgId, orgs));
  await db
    .delete(manufacturingWarehouses)
    .where(inArray(manufacturingWarehouses.orgId, orgs));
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
  await db.delete(employees).where(eq(employees.id, employee));
  await db.delete(commandResults).where(inArray(commandResults.actorId, staff));
  await db.delete(appUsers).where(inArray(appUsers.id, staff));
  await db.delete(organizations).where(inArray(organizations.id, orgs));
});

const out = (
  itemId: string,
  warehouseId: string,
  lotId: string,
  quantity: string,
): LotAllocation => ({
  itemId,
  warehouseId,
  lotId,
  quantity,
  direction: "OUT",
});
const inward = (
  itemId: string,
  warehouseId: string,
  lotCode: string,
  quantity: string,
): LotAllocation => ({
  itemId,
  warehouseId,
  newLot: { code: lotCode, manufacturedOn },
  quantity,
  direction: "IN",
});

it("기존 잔고 개시 후 구매, 이동, 생산, 납품, 외주를 로트별로 한 번 기록하고 양방향으로 추적한다", async () => {
  const ctx = await resolveActorContext(maker);
  const peerCtx = await resolveActorContext(peer);
  const salesCtx = await resolveActorContext(seller);
  const foreignCtx = await resolveActorContext(foreign);
  const payload = (input: object, org = orgId) => ({
    ...input,
    orgId: org,
    requestId: randomUUID(),
  });
  const make = (input: object) => executeManufacturing(ctx, payload(input));
  const other = (input: object) =>
    executeManufacturing(foreignCtx, payload(input, outside));
  const item = async (sku: string) =>
    (await make({ action: "item", code: sku, name: sku, unit: "EA" })).id;
  const raw = await item(code);
  const intermediate = await item("SUB");
  const finished = await item("FG");
  const { id: source } = await make({
    action: "warehouse",
    code: "SRC",
    name: "자재 창고",
  });
  const { id: target } = await make({
    action: "warehouse",
    code: "OUT",
    name: "완제품 창고",
  });
  const receipt = { action: "movement", kind: "RECEIPT", itemId: raw };
  const legacy = await make({ ...receipt, targetId: source, quantity: "10" });
  await make({ ...receipt, targetId: target, quantity: "3" });
  await expect(readLotWorkspace(salesCtx, orgId, null)).rejects.toMatchObject({
    status: 403,
  });
  await expect(readLotWorkspace(foreignCtx, orgId, null)).rejects.toMatchObject(
    { status: 403 },
  );
  expect(
    (await readLotWorkspace(ctx, orgId, null)).openingBalances,
  ).toHaveLength(2);
  const old = { code: "OLD", manufacturedOn };
  const expired = { code: "EXPIRED", manufacturedOn, expiresOn: "2020-01-02" };
  const opening = {
    action: "open",
    itemId: raw,
    reference: "실사 대사",
    balances: [
      { warehouseId: source, quantity: "6", lot: old },
      { warehouseId: source, quantity: "4", lot: expired },
      { warehouseId: target, quantity: "3", lot: old },
    ],
  };
  await expect(
    openLotTracking(
      ctx,
      payload({ ...opening, balances: opening.balances.slice(0, 1) }),
    ),
  ).rejects.toMatchObject({ status: 409 });
  await expect(
    openLotTracking(
      ctx,
      payload({
        ...opening,
        balances: [...opening.balances, opening.balances[0]],
      }),
    ),
  ).rejects.toMatchObject({ status: 400 });
  const openA = payload(opening);
  const openB = payload(opening);
  const races = await Promise.allSettled([
    openLotTracking(ctx, openA),
    openLotTracking(peerCtx, openB),
  ]);
  expect(races.filter((result) => result.status === "fulfilled")).toHaveLength(
    1,
  );
  await expect(
    races[0].status === "fulfilled"
      ? openLotTracking(ctx, openA)
      : openLotTracking(peerCtx, openB),
  ).resolves.toEqual({ id: raw });
  for (const itemId of [intermediate, finished])
    await openLotTracking(ctx, payload({ ...opening, itemId, balances: [] }));
  const opened = await readLotWorkspace(ctx, orgId, null);
  const oldId = opened.lots.find((row) => row.code === "OLD")!.id;
  const expiredId = opened.lots.find((row) => row.code === "EXPIRED")!.id;
  expect(opened.balances.filter((row) => row.lotId === oldId)).toEqual(
    expect.arrayContaining([
      { lotId: oldId, warehouseId: source, quantity: "6.000000" },
      { lotId: oldId, warehouseId: target, quantity: "3.000000" },
    ]),
  );
  expect((await readLotWorkspace(ctx, orgId, oldId)).trace?.movements).toEqual(
    [],
  );
  expect(
    await db
      .select()
      .from(stockMovements)
      .where(eq(stockMovements.entryId, legacy.id)),
  ).toHaveLength(1);
  const pending = await manufacturingSnapshot(ctx, orgId, 1);
  expect(
    pending.purchaseReceipts.find((row) => row.id === purchase.receipt),
  ).toMatchObject({ itemId: raw });

  const buy = {
    action: "purchaseReceipt",
    receiptId: purchase.receipt,
    targetId: source,
  };
  await expect(make(buy)).rejects.toMatchObject({ status: 400 });
  const purchased = payload({
    ...buy,
    lotAllocations: [inward(raw, source, "SUP", "3")],
  });
  const purchasedStock = await executeManufacturing(ctx, purchased);
  await expect(executeManufacturing(ctx, purchased)).resolves.toEqual(
    purchasedStock,
  );
  await expect(
    make({
      ...receipt,
      targetId: source,
      quantity: "1",
      lotAllocations: [inward(raw, source, "SUP", "1")],
    }),
  ).rejects.toMatchObject({ status: 409 });
  const supplyId = (await readLotWorkspace(ctx, orgId, null)).lots.find(
    (row) => row.code === "SUP",
  )!.id;

  const foreignItem = await other({
    action: "item",
    code,
    name: "다른 조직 품목",
    unit: "EA",
  });
  const foreignWarehouse = await other({
    action: "warehouse",
    code: "SRC",
    name: "다른 조직 창고",
  });
  await openLotTracking(
    foreignCtx,
    payload({ ...opening, itemId: foreignItem.id, balances: [] }, outside),
  );
  await other({
    action: "movement",
    kind: "RECEIPT",
    itemId: foreignItem.id,
    targetId: foreignWarehouse.id,
    quantity: "1",
    lotAllocations: [
      inward(foreignItem.id, foreignWarehouse.id, "FOREIGN", "1"),
    ],
  });
  const foreignLot = (await readLotWorkspace(foreignCtx, outside, null)).lots[0]
    .id;
  const issue = {
    action: "movement",
    kind: "ISSUE",
    itemId: raw,
    sourceId: source,
    quantity: "1",
  };
  await expect(
    make({ ...issue, lotAllocations: [out(raw, source, foreignLot, "1")] }),
  ).rejects.toMatchObject({ status: 400 });
  await expect(
    make({
      ...issue,
      sourceId: target,
      lotAllocations: [out(raw, target, supplyId, "1")],
    }),
  ).rejects.toMatchObject({ status: 409 });
  await expect(
    make({ ...issue, lotAllocations: [out(raw, source, oldId, "0.5")] }),
  ).rejects.toMatchObject({ status: 400 });
  const transfer = {
    action: "movement",
    kind: "TRANSFER",
    itemId: raw,
    sourceId: source,
    targetId: target,
    quantity: "2",
  };
  const moved = await make({
    ...transfer,
    lotAllocations: [out(raw, source, oldId, "2")],
  });
  await make({ ...issue, lotAllocations: [out(raw, source, expiredId, "1")] });
  const movement = (
    await readLotWorkspace(ctx, orgId, oldId)
  ).trace?.movements.filter((row) => row.entryId === moved.id);
  expect(movement).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        lotId: oldId,
        warehouseId: source,
        quantity: "-2.000000",
      }),
      expect.objectContaining({
        lotId: oldId,
        warehouseId: target,
        quantity: "2.000000",
      }),
    ]),
  );

  const { id: subBom } = await make({
    action: "bom",
    code: "SUB",
    productId: intermediate,
    materials: [{ itemId: raw, quantity: "2" }],
  });
  const { id: fgBom } = await make({
    action: "bom",
    code: "FG",
    productId: finished,
    materials: [{ itemId: intermediate, quantity: "1" }],
  });
  const work = async (code: string, bomId: string) =>
    (
      await make({
        action: "workOrder",
        code,
        bomId,
        sourceId: source,
        targetId: source,
        quantity: "2",
      })
    ).id;
  const subOrder = await work("WO-SUB", subBom);
  const produce = {
    action: "production",
    orderId: subOrder,
    rowVersion: 1,
    quantity: "2",
  };
  await expect(
    make({
      ...produce,
      lotAllocations: [
        out(raw, source, expiredId, "3"),
        out(raw, source, oldId, "1"),
        inward(intermediate, source, "SUB-1", "2"),
      ],
    }),
  ).rejects.toThrow("유효기한");
  await make({
    ...produce,
    lotAllocations: [
      out(raw, source, oldId, "2"),
      out(raw, source, supplyId, "2"),
      inward(intermediate, source, "SUB-1", "2"),
    ],
  });
  const subLot = (await readLotWorkspace(ctx, orgId, null)).lots.find(
    (row) => row.code === "SUB-1",
  )!.id;
  const fgOrder = await work("WO-FG", fgBom);
  await make({
    ...produce,
    orderId: fgOrder,
    quantity: "1",
    lotAllocations: [
      out(intermediate, source, subLot, "1"),
      inward(finished, source, "FG-1", "1"),
    ],
  });
  const fgLot = (await readLotWorkspace(ctx, orgId, null)).lots.find(
    (row) => row.code === "FG-1",
  )!.id;
  const intoFinishedLot: LotAllocation = {
    itemId: finished,
    warehouseId: source,
    direction: "IN",
    lotId: fgLot,
    quantity: "1",
  };
  await make({
    ...produce,
    orderId: fgOrder,
    quantity: "1",
    rowVersion: 2,
    lotAllocations: [out(intermediate, source, subLot, "1"), intoFinishedLot],
  });

  const [customer] = await db
    .insert(salesCustomers)
    .values({ orgId, code: "TEST", name: "검사 거래처", createdBy: seller })
    .returning();
  const saleLines = [
    {
      itemId: finished,
      code: "FG",
      name: "완제품",
      unit: "EA",
      quantity: "1",
      unitPrice: "100",
    },
  ];
  const base = {
    orgId,
    customerId: customer.id,
    customerName: customer.name,
    title: "LOT 납품",
    createdBy: seller,
    total: "100",
    lines: saleLines,
  };
  const [lead] = await db
    .insert(salesDocuments)
    .values({ ...base, kind: "opportunity" })
    .returning();
  const [quotation] = await db
    .insert(salesDocuments)
    .values({ ...base, kind: "quotation", sourceId: lead.id })
    .returning();
  const [order] = await db
    .insert(salesDocuments)
    .values({ ...base, kind: "order", sourceId: quotation.id })
    .returning();
  const salesOptions = {
    purpose: "sales" as const,
    sourceId: order.id,
    warehouseId: source,
  };
  expect(
    (await readLotOptions(salesCtx, orgId, salesOptions)).lots.map(
      (row) => row.id,
    ),
  ).toEqual([fgLot]);
  await expect(
    readLotOptions(salesCtx, outside, salesOptions),
  ).rejects.toMatchObject({ status: 403 });
  await expect(
    readLotOptions(salesCtx, orgId, {
      ...salesOptions,
      sourceId: quotation.id,
    }),
  ).rejects.toMatchObject({ status: 404 });
  const deliver = {
    action: "delivery",
    sourceId: order.id,
    warehouseId: source,
  };
  await expect(
    applySalesCommand(salesCtx, payload(deliver)),
  ).rejects.toMatchObject({ status: 400 });
  const delivery = await applySalesCommand(
    salesCtx,
    payload({
      ...deliver,
      lotAllocations: [out(finished, source, fgLot, "1")],
    }),
  );

  const outsourced = await applySubcontractCommand(
    ctx,
    payload({
      action: "order",
      qty: "1",
      quantity: "1",
      supplierId: purchase.supplier,
      bomId: subBom,
      sourceId: source,
      targetId: target,
    }),
  );
  await applySubcontractCommand(
    ctx,
    payload({
      action: "send",
      quantity: "1",
      orderId: outsourced.id,
      rowVersion: 1,
      lotAllocations: [
        out(raw, source, oldId, "1"),
        out(raw, source, supplyId, "1"),
      ],
    }),
  );
  const [external] = await db
    .select()
    .from(subcontractOrders)
    .where(eq(subcontractOrders.id, outsourced.id));
  const outsourceOptions = await readLotOptions(ctx, orgId, {
    purpose: "subcontractReceive",
    orderId: outsourced.id,
  });
  expect(
    outsourceOptions.balances.every(
      (row) => row.warehouseId === external.custodyId,
    ),
  ).toBe(true);
  await applySubcontractCommand(
    ctx,
    payload({
      action: "receive",
      quantity: "1",
      orderId: outsourced.id,
      rowVersion: 2,
      lotAllocations: [
        out(raw, external.custodyId, oldId, "1"),
        out(raw, external.custodyId, supplyId, "1"),
        inward(intermediate, target, "OUT-SUB", "1"),
      ],
    }),
  );

  const full = await readLotWorkspace(ctx, orgId, oldId);
  const outsourcedLot = full.lots.find((row) => row.code === "OUT-SUB")!.id;
  expect(full.trace?.downstreamLotIds.sort()).toEqual(
    [subLot, fgLot, outsourcedLot].sort(),
  );
  expect(full.trace?.openings).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        lotId: oldId,
        warehouseId: source,
        quantity: "6.000000",
        reference: "실사 대사",
      }),
      expect.objectContaining({
        lotId: oldId,
        warehouseId: target,
        quantity: "3.000000",
        reference: "실사 대사",
      }),
    ]),
  );
  expect(full.trace?.movements).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        salesDeliveryId: delivery.id,
        lotId: fgLot,
        sourceReference: delivery.number,
      }),
      expect.objectContaining({
        subcontractOrderId: outsourced.id,
        lotId: outsourcedLot,
        quantity: "1.000000",
      }),
    ]),
  );
  expect(
    full.balances.some((row) => row.warehouseId === external.custodyId),
  ).toBe(false);
  const reverse = await readLotWorkspace(ctx, orgId, fgLot);
  expect(reverse.trace?.upstreamLotIds.sort()).toEqual(
    [subLot, oldId, supplyId].sort(),
  );
  expect(reverse.trace?.movements).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        purchaseReceiptId: purchase.receipt,
        lotId: supplyId,
        entryId: purchasedStock.id,
      }),
    ]),
  );
  expect(
    reverse.lots.find((row) => row.id === fgLot)?.productionIntakeClosed,
  ).toBe(true);
  const later = await make({
    action: "workOrder",
    code: "WO-LATER",
    bomId: fgBom,
    sourceId: target,
    targetId: source,
    quantity: "1",
  });
  await expect(
    make({
      action: "production",
      orderId: later.id,
      rowVersion: 1,
      quantity: "1",
      lotAllocations: [
        out(intermediate, target, outsourcedLot, "1"),
        intoFinishedLot,
      ],
    }),
  ).rejects.toThrow("출고 또는 소모한 로트");
  expect((await readLotWorkspace(ctx, orgId, fgLot)).trace).toEqual(
    reverse.trace,
  );
});
