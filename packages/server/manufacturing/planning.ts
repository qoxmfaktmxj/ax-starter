import { isDeepStrictEqual } from "node:util";
import Decimal from "decimal.js";
import { alias } from "drizzle-orm/pg-core";
import {
  and,
  desc,
  eq,
  inArray,
  isNotNull,
  lt,
  notExists,
  sql,
} from "drizzle-orm";
import {
  planningCommand,
  type PlanCalculation,
  type PlanDemand,
  type PlanningRegister,
  type ProductNeed,
} from "../../contracts/manufacturing-planning";
import type { ExecutionContext } from "../../core/authz";
import {
  approvalActor,
  approvalWrite,
  command,
  type ApprovalTx,
} from "../approvals/service";
import { ApiError } from "../auth/context";
import { db } from "../db";
import { organizations } from "../db/schema";
import { salesDocuments } from "../sales/tables";
import {
  createWorkOrder,
  lockInventory,
  manufacturingScope,
  requireWarehouses,
} from "./service";
import {
  manufacturingBoms as boms,
  manufacturingOrders as orders,
  manufacturingPlans as plans,
  manufacturingRoutings as routings,
  stockEntries,
  stockMovements,
} from "./tables";

const Qty = Decimal.clone({ precision: 40 });
const conflict = (message: string) =>
  new ApiError(409, "PRODUCTION_PLAN_CONFLICT", message);
const invalid = (message: string) =>
  new ApiError(400, "INVALID_PRODUCTION_PLAN", message);
const forbidden = () =>
  new ApiError(403, "FORBIDDEN", "이 조직의 제조 업무를 이용할 수 없습니다.");
const saleNumber = (number: bigint) =>
  "SO-" + number.toString().padStart(8, "0");
type Access = ReturnType<typeof manufacturingScope>;
type PlanSource = Pick<
  typeof plans.$inferSelect,
  "id" | "sourceId" | "targetId" | "demand"
>;

async function requireOrg(tx: ApprovalTx, access: Access, orgId: string) {
  if (!access.all && access.id !== orgId) throw forbidden();
  const [org] = await tx
    .select({ id: organizations.id })
    .from(organizations)
    .where(eq(organizations.id, orgId));
  if (!org) throw forbidden();
}

const deliveries = alias(salesDocuments, "delivered_order");
function pendingSale(tx: ApprovalTx, orgId: string) {
  return and(
    eq(salesDocuments.orgId, orgId),
    eq(salesDocuments.kind, "order"),
    notExists(
      tx
        .select({ id: deliveries.id })
        .from(deliveries)
        .where(
          and(
            eq(deliveries.sourceId, salesDocuments.id),
            eq(deliveries.kind, "delivery"),
          ),
        ),
    ),
  );
}

export async function readPlanning(
  ctx: ExecutionContext,
  orgId: string,
): Promise<PlanningRegister> {
  return db.transaction(
    async (tx) => {
      await requireOrg(
        tx,
        manufacturingScope(ctx, await approvalActor(tx, ctx)),
        orgId,
      );
      const planRows = await tx
        .select({ plan: plans, salesNumber: salesDocuments.number })
        .from(plans)
        .leftJoin(salesDocuments, eq(salesDocuments.id, plans.salesOrderId))
        .where(eq(plans.orgId, orgId))
        .orderBy(desc(plans.code));
      const unavailable = new Set(
        planRows
          .filter(({ plan }) => plan.status !== "CANCELLED")
          .map(({ plan }) => plan.salesOrderId),
      );
      const salesRows = await tx
        .select({
          id: salesDocuments.id,
          number: salesDocuments.number,
          lines: salesDocuments.lines,
        })
        .from(salesDocuments)
        .where(pendingSale(tx, orgId))
        .orderBy(desc(salesDocuments.number));
      const generated = await tx
        .select({ id: orders.id, code: orders.code, planId: orders.planId })
        .from(orders)
        .where(and(eq(orders.orgId, orgId), isNotNull(orders.planId)))
        .orderBy(orders.code);
      return {
        plans: planRows.map(({ plan, salesNumber }) => ({
          ...plan,
          salesOrderNumber:
            salesNumber === null ? null : saleNumber(salesNumber),
          workOrders: generated
            .filter((order) => order.planId === plan.id)
            .map(({ id, code }) => ({ id, code })),
        })),
        salesOrders: salesRows
          .filter((row) => !unavailable.has(row.id))
          .map((row) => ({
            id: row.id,
            number: saleNumber(row.number),
            lines: row.lines.map(({ itemId, quantity }) => ({
              itemId,
              quantity,
            })),
          })),
      };
    },
    { isolationLevel: "repeatable read" },
  );
}

