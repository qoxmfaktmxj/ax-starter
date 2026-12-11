import { randomUUID } from "node:crypto";
import { eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { resolveActorContext } from "../../packages/server/auth/context";
import { db } from "../../packages/server/db";
import {
  appUsers,
  auditEvents,
  commandResults,
  organizations,
} from "../../packages/server/db/schema";
import {
  financeAccounts,
  financeJournals,
  financeLedgerEntries,
  financePeriods,
} from "../../packages/server/finance/tables";
import {
  openLotTracking,
  readLotWorkspace,
} from "../../packages/server/manufacturing/lot";
import {
  inventoryLotLinks,
  inventoryLotMovements,
  inventoryLotOpenings,
  inventoryLots,
  inventoryLotTracking,
} from "../../packages/server/manufacturing/lot-tables";
import {
  executeNonconformance,
  readNonconformances,
} from "../../packages/server/manufacturing/nonconformance";
import {
  manufacturingDispositions,
  manufacturingNonconformances,
} from "../../packages/server/manufacturing/nonconformance-tables";
import {
  executePlanning,
  readPlanning,
} from "../../packages/server/manufacturing/planning";
import {
  executeManufacturing,
  manufacturingSnapshot,
} from "../../packages/server/manufacturing/service";
import {
  manufacturingBoms,
  manufacturingInspections,
  manufacturingItems,
  manufacturingOrders,
  manufacturingPlans,
  manufacturingQualityStandards,
  manufacturingWarehouses,
  stockEntries,
  stockMovements,
} from "../../packages/server/manufacturing/tables";
import { openInventoryValuation } from "../../packages/server/manufacturing/valuation";
import { inventoryDate } from "../../packages/server/manufacturing/valuation-post";
import {
  inventoryValuationBalances,
  inventoryValuationMovements,
  inventoryValuationOpenings,
  inventoryValuationSettings,
} from "../../packages/server/manufacturing/valuation-tables";

const valued = randomUUID();
const counted = randomUUID();
const maker = randomUUID();
const peer = randomUUID();
const finance = randomUUID();
const seller = randomUUID();
const stranger = randomUUID();
const actors = [maker, peer, finance, seller, stranger];
const periodId = randomUUID();
const account = {
  inventoryAccountId: randomUUID(),
  receivedNotBilledAccountId: randomUUID(),
  cogsAccountId: randomUUID(),
  adjustmentAccountId: randomUUID(),
  priceVarianceAccountId: randomUUID(),
};
const lossAccountId = randomUUID();
const accountIds = [...Object.values(account), lossAccountId];
const orgs = [valued, counted];

beforeAll(async () => {
  await db.insert(organizations).values(
    orgs.map((id) => ({
      id,
      code: id.slice(0, 18),
      name: "부적합 검사 조직",
    })),
  );
  await db.insert(appUsers).values(
    actors.map((id) => ({
      id,
      issuer: "nonconformance-test",
      subject: id,
      orgId: id === stranger ? counted : valued,
      roleCode:
        id === seller
          ? "SALES_MANAGER"
          : id === finance
            ? "FINANCE_MANAGER"
            : "PRODUCTION_MANAGER",
      dataScope: id === finance ? "ALL" : "ORG",
    })),
  );
  const types = [
    "ASSET",
    "LIABILITY",
    "EXPENSE",
    "EXPENSE",
    "EXPENSE",
    "EXPENSE",
  ] as const;
  await db.insert(financeAccounts).values(
    accountIds.map((id, index) => ({
      id,
      code: "NC-" + id.slice(0, 8),
      name: "부적합 검사 계정 " + index,
      type: types[index],
    })),
  );
});

afterAll(async () => {
  await db.delete(financePeriods).where(eq(financePeriods.id, periodId));
  const entries = await db
    .select({ id: stockEntries.id })
    .from(stockEntries)
    .where(inArray(stockEntries.orgId, orgs));
  const entryIds = entries.map((row) => row.id);
  const ncs = db
    .select({ id: manufacturingNonconformances.id })
    .from(manufacturingNonconformances)
    .where(inArray(manufacturingNonconformances.orgId, orgs));
  await db
    .delete(manufacturingDispositions)
    .where(inArray(manufacturingDispositions.nonconformanceId, ncs));
  await db
    .delete(manufacturingNonconformances)
    .where(inArray(manufacturingNonconformances.orgId, orgs));
  if (entryIds.length) {
    await db
      .delete(manufacturingInspections)
      .where(inArray(manufacturingInspections.entryId, entryIds));
    await db
      .delete(inventoryLotLinks)
      .where(inArray(inventoryLotLinks.entryId, entryIds));
  }
  const lotIds = db
    .select({ id: inventoryLots.id })
    .from(inventoryLots)
    .where(inArray(inventoryLots.orgId, orgs));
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
  await db
    .delete(inventoryValuationMovements)
    .where(inArray(inventoryValuationMovements.orgId, orgs));
  await db
    .delete(inventoryValuationOpenings)
    .where(inArray(inventoryValuationOpenings.orgId, orgs));
  await db
    .delete(inventoryValuationBalances)
    .where(inArray(inventoryValuationBalances.orgId, orgs));
  await db
    .delete(inventoryValuationSettings)
    .where(inArray(inventoryValuationSettings.orgId, orgs));
  if (entryIds.length) {
    await db
      .delete(stockMovements)
      .where(inArray(stockMovements.entryId, entryIds));
    await db
      .delete(financeLedgerEntries)
      .where(inArray(financeLedgerEntries.journalId, entryIds));
    await db
      .delete(financeJournals)
      .where(inArray(financeJournals.id, entryIds));
  }
  await db.delete(stockEntries).where(inArray(stockEntries.orgId, orgs));
  await db
    .delete(manufacturingPlans)
    .where(inArray(manufacturingPlans.orgId, orgs));
  await db
    .delete(manufacturingOrders)
    .where(inArray(manufacturingOrders.orgId, orgs));
  await db
    .delete(manufacturingQualityStandards)
    .where(inArray(manufacturingQualityStandards.orgId, orgs));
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
    .delete(financeAccounts)
    .where(inArray(financeAccounts.id, accountIds));
  await db
    .delete(commandResults)
    .where(inArray(commandResults.actorId, actors));
  await db.delete(appUsers).where(inArray(appUsers.id, actors));
  await db.delete(organizations).where(inArray(organizations.id, orgs));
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

const failing = [{ code: "V", value: "FAIL", note: "표면 긁힘" }];
const passing = [{ code: "V", value: "PASS", note: "" }];

async function producedLot(orgId: string, ctxUser: string, tracked: boolean) {
  const ctx = await resolveActorContext(ctxUser);
  const make = (input: object) =>
    executeManufacturing(ctx, { ...input, orgId, requestId: randomUUID() });
  const item = async (code: string) =>
    (await make({ action: "item", code, name: code, unit: "EA" })).id;
  const raw = await item("RAW");
  const patch = await item("PATCH");
  const finished = await item("FG");
  const warehouse = async (code: string, quarantine?: boolean) =>
    (await make({ action: "warehouse", code, name: code, quarantine })).id;
  const source = await warehouse("SRC");
  const target = await warehouse("FG");
  const hold = await warehouse("QA-HOLD", true);
  return { ctx, make, raw, patch, finished, source, target, hold, tracked };
}

it("격리, 폐기, 재작업, 재검사 합격을 수량/로트/평가/전표에 한 번씩 반영한다", async () => {
  const setup = await producedLot(valued, maker, true);
  const { ctx, make, raw, patch, finished, source, target, hold } = setup;
  const peerCtx = await resolveActorContext(peer);
  const financeCtx = await resolveActorContext(finance);
  const salesCtx = await resolveActorContext(seller);
  const strangerCtx = await resolveActorContext(stranger);
  const payload = (input: object) => ({
    ...input,
    orgId: valued,
    requestId: randomUUID(),
  });
  const nc = (input: object, actor = ctx) =>
    executeNonconformance(actor, payload(input));

  await openInventoryValuation(
    financeCtx,
    payload({
      ...account,
      action: "open",
      reference: "부적합 검사 개시",
      balances: [],
    }),
  );
  await openLotTracking(
    ctx,
    payload({
      action: "open",
      itemId: finished,
      reference: "완제품 로트 개시",
      balances: [],
    }),
  );
  const receipt = (itemId: string, quantity: string, unitCost: string) =>
    make({
      action: "movement",
      kind: "RECEIPT",
      itemId,
      targetId: source,
      quantity,
      valuation: { unitCost, reference: "검사 입고" },
    });
  await receipt(raw, "10", "100");
  await receipt(patch, "5", "30");
  const { id: bomId } = await make({
    action: "bom",
    code: "BOM-FG",
    productId: finished,
    materials: [{ itemId: raw, quantity: "1" }],
  });
  const { id: orderId } = await make({
    action: "workOrder",
    code: "WO-1",
    bomId,
    sourceId: source,
    targetId: target,
    quantity: "10",
  });
  const production = await make({
    action: "production",
    orderId,
    quantity: "10",
    rowVersion: 1,
    lotAllocations: [
      {
        itemId: finished,
        warehouseId: target,
        direction: "IN",
        quantity: "10",
        newLot: { code: "L1", manufacturedOn: "2026-01-01" },
      },
    ],
  });
  const { id: standardId } = await make({
    action: "qualityStandard",
    code: "QC-FG",
    itemId: finished,
    checks: [{ code: "V", name: "외관", kind: "VISUAL" }],
  });
  const { id: inspectionId } = await make({
    action: "inspection",
    entryId: production.id,
    standardId,
    readings: failing,
  });
  const lots = await readLotWorkspace(ctx, valued, null);
  const l1 = lots.lots.find((row) => row.code === "L1")!.id;

  await expect(readNonconformances(salesCtx, valued)).rejects.toMatchObject({
    status: 403,
  });
  await expect(readNonconformances(strangerCtx, valued)).rejects.toMatchObject({
    status: 403,
  });
  let workspace = await readNonconformances(ctx, valued);
  expect(workspace.valuationActive).toBe(true);
  expect(workspace.failedInspections).toMatchObject([
    {
      id: inspectionId,
      itemId: finished,
      quantity: "10.000000",
      lots: [{ lotId: l1, quantity: "10.000000", remaining: "10" }],
    },
  ]);
  expect(workspace.warehouses.find((row) => row.id === hold)).toMatchObject({
    quarantine: true,
  });

  const create = {
    action: "create",
    code: "NC-1",
    inspectionId,
    lotId: l1,
    warehouseId: target,
    quarantineWarehouseId: hold,
    quantity: "3",
    reason: "표면 긁힘 3개",
  };
  await expect(nc({ ...create, lotId: undefined })).rejects.toMatchObject({
    status: 400,
  });
  await expect(
    nc({ ...create, quarantineWarehouseId: source }),
  ).rejects.toMatchObject({ status: 400 });
  await expect(nc(create, salesCtx)).rejects.toMatchObject({ status: 403 });
  const createRequest = payload(create);
  const created = await executeNonconformance(ctx, createRequest);
  await expect(executeNonconformance(ctx, createRequest)).resolves.toEqual(
    created,
  );
  await expect(
    nc({ ...create, code: "NC-2", quantity: "8" }),
  ).rejects.toMatchObject({ status: 409 });

  // The quarantine warehouse leaves available stock, picking and netting.
  await expect(
    make({
      action: "movement",
      kind: "ISSUE",
      itemId: finished,
      sourceId: hold,
      quantity: "1",
      lotAllocations: [
        {
          itemId: finished,
          warehouseId: hold,
          direction: "OUT",
          quantity: "1",
          lotId: l1,
        },
      ],
    }),
  ).rejects.toMatchObject({ status: 400 });
  await expect(
    make({
      action: "workOrder",
      code: "WO-HOLD",
      bomId,
      sourceId: hold,
      targetId: target,
      quantity: "1",
    }),
  ).rejects.toMatchObject({ status: 400 });
  let snapshot = await manufacturingSnapshot(ctx, valued, 1);
  expect(snapshot.balances).toEqual(
    expect.arrayContaining([
      { itemId: finished, warehouseId: target, quantity: "7.000000" },
      { itemId: finished, warehouseId: hold, quantity: "3.000000" },
    ]),
  );
  const value = async (itemId: string, warehouseId: string) =>
    (
      await db
        .select({
          warehouseId: inventoryValuationBalances.warehouseId,
          quantity: inventoryValuationBalances.quantity,
          amount: inventoryValuationBalances.amount,
        })
        .from(inventoryValuationBalances)
        .where(eq(inventoryValuationBalances.itemId, itemId))
    ).find((row) => row.warehouseId === warehouseId);
  expect(await value(finished, target)).toMatchObject({
    quantity: "7.000000",
    amount: "700",
  });
  expect(await value(finished, hold)).toMatchObject({
    quantity: "3.000000",
    amount: "300",
  });
  expect(await journalLines(created.entryId!)).toEqual([]);

  workspace = await readNonconformances(ctx, valued);
  const record = workspace.nonconformances.find((row) => row.code === "NC-1")!;
  expect(record).toMatchObject({
    lotId: l1,
    quantity: "3.000000",
    open: "3",
    status: "OPEN",
    rowVersion: 1,
  });
  expect(workspace.failedInspections[0].lots[0].remaining).toBe("7");

  // Two dispositions racing on the same version cannot over-consume.
  const scrap = {
    action: "scrap",
    nonconformanceId: record.id,
    rowVersion: 1,
    quantity: "1",
    reason: "복구 불가",
    lossAccountId,
  };
  await expect(
    nc({ ...scrap, lossAccountId: undefined }),
  ).rejects.toMatchObject({ status: 400 });
  await expect(
    nc({ ...scrap, lossAccountId: account.inventoryAccountId }),
  ).rejects.toMatchObject({ status: 422 });
  const races = await Promise.allSettled([nc(scrap), nc(scrap, peerCtx)]);
  expect(races.filter((row) => row.status === "fulfilled")).toHaveLength(1);
  expect(races.find((row) => row.status === "rejected")?.reason).toMatchObject({
    status: 409,
  });
  const scrapped = races.find((row) => row.status === "fulfilled")!.value;
  expect(await journalLines(scrapped.entryId!)).toEqual([
    { accountId: lossAccountId, debit: "100", credit: "0" },
    { accountId: account.inventoryAccountId, debit: "0", credit: "100" },
  ]);

  const rework = {
    action: "rework",
    nonconformanceId: record.id,
    rowVersion: 2,
    code: "RW-1",
    quantity: "2",
    reason: "표면 재연마",
    components: [{ itemId: patch, warehouseId: source, quantity: "2" }],
  };
  await expect(nc({ ...rework, rowVersion: 1 })).rejects.toMatchObject({
    status: 409,
  });
  await expect(nc({ ...rework, quantity: "3" })).rejects.toMatchObject({
    status: 409,
  });
  await expect(
    nc({
      ...rework,
      components: [{ itemId: finished, warehouseId: source, quantity: "1" }],
    }),
  ).rejects.toMatchObject({ status: 400 });
  const reworked = await nc(rework);
  expect(await value(finished, hold)).toMatchObject({
    quantity: "2.000000",
    amount: "260",
  });
  expect(await value(patch, source)).toMatchObject({
    quantity: "3.000000",
    amount: "90",
  });
  workspace = await readNonconformances(ctx, valued);
  const reworkRow = workspace.nonconformances
    .find((row) => row.id === record.id)!
    .dispositions.find((row) => row.kind === "REWORK")!;
  expect(reworkRow).toMatchObject({
    status: "REWORKED",
    quantity: "2.000000",
    rowVersion: 1,
  });
  expect(
    workspace.nonconformances.find((row) => row.id === record.id),
  ).toMatchObject({ open: "0", status: "IN_REWORK" });
  await expect(
    nc({ ...scrap, rowVersion: 3, action: "release" }),
  ).rejects.toMatchObject({ status: 409 });

  const reinspect = {
    action: "reinspect",
    dispositionId: reworkRow.id,
    rowVersion: 1,
    standardId,
    readings: passing,
  };
  const passed = await nc(reinspect);
  await expect(nc(reinspect)).rejects.toMatchObject({ status: 409 });
  expect(passed.entryId).toBeTruthy();
  expect(await value(finished, target)).toMatchObject({
    quantity: "9.000000",
    amount: "960",
  });
  expect(await value(finished, hold)).toMatchObject({
    quantity: "0.000000",
    amount: "0",
  });
  snapshot = await manufacturingSnapshot(ctx, valued, 1);
  expect(snapshot.balances).toEqual(
    expect.arrayContaining([
      { itemId: finished, warehouseId: target, quantity: "9.000000" },
      { itemId: finished, warehouseId: hold, quantity: "0.000000" },
    ]),
  );
  workspace = await readNonconformances(ctx, valued);
  expect(
    workspace.nonconformances.find((row) => row.id === record.id),
  ).toMatchObject({ status: "CLOSED", open: "0", rowVersion: 3 });
  const output = (await readLotWorkspace(ctx, valued, null)).lots.find(
    (row) => row.code === "L1-RW-1",
  )!;
  expect(output).toBeTruthy();

  const forward = (await readLotWorkspace(ctx, valued, l1)).trace!;
  expect(forward.downstreamLotIds).toContain(output.id);
  expect(forward.links).toEqual(
    expect.arrayContaining([
      { entryId: reworked.entryId, sourceLotId: l1, targetLotId: output.id },
    ]),
  );
  expect(forward.movements.map((row) => row.kind)).toEqual(
    expect.arrayContaining([
      "QUARANTINE",
      "SCRAP",
      "REWORK",
      "QUARANTINE_RELEASE",
    ]),
  );
  // 부적합 수불은 UUID 대신 부적합 코드나 재작업 코드를 원천 문서로 표시한다.
  const sources = new Map(
    forward.movements
      .filter((row) => row.lotId === l1 || row.lotId === output.id)
      .map((row) => [row.kind, row.sourceReference]),
  );
  expect(Object.fromEntries(sources)).toMatchObject({
    QUARANTINE: "NC-1",
    SCRAP: "NC-1",
    REWORK: "RW-1",
    QUARANTINE_RELEASE: "RW-1",
  });
  expect(forward.quality.map((row) => row.event).sort()).toEqual(
    ["QUARANTINE", "REINSPECTION_PASS", "RELEASE", "REWORK", "SCRAP"].sort(),
  );
  const backward = (await readLotWorkspace(ctx, valued, output.id)).trace!;
  expect(backward.upstreamLotIds).toContain(l1);
  expect(backward.quality.map((row) => row.event)).toEqual(
    expect.arrayContaining(["QUARANTINE", "REWORK", "REINSPECTION_PASS"]),
  );

  const audits = await db
    .select({ action: auditEvents.action })
    .from(auditEvents)
    .where(inArray(auditEvents.actorId, [maker, peer]));
  expect(audits.map((row) => row.action)).toEqual(
    expect.arrayContaining([
      "manufacturing.nonconformance.create",
      "manufacturing.nonconformance.scrap",
      "manufacturing.nonconformance.rework",
      "manufacturing.nonconformance.reinspect",
    ]),
  );

  // Closed finance months reject quarantine postings in valued organizations.
  const today = inventoryDate.format(new Date());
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
    closedBy: peer,
    closedAt: new Date(),
  });
  await expect(
    nc({ ...create, code: "NC-CLOSED", quantity: "1" }),
  ).rejects.toMatchObject({ code: "PERIOD_CLOSED" });
  await db.delete(financePeriods).where(eq(financePeriods.id, periodId));
});

it("수량 관리 조직에서 재검사 부적합은 새 부적합으로 이어지고 특채/폐기와 소요량 계산에서 격리분을 제외한다", async () => {
  const setup = await producedLot(counted, stranger, false);
  const { ctx, make, raw, finished, source, target, hold } = setup;
  const outsider = await resolveActorContext(maker);
  const nc = (input: object) =>
    executeNonconformance(ctx, {
      ...input,
      orgId: counted,
      requestId: randomUUID(),
    });
  await make({
    action: "movement",
    kind: "RECEIPT",
    itemId: raw,
    targetId: source,
    quantity: "4",
  });
  const { id: bomId } = await make({
    action: "bom",
    code: "BOM",
    productId: finished,
    materials: [{ itemId: raw, quantity: "1" }],
  });
  const { id: orderId } = await make({
    action: "workOrder",
    code: "WO",
    bomId,
    sourceId: source,
    targetId: target,
    quantity: "4",
  });
  const production = await make({
    action: "production",
    orderId,
    quantity: "4",
    rowVersion: 1,
  });
  const { id: standardId } = await make({
    action: "qualityStandard",
    code: "QC",
    itemId: finished,
    checks: [{ code: "V", name: "외관", kind: "VISUAL" }],
  });
  const { id: inspectionId } = await make({
    action: "inspection",
    entryId: production.id,
    standardId,
    readings: failing,
  });
  await expect(
    executeNonconformance(outsider, {
      action: "create",
      orgId: counted,
      requestId: randomUUID(),
      code: "X",
      inspectionId,
      warehouseId: target,
      quarantineWarehouseId: hold,
      quantity: "1",
      reason: "다른 조직",
    }),
  ).rejects.toMatchObject({ status: 403 });
  const parent = await nc({
    action: "create",
    code: "NC-9",
    inspectionId,
    warehouseId: target,
    quarantineWarehouseId: hold,
    quantity: "2",
    reason: "치수 불량",
  });
  await expect(
    nc({
      action: "scrap",
      nonconformanceId: parent.id,
      rowVersion: 1,
      quantity: "1",
      reason: "평가 없는 조직",
      lossAccountId,
    }),
  ).rejects.toMatchObject({ status: 400 });

  await executePlanning(ctx, {
    action: "create",
    orgId: counted,
    requestId: randomUUID(),
    code: "PLAN",
    sourceId: source,
    targetId: target,
    demand: { kind: "MANUAL", lines: [{ bomId, quantity: "5" }] },
  });
  await expect(
    executePlanning(ctx, {
      action: "create",
      orgId: counted,
      requestId: randomUUID(),
      code: "PLAN-HOLD",
      sourceId: source,
      targetId: hold,
      demand: { kind: "MANUAL", lines: [{ bomId, quantity: "5" }] },
    }),
  ).rejects.toMatchObject({ status: 400 });
  const plans = await readPlanning(ctx, counted);
  expect(plans.plans[0].calculation.products[0]).toMatchObject({
    onHand: "2",
    toProduce: "3",
  });

  await nc({
    action: "rework",
    nonconformanceId: parent.id,
    rowVersion: 1,
    code: "RW-9",
    quantity: "2",
    reason: "재가공",
    components: [],
  });
  let workspace = await readNonconformances(ctx, counted);
  const rework = workspace.nonconformances[0].dispositions[0];
  const failed = await nc({
    action: "reinspect",
    dispositionId: rework.id,
    rowVersion: rework.rowVersion,
    standardId,
    readings: failing,
  });
  workspace = await readNonconformances(ctx, counted);
  const child = workspace.nonconformances.find(
    (row) => row.code === "NC-9-RW-9",
  )!;
  expect(child).toMatchObject({
    id: failed.nonconformanceId,
    quantity: "2.000000",
    open: "2",
    status: "OPEN",
    parentDispositionId: rework.id,
  });
  expect(
    workspace.nonconformances.find((row) => row.id === parent.id),
  ).toMatchObject({ status: "CLOSED" });
  expect(
    workspace.nonconformances
      .find((row) => row.id === parent.id)!
      .dispositions.find((row) => row.id === rework.id),
  ).toMatchObject({ status: "FAILED" });

  await expect(
    Promise.resolve().then(() =>
      nc({
        action: "release",
        nonconformanceId: child.id,
        rowVersion: 1,
        quantity: "1",
        reason: "",
      }),
    ),
  ).rejects.toThrow();
  await nc({
    action: "release",
    nonconformanceId: child.id,
    rowVersion: 1,
    quantity: "1",
    reason: "고객 승인 특채",
  });
  await nc({
    action: "scrap",
    nonconformanceId: child.id,
    rowVersion: 2,
    quantity: "1",
    reason: "복구 불가",
  });
  const snapshot = await manufacturingSnapshot(ctx, counted, 1);
  expect(snapshot.balances).toEqual(
    expect.arrayContaining([
      { itemId: finished, warehouseId: target, quantity: "3.000000" },
      { itemId: finished, warehouseId: hold, quantity: "0.000000" },
    ]),
  );
  workspace = await readNonconformances(ctx, counted);
  expect(
    workspace.nonconformances.find((row) => row.id === child.id),
  ).toMatchObject({ status: "CLOSED", open: "0" });
});
