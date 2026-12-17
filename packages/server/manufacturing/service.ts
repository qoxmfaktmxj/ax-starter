import Decimal from "decimal.js";
import {
  and,
  asc,
  desc,
  eq,
  gt,
  inArray,
  isNotNull,
  isNull,
  lt,
  sql,
} from "drizzle-orm";
import {
  manufacturingCommand,
  type ManufacturingSnapshot,
  type InspectionFinding,
  type QualityCheck,
  type StockMovementKind,
} from "../../contracts/manufacturing";
import type { ReceiptValuation } from "../../contracts/inventory-valuation";
import type { LotAllocation } from "../../contracts/inventory-lot";
import type { ExecutionContext } from "../../core/authz";
import {
  approvalActor,
  approvalWrite,
  command,
  requireGrant,
  type ApprovalTx,
} from "../approvals/service";
import { db } from "../db";
import {
  approvalRequests,
  organizations,
  purchaseLines,
  purchaseOrders,
  purchaseReceipts,
} from "../db/schema";
import { ApiError } from "../auth/context";
import {
  manufacturingBoms as boms,
  manufacturingItems as items,
  manufacturingOrders as orders,
  manufacturingWarehouses as warehouses,
  manufacturingQualityStandards as standards,
  manufacturingInspections as inspections,
  manufacturingWorkCenters as workCenters,
  manufacturingRoutings as routings,
  manufacturingJobCards as jobCards,
  stockEntries,
  stockMovements,
} from "./tables";
import { postInventoryValuation, valuationSettings } from "./valuation-post";
import { writeLotMovements } from "./lot-post";
import { conflict, forbidden as _forbidden } from "../errors";

const Quantity = Decimal.clone({ precision: 40 });
const invalid = (message: string) =>
  new ApiError(400, "INVALID_MANUFACTURING_INPUT", message);
const forbidden = () => _forbidden("이 조직의 제조 업무를 이용할 수 없습니다.");

type Actor = Awaited<ReturnType<typeof approvalActor>>;
export function manufacturingScope(ctx: ExecutionContext, actor: Actor) {
  requireGrant(ctx, actor, "manufacturing.manage");
  if (ctx.dataScope === "ALL" && actor.dataScope === "ALL")
    return { all: true, id: actor.orgId };
  if (ctx.dataScope === "ORG" && actor.dataScope === "ORG" && actor.orgId)
    return { all: false, id: actor.orgId };
  throw forbidden();
}

function receiptRows(tx: ApprovalTx, orgId: string) {
  return tx
    .select({
      id: purchaseReceipts.id,
      itemId: sql<string | null>`${items.id}`.as("manufacturing_item_id"),
      quantity: purchaseReceipts.quantity,
      location: purchaseReceipts.location,
      code: purchaseLines.code,
      name: purchaseLines.name,
      unit: purchaseLines.unit,
    })
    .from(purchaseReceipts)
    .innerJoin(purchaseOrders, eq(purchaseOrders.id, purchaseReceipts.orderId))
    .innerJoin(
      approvalRequests,
      eq(approvalRequests.id, purchaseOrders.approvalId),
    )
    .innerJoin(
      purchaseLines,
      and(
        eq(purchaseLines.approvalId, purchaseOrders.approvalId),
        eq(purchaseLines.sourceLineId, purchaseReceipts.sourceLineId),
      ),
    )
    .leftJoin(
      items,
      and(
        eq(items.orgId, approvalRequests.orgId),
        eq(items.code, purchaseLines.code),
        eq(items.unit, purchaseLines.unit),
      ),
    )
    .leftJoin(
      stockEntries,
      eq(stockEntries.purchaseReceiptId, purchaseReceipts.id),
    )
    .$dynamic()
    .where(
      and(
        eq(approvalRequests.orgId, orgId),
        eq(approvalRequests.status, "APPROVED"),
        isNotNull(purchaseOrders.confirmedAt),
        isNull(stockEntries.id),
      ),
    );
}