function add(rows: Map<string, Decimal>, key: string, quantity: Decimal.Value) {
  rows.set(key, (rows.get(key) ?? new Qty(0)).plus(quantity));
}
function at(rows: Map<string, Decimal>, key: string) {
  return rows.get(key) ?? new Qty(0);
}

async function selectedProducts(
  tx: ApprovalTx,
  orgId: string,
  demand: PlanDemand,
) {
  const bomRows = await tx
    .select()
    .from(boms)
    .where(
      and(
        eq(boms.orgId, orgId),
        inArray(
          boms.id,
          demand.lines.map((line) => line.bomId),
        ),
      ),
    );
  const routingRows = await tx
    .select()
    .from(routings)
    .where(eq(routings.orgId, orgId));
  const quantityByItem = new Map<string, string>();
  if (demand.kind === "SALES") {
    const [sale] = await tx
      .select({ lines: salesDocuments.lines })
      .from(salesDocuments)
      .where(
        and(pendingSale(tx, orgId), eq(salesDocuments.id, demand.orderId)),
      );
    if (!sale)
      throw conflict(
        "수주가 이미 납품되었거나 이 조직의 미납 수주가 아닙니다.",
      );
    for (const line of sale.lines)
      quantityByItem.set(line.itemId, line.quantity);
    if (demand.lines.length !== quantityByItem.size)
      throw conflict("수주 품목이 변경되었습니다. 새 계획을 등록하세요.");
  }
  const products = demand.lines.map((line) => {
    const bom = bomRows.find((row) => row.id === line.bomId);
    if (!bom) throw invalid("이 조직의 BOM을 선택하세요.");
    if (
      line.routingId &&
      !routingRows.some(
        (row) => row.id === line.routingId && row.bomId === bom.id,
      )
    )
      throw invalid("이 BOM에 등록된 공정 라우팅을 선택하세요.");
    const quantity =
      "quantity" in line ? line.quantity : quantityByItem.get(line.itemId);
    if (!quantity || ("itemId" in line && line.itemId !== bom.productId))
      throw invalid("수주 품목과 BOM의 완제품을 맞춰 선택하세요.");
    return { bom, quantity, routingId: line.routingId };
  });
  if (
    new Set(products.map(({ bom }) => bom.productId)).size !== products.length
  )
    throw invalid("계획에 같은 완제품을 중복 입력할 수 없습니다.");
  return products.sort((a, b) =>
    a.bom.productId.localeCompare(b.bom.productId),
  );
}

async function calculate(
  tx: ApprovalTx,
  orgId: string,
  plan: PlanSource,
): Promise<PlanCalculation> {
  await requireWarehouses(tx, orgId, [plan.sourceId, plan.targetId]);
  const selected = await selectedProducts(tx, orgId, plan.demand);
  const stamped = await tx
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
        inArray(stockMovements.warehouseId, [
          ...new Set([plan.sourceId, plan.targetId]),
        ]),
      ),
    )
    .groupBy(stockMovements.itemId, stockMovements.warehouseId);
  const key = (warehouse: string, item: string) => warehouse + item;
  const stock = new Map(
    stamped.map((row) => [
      key(row.warehouseId, row.itemId),
      new Qty(row.quantity),
    ]),
  );
  const incoming = new Map<string, Decimal>();
  const committed = new Map<string, Decimal>();
  const open = await tx
    .select({ order: orders, bom: boms })
    .from(orders)
    .innerJoin(boms, eq(orders.bomId, boms.id))
    .where(and(eq(orders.orgId, orgId), lt(orders.completed, orders.quantity)));
  for (const { order, bom } of open) {
    const outstanding = new Qty(order.quantity).minus(order.completed);
    add(incoming, key(order.targetId, bom.productId), outstanding);
    for (const material of bom.materials)
      add(
        committed,
        key(order.sourceId, material.itemId),
        outstanding.times(material.quantity),
      );
  }
  const confirmed = await tx
    .select({
      id: plans.id,
      targetId: plans.targetId,
      calculation: plans.calculation,
    })
    .from(plans)
    .innerJoin(salesDocuments, eq(plans.salesOrderId, salesDocuments.id))
    .where(
      and(
        eq(plans.orgId, orgId),
        eq(plans.status, "CONVERTED"),
        pendingSale(tx, orgId),
      ),
    );
  for (const other of confirmed) {
    if (other.id === plan.id) continue;
    for (const product of other.calculation.products)
      add(committed, key(other.targetId, product.itemId), product.demand);
  }

  function amounts(warehouse: string, item: string) {
    const bucket = key(warehouse, item);
    const onHand = at(stock, bucket);
    const arriving = at(incoming, bucket);
    const allocated = at(committed, bucket);
    return {
      onHand,
      incoming: arriving,
      committed: allocated,
      available: Qty.max(0, onHand.plus(arriving).minus(allocated)),
    };
  }
  const products: ProductNeed[] = [];
  const required = new Map<string, Decimal>();
  for (const { bom, quantity, routingId } of selected) {
    const balance = amounts(plan.targetId, bom.productId);
    const toProduce = Qty.max(0, new Qty(quantity).minus(balance.available));
    products.push({
      itemId: bom.productId,
      bomId: bom.id,
      ...(routingId ? { routingId } : {}),
      demand: new Qty(quantity).toFixed(),
      onHand: balance.onHand.toFixed(),
      incoming: balance.incoming.toFixed(),
      committed: balance.committed.toFixed(),
      toProduce: toProduce.toFixed(),
    });
    add(committed, key(plan.targetId, bom.productId), quantity);
    if (toProduce.isZero()) continue;
    for (const material of bom.materials) {
      const need = toProduce.times(material.quantity);
      if (need.decimalPlaces() > 6)
        throw invalid("BOM 전개 수량이 소수점 여섯 자리를 초과합니다.");
      add(required, material.itemId, need);
    }
  }
  const materials = [...required]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([itemId, need]) => {
      const balance = amounts(plan.sourceId, itemId);
      return {
        itemId,
        required: need.toFixed(),
        onHand: balance.onHand.toFixed(),
        incoming: balance.incoming.toFixed(),
        committed: balance.committed.toFixed(),
        shortage: Qty.max(0, need.minus(balance.available)).toFixed(),
      };
    });
  return { products, materials };
}

