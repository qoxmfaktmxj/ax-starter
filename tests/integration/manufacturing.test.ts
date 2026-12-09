import { randomUUID } from "node:crypto";
import { eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import type { ManufacturingCommand } from "../../packages/contracts/manufacturing";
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
  executeManufacturing,
  manufacturingSnapshot,
} from "../../packages/server/manufacturing/service";
import {
  manufacturingBoms,
  manufacturingInspections,
  manufacturingItems,
  manufacturingJobCards,
  manufacturingOrders,
  manufacturingQualityStandards,
  manufacturingRoutings,
  manufacturingWarehouses,
  manufacturingWorkCenters,
  stockEntries,
  stockMovements,
} from "../../packages/server/manufacturing/tables";

const org = randomUUID();
const other = randomUUID();
const manager = randomUUID();
const peer = randomUUID();
const unauthorized = randomUUID();
const employee = randomUUID();
const approval = randomUUID();
const draft = randomUUID();
const purchaseItem = randomUUID();
const supplier = randomUUID();
const purchaseOrder = randomUUID();
const purchaseLine = randomUUID();
const purchaseReceipt = randomUUID();
const purchasedCode = "PUR-" + purchaseItem.slice(0, 8);
const actors = [manager, peer, unauthorized];

beforeAll(async () => {
  await db.insert(organizations).values(
    [org, other].map((id) => ({
      id,
      code: id.slice(0, 18),
      name: "생산 검사 조직",
    })),
  );
  await db.insert(appUsers).values(
    actors.map((id) => ({
      id,
      issuer: "manufacturing-test",
      subject: id,
      orgId: org,
      roleCode:
        id === unauthorized ? "PURCHASE_REQUESTER" : "PRODUCTION_MANAGER",
      dataScope: "ORG",
    })),
  );
  await db.insert(employees).values({
    id: employee,
    orgId: org,
    employeeNo: employee.slice(0, 15),
    name: "구매 검사",
    hireDate: "2025-01-01",
  });
  await db.insert(approvalRequests).values({
    id: approval,
    orgId: org,
    ownerId: manager,
    employeeId: employee,
    status: "APPROVED",
    kind: "PURCHASE",
    title: "구매 입고 검사",
    applicant: "검사",
    organization: "생산 검사 조직",
  });
  await db
    .insert(purchaseDrafts)
    .values({ id: draft, ownerId: manager, lines: [] });
  await db
    .insert(purchaseSubmissions)
    .values({ approvalId: approval, draftId: draft });
  await db.insert(purchaseItems).values({
    id: purchaseItem,
    code: purchasedCode,
    name: "구매 자재",
    unit: "EA",
  });
  await db.insert(purchaseLines).values({
    id: purchaseItem,
    approvalId: approval,
    sourceLineId: purchaseLine,
    ordinal: 0,
    code: purchasedCode,
    name: "구매 자재",
    unit: "EA",
    quantity: 5,
  });
  await db
    .insert(suppliers)
    .values({ id: supplier, code: supplier.slice(0, 8), name: "검사 공급사" });
  await db.insert(purchaseOrders).values({
    id: purchaseOrder,
    approvalId: approval,
    supplierId: supplier,
    supplier: "검사 공급사",
    createdBy: manager,
    confirmedAt: new Date(),
  });
  await db.insert(orderLines).values({
    orderId: purchaseOrder,
    approvalId: approval,
    sourceLineId: purchaseLine,
    quantity: 5,
  });
  await db.insert(purchaseReceipts).values({
    id: purchaseReceipt,
    orderId: purchaseOrder,
    sourceLineId: purchaseLine,
    receivedBy: manager,
    quantity: 3,
    location: "현장 임시 위치",
  });
});