function productionRows(tx: ApprovalTx, orgId: string) {
  return tx
    .select({
      id: stockEntries.id,
      orderId: sql<string>`${stockEntries.orderId}`.as("production_order_id"),
      itemId: stockMovements.itemId,
      quantity: stockMovements.quantity,
      createdAt: stockEntries.createdAt,
    })
    .from(stockEntries)
    .innerJoin(stockMovements, eq(stockEntries.id, stockMovements.entryId))
    .where(
      and(
        eq(stockEntries.orgId, orgId),
        eq(stockEntries.kind, "PRODUCTION"),
        gt(stockMovements.quantity, "0"),
      ),
    );
}

export function evaluateChecks(
  checks: QualityCheck[],
  readings: Omit<InspectionFinding, "passed">[],
) {
  const values = new Map(readings.map((reading) => [reading.code, reading]));
  if (values.size !== checks.length || readings.length !== checks.length)
    throw invalid("모든 검사 항목의 결과를 한 번씩 입력하세요.");
  return checks.map((check) => {
    const reading = values.get(check.code);
    if (!reading) throw invalid("모든 검사 항목의 결과를 입력하세요.");
    let passed: boolean;
    if (check.kind === "VISUAL") {
      if (!["PASS", "FAIL"].includes(reading.value))
        throw invalid("육안 검사 결과를 선택하세요.");
      passed = reading.value === "PASS";
    } else {
      if (!/^-?\d{1,12}(\.\d{1,6})?$/.test(reading.value))
        throw invalid("측정값을 소수점 여섯 자리 이내 숫자로 입력하세요.");
      const value = new Quantity(reading.value);
      passed = value.gte(check.min) && value.lte(check.max);
    }
    if (!passed && !reading.note)
      throw invalid("부적합 항목의 내용을 입력하세요.");
    return { ...reading, passed };
  });
}

