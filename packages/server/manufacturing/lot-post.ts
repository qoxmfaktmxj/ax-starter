import Decimal from "decimal.js";
import { and, eq, inArray, lt, sql } from "drizzle-orm";
import type { LotAllocation, LotMetadata } from "../../contracts/inventory-lot";
import type { StockMovementKind } from "../../contracts/manufacturing";
import type { ApprovalTx } from "../approvals/service";
import { ApiError } from "../auth/context";
import { stockEntries, stockMovements } from "./tables";
import {
  inventoryLotLinks as links,
  inventoryLotMovements as movements,
  inventoryLotOpenings as openings,
  inventoryLotTracking as tracking,
  inventoryLots as lots,
} from "./lot-tables";

export const LotQuantity = Decimal.clone({ precision: 48 });
export const lotDate = new Intl.DateTimeFormat("sv-SE", {
  timeZone: "Asia/Seoul",
});
export const lotInvalid = (message: string) =>
  new ApiError(400, "INVALID_LOT_ALLOCATION", message);
export const lotConflict = (message: string) =>
  new ApiError(409, "LOT_ALLOCATION_CONFLICT", message);
export type StockLeg = {
  id: string;
  itemId: string;
  warehouseId: string;
  quantity: string;
};
type Allocation = { lotId: string; quantity: string };
const legKey = (item: string, warehouse: string, direction: "IN" | "OUT") =>
  item + warehouse + direction;

export async function createLot(
  tx: ApprovalTx,
  orgId: string,
  itemId: string,
  lot: LotMetadata,
  today: string,
) {
  if (lot.manufacturedOn > today)
    throw lotInvalid("제조일을 미래로 입력할 수 없습니다.");
  const [row] = await tx
    .insert(lots)
    .values({ ...lot, orgId, itemId })
    .onConflictDoNothing()
    .returning({ id: lots.id });
  if (!row) throw lotConflict("같은 품목에 이미 등록된 로트번호입니다.");
  return row.id;
}

export function lotQuantities(
  tx: ApprovalTx,
  orgId: string,
  lotIds?: string[],
  warehouseIds?: string[],
) {
  const selection = and(
    eq(lots.orgId, orgId),
    lotIds && inArray(lots.id, lotIds),
  );
  const opened = tx
    .select({
      lotId: openings.lotId,
      warehouseId: openings.warehouseId,
      quantity: openings.quantity,
    })
    .from(openings)
    .innerJoin(lots, eq(openings.lotId, lots.id))
    .where(
      and(
        selection,
        warehouseIds && inArray(openings.warehouseId, warehouseIds),
      ),
    );
  const posted = tx
    .select({
      lotId: movements.lotId,
      warehouseId: stockMovements.warehouseId,
      quantity: movements.quantity,
    })
    .from(movements)
    .innerJoin(lots, eq(movements.lotId, lots.id))
    .innerJoin(stockMovements, eq(stockMovements.id, movements.movementId))
    .where(
      and(
        selection,
        warehouseIds && inArray(stockMovements.warehouseId, warehouseIds),
      ),
    );
  const source = opened.unionAll(posted).as("inventory_lot_quantity");
  return tx
    .select({
      lotId: source.lotId,
      warehouseId: source.warehouseId,
      quantity: sql<string>`sum(${source.quantity})`,
    })
    .from(source)
    .groupBy(source.lotId, source.warehouseId)
    .having(sql`sum(${source.quantity}) <> 0`);
}

export async function lotClosure(
  tx: ApprovalTx,
  orgId: string,
  rootId: string,
  direction: "upstream" | "downstream",
) {
  const from = direction === "upstream" ? links.targetLotId : links.sourceLotId;
  const to = direction === "upstream" ? links.sourceLotId : links.targetLotId;
  const result = await tx.execute<{ id: string }>(sql`
    with recursive genealogy(id) as (
      select ${rootId}::uuid
      union
      select ${to} from ${links}
      join genealogy on ${from} = genealogy.id
      join ${stockEntries} on ${stockEntries.id} = ${links.entryId}
      where ${stockEntries.orgId} = ${orgId}
    )
    select id from genealogy where id <> ${rootId}::uuid order by id
  `);
  return result.rows.map((row) => row.id);
}

export async function closedProductionLots(
  tx: ApprovalTx,
  orgId: string,
  lotIds: string[],
) {
  if (!lotIds.length) return new Set<string>();
  const rows = await tx
    .selectDistinct({ lotId: movements.lotId })
    .from(movements)
    .innerJoin(stockMovements, eq(stockMovements.id, movements.movementId))
    .innerJoin(stockEntries, eq(stockEntries.id, stockMovements.entryId))
    .where(
      and(
        eq(stockEntries.orgId, orgId),
        inArray(movements.lotId, lotIds),
        lt(movements.quantity, "0"),
        inArray(stockEntries.kind, [
          "SALES_ISSUE",
          "ISSUE",
          "PRODUCTION",
          "SUBCONTRACT_RECEIPT",
        ]),
      ),
    );
  return new Set(rows.map((row) => row.lotId));
}

