import { randomUUID } from "node:crypto";
import { eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { resolveActorContext } from "../../packages/server/auth/context";
import { db } from "../../packages/server/db";
import {
  appUsers,
  commandResults,
  organizations,
} from "../../packages/server/db/schema";
import { executeManufacturing } from "../../packages/server/manufacturing/service";
import {
  executePlanning,
  readPlanning,
} from "../../packages/server/manufacturing/planning";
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
  salesCustomers,
  salesDocuments,
} from "../../packages/server/sales/tables";
import { applySalesCommand } from "../../packages/server/sales/service";

const org = randomUUID();
const outside = randomUUID();
const manager = randomUUID();
const peer = randomUUID();
const seller = randomUUID();
const actors = [manager, peer, seller];

beforeAll(async () => {
  await db.insert(organizations).values(
    [org, outside].map((id) => ({
      id,
      code: id.slice(0, 18),
      name: "생산계획 검사",
    })),
  );
  await db.insert(appUsers).values(
    actors.map((id) => ({
      id,
      orgId: org,
      issuer: "planning-test",
      subject: id,
      dataScope: "ORG",
      roleCode: id === seller ? "SALES_MANAGER" : "PRODUCTION_MANAGER",
    })),
  );
});

afterAll(async () => {
  const entries = db
    .select({ id: stockEntries.id })
    .from(stockEntries)
    .where(eq(stockEntries.orgId, org));
  await db
    .delete(stockMovements)
    .where(inArray(stockMovements.entryId, entries));
  await db.delete(stockEntries).where(eq(stockEntries.orgId, org));
  await db
    .delete(manufacturingOrders)
    .where(eq(manufacturingOrders.orgId, org));
  await db.delete(manufacturingPlans).where(eq(manufacturingPlans.orgId, org));
  const sales = await db
    .select({ id: salesDocuments.id })
    .from(salesDocuments)
    .where(eq(salesDocuments.orgId, org))
    .orderBy(salesDocuments.number);
  for (const doc of sales.reverse())
    await db.delete(salesDocuments).where(eq(salesDocuments.id, doc.id));
  await db.delete(salesCustomers).where(eq(salesCustomers.orgId, org));
  await db.delete(manufacturingBoms).where(eq(manufacturingBoms.orgId, org));
  await db.delete(manufacturingItems).where(eq(manufacturingItems.orgId, org));
  await db
    .delete(manufacturingWarehouses)
    .where(eq(manufacturingWarehouses.orgId, org));
  await db
    .delete(commandResults)
    .where(inArray(commandResults.actorId, actors));
  await db.delete(appUsers).where(inArray(appUsers.id, actors));
  await db
    .delete(organizations)
    .where(inArray(organizations.id, [org, outside]));
});