export function manufacturingSnapshot(
  ctx: ExecutionContext,
  selectedOrg: string | null,
  page: number,
): Promise<ManufacturingSnapshot> {
  return db.transaction(
    async (tx) => {
      const access = manufacturingScope(ctx, await approvalActor(tx, ctx));
      const orgs = await tx
        .select({ id: organizations.id, name: organizations.name })
        .from(organizations)
        .where(access.all ? undefined : eq(organizations.id, access.id!))
        .orderBy(organizations.name);
      if (selectedOrg && !orgs.some((org) => org.id === selectedOrg))
        throw forbidden();
      const orgId =
        selectedOrg ??
        orgs.find((org) => org.id === access.id)?.id ??
        orgs[0]?.id ??
        null;
      if (!orgId)
        return {
          orgId,
          valuationActive: false,
          organizations: orgs,
          items: [],
          warehouses: [],
          boms: [],
          orders: [],
          balances: [],
          movements: [],
          purchaseReceipts: [],
          standards: [],
          productionRecords: [],
          inspections: [],
          workCenters: [],
          routings: [],
          jobCards: [],
          hasNext: false,
        };
      const itemRows = await tx
        .select()
        .from(items)
        .where(eq(items.orgId, orgId))
        .orderBy(items.code);
      const warehouseRows = await tx
        .select()
        .from(warehouses)
        .where(eq(warehouses.orgId, orgId))
        .orderBy(warehouses.code);
      const bomRows = await tx
        .select()
        .from(boms)
        .where(eq(boms.orgId, orgId))
        .orderBy(boms.code);
      const orderRows = await tx
        .select()
        .from(orders)
        .where(eq(orders.orgId, orgId))
        .orderBy(orders.code);
      const balances = await tx
        .select({
          itemId: stockMovements.itemId,
          warehouseId: stockMovements.warehouseId,
          quantity: sql<string>`sum(${stockMovements.quantity})`,
        })
        .from(stockMovements)
        .innerJoin(stockEntries, eq(stockEntries.id, stockMovements.entryId))
        .where(eq(stockEntries.orgId, orgId))
        .groupBy(stockMovements.itemId, stockMovements.warehouseId)
        .orderBy(asc(stockMovements.itemId), asc(stockMovements.warehouseId));
      const movements = await tx
        .select({
          id: stockMovements.id,
          entryId: stockEntries.id,
          itemId: stockMovements.itemId,
          warehouseId: stockMovements.warehouseId,
          quantity: stockMovements.quantity,
          kind: stockEntries.kind,
          orderId: stockEntries.orderId,
          purchaseReceiptId: stockEntries.purchaseReceiptId,
          salesDeliveryId: stockEntries.salesDeliveryId,
          createdAt: stockEntries.createdAt,
        })
        .from(stockMovements)
        .innerJoin(stockEntries, eq(stockEntries.id, stockMovements.entryId))
        .where(eq(stockEntries.orgId, orgId))
        .orderBy(
          desc(stockEntries.createdAt),
          desc(stockEntries.id),
          desc(stockMovements.id),
        )
        .offset((page - 1) * 50)
        .limit(51);
      const unposted = await receiptRows(tx, orgId).orderBy(
        asc(purchaseReceipts.receivedAt),
        asc(purchaseReceipts.id),
      );
      const standardRows = await tx
        .select()
        .from(standards)
        .where(eq(standards.orgId, orgId))
        .orderBy(standards.code);
      const productionRecords = await productionRows(tx, orgId).orderBy(
        desc(stockEntries.createdAt),
        desc(stockEntries.id),
      );
      const inspectionRows = await tx
        .select({ inspection: inspections })
        .from(inspections)
        .innerJoin(stockEntries, eq(inspections.entryId, stockEntries.id))
        .where(eq(stockEntries.orgId, orgId))
        .orderBy(desc(inspections.createdAt), desc(inspections.id));
      const workCenterRows = await tx
        .select()
        .from(workCenters)
        .where(eq(workCenters.orgId, orgId))
        .orderBy(workCenters.code);
      const routingRows = await tx
        .select()
        .from(routings)
        .where(eq(routings.orgId, orgId))
        .orderBy(routings.code);
      const jobCardRows = await tx
        .select({ card: jobCards })
        .from(jobCards)
        .innerJoin(orders, eq(jobCards.orderId, orders.id))
        .where(eq(orders.orgId, orgId))
        .orderBy(orders.code, jobCards.ordinal);
      return {
        orgId,
        valuationActive: Boolean(await valuationSettings(tx, orgId)),
        organizations: orgs,
        items: itemRows,
        warehouses: warehouseRows,
        boms: bomRows,
        orders: orderRows,
        balances,
        movements: movements
          .slice(0, 50)
          .map((row) => ({ ...row, createdAt: row.createdAt.toISOString() })),
        purchaseReceipts: unposted,
        standards: standardRows,
        productionRecords: productionRecords.map((row) => ({
          ...row,
          createdAt: row.createdAt.toISOString(),
        })),
        inspections: inspectionRows.map(({ inspection }) => ({
          ...inspection,
          createdAt: inspection.createdAt.toISOString(),
        })),
        workCenters: workCenterRows,
        routings: routingRows,
        jobCards: jobCardRows.map(({ card }) => ({
          ...card,
          startedAt: card.startedAt?.toISOString() ?? null,
          completedAt: card.completedAt?.toISOString() ?? null,
        })),
        hasNext: movements.length > 50,
      };
    },
    { isolationLevel: "repeatable read" },
  );
}

