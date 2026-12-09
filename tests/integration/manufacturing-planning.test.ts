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

it("공유 반제품 수요를 합산하고 창고 재고와 입고 예정을 한 번만 사용한다", async () => {
  const ctx = await resolveActorContext(manager);
  const mfg = (input: object) =>
    executeManufacturing(ctx, {
      ...input,
      orgId: org,
      requestId: randomUUID(),
    });
  const plan = (input: object) =>
    executePlanning(ctx, { ...input, orgId: org, requestId: randomUUID() });
  const item = async (code: string) =>
    (await mfg({ action: "item", code, name: code, unit: "EA" })).id;
  const raw = await item("TREE-RAW");
  const minor = await item("TREE-MINOR");
  const shared = await item("TREE-SHARED");
  const a = await item("TREE-A");
  const b = await item("TREE-B");
  const { id: sourceId } = await mfg({
    action: "warehouse",
    code: "TREE-MAT",
    name: "트리 자재 창고",
  });
  const { id: targetId } = await mfg({
    action: "warehouse",
    code: "TREE-FG",
    name: "트리 완제품 창고",
  });
  const component = (itemId: string, quantity: string) => ({
    itemId,
    quantity,
  });
  const bom = async (
    code: string,
    productId: string,
    materials: { itemId: string; quantity: string }[],
  ) => (await mfg({ action: "bom", code, productId, materials })).id;
  const minorBom = await bom("TREE-MINOR", minor, [component(raw, "3")]);
  const sharedBom = await bom("TREE-SHARED", shared, [
    component(minor, "2"),
    component(raw, "1"),
  ]);
  await bom("TREE-ALTERNATIVE", shared, [component(raw, "1")]);
  const aBom = await bom("TREE-A", a, [
    component(shared, "2"),
    component(raw, "1"),
  ]);
  const bBom = await bom("TREE-B", b, [
    component(shared, "1"),
    component(minor, "1"),
  ]);
  const receive = (itemId: string, quantity: string) =>
    mfg({
      action: "movement",
      kind: "RECEIPT",
      itemId,
      quantity,
      targetId: sourceId,
    });
  await receive(raw, "10");
  await receive(minor, "5");
  await receive(shared, "2");
  const open = await mfg({
    action: "workOrder",
    code: "TREE-OPEN",
    bomId: sharedBom,
    sourceId,
    targetId: sourceId,
    quantity: "1",
  });
  const lines = [
    { bomId: aBom, quantity: "2" },
    { bomId: bBom, quantity: "3" },
  ];
  const draft = { action: "create", code: "TREE", sourceId, targetId };
  await expect(
    plan({ ...draft, demand: { kind: "MANUAL", lines } }),
  ).rejects.toThrow("BOM이 여러 개인 반제품");
  await expect(
    plan({
      ...draft,
      demand: {
        kind: "MANUAL",
        lines,
        subassemblies: [{ itemId: shared, bomId: aBom }],
      },
    }),
  ).rejects.toThrow("반제품마다 해당 품목의 BOM");
  const subassemblies = [{ itemId: shared, bomId: sharedBom }];
  const record = await plan({
    ...draft,
    demand: { kind: "MANUAL", lines, subassemblies },
  });
  const register = await readPlanning(ctx, org);
  const calculation = register.plans.find(
    (row) => row.id === record.id,
  )!.calculation;
  expect(calculation.subassemblies).toEqual([
    {
      itemId: shared,
      bomId: sharedBom,
      required: "7",
      onHand: "2",
      incoming: "1",
      committed: "0",
      shortage: "4",
      toProduce: "4",
    },
    {
      itemId: minor,
      bomId: minorBom,
      required: "11",
      onHand: "5",
      incoming: "0",
      committed: "2",
      shortage: "8",
      toProduce: "8",
    },
  ]);
  expect(calculation.materials).toEqual([
    {
      itemId: raw,
      required: "30",
      onHand: "10",
      incoming: "0",
      committed: "1",
      shortage: "21",
    },
  ]);
  const generated = await plan({
    action: "convert",
    planId: record.id,
    rowVersion: 1,
  });
  expect("workOrderIds" in generated && generated.workOrderIds).toHaveLength(4);
  const rows = await db
    .select()
    .from(manufacturingOrders)
    .where(eq(manufacturingOrders.planId, record.id))
    .orderBy(manufacturingOrders.code);
  expect(rows[0]).toMatchObject({
    bomId: minorBom,
    targetId: sourceId,
    quantity: "8.000000",
  });
  expect(rows[1]).toMatchObject({
    bomId: sharedBom,
    targetId: sourceId,
    quantity: "4.000000",
  });
  expect(rows.slice(2)).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ bomId: aBom, targetId, quantity: "2.000000" }),
      expect.objectContaining({ bomId: bBom, targetId, quantity: "3.000000" }),
    ]),
  );
  const post = (orderId: string, quantity: string) =>
    mfg({ action: "production", orderId, rowVersion: 1, quantity });
  await expect(
    post(rows.find((row) => row.bomId === aBom)!.id, "2"),
  ).rejects.toMatchObject({ status: 409 });
  await receive(raw, "21");
  await post(open.id, "1");
  for (const row of rows) await post(row.id, row.quantity);
  const movements = await db
    .select({ item: stockMovements.itemId, quantity: stockMovements.quantity })
    .from(stockMovements)
    .innerJoin(stockEntries, eq(stockMovements.entryId, stockEntries.id))
    .where(eq(stockEntries.orgId, org));
  for (const itemId of [raw, minor, shared])
    expect(
      movements
        .filter((row) => row.item === itemId)
        .reduce((sum, row) => sum + Number(row.quantity), 0),
    ).toBe(0);

  const split = await plan({
    ...draft,
    code: "TREE-SPLIT",
    demand: {
      kind: "MANUAL",
      lines: [
        { bomId: sharedBom, quantity: "1" },
        { bomId: aBom, quantity: "3" },
      ],
    },
  });
  await plan({ action: "convert", planId: split.id, rowVersion: 1 });
  const splitWork = await db
    .select()
    .from(manufacturingOrders)
    .where(eq(manufacturingOrders.planId, split.id));
  expect(splitWork.filter((row) => row.bomId === sharedBom)).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ targetId, quantity: "1.000000" }),
      expect.objectContaining({ targetId: sourceId, quantity: "2.000000" }),
    ]),
  );
  const merged = await plan({
    ...draft,
    code: "TREE-MERGE",
    targetId: sourceId,
    demand: {
      kind: "MANUAL",
      lines: [
        { bomId: sharedBom, quantity: "1" },
        { bomId: aBom, quantity: "2" },
      ],
    },
  });
  await plan({ action: "convert", planId: merged.id, rowVersion: 1 });
  const mergedWork = await db
    .select()
    .from(manufacturingOrders)
    .where(eq(manufacturingOrders.planId, merged.id));
  expect(mergedWork.filter((row) => row.bomId === sharedBom)).toMatchObject([
    { targetId: sourceId, quantity: "5.000000" },
  ]);

  const first = await item("CYCLE-A");
  const second = await item("CYCLE-B");
  const firstBom = await bom("CYCLE-A", first, [component(second, "1")]);
  await bom("CYCLE-B", second, [component(first, "1")]);
  await expect(
    plan({
      ...draft,
      code: "CYCLE",
      demand: { kind: "MANUAL", lines: [{ bomId: firstBom, quantity: "1" }] },
    }),
  ).rejects.toThrow("BOM에 순환 참조");
  expect(
    (await readPlanning(ctx, org)).plans.some((row) => row.code === "CYCLE"),
  ).toBe(false);
});