export async function writeLotMovements(
  tx: ApprovalTx,
  orgId: string,
  entry: { id: string; kind: StockMovementKind; createdAt: Date },
  legs: StockLeg[],
  submitted: LotAllocation[] = [],
) {
  const tracked = await tx
    .select({ itemId: tracking.itemId })
    .from(tracking)
    .where(
      and(
        eq(tracking.orgId, orgId),
        inArray(tracking.itemId, [...new Set(legs.map((leg) => leg.itemId))]),
      ),
    );
  const itemIds = new Set(tracked.map((row) => row.itemId));
  const activeLegs = legs.filter((leg) => itemIds.has(leg.itemId));
  if (!activeLegs.length && !submitted.length) return;
  const transfer = [
    "TRANSFER",
    "SUBCONTRACT_SEND",
    "QUARANTINE",
    "QUARANTINE_RELEASE",
  ].includes(entry.kind);
  const expected = new Map(
    activeLegs.map((leg) => [
      legKey(
        leg.itemId,
        leg.warehouseId,
        new LotQuantity(leg.quantity).isNegative() ? "OUT" : "IN",
      ),
      leg,
    ]),
  );
  const today = lotDate.format(entry.createdAt);
  const allocations = new Map<string, Allocation[]>();
  for (const allocation of submitted) {
    const key = legKey(
      allocation.itemId,
      allocation.warehouseId,
      allocation.direction,
    );
    const leg = expected.get(key);
    if (!leg || (transfer && allocation.direction === "IN"))
      throw lotInvalid(
        "전표의 추적 품목, 창고, 입출고 구분과 일치하는 로트만 입력하세요.",
      );
    let lotId: string;
    if (allocation.newLot) {
      lotId = await createLot(
        tx,
        orgId,
        allocation.itemId,
        allocation.newLot,
        today,
      );
    } else {
      const [lot] = await tx
        .select()
        .from(lots)
        .where(
          and(
            eq(lots.id, allocation.lotId!),
            eq(lots.orgId, orgId),
            eq(lots.itemId, allocation.itemId),
          ),
        );
      if (!lot)
        throw lotInvalid("같은 조직과 품목에 등록된 로트를 선택하세요.");
      if (
        allocation.direction === "OUT" &&
        lot.expiresOn &&
        lot.expiresOn < today &&
        [
          "SALES_ISSUE",
          "PRODUCTION",
          "SUBCONTRACT_SEND",
          "SUBCONTRACT_RECEIPT",
        ].includes(entry.kind)
      )
        throw lotInvalid(
          "유효기한이 지난 로트를 납품하거나 생산에 사용할 수 없습니다.",
        );
      lotId = lot.id;
    }
    const rows = allocations.get(leg.id) ?? [];
    if (rows.some((row) => row.lotId === lotId))
      throw lotInvalid("같은 수불 행에 로트를 중복 배부할 수 없습니다.");
    rows.push({ lotId, quantity: allocation.quantity });
    allocations.set(leg.id, rows);
  }

  if (transfer) {
    for (const leg of activeLegs.filter((leg) =>
      new LotQuantity(leg.quantity).isPositive(),
    )) {
      const from = activeLegs.find(
        (source) =>
          source.itemId === leg.itemId &&
          new LotQuantity(source.quantity).isNegative(),
      );
      if (!from) throw lotInvalid("이동 입고와 대응하는 출고 로트가 없습니다.");
      allocations.set(leg.id, allocations.get(from.id) ?? []);
    }
  }

  const production = ["PRODUCTION", "SUBCONTRACT_RECEIPT", "REWORK"].includes(
    entry.kind,
  );
  const changes: (typeof movements.$inferInsert)[] = [];
  const inputLots = new Set<string>();
  const outputLots = new Set<string>();
  for (const leg of activeLegs) {
    const quantity = new LotQuantity(leg.quantity);
    const rows = allocations.get(leg.id) ?? [];
    if (
      !quantity
        .abs()
        .eq(
          rows.reduce((sum, row) => sum.plus(row.quantity), new LotQuantity(0)),
        )
    )
      throw lotInvalid("로트별 배부 수량의 합계를 수불 수량과 일치시키세요.");
    if (quantity.isNegative()) {
      const available = await lotQuantities(
        tx,
        orgId,
        rows.map((row) => row.lotId),
        [leg.warehouseId],
      );
      for (const row of rows) {
        const balance = available.find((stock) => stock.lotId === row.lotId);
        if (!balance || new LotQuantity(balance.quantity).lt(row.quantity))
          throw lotConflict("선택한 창고의 로트 재고 수량이 부족합니다.");
        inputLots.add(row.lotId);
      }
    } else {
      if (production && rows.length !== 1)
        throw lotInvalid(
          "생산 및 외주 입고 실적의 완제품은 한 로트로 배부하세요.",
        );
      for (const row of rows) outputLots.add(row.lotId);
    }
    for (const row of rows)
      changes.push({
        lotId: row.lotId,
        movementId: leg.id,
        quantity: quantity.isNegative()
          ? new LotQuantity(row.quantity).neg().toFixed()
          : row.quantity,
      });
  }
  if (
    production &&
    (await closedProductionLots(tx, orgId, [...outputLots])).size > 0
  )
    throw lotConflict(
      "출고 또는 소모한 로트에는 생산 실적을 합산할 수 없습니다.",
    );
  await tx.insert(movements).values(changes);
  if (production && inputLots.size && outputLots.size) {
    const genealogy: (typeof links.$inferInsert)[] = [];
    for (const targetLotId of outputLots) {
      const downstream = await lotClosure(tx, orgId, targetLotId, "downstream");
      for (const sourceLotId of inputLots) {
        if (sourceLotId === targetLotId || downstream.includes(sourceLotId))
          throw lotInvalid("생산 로트에 순환 추적 관계를 등록할 수 없습니다.");
        genealogy.push({ entryId: entry.id, sourceLotId, targetLotId });
      }
    }
    await tx.insert(links).values(genealogy);
  }
}