afterAll(async () => {
  const entries = db
    .select({ id: stockEntries.id })
    .from(stockEntries)
    .where(eq(stockEntries.orgId, org));
  await db
    .delete(manufacturingInspections)
    .where(inArray(manufacturingInspections.entryId, entries));
  await db
    .delete(stockMovements)
    .where(inArray(stockMovements.entryId, entries));
  await db.delete(stockEntries).where(eq(stockEntries.orgId, org));
  await db
    .delete(purchaseReceipts)
    .where(eq(purchaseReceipts.id, purchaseReceipt));
  await db.delete(orderLines).where(eq(orderLines.orderId, purchaseOrder));
  await db.delete(purchaseOrders).where(eq(purchaseOrders.id, purchaseOrder));
  await db.delete(suppliers).where(eq(suppliers.id, supplier));
  await db.delete(purchaseLines).where(eq(purchaseLines.approvalId, approval));
  await db.delete(purchaseItems).where(eq(purchaseItems.id, purchaseItem));
  await db
    .delete(purchaseSubmissions)
    .where(eq(purchaseSubmissions.approvalId, approval));
  await db.delete(purchaseDrafts).where(eq(purchaseDrafts.id, draft));
  await db.delete(approvalRequests).where(eq(approvalRequests.id, approval));
  await db.delete(employees).where(eq(employees.id, employee));
  const orgOrders = db
    .select({ id: manufacturingOrders.id })
    .from(manufacturingOrders)
    .where(eq(manufacturingOrders.orgId, org));
  await db
    .delete(manufacturingJobCards)
    .where(inArray(manufacturingJobCards.orderId, orgOrders));
  await db
    .delete(manufacturingOrders)
    .where(eq(manufacturingOrders.orgId, org));
  await db
    .delete(manufacturingRoutings)
    .where(eq(manufacturingRoutings.orgId, org));
  await db
    .delete(manufacturingWorkCenters)
    .where(eq(manufacturingWorkCenters.orgId, org));
  await db.delete(manufacturingBoms).where(eq(manufacturingBoms.orgId, org));
  await db
    .delete(manufacturingQualityStandards)
    .where(eq(manufacturingQualityStandards.orgId, org));
  await db.delete(manufacturingItems).where(eq(manufacturingItems.orgId, org));
  await db
    .delete(manufacturingWarehouses)
    .where(eq(manufacturingWarehouses.orgId, org));
  await db
    .delete(commandResults)
    .where(inArray(commandResults.actorId, actors));
  await db.delete(appUsers).where(inArray(appUsers.id, actors));
  await db.delete(organizations).where(inArray(organizations.id, [org, other]));
});

it("확정 구매 입고 수량을 원본 그대로 재고에 한 번 반영한다", async () => {
  const ctx = await resolveActorContext(manager);
  const otherActor = await resolveActorContext(peer);
  const submit = (input: Input) =>
    executeManufacturing(ctx, {
      ...input,
      orgId: org,
      requestId: randomUUID(),
    });
  const { id: warehouse } = await submit({
    action: "warehouse",
    code: "PUR",
    name: "구매 입고 창고",
  });
  const snapshot = await manufacturingSnapshot(ctx, org, 1);
  expect(snapshot.purchaseReceipts).toEqual([
    {
      id: purchaseReceipt,
      itemId: null,
      code: purchasedCode,
      name: "구매 자재",
      unit: "EA",
      quantity: 3,
      location: "현장 임시 위치",
    },
  ]);
  const post = {
    action: "purchaseReceipt" as const,
    receiptId: purchaseReceipt,
    targetId: warehouse,
  };
  await expect(submit(post)).rejects.toMatchObject({ status: 400 });
  const { id: item } = await submit({
    action: "item",
    code: purchasedCode,
    name: "구매 자재",
    unit: "EA",
  });
  const results = await Promise.allSettled([
    submit(post),
    executeManufacturing(otherActor, {
      ...post,
      orgId: org,
      requestId: randomUUID(),
    }),
  ]);
  expect(
    results.filter((result) => result.status === "fulfilled"),
  ).toHaveLength(1);
  expect(
    results.filter((result) => result.status === "rejected")[0],
  ).toMatchObject({ reason: { status: 409 } });
  const posted = await manufacturingSnapshot(ctx, org, 1);
  expect(posted.purchaseReceipts).toHaveLength(0);
  expect(
    posted.movements.filter((row) => row.purchaseReceiptId === purchaseReceipt),
  ).toMatchObject([
    {
      itemId: item,
      warehouseId: warehouse,
      kind: "PURCHASE_RECEIPT",
      quantity: "3.000000",
    },
  ]);
});

type Input = ManufacturingCommand extends infer T
  ? T extends ManufacturingCommand
    ? Omit<T, "requestId" | "orgId">
    : never
  : never;

