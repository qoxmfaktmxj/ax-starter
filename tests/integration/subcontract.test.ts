import { randomUUID } from "node:crypto";
import { and, eq, inArray, sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { resolveActorContext } from "../../packages/server/auth/context";
import { db } from "../../packages/server/db";
import {
  appUsers,
  commandResults,
  suppliers,
} from "../../packages/server/db/schema";
import { executeManufacturing } from "../../packages/server/manufacturing/service";
import {
  manufacturingBoms,
  manufacturingItems,
  manufacturingWarehouses,
  stockEntries,
  stockMovements,
} from "../../packages/server/manufacturing/tables";
import {
  applySubcontractCommand,
  subcontractWorkspace,
} from "../../packages/server/subcontract/service";
import {
  subcontractOperations,
  subcontractOrders,
} from "../../packages/server/subcontract/tables";

const orgId = "11111111-1111-4111-8111-111111111111";
const outsideOrg = "22222222-2222-4222-8222-222222222222";
const manager = randomUUID();
const teammate = randomUUID();
const outside = randomUUID();
const buyer = randomUUID();
const supplierId = randomUUID();
const warehouseId = randomUUID();
const materialId = randomUUID();
const productId = randomUUID();
const bomId = randomUUID();
const receiptId = randomUUID();
const users = [manager, teammate, outside, buyer];

beforeAll(async () => {
  await db.insert(appUsers).values(
    users.map((id) => ({
      id,
      issuer: "subcontract-test",
      subject: id,
      orgId: id === outside ? outsideOrg : orgId,
      roleCode: id === buyer ? "PURCHASER" : "PRODUCTION_MANAGER",
      dataScope: "ORG",
    })),
  );
  await db.insert(suppliers).values({
    id: supplierId,
    code: "SC-" + supplierId,
    name: "가상 외주 공급사",
  });
  await db.insert(manufacturingWarehouses).values({
    id: warehouseId,
    orgId,
    name: "가상 내부 창고",
    code: warehouseId,
  });
  await db.insert(manufacturingItems).values(
    [materialId, productId].map((id) => ({
      id,
      orgId,
      code: id,
      name: id === materialId ? "가상 원자재" : "가상 완성품",
      unit: "EA",
    })),
  );
  await db.insert(manufacturingBoms).values({
    id: bomId,
    orgId,
    code: bomId,
    productId,
    materials: [{ itemId: materialId, quantity: "2.5" }],
  });
});

afterAll(async () => {
  await db.transaction(async (tx) => {
    const records = await tx
      .select({ id: subcontractOrders.id })
      .from(subcontractOrders)
      .where(eq(subcontractOrders.supplierId, supplierId));
    const orderIds = records.map((row) => row.id);
    const events = await tx
      .delete(subcontractOperations)
      .where(inArray(subcontractOperations.orderId, orderIds))
      .returning({ id: subcontractOperations.entryId });
    const entries = [receiptId, ...events.map((row) => row.id)];
    await tx
      .delete(stockMovements)
      .where(inArray(stockMovements.entryId, entries));
    await tx.delete(stockEntries).where(inArray(stockEntries.id, entries));
    await tx
      .delete(subcontractOrders)
      .where(inArray(subcontractOrders.id, orderIds));
    await tx.delete(manufacturingBoms).where(eq(manufacturingBoms.id, bomId));
    await tx
      .delete(manufacturingItems)
      .where(inArray(manufacturingItems.id, [materialId, productId]));
    await tx
      .delete(manufacturingWarehouses)
      .where(eq(manufacturingWarehouses.custodySupplierId, supplierId));
    await tx
      .delete(manufacturingWarehouses)
      .where(eq(manufacturingWarehouses.id, warehouseId));
    await tx.delete(suppliers).where(eq(suppliers.id, supplierId));
    await tx
      .delete(commandResults)
      .where(inArray(commandResults.actorId, users));
    await tx.delete(appUsers).where(inArray(appUsers.id, users));
  });
});

it("외주 발주별 지급과 부분 입고를 한 번씩 반영하고 원장을 보존한다", async () => {
  const ctx = await resolveActorContext(manager);
  const peer = await resolveActorContext(teammate);
  const foreign = await resolveActorContext(outside);
  const denied = await resolveActorContext(buyer);
  const create = {
    action: "order",
    orgId,
    supplierId,
    bomId,
    sourceId: warehouseId,
    targetId: warehouseId,
    quantity: "4",
    requestId: randomUUID(),
  };
  await expect(applySubcontractCommand(denied, create)).rejects.toMatchObject({
    status: 403,
  });
  await expect(subcontractWorkspace(foreign, { orgId })).rejects.toMatchObject({
    status: 404,
  });
  await expect(
    applySubcontractCommand(foreign, { ...create, orgId: outsideOrg }),
  ).rejects.toMatchObject({ status: 404 });
  const order = await applySubcontractCommand(ctx, create);
  expect(await applySubcontractCommand(ctx, create)).toEqual(order);
  const send = {
    action: "send",
    orgId,
    orderId: order.id,
    rowVersion: 1,
    quantity: "2.5",
    requestId: randomUUID(),
  };
  const premature = { ...send, action: "receive", requestId: randomUUID() };
  await expect(applySubcontractCommand(ctx, premature)).rejects.toMatchObject({
    status: 409,
  });
  await expect(
    applySubcontractCommand(foreign, { ...send, orgId: outsideOrg }),
  ).rejects.toMatchObject({ status: 404 });
  await expect(
    applySubcontractCommand(ctx, {
      ...send,
      quantity: "4.1",
      requestId: randomUUID(),
    }),
  ).rejects.toMatchObject({ status: 409 });
  await expect(applySubcontractCommand(ctx, send)).rejects.toMatchObject({
    code: "MANUFACTURING_CONFLICT",
  });
  expect(
    await db
      .select()
      .from(subcontractOperations)
      .where(eq(subcontractOperations.orderId, order.id)),
  ).toHaveLength(0);
  await db
    .insert(stockEntries)
    .values({ id: receiptId, orgId, kind: "RECEIPT" });
  await db.insert(stockMovements).values({
    entryId: receiptId,
    itemId: materialId,
    warehouseId,
    quantity: "10",
  });
  const shipment = await applySubcontractCommand(ctx, send);
  expect(await applySubcontractCommand(ctx, send)).toEqual(shipment);
  await expect(
    applySubcontractCommand(ctx, { ...send, quantity: "2" }),
  ).rejects.toMatchObject({ code: "IDEMPOTENCY_KEY_REUSED" });
  const [stored] = await db
    .select()
    .from(subcontractOrders)
    .where(eq(subcontractOrders.id, order.id));
  await expect(
    executeManufacturing(ctx, {
      action: "movement",
      kind: "ISSUE",
      orgId,
      itemId: materialId,
      sourceId: stored.custodyId,
      quantity: "1",
      requestId: randomUUID(),
    }),
  ).rejects.toMatchObject({ code: "INVALID_MANUFACTURING_INPUT" });
  const balance = (itemId: string, location: string) =>
    db
      .select({
        quantity: sql<string>`coalesce(sum(${stockMovements.quantity}), 0)::text`,
      })
      .from(stockMovements)
      .where(
        and(
          eq(stockMovements.itemId, itemId),
          eq(stockMovements.warehouseId, location),
        ),
      );
  expect(await balance(materialId, stored.custodyId)).toEqual([
    { quantity: "6.250000" },
  ]);
  const secondOrder = await applySubcontractCommand(peer, {
    ...create,
    quantity: "1",
    requestId: randomUUID(),
  });
  await expect(
    applySubcontractCommand(peer, {
      ...premature,
      orderId: secondOrder.id,
      quantity: "1",
      requestId: randomUUID(),
    }),
  ).rejects.toMatchObject({ status: 409 });
  const [second] = await db
    .select()
    .from(subcontractOrders)
    .where(eq(subcontractOrders.id, secondOrder.id));
  expect(second.custodyId).toBe(stored.custodyId);
  const receive = { ...premature, rowVersion: 2, quantity: "1.5" };
  await expect(
    applySubcontractCommand(ctx, {
      ...receive,
      quantity: "2.6",
      requestId: randomUUID(),
    }),
  ).rejects.toMatchObject({ status: 409 });
  const competing = { ...receive, requestId: randomUUID() };
  const won = await Promise.allSettled([
    applySubcontractCommand(ctx, receive),
    applySubcontractCommand(peer, competing),
  ]);
  expect(won.filter((result) => result.status === "fulfilled")).toHaveLength(1);
  expect(won.find((result) => result.status === "rejected")).toMatchObject({
    reason: { status: 409 },
  });
  const replay =
    won[0].status === "fulfilled"
      ? await applySubcontractCommand(ctx, receive)
      : await applySubcontractCommand(peer, competing);
  expect(won.find((result) => result.status === "fulfilled")).toMatchObject({
    value: replay,
  });
  expect(await balance(materialId, stored.custodyId)).toEqual([
    { quantity: "2.500000" },
  ]);
  expect(await balance(productId, warehouseId)).toEqual([
    { quantity: "1.500000" },
  ]);
  const before = await subcontractWorkspace(peer, {});
  expect(before.orders.find((row) => row.id === order.id)).toMatchObject({
    status: "IN_PROGRESS",
    received: "1.5",
    unsent: "1.5",
    outstanding: "2.5",
    receivable: "1",
    materials: [{ custody: "2.5" }],
  });
  await applySubcontractCommand(ctx, {
    ...send,
    quantity: "1.5",
    rowVersion: 3,
    requestId: randomUUID(),
  });
  await applySubcontractCommand(ctx, {
    ...receive,
    quantity: "2.5",
    rowVersion: 4,
    requestId: randomUUID(),
  });
  const after = await subcontractWorkspace(peer, {});
  expect(after.orders.find((row) => row.id === order.id)).toMatchObject({
    status: "COMPLETE",
    received: "4",
    outstanding: "0",
    materials: [{ custody: "0" }],
  });
  expect(after.warehouses.some((row) => row.id === stored.custodyId)).toBe(
    false,
  );
  expect(await balance(productId, warehouseId)).toEqual([
    { quantity: "4.000000" },
  ]);
  const history = await db
    .select({ kind: stockEntries.kind })
    .from(subcontractOperations)
    .innerJoin(stockEntries, eq(subcontractOperations.entryId, stockEntries.id))
    .where(eq(subcontractOperations.orderId, order.id));
  expect(history.filter((row) => row.kind === "SUBCONTRACT_SEND")).toHaveLength(
    2,
  );
  expect(
    history.filter((row) => row.kind === "SUBCONTRACT_RECEIPT"),
  ).toHaveLength(2);
});