export function executePlanning(ctx: ExecutionContext, body: unknown) {
  const input = planningCommand.parse(body);
  const { orgId } = input;
  const operation = "manufacturing.plan." + input.action;
  return approvalWrite(ctx, operation, async (tx, actor) => {
    await requireOrg(tx, manufacturingScope(ctx, actor), orgId);
    const [source] =
      "planId" in input
        ? await tx
            .select({ id: plans.salesOrderId })
            .from(plans)
            .where(and(eq(plans.orgId, orgId), eq(plans.id, input.planId)))
        : [];
    const orderId =
      input.action === "create" && input.demand.kind === "SALES"
        ? input.demand.orderId
        : source?.id;
    // Sales delivery locks the sales order before it acquires the inventory lock.
    if (orderId)
      await tx
        .select({ id: salesDocuments.id })
        .from(salesDocuments)
        .where(
          and(eq(salesDocuments.orgId, orgId), eq(salesDocuments.id, orderId)),
        )
        .for("share");
    await lockInventory(tx, orgId);
    return command(
      tx,
      ctx,
      actor,
      operation,
      input.requestId,
      input,
      async () => {
        if (input.action === "create") {
          const id = crypto.randomUUID();
          const calculation = await calculate(tx, orgId, { ...input, id });
          const [row] = await tx
            .insert(plans)
            .values({ ...input, id, salesOrderId: orderId, calculation })
            .onConflictDoNothing()
            .returning({ id: plans.id });
          if (!row)
            throw conflict(
              "이미 등록된 계획 코드 또는 계획이 연결된 수주입니다.",
            );
          return row;
        }
        const [plan] = await tx
          .select()
          .from(plans)
          .where(and(eq(plans.orgId, orgId), eq(plans.id, input.planId)));
        if (!plan) throw invalid("이 조직에 등록된 생산계획을 선택하세요.");
        if (plan.rowVersion !== input.rowVersion || plan.status !== "DRAFT")
          throw conflict("생산계획 상태가 변경되었습니다. 다시 조회하세요.");
        const rowVersion = plan.rowVersion + 1;
        if (input.action === "cancel") {
          await tx
            .update(plans)
            .set({ status: "CANCELLED", rowVersion })
            .where(eq(plans.id, plan.id));
          return { id: plan.id };
        }
        const calculation = await calculate(tx, orgId, plan);
        if (input.action === "refresh") {
          await tx
            .update(plans)
            .set({ calculation, rowVersion })
            .where(eq(plans.id, plan.id));
          return { id: plan.id };
        }
        if (!isDeepStrictEqual(calculation, plan.calculation))
          throw conflict(
            "수요 또는 가용 수량이 바뀌었습니다. 소요를 다시 계산하세요.",
          );
        const workOrderIds = [];
        for (const product of calculation.products) {
          if (product.toProduce === "0") continue;
          const order = await createWorkOrder(tx, orgId, {
            planId: plan.id,
            code:
              "PL-" +
              plan.id.replaceAll("-", "") +
              "-" +
              (workOrderIds.length + 1),
            bomId: product.bomId,
            routingId: product.routingId,
            sourceId: plan.sourceId,
            targetId: plan.targetId,
            quantity: product.toProduce,
          });
          workOrderIds.push(order.id);
        }
        await tx
          .update(plans)
          .set({ status: "CONVERTED", rowVersion })
          .where(eq(plans.id, plan.id));
        return { id: plan.id, workOrderIds };
      },
      [input.action],
    );
  });
}
