import Decimal from "decimal.js";
import { businessDate } from "../../core/time-zone";
import { and, desc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import {
  inventoryLotCommand,
  type InventoryLotWorkspace,
  type LotOptions,
  type LotTrace,
} from "../../contracts/inventory-lot";
import type { ExecutionContext } from "../../core/authz";
import { documentNumber } from "../../core/document-number";
import {
  approvalActor,
  approvalWrite,
  command,
  requireGrant,
  type ApprovalTx,
} from "../approvals/service";
import { ApiError } from "../auth/context";
import { db } from "../db";
import {
  organizations,
  purchaseOrders,
  purchaseReceipts,
  purchaseReturns,
} from "../db/schema";
import { salesDocuments } from "../sales/tables";
import { salesReturns } from "../sales/return-tables";
import { pendingSalesLines } from "./sales-demand";
import {
  subcontractOperations,
  subcontractOrders,
} from "../subcontract/tables";
import {
  closedProductionLots,
  createLot,
  lotClosure,
  lotConflict,
  lotInvalid,
  lotQuantities,
  LotQuantity,
} from "./lot-post";
import {
  inventoryLotLinks as links,
  inventoryLotMovements as movements,
  inventoryLotOpenings as openings,
  inventoryLotTracking as tracking,
  inventoryLots as lots,
} from "./lot-tables";
import { lockInventory, manufacturingScope } from "./service";
import {
  manufacturingDispositions as dispositions,
  manufacturingNonconformances as nonconformances,
} from "./nonconformance-tables";
import {
  manufacturingInspections as inspections,
  manufacturingItems as items,
  manufacturingOrders,
  manufacturingWarehouses as warehouses,
  stockEntries,
  stockMovements,
} from "./tables";

const missing = () =>
  new ApiError(
    404,
    "NOT_FOUND",
    "이 조직의 로트 또는 원천 문서를 찾을 수 없습니다.",
  );
const denied = () =>
  new ApiError(403, "FORBIDDEN", "이 조직의 로트를 조회할 수 없습니다.");
type Scope = { itemIds: string[]; warehouseId: string; inboundItemId?: string };
export type OptionsSource =
  | { purpose: "manufacturing" }
  | {
      purpose: "sales";
      sourceId: string;
      warehouseId: string;
      itemIds?: string[];
    }
  | { purpose: "subcontractSend" | "subcontractReceive"; orderId: string };

function ownsOrganization(
  ctx: ExecutionContext,
  actor: Awaited<ReturnType<typeof approvalActor>>,
  orgId: string,
) {
  return (
    (ctx.dataScope === "ALL" && actor.dataScope === "ALL") ||
    (ctx.dataScope === "ORG" &&
      actor.dataScope === "ORG" &&
      actor.orgId === orgId)
  );
}

async function options(
  tx: ApprovalTx,
  orgId: string,
  scope?: Scope,
): Promise<LotOptions> {
  const tracked = await tx
    .select({ itemId: tracking.itemId })
    .from(tracking)
    .where(
      and(
        eq(tracking.orgId, orgId),
        scope && inArray(tracking.itemId, scope.itemIds),
      ),
    );
  const trackedItemIds = tracked.map((row) => row.itemId);
  if (!trackedItemIds.length) return { trackedItemIds, lots: [], balances: [] };
  const fields = await tx
    .select({
      id: lots.id,
      itemId: lots.itemId,
      code: lots.code,
      manufacturedOn: lots.manufacturedOn,
      expiresOn: lots.expiresOn,
    })
    .from(lots)
    .where(and(eq(lots.orgId, orgId), inArray(lots.itemId, trackedItemIds)))
    .orderBy(lots.code, lots.id);
  const closed = await closedProductionLots(
    tx,
    orgId,
    fields.map((row) => row.id),
  );
  const allLots = fields.map((row) => ({
    ...row,
    productionIntakeClosed: closed.has(row.id),
  }));
  const balances = (
    await lotQuantities(
      tx,
      orgId,
      allLots.map((row) => row.id),
      scope ? [scope.warehouseId] : undefined,
    )
  ).filter((row) => new LotQuantity(row.quantity).isPositive());
  if (!scope) return { trackedItemIds, lots: allLots, balances };
  const holding = new Set(balances.map((row) => row.lotId));
  const today = businessDate();
  const included = allLots.filter(
    (row) =>
      row.itemId === scope.inboundItemId ||
      (holding.has(row.id) && (!row.expiresOn || row.expiresOn >= today)),
  );
  const allowedLots = new Set(included.map((row) => row.id));
  return {
    trackedItemIds,
    lots: included,
    balances: balances.filter((row) => allowedLots.has(row.lotId)),
  };
}

export function readLotOptions(
  ctx: ExecutionContext,
  orgId: string,
  source: OptionsSource,
): Promise<LotOptions> {
  return db.transaction(
    async (tx) => {
      const actor = await approvalActor(tx, ctx);
      if (!ownsOrganization(ctx, actor, orgId)) throw denied();
      switch (source.purpose) {
        case "manufacturing":
          manufacturingScope(ctx, actor);
          return options(tx, orgId);
        case "sales": {
          requireGrant(ctx, actor, "sales.manage");
          const [order] = await tx
            .select({ id: salesDocuments.id, lines: salesDocuments.lines })
            .from(salesDocuments)
            .where(
              and(
                eq(salesDocuments.orgId, orgId),
                eq(salesDocuments.id, source.sourceId),
                eq(salesDocuments.kind, "order"),
              ),
            );
          const [warehouse] = await tx
            .select({ id: warehouses.id })
            .from(warehouses)
            .where(
              and(
                eq(warehouses.id, source.warehouseId),
                eq(warehouses.orgId, orgId),
                isNull(warehouses.custodySupplierId),
                eq(warehouses.quarantine, false),
              ),
            );
          if (!order || !warehouse) throw missing();
          const remaining =
            (await pendingSalesLines(tx, orgId, [order])).get(order.id) ?? [];
          const selectedItemIds =
            source.itemIds ?? remaining.map(({ itemId }) => itemId);
          if (
            selectedItemIds.some(
              (id) => !remaining.some(({ itemId }) => itemId === id),
            )
          )
            throw missing();
          return options(tx, orgId, {
            itemIds: selectedItemIds,
            warehouseId: warehouse.id,
          });
        }
        case "subcontractSend":
        case "subcontractReceive": {
          requireGrant(ctx, actor, "subcontract.manage");
          const [order] = await tx
            .select({
              sourceId: subcontractOrders.sourceId,
              custodyId: subcontractOrders.custodyId,
              product: subcontractOrders.product,
              materials: subcontractOrders.materials,
            })
            .from(subcontractOrders)
            .where(
              and(
                eq(subcontractOrders.orgId, orgId),
                eq(subcontractOrders.id, source.orderId),
              ),
            );
          if (!order) throw missing();
          const receiving = source.purpose === "subcontractReceive";
          const itemIds = order.materials.map((row) => row.itemId);
          if (receiving) itemIds.push(order.product.itemId);
          return options(tx, orgId, {
            itemIds,
            warehouseId: receiving ? order.custodyId : order.sourceId,
            inboundItemId: receiving ? order.product.itemId : undefined,
          });
        }
      }
    },
    { isolationLevel: "repeatable read" },
  );
}

async function readTrace(
  tx: ApprovalTx,
  orgId: string,
  rootLotId: string,
): Promise<LotTrace> {
  const [lot] = await tx
    .select({ id: lots.id })
    .from(lots)
    .where(and(eq(lots.orgId, orgId), eq(lots.id, rootLotId)));
  if (!lot) throw missing();
  const upstreamLotIds = await lotClosure(tx, orgId, rootLotId, "upstream");
  const downstreamLotIds = await lotClosure(tx, orgId, rootLotId, "downstream");
  const related = [
    ...new Set([rootLotId, ...upstreamLotIds, ...downstreamLotIds]),
  ];
  const baseline = await tx
    .select({
      lotId: openings.lotId,
      warehouseId: openings.warehouseId,
      quantity: openings.quantity,
      openedAt: tracking.openedAt,
      reference: tracking.reference,
    })
    .from(openings)
    .innerJoin(lots, eq(openings.lotId, lots.id))
    .innerJoin(
      tracking,
      and(eq(tracking.orgId, lots.orgId), eq(tracking.itemId, lots.itemId)),
    )
    .where(and(eq(lots.orgId, orgId), inArray(openings.lotId, related)))
    .orderBy(openings.lotId, openings.warehouseId);
  const edges = await tx
    .select({
      entryId: links.entryId,
      sourceLotId: links.sourceLotId,
      targetLotId: links.targetLotId,
    })
    .from(links)
    .innerJoin(stockEntries, eq(links.entryId, stockEntries.id))
    .where(
      and(
        eq(stockEntries.orgId, orgId),
        inArray(links.sourceLotId, related),
        inArray(links.targetLotId, related),
      ),
    );
  // 부적합 격리와 처리 수불의 원천 문서는 부적합 코드나 재작업 코드다.
  const quarantine = alias(nonconformances, "quarantine_source");
  const disposedFrom = alias(nonconformances, "disposition_source");
  const events = await tx
    .select({
      lotId: movements.lotId,
      entryId: stockEntries.id,
      kind: stockEntries.kind,
      itemId: stockMovements.itemId,
      warehouseId: stockMovements.warehouseId,
      quantity: movements.quantity,
      createdAt: stockEntries.createdAt,
      purchaseReceiptId: stockEntries.purchaseReceiptId,
      salesDeliveryId: sql<
        string | null
      >`coalesce(${stockEntries.salesDeliveryId}, ${salesReturns.deliveryId})`,
      orderId: stockEntries.orderId,
      subcontractOrderId: subcontractOperations.orderId,
      workOrderCode: manufacturingOrders.code,
      deliveryNumber: salesDocuments.number,
      returnSequence: salesReturns.number,
      subcontractNumber: subcontractOrders.number,
      purchaseNumber: purchaseOrders.number,
      purchaseReturnNumber: purchaseReturns.number,
      quarantineCode: quarantine.code,
      dispositionCode: sql<
        string | null
      >`coalesce(${dispositions.code}, ${disposedFrom.code})`,
    })
    .from(movements)
    .innerJoin(stockMovements, eq(movements.movementId, stockMovements.id))
    .innerJoin(stockEntries, eq(stockMovements.entryId, stockEntries.id))
    .leftJoin(salesReturns, eq(salesReturns.stockEntryId, stockEntries.id))
    .leftJoin(
      subcontractOperations,
      eq(subcontractOperations.entryId, stockEntries.id),
    )
    .leftJoin(
      subcontractOrders,
      eq(subcontractOrders.id, subcontractOperations.orderId),
    )
    .leftJoin(
      manufacturingOrders,
      eq(manufacturingOrders.id, stockEntries.orderId),
    )
    .leftJoin(
      salesDocuments,
      eq(salesDocuments.id, stockEntries.salesDeliveryId),
    )
    .leftJoin(
      purchaseReceipts,
      eq(purchaseReceipts.id, stockEntries.purchaseReceiptId),
    )
    .leftJoin(purchaseOrders, eq(purchaseOrders.id, purchaseReceipts.orderId))
    .leftJoin(
      purchaseReturns,
      eq(purchaseReturns.stockEntryId, stockEntries.id),
    )
    .leftJoin(quarantine, eq(quarantine.entryId, stockEntries.id))
    .leftJoin(
      dispositions,
      or(
        eq(dispositions.entryId, stockEntries.id),
        eq(dispositions.releaseEntryId, stockEntries.id),
      ),
    )
    .leftJoin(disposedFrom, eq(disposedFrom.id, dispositions.nonconformanceId))
    .where(
      and(eq(stockEntries.orgId, orgId), inArray(movements.lotId, related)),
    )
    .orderBy(
      desc(stockEntries.createdAt),
      desc(stockEntries.id),
      movements.lotId,
      movements.movementId,
    );
  const quarantined = await tx
    .select({
      id: nonconformances.id,
      code: nonconformances.code,
      lotId: sql<string>`${nonconformances.lotId}`,
      quantity: nonconformances.quantity,
      createdAt: nonconformances.createdAt,
    })
    .from(nonconformances)
    .where(
      and(
        eq(nonconformances.orgId, orgId),
        inArray(nonconformances.lotId, related),
      ),
    );
  const disposed = await tx
    .select({
      disposition: dispositions,
      code: nonconformances.code,
      lotId: nonconformances.lotId,
      passed: inspections.passed,
      inspectedAt: inspections.createdAt,
    })
    .from(dispositions)
    .innerJoin(
      nonconformances,
      eq(dispositions.nonconformanceId, nonconformances.id),
    )
    .leftJoin(inspections, eq(inspections.id, dispositions.inspectionId))
    .where(
      and(
        eq(dispositions.orgId, orgId),
        or(
          inArray(nonconformances.lotId, related),
          inArray(dispositions.outputLotId, related),
        ),
      ),
    );
  const quality: LotTrace["quality"] = quarantined.map((row) => ({
    lotId: row.lotId,
    nonconformanceId: row.id,
    code: row.code,
    event: "QUARANTINE",
    quantity: row.quantity,
    createdAt: row.createdAt.toISOString(),
  }));
  for (const { disposition, code, lotId, passed, inspectedAt } of disposed) {
    const event = {
      nonconformanceId: disposition.nonconformanceId,
      code: disposition.code ?? code,
      quantity: disposition.quantity,
    };
    if (lotId && related.includes(lotId))
      quality.push({
        ...event,
        lotId,
        event: disposition.kind,
        createdAt: disposition.createdAt.toISOString(),
      });
    const output = disposition.outputLotId;
    if (!output || !related.includes(output) || !inspectedAt) continue;
    const at = inspectedAt.toISOString();
    quality.push({
      ...event,
      lotId: output,
      event: passed ? "REINSPECTION_PASS" : "REINSPECTION_FAIL",
      createdAt: at,
    });
    if (passed)
      quality.push({
        ...event,
        lotId: output,
        event: "RELEASE",
        createdAt: at,
      });
  }
  quality.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  return {
    rootLotId,
    upstreamLotIds,
    downstreamLotIds,
    links: edges,
    openings: baseline.map((row) => ({
      ...row,
      openedAt: row.openedAt.toISOString(),
    })),
    movements: events.map(
      ({
        workOrderCode,
        deliveryNumber,
        returnSequence,
        subcontractNumber,
        purchaseNumber,
        purchaseReturnNumber,
        quarantineCode,
        dispositionCode,
        ...row
      }) => ({
        ...row,
        createdAt: row.createdAt.toISOString(),
        sourceReference:
          workOrderCode ??
          (returnSequence !== null
            ? documentNumber("salesReturn", returnSequence)
            : null) ??
          (deliveryNumber !== null
            ? documentNumber("salesDelivery", deliveryNumber)
            : null) ??
          (subcontractNumber !== null
            ? documentNumber("subcontract", subcontractNumber)
            : null) ??
          (purchaseReturnNumber !== null
            ? documentNumber("purchaseReturn", purchaseReturnNumber)
            : null) ??
          (purchaseNumber !== null
            ? documentNumber("purchaseOrder", purchaseNumber)
            : null) ??
          quarantineCode ??
          dispositionCode,
      }),
    ),
    quality,
  };
}

function stockBalances(tx: ApprovalTx, orgId: string, itemId?: string) {
  return tx
    .select({
      itemId: stockMovements.itemId,
      warehouseId: stockMovements.warehouseId,
      quantity: sql<string>`sum(${stockMovements.quantity})`,
    })
    .from(stockMovements)
    .innerJoin(stockEntries, eq(stockMovements.entryId, stockEntries.id))
    .where(
      and(
        eq(stockEntries.orgId, orgId),
        itemId ? eq(stockMovements.itemId, itemId) : undefined,
      ),
    )
    .groupBy(stockMovements.itemId, stockMovements.warehouseId)
    .having(sql`sum(${stockMovements.quantity}) <> 0`);
}

export function readLotWorkspace(
  ctx: ExecutionContext,
  selection: string | null,
  lotId: string | null,
): Promise<InventoryLotWorkspace> {
  return db.transaction(
    async (tx) => {
      const auth = manufacturingScope(ctx, await approvalActor(tx, ctx));
      const orgs = await tx
        .select({ id: organizations.id, name: organizations.name })
        .from(organizations)
        .where(auth.all ? undefined : eq(organizations.id, auth.id!))
        .orderBy(organizations.code);
      if (selection && !orgs.some((org) => org.id === selection))
        throw denied();
      const orgId =
        selection ??
        orgs.find((org) => org.id === auth.id)?.id ??
        orgs[0]?.id ??
        null;
      if (!orgId)
        return {
          orgId,
          organizations: orgs,
          items: [],
          warehouses: [],
          trackedItemIds: [],
          lots: [],
          balances: [],
          openingBalances: [],
          tracking: [],
          trace: null,
        };
      const lotOptions = await options(tx, orgId);
      const itemRows = await tx
        .select({
          id: items.id,
          code: items.code,
          name: items.name,
          unit: items.unit,
        })
        .from(items)
        .where(eq(items.orgId, orgId))
        .orderBy(items.code);
      const wh = await tx
        .select({
          id: warehouses.id,
          code: warehouses.code,
          name: warehouses.name,
        })
        .from(warehouses)
        .where(eq(warehouses.orgId, orgId))
        .orderBy(warehouses.code);
      const tracked = await tx
        .select({
          itemId: tracking.itemId,
          openedAt: tracking.openedAt,
          reference: tracking.reference,
        })
        .from(tracking)
        .where(eq(tracking.orgId, orgId));
      return {
        orgId,
        organizations: orgs,
        ...lotOptions,
        items: itemRows,
        warehouses: wh,
        openingBalances: (await stockBalances(tx, orgId)).filter(
          (row) => !lotOptions.trackedItemIds.includes(row.itemId),
        ),
        tracking: tracked.map((row) => ({
          ...row,
          openedAt: row.openedAt.toISOString(),
        })),
        trace: lotId ? await readTrace(tx, orgId, lotId) : null,
      };
    },
    { isolationLevel: "repeatable read" },
  );
}

export function openLotTracking(ctx: ExecutionContext, body: unknown) {
  const input = inventoryLotCommand.parse(body);
  const { orgId, itemId } = input;
  const operation = "manufacturing.lot.open";
  return approvalWrite(ctx, operation, async (tx, actor) => {
    manufacturingScope(ctx, actor);
    if (!ownsOrganization(ctx, actor, orgId)) throw denied();
    await lockInventory(tx, orgId);
    return command(
      tx,
      ctx,
      actor,
      operation,
      input.requestId,
      input,
      async () => {
        const [item] = await tx
          .select({ id: items.id })
          .from(items)
          .where(and(eq(items.orgId, orgId), eq(items.id, itemId)));
        if (!item) throw missing();
        const [existing] = await tx
          .select({ itemId: tracking.itemId })
          .from(tracking)
          .where(and(eq(tracking.orgId, orgId), eq(tracking.itemId, itemId)));
        if (existing) throw lotConflict("이미 로트 추적을 개시한 품목입니다.");
        const opening = await stockBalances(tx, orgId, itemId);
        const quantities = new Map<string, Decimal>();
        const distinct = new Set<string>();
        for (const row of input.balances) {
          const key = row.warehouseId + row.lot.code;
          if (distinct.has(key))
            throw lotInvalid(
              "같은 창고에 같은 로트의 개시 수량을 중복 입력할 수 없습니다.",
            );
          distinct.add(key);
          quantities.set(
            row.warehouseId,
            (quantities.get(row.warehouseId) ?? new LotQuantity(0)).plus(
              row.quantity,
            ),
          );
        }
        if (
          opening.length !== quantities.size ||
          opening.some(
            (row) => !quantities.get(row.warehouseId)?.eq(row.quantity),
          )
        )
          throw lotConflict(
            "창고별 로트 개시 수량이 현재 재고 원장과 일치해야 합니다.",
          );
        const created = new Map<
          string,
          { id: string; manufacturedOn: string; expiresOn?: string }
        >();
        await tx.insert(tracking).values({
          orgId,
          itemId,
          openedBy: actor.id,
          reference: input.reference,
        });
        const today = businessDate();
        const openingLots: (typeof openings.$inferInsert)[] = [];
        for (const row of input.balances) {
          let lot = created.get(row.lot.code);
          if (
            lot &&
            (lot.manufacturedOn !== row.lot.manufacturedOn ||
              lot.expiresOn !== row.lot.expiresOn)
          )
            throw lotInvalid(
              "여러 창고에 배부하는 같은 로트의 제조일과 유효기한이 일치해야 합니다.",
            );
          if (!lot) {
            lot = {
              ...row.lot,
              id: await createLot(tx, orgId, itemId, row.lot, today),
            };
            created.set(row.lot.code, lot);
          }
          openingLots.push({
            lotId: lot.id,
            warehouseId: row.warehouseId,
            quantity: row.quantity,
          });
        }
        if (openingLots.length) await tx.insert(openings).values(openingLots);
        return { id: itemId };
      },
      ["reference", "balances"],
    );
  });
}