it("현 재고/기존 지시로 소요를 계산하고 최신 조회 후에만 작업지시를 한 번 생성한다", async () => {
  const ctx = await resolveActorContext(manager);
  const teammate = await resolveActorContext(peer);
  const salesCtx = await resolveActorContext(seller);
  await expect(readPlanning(ctx, outside)).rejects.toMatchObject({
    status: 403,
  });
  await expect(readPlanning(salesCtx, org)).rejects.toMatchObject({
    status: 403,
  });
  const payload = { orgId: org };
  const mfg = (input: object) =>
    executeManufacturing(ctx, {
      ...input,
      ...payload,
      requestId: randomUUID(),
    });
  const plan = (input: object) =>
    executePlanning(ctx, { ...input, ...payload, requestId: randomUUID() });
  const { id: material } = await mfg({
    action: "item",
    code: "RAW",
    name: "자재",
    unit: "EA",
  });
  const { id: itemId } = await mfg({
    action: "item",
    code: "FG",
    name: "완제품",
    unit: "EA",
  });
  const { id: sourceId } = await mfg({
    action: "warehouse",
    code: "RAW",
    name: "자재 창고",
  });
  const { id: targetId } = await mfg({
    action: "warehouse",
    code: "FG",
    name: "완제품 창고",
  });
  const { id: bomId } = await mfg({
    action: "bom",
    code: "FG-1",
    productId: itemId,
    materials: [{ itemId: material, quantity: "2" }],
  });
  await mfg({
    action: "workOrder",
    code: "EXISTING",
    sourceId,
    targetId,
    bomId,
    quantity: "2",
  });
  await mfg({
    action: "movement",
    kind: "RECEIPT",
    targetId: sourceId,
    itemId: material,
    quantity: "6",
  });
  const finishReceipt = {
    action: "movement",
    kind: "RECEIPT",
    targetId,
    itemId,
  };
  await mfg({ ...finishReceipt, quantity: "1" });

  const input = {
    action: "create",
    sourceId,
    targetId,
    code: "MANUAL",
    demand: { kind: "MANUAL", lines: [{ bomId, quantity: "10" }] },
  };
  const manual = await plan(input);
  await expect(plan(input)).rejects.toMatchObject({ status: 409 });
  let snapshot = await readPlanning(ctx, org);
  expect(snapshot.plans[0].calculation).toMatchObject({
    products: [
      { itemId, demand: "10", onHand: "1", incoming: "2", toProduce: "7" },
    ],
    materials: [
      {
        itemId: material,
        required: "14",
        onHand: "6",
        committed: "4",
        shortage: "12",
      },
    ],
  });
  const convert = { action: "convert", planId: manual.id, rowVersion: 1 };
  await mfg({ ...finishReceipt, quantity: "2" });
  await expect(plan(convert)).rejects.toMatchObject({ status: 409 });
  await plan({ ...convert, action: "refresh" });
  const command = {
    ...convert,
    rowVersion: 2,
    ...payload,
    requestId: randomUUID(),
  };
  const peerCommand = { ...command, requestId: randomUUID() };
  const results = await Promise.allSettled([
    executePlanning(ctx, command),
    executePlanning(teammate, peerCommand),
  ]);
  expect(
    results.filter((result) => result.status === "fulfilled"),
  ).toHaveLength(1);
  const winner = results[0].status === "fulfilled" ? results[0] : results[1];
  if (winner.status !== "fulfilled")
    throw new Error("작업지시 전환이 실패했습니다.");
  await expect(
    results[0].status === "fulfilled"
      ? executePlanning(ctx, command)
      : executePlanning(teammate, peerCommand),
  ).resolves.toEqual(winner.value);
  snapshot = await readPlanning(ctx, org);
  expect(snapshot.plans[0]).toMatchObject({
    status: "CONVERTED",
    rowVersion: 3,
    calculation: { products: [{ toProduce: "5" }] },
  });
  const generated = await db
    .select()
    .from(manufacturingOrders)
    .where(eq(manufacturingOrders.planId, manual.id));
  expect(generated).toMatchObject([
    { quantity: "5.000000", bomId, sourceId, targetId },
  ]);
  expect(snapshot.plans[0].workOrders).toMatchObject([{ id: generated[0].id }]);

  const [customer] = await db
    .insert(salesCustomers)
    .values({
      orgId: org,
      code: "CUSTOMER",
      name: "가상 고객",
      createdBy: seller,
    })
    .returning();
  const lines = [
    {
      itemId,
      code: "FG",
      name: "완제품",
      unit: "EA",
      quantity: "1",
      unitPrice: "100",
    },
  ];
  const meta = {
    orgId: org,
    customerId: customer.id,
    customerName: customer.name,
    title: "납품 대상",
    createdBy: seller,
    total: "100",
    lines,
  };
  const [opportunity] = await db
    .insert(salesDocuments)
    .values({ ...meta, kind: "opportunity" })
    .returning();
  const [quote] = await db
    .insert(salesDocuments)
    .values({ ...meta, kind: "quotation", sourceId: opportunity.id })
    .returning();
  const [sale] = await db
    .insert(salesDocuments)
    .values({ ...meta, kind: "order", sourceId: quote.id })
    .returning();

  const pending = await readPlanning(ctx, org);
  expect(pending.salesOrders).toMatchObject([
    { id: sale.id, lines: [{ itemId, quantity: "1" }] },
  ]);
  expect(Object.keys(pending.salesOrders[0].lines[0])).toEqual([
    "itemId",
    "quantity",
  ]);
  const sales = {
    action: "create",
    code: "SALES-A",
    sourceId,
    targetId,
    demand: { kind: "SALES", orderId: sale.id, lines: [{ bomId, itemId }] },
  };
  const a = await plan(sales);
  await expect(plan({ ...sales, code: "DUP" })).rejects.toMatchObject({
    status: 409,
  });
  await plan({ action: "cancel", planId: a.id, rowVersion: 1 });
  const b = await plan({ ...sales, code: "SALES-B" });
  await applySalesCommand(salesCtx, {
    action: "delivery",
    requestId: randomUUID(),
    orgId: org,
    sourceId: sale.id,
    warehouseId: targetId,
  });
  await expect(
    plan({ action: "convert", planId: b.id, rowVersion: 1 }),
  ).rejects.toMatchObject({ status: 409 });
  await expect(
    plan({ action: "refresh", planId: b.id, rowVersion: 1 }),
  ).rejects.toMatchObject({ status: 409 });
  await plan({ action: "cancel", planId: b.id, rowVersion: 1 });
  expect((await readPlanning(ctx, org)).salesOrders).toEqual([]);

  async function nextSale() {
    const [lead] = await db
      .insert(salesDocuments)
      .values({ ...meta, kind: "opportunity" })
      .returning();
    const [quotation] = await db
      .insert(salesDocuments)
      .values({ ...meta, kind: "quotation", sourceId: lead.id })
      .returning();
    const [order] = await db
      .insert(salesDocuments)
      .values({
        ...meta,
        kind: "order",
        sourceId: quotation.id,
        lines: [{ ...lines[0], quantity: "8" }],
      })
      .returning();
    return order.id;
  }
  const [firstOrder, nextOrder] = [await nextSale(), await nextSale()];
  const aPlan = await plan({
    ...sales,
    code: "RESERVE-A",
    demand: { ...sales.demand, orderId: firstOrder },
  });
  const bPlan = await plan({
    ...sales,
    code: "RESERVE-B",
    demand: { ...sales.demand, orderId: nextOrder },
  });
  await expect(
    plan({ action: "convert", planId: aPlan.id, rowVersion: 1 }),
  ).resolves.toMatchObject({ workOrderIds: [] });
  await expect(
    plan({ action: "convert", planId: bPlan.id, rowVersion: 1 }),
  ).rejects.toMatchObject({ status: 409 });
  await plan({ action: "refresh", planId: bPlan.id, rowVersion: 1 });
  const updated = (await readPlanning(ctx, org)).plans.find(
    (row) => row.id === bPlan.id,
  );
  expect(updated?.calculation.products).toMatchObject([
    { onHand: "2", incoming: "7", committed: "8", toProduce: "7" },
  ]);
});