export async function lockInventory(tx: ApprovalTx, rawOrgId: string) {
  // 같은 조직의 재고 쓰기는 요청의 UUID 대소문자와 무관하게 직렬화한다.
  const orgId = rawOrgId.toLowerCase();
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${"inventory:" + orgId}, 0))`,
  );
}

type EntryDetails = {
  kind: StockMovementKind;
  orderId?: string;
  purchaseReceiptId?: string;
  salesDeliveryId?: string;
};
type Line = { itemId: string; warehouseId: string; quantity: string };

export async function postEntry(
  tx: ApprovalTx,
  ctx: ExecutionContext,
  orgId: string,
  details: EntryDetails,
  lines: Line[],
  valuation?: ReceiptValuation,
  lots?: LotAllocation[],
  returnCosts?: ReadonlyMap<string, string>,
  lossAccountId?: string,
) {
  const merged = new Map<string, Line>();
  for (const line of lines) {
    const change = new Quantity(line.quantity);
    if (!change.isFinite() || change.isZero() || change.decimalPlaces() > 6)
      throw invalid("자재 수량은 소수점 여섯 자리 이내로 입력하세요.");
    const bucket =
      line.itemId + line.warehouseId + (change.isNegative() ? "-" : "+");
    const previous = merged.get(bucket);
    merged.set(
      bucket,
      previous
        ? { ...line, quantity: change.plus(previous.quantity).toFixed() }
        : line,
    );
  }
  const movements = [...merged.values()];
  for (const line of movements) {
    const change = new Quantity(line.quantity);
    if (!change.isNegative()) continue;
    const [balance] = await tx
      .select({
        quantity: sql<string>`coalesce(sum(${stockMovements.quantity}), 0)`,
      })
      .from(stockMovements)
      .where(
        and(
          eq(stockMovements.itemId, line.itemId),
          eq(stockMovements.warehouseId, line.warehouseId),
        ),
      );
    if (new Quantity(balance.quantity).add(change).isNegative())
      throw conflict(
        "창고의 재고 수량이 부족합니다.",
        "MANUFACTURING_CONFLICT",
      );
  }
  const [entry] = await tx
    .insert(stockEntries)
    .values({ orgId, ...details, createdAt: new Date() })
    .returning({ id: stockEntries.id, createdAt: stockEntries.createdAt });
  const legs = await tx
    .insert(stockMovements)
    .values(movements.map((line) => ({ ...line, entryId: entry.id })))
    .returning();
  await writeLotMovements(
    tx,
    orgId,
    { ...entry, kind: details.kind },
    legs,
    lots,
  );
  await postInventoryValuation(
    tx,
    ctx,
    orgId,
    { ...entry, kind: details.kind },
    legs,
    valuation,
    returnCosts,
    lossAccountId,
  );
  return { id: entry.id };
}

export async function requireWarehouses(
  tx: ApprovalTx,
  orgId: string,
  ids: string[],
) {
  const keys = [...new Set(ids)];
  const rows = await tx
    .select({ id: warehouses.id })
    .from(warehouses)
    .where(
      and(
        eq(warehouses.orgId, orgId),
        inArray(warehouses.id, keys),
        isNull(warehouses.custodySupplierId),
        eq(warehouses.quarantine, false),
      ),
    );
  if (rows.length !== keys.length)
    throw invalid("이 조직에 등록된 창고를 선택하세요.");
}

export async function postSubcontractStock(
  tx: ApprovalTx,
  ctx: ExecutionContext,
  orgId: string,
  supplierId: string,
  custodyId: string,
  kind: "SUBCONTRACT_SEND" | "SUBCONTRACT_RECEIPT",
  lines: Line[],
  lots?: LotAllocation[],
) {
  await lockInventory(tx, orgId);
  const [custody] = await tx
    .select({ id: warehouses.id })
    .from(warehouses)
    .where(
      and(
        eq(warehouses.id, custodyId),
        eq(warehouses.orgId, orgId),
        eq(warehouses.custodySupplierId, supplierId),
      ),
    );
  if (!custody) throw invalid("외주 발주의 수탁 창고를 찾을 수 없습니다.");
  await requireWarehouses(
    tx,
    orgId,
    lines.flatMap((line) =>
      line.warehouseId === custodyId ? [] : [line.warehouseId],
    ),
  );
  return postEntry(tx, ctx, orgId, { kind }, lines, undefined, lots);
}

async function itemForCode(
  tx: ApprovalTx,
  orgId: string,
  code: string,
  unit: string,
) {
  const [row] = await tx
    .select()
    .from(items)
    .where(
      and(eq(items.orgId, orgId), eq(items.code, code), eq(items.unit, unit)),
    );
  if (!row)
    throw invalid("이 조직에 같은 품목 코드와 단위의 재고 품목을 등록하세요.");
  return row;
}

export async function postSalesIssue(
  tx: ApprovalTx,
  ctx: ExecutionContext,
  orgId: string,
  deliveryId: string,
  warehouseId: string,
  lines: { code: string; unit: string; quantity: string }[],
  lots?: LotAllocation[],
) {
  await lockInventory(tx, orgId);
  await requireWarehouses(tx, orgId, [warehouseId]);
  if (!lines.length) throw invalid("납품 품목을 선택하세요.");
  const quantities = new Map<string, Decimal>();
  for (const line of lines) {
    const quantity = new Quantity(line.quantity);
    if (!quantity.isFinite() || !quantity.isPositive() || quantity.isZero())
      throw invalid("납품 수량은 0보다 커야 합니다.");
    const { id } = await itemForCode(tx, orgId, line.code, line.unit);
    quantities.set(id, (quantities.get(id) ?? new Quantity(0)).sub(quantity));
  }
  return postEntry(
    tx,
    ctx,
    orgId,
    { kind: "SALES_ISSUE", salesDeliveryId: deliveryId },
    [...quantities].map(([itemId, quantity]) => ({
      itemId,
      warehouseId,
      quantity: quantity.toFixed(),
    })),
    undefined,
    lots,
  );
}

export async function postSalesReturnStock(
  tx: ApprovalTx,
  ctx: ExecutionContext,
  orgId: string,
  warehouseId: string,
  lines: { itemId: string; quantity: string; cost: string | null }[],
  lots?: LotAllocation[],
) {
  await lockInventory(tx, orgId);
  await requireWarehouses(tx, orgId, [warehouseId]);
  const costs = new Map<string, Decimal>();
  for (const line of lines) {
    if (line.cost !== null)
      costs.set(
        line.itemId,
        (costs.get(line.itemId) ?? new Quantity(0)).plus(line.cost),
      );
  }
  return postEntry(
    tx,
    ctx,
    orgId,
    { kind: "SALES_RETURN" },
    lines.map(({ itemId, quantity }) => ({ itemId, quantity, warehouseId })),
    undefined,
    lots,
    new Map([...costs].map(([id, value]) => [id, value.toFixed()])),
  );
}

// 구매 반품은 원입고 창고에서 출고하고 원입고 평가액(cost)으로 재고 가치를 줄인다.
export async function postPurchaseReturnStock(
  tx: ApprovalTx,
  ctx: ExecutionContext,
  orgId: string,
  line: {
    itemId: string;
    warehouseId: string;
    quantity: number;
    cost: string | null;
  },
  lots?: LotAllocation[],
) {
  await lockInventory(tx, orgId);
  return postEntry(
    tx,
    ctx,
    orgId,
    { kind: "PURCHASE_RETURN" },
    [
      {
        itemId: line.itemId,
        warehouseId: line.warehouseId,
        quantity: "-" + line.quantity,
      },
    ],
    undefined,
    lots,
    line.cost === null ? undefined : new Map([[line.itemId, line.cost]]),
  );
}

export async function createWorkOrder(
  tx: ApprovalTx,
  orgId: string,
  input: Pick<
    typeof orders.$inferInsert,
    "code" | "bomId" | "sourceId" | "targetId" | "quantity" | "planId"
  > & { routingId?: string },
) {
  const [bom] = await tx
    .select({ id: boms.id })
    .from(boms)
    .where(and(eq(boms.id, input.bomId), eq(boms.orgId, orgId)));
  if (!bom) throw invalid("이 조직에 등록된 BOM을 선택하세요.");
  const [routing] = input.routingId
    ? await tx
        .select()
        .from(routings)
        .where(
          and(
            eq(routings.id, input.routingId),
            eq(routings.bomId, bom.id),
            eq(routings.orgId, orgId),
          ),
        )
    : [];
  if (input.routingId && !routing)
    throw invalid("이 BOM에 등록된 공정 라우팅을 선택하세요.");
  await requireWarehouses(tx, orgId, [input.sourceId, input.targetId]);
  const [row] = await tx
    .insert(orders)
    .values({ ...input, orgId })
    .onConflictDoNothing()
    .returning({ id: orders.id });
  if (!row)
    throw conflict(
      "이미 등록된 작업지시 코드입니다.",
      "MANUFACTURING_CONFLICT",
    );
  if (routing)
    await tx.insert(jobCards).values(
      routing.operations.map((operation, index) => ({
        ...operation,
        routingId: routing.id,
        orderId: row.id,
        ordinal: index + 1,
      })),
    );
  return row;
}

export function executeManufacturing(ctx: ExecutionContext, body: unknown) {
  const input = manufacturingCommand.parse(body);
  const { orgId } = input;
  const operation = "manufacturing." + input.action;
  return approvalWrite(ctx, operation, async (tx, actor) => {
    const access = manufacturingScope(ctx, actor);
    if (!access.all && access.id !== orgId) throw forbidden();
    const [org] = await tx
      .select({ id: organizations.id })
      .from(organizations)
      .where(eq(organizations.id, orgId));
    if (!org) throw forbidden();
    await lockInventory(tx, orgId);
    return command(
      tx,
      ctx,
      actor,
      operation,
      input.requestId,
      input,
      async () => {
        switch (input.action) {
          case "item": {
            const [row] = await tx
              .insert(items)
              .values(input)
              .onConflictDoNothing()
              .returning({ id: items.id });
            if (!row)
              throw conflict(
                "이미 등록된 품목 코드입니다.",
                "MANUFACTURING_CONFLICT",
              );
            return row;
          }
          case "warehouse": {
            const [row] = await tx
              .insert(warehouses)
              .values(input)
              .onConflictDoNothing()
              .returning({ id: warehouses.id });
            if (!row)
              throw conflict(
                "이미 등록된 창고 코드입니다.",
                "MANUFACTURING_CONFLICT",
              );
            return row;
          }
          case "movement": {
            const { kind, itemId, sourceId, targetId, quantity } = input;
            if (
              (kind === "RECEIPT" && (sourceId || !targetId)) ||
              (kind === "ISSUE" && (!sourceId || targetId)) ||
              (kind === "TRANSFER" &&
                (!sourceId || !targetId || sourceId === targetId))
            )
              throw invalid(
                "입고는 도착 창고, 출고는 출발 창고, 이동은 서로 다른 두 창고를 선택하세요.",
              );
            const [item] = await tx
              .select({ id: items.id })
              .from(items)
              .where(and(eq(items.id, itemId), eq(items.orgId, orgId)));
            if (!item) throw invalid("이 조직에 등록된 품목을 선택하세요.");
            const lines: Line[] = [];
            if (sourceId)
              lines.push({
                itemId,
                warehouseId: sourceId,
                quantity: "-" + quantity,
              });
            if (targetId)
              lines.push({ itemId, warehouseId: targetId, quantity });
            await requireWarehouses(
              tx,
              orgId,
              lines.map((line) => line.warehouseId),
            );
            return postEntry(
              tx,
              ctx,
              orgId,
              { kind },
              lines,
              input.valuation,
              input.lotAllocations,
            );
          }
          case "purchaseReceipt": {
            const { receiptId, targetId } = input;
            const pending = receiptRows(tx, orgId).as(
              "pending_purchase_receipts",
            );
            const [receipt] = await tx
              .select()
              .from(pending)
              .where(eq(pending.id, receiptId));
            if (!receipt)
              throw conflict(
                "이 조직에서 반영할 수 있는 구매 입고를 선택하세요.",
                "MANUFACTURING_CONFLICT",
              );
            const item = await itemForCode(
              tx,
              orgId,
              receipt.code,
              receipt.unit,
            );
            await requireWarehouses(tx, orgId, [targetId]);
            return postEntry(
              tx,
              ctx,
              orgId,
              { kind: "PURCHASE_RECEIPT", purchaseReceiptId: receiptId },
              [
                {
                  itemId: item.id,
                  warehouseId: targetId,
                  quantity: String(receipt.quantity),
                },
              ],
              input.valuation,
              input.lotAllocations,
            );
          }
          case "bom": {
            const ids = new Set([
              input.productId,
              ...input.materials.map(({ itemId }) => itemId),
            ]);
            if (ids.size !== input.materials.length + 1)
              throw invalid(
                "완제품과 구성 자재는 서로 달라야 하며 자재를 중복 입력할 수 없습니다.",
              );
            const rows = await tx
              .select({ id: items.id })
              .from(items)
              .where(and(eq(items.orgId, orgId), inArray(items.id, [...ids])));
            if (rows.length !== ids.size)
              throw invalid("이 조직에 등록된 완제품과 자재를 선택하세요.");
            const [row] = await tx
              .insert(boms)
              .values(input)
              .onConflictDoNothing()
              .returning({ id: boms.id });
            if (!row)
              throw conflict(
                "이미 등록된 BOM 코드입니다.",
                "MANUFACTURING_CONFLICT",
              );
            return row;
          }
          case "workOrder":
            return createWorkOrder(tx, orgId, input);
          case "production": {
            const [row] = await tx
              .select({ order: orders, bom: boms })
              .from(orders)
              .innerJoin(boms, eq(orders.bomId, boms.id))
              .where(
                and(eq(orders.id, input.orderId), eq(orders.orgId, orgId)),
              );
            if (!row) throw invalid("이 조직에 등록된 작업지시를 선택하세요.");
            const { order, bom } = row;
            if (input.rowVersion !== order.rowVersion)
              throw conflict(
                "작업지시가 갱신되었습니다. 다시 조회하세요.",
                "MANUFACTURING_CONFLICT",
              );
            const [pending] = await tx
              .select({ id: jobCards.id })
              .from(jobCards)
              .where(
                and(
                  eq(jobCards.orderId, order.id),
                  isNull(jobCards.completedAt),
                ),
              )
              .limit(1);
            if (pending)
              throw conflict(
                "모든 작업카드를 완료한 뒤 생산 실적을 등록하세요.",
                "MANUFACTURING_CONFLICT",
              );
            const completed = new Quantity(order.completed).add(input.quantity);
            if (completed.gt(order.quantity))
              throw conflict(
                "생산 수량이 작업지시 잔량을 초과합니다.",
                "MANUFACTURING_CONFLICT",
              );
            const lines = bom.materials.map(({ itemId, quantity }) => ({
              itemId,
              warehouseId: order.sourceId,
              quantity: new Quantity(quantity)
                .mul(input.quantity)
                .neg()
                .toFixed(),
            }));
            lines.push({
              itemId: bom.productId,
              warehouseId: order.targetId,
              quantity: input.quantity,
            });
            const entry = await postEntry(
              tx,
              ctx,
              orgId,
              { kind: "PRODUCTION", orderId: order.id },
              lines,
              undefined,
              input.lotAllocations,
            );
            await tx
              .update(orders)
              .set({
                completed: completed.toFixed(),
                rowVersion: order.rowVersion + 1,
              })
              .where(eq(orders.id, order.id));
            return entry;
          }
          case "qualityStandard": {
            if (
              new Set(input.checks.map((check) => check.code)).size !==
              input.checks.length
            )
              throw invalid("검사 항목 코드를 중복 입력할 수 없습니다.");
            if (
              input.checks.some(
                (check) =>
                  check.kind === "MEASURED" &&
                  new Quantity(check.min).gt(check.max),
              )
            )
              throw invalid("측정 허용 하한이 상한보다 클 수 없습니다.");
            const [item] = await tx
              .select({ id: items.id })
              .from(items)
              .where(and(eq(items.id, input.itemId), eq(items.orgId, orgId)));
            if (!item) throw invalid("이 조직에 등록된 품목을 선택하세요.");
            const [row] = await tx
              .insert(standards)
              .values(input)
              .onConflictDoNothing()
              .returning({ id: standards.id });
            if (!row)
              throw conflict(
                "이미 등록된 품질 기준 코드입니다.",
                "MANUFACTURING_CONFLICT",
              );
            return row;
          }
          case "inspection": {
            const production = productionRows(tx, orgId).as(
              "production_record",
            );
            const [entry] = await tx
              .select()
              .from(production)
              .where(eq(production.id, input.entryId));
            if (!entry)
              throw invalid("이 조직에 등록된 생산 실적을 선택하세요.");
            const [standard] = await tx
              .select()
              .from(standards)
              .where(
                and(
                  eq(standards.id, input.standardId),
                  eq(standards.orgId, orgId),
                  eq(standards.itemId, entry.itemId),
                ),
              );
            if (!standard) throw invalid("완제품의 품질 기준을 선택하세요.");
            const findings = evaluateChecks(standard.checks, input.readings);
            const passed = findings.every((finding) => finding.passed);
            const [row] = await tx
              .insert(inspections)
              .values({
                entryId: entry.id,
                standardId: standard.id,
                passed,
                findings,
              })
              .onConflictDoNothing()
              .returning({ id: inspections.id });
            if (!row)
              throw conflict(
                "이미 판정을 확정한 생산 실적입니다.",
                "MANUFACTURING_CONFLICT",
              );
            return row;
          }
          case "workCenter": {
            const [row] = await tx
              .insert(workCenters)
              .values(input)
              .onConflictDoNothing()
              .returning({ id: workCenters.id });
            if (!row)
              throw conflict(
                "이미 등록된 작업장 코드입니다.",
                "MANUFACTURING_CONFLICT",
              );
            return row;
          }
          case "routing": {
            const [bom] = await tx
              .select({ id: boms.id })
              .from(boms)
              .where(and(eq(boms.id, input.bomId), eq(boms.orgId, orgId)));
            if (!bom) throw invalid("이 조직에 등록된 BOM을 선택하세요.");
            const keys = new Set(
              input.operations.map((operation) => operation.workCenterId),
            );
            const centers = await tx
              .select({ id: workCenters.id })
              .from(workCenters)
              .where(
                and(
                  eq(workCenters.orgId, orgId),
                  inArray(workCenters.id, [...keys]),
                ),
              );
            if (keys.size !== centers.length)
              throw invalid("이 조직에 등록된 작업장을 선택하세요.");
            const [row] = await tx
              .insert(routings)
              .values(input)
              .onConflictDoNothing()
              .returning({ id: routings.id });
            if (!row)
              throw conflict(
                "이미 등록된 공정 라우팅 코드입니다.",
                "MANUFACTURING_CONFLICT",
              );
            return row;
          }
          case "jobCard": {
            const [row] = await tx
              .select({ card: jobCards })
              .from(jobCards)
              .innerJoin(orders, eq(jobCards.orderId, orders.id))
              .where(
                and(eq(jobCards.id, input.cardId), eq(orders.orgId, orgId)),
              );
            if (!row) throw invalid("이 조직에 등록된 작업카드를 선택하세요.");
            const { card } = row;
            if (input.transition === "START") {
              if (card.startedAt)
                throw conflict(
                  "이미 시작한 작업카드입니다.",
                  "MANUFACTURING_CONFLICT",
                );
              const [pending] = await tx
                .select({ id: jobCards.id })
                .from(jobCards)
                .where(
                  and(
                    eq(jobCards.orderId, card.orderId),
                    lt(jobCards.ordinal, card.ordinal),
                    isNull(jobCards.completedAt),
                  ),
                )
                .limit(1);
              if (pending)
                throw conflict(
                  "선행 작업카드를 먼저 완료하세요.",
                  "MANUFACTURING_CONFLICT",
                );
              await tx
                .update(jobCards)
                .set({ startedAt: new Date() })
                .where(eq(jobCards.id, card.id));
            } else {
              if (!card.startedAt || card.completedAt)
                throw conflict(
                  "진행 중인 작업카드를 선택하세요.",
                  "MANUFACTURING_CONFLICT",
                );
              await tx
                .update(jobCards)
                .set({ completedAt: new Date() })
                .where(eq(jobCards.id, card.id));
            }
            return { id: card.id };
          }
        }
      },
      [input.action],
    );
  });
}