it("재고, 생산 실적과 품질 판정의 원자성, 권한, 재시도를 검증한다", async () => {
  const ctx = await resolveActorContext(manager);
  const peerCtx = await resolveActorContext(peer);
  const outsider = await resolveActorContext(unauthorized);
  await expect(manufacturingSnapshot(outsider, org, 1)).rejects.toMatchObject({
    status: 403,
  });
  await expect(manufacturingSnapshot(ctx, other, 1)).rejects.toMatchObject({
    status: 403,
  });
  const submit = (input: Input) =>
    executeManufacturing(ctx, {
      ...input,
      orgId: org,
      requestId: randomUUID(),
    });
  const { id: material } = await submit({
    action: "item",
    code: "RAW",
    name: "자재",
    unit: "kg",
  });
  const { id: finished } = await submit({
    action: "item",
    code: "FG",
    name: "완제품",
    unit: "kg",
  });
  const { id: source } = await submit({
    action: "warehouse",
    code: "IN",
    name: "자재 창고",
  });
  const { id: target } = await submit({
    action: "warehouse",
    code: "OUT",
    name: "완제품 창고",
  });
  await submit({
    action: "movement",
    kind: "RECEIPT",
    itemId: material,
    targetId: source,
    quantity: "5.5",
  });
  await submit({
    action: "movement",
    kind: "TRANSFER",
    itemId: material,
    sourceId: source,
    targetId: target,
    quantity: "0.5",
  });
  const { id: bom } = await submit({
    action: "bom",
    code: "BOM",
    productId: finished,
    materials: [{ itemId: material, quantity: "1.25" }],
  });
  const { id: center } = await submit({
    action: "workCenter",
    code: "C01",
    name: "조립 작업장",
  });
  const { id: routing } = await submit({
    action: "routing",
    code: "RT",
    bomId: bom,
    operations: [
      { workCenterId: center, name: "조립" },
      { workCenterId: center, name: "포장" },
    ],
  });
  const { id: order } = await submit({
    action: "workOrder",
    code: "WO",
    bomId: bom,
    routingId: routing,
    sourceId: source,
    targetId: target,
    quantity: "5",
  });
  const cards = (await manufacturingSnapshot(ctx, org, 1)).jobCards;
  expect(cards.map((card) => card.name)).toEqual(["조립", "포장"]);
  await expect(
    submit({ action: "jobCard", cardId: cards[1].id, transition: "START" }),
  ).rejects.toMatchObject({ status: 409 });
  await expect(
    submit({
      action: "production",
      orderId: order,
      quantity: "1",
      rowVersion: 1,
    }),
  ).rejects.toMatchObject({ status: 409 });
  for (const { id: cardId } of cards) {
    await submit({ action: "jobCard", cardId, transition: "START" });
    await submit({ action: "jobCard", cardId, transition: "COMPLETE" });
  }
  await expect(
    submit({
      action: "production",
      orderId: order,
      quantity: "5",
      rowVersion: 1,
    }),
  ).rejects.toMatchObject({ status: 409 });
  let snapshot = await manufacturingSnapshot(ctx, org, 1);
  expect(snapshot.orders[0]).toMatchObject({
    rowVersion: 1,
    completed: "0.000000",
  });
  expect(
    snapshot.movements.filter((row) => row.itemId === material),
  ).toHaveLength(3);

  const production = {
    action: "production",
    orgId: org,
    orderId: order,
    quantity: "2",
    rowVersion: 1,
    requestId: randomUUID(),
  };
  const [first, retry] = await Promise.all([
    executeManufacturing(ctx, production),
    executeManufacturing(ctx, production),
  ]);
  expect(first).toEqual(retry);
  const races = await Promise.allSettled(
    [ctx, peerCtx].map((actor) =>
      executeManufacturing(actor, {
        action: "movement",
        kind: "ISSUE",
        orgId: org,
        itemId: material,
        sourceId: source,
        quantity: "2",
        requestId: randomUUID(),
      }),
    ),
  );
  expect(races.filter((result) => result.status === "fulfilled")).toHaveLength(
    1,
  );
  await expect(
    submit({
      action: "production",
      orderId: order,
      quantity: "1",
      rowVersion: 1,
    }),
  ).rejects.toMatchObject({ status: 409 });

  const { id: standard } = await submit({
    action: "qualityStandard",
    code: "QC",
    itemId: finished,
    checks: [
      { code: "M", name: "두께", kind: "MEASURED", min: "1", max: "2" },
      { code: "V", name: "외관", kind: "VISUAL" },
    ],
  });
  const inspection = {
    action: "inspection" as const,
    entryId: first.id,
    standardId: standard,
    readings: [
      { code: "M", value: "2.1", note: "" },
      { code: "V", value: "PASS", note: "" },
    ],
  };
  await expect(submit(inspection)).rejects.toMatchObject({ status: 400 });
  inspection.readings[0].note = "허용 두께 초과";
  await submit(inspection);
  await expect(submit(inspection)).rejects.toMatchObject({ status: 409 });
  snapshot = await manufacturingSnapshot(ctx, org, 1);
  expect(snapshot.productionRecords).toMatchObject([
    { id: first.id, itemId: finished, quantity: "2.000000" },
  ]);
  expect(snapshot.inspections).toMatchObject([
    {
      entryId: first.id,
      passed: false,
      findings: [{ passed: false, note: "허용 두께 초과" }, { passed: true }],
    },
  ]);
  expect(snapshot.balances).toEqual(
    expect.arrayContaining([
      { itemId: material, warehouseId: source, quantity: "0.500000" },
      { itemId: material, warehouseId: target, quantity: "0.500000" },
      { itemId: finished, warehouseId: target, quantity: "2.000000" },
    ]),
  );
  const audits = await db
    .select()
    .from(auditEvents)
    .where(eq(auditEvents.actorId, manager));
  expect(
    audits.filter(
      (row) =>
        row.action === "manufacturing.production" && row.outcome === "SUCCESS",
    ),
  ).toHaveLength(1);
});
