import { isDeepStrictEqual } from "node:util";
import Decimal from "decimal.js";
import { and, desc, eq, inArray, isNotNull, lt, sql } from "drizzle-orm";
import {
  planningCommand,
  type PlanDemand,
  type PlanningRegister,
} from "../../contracts/manufacturing-planning";
import type { ExecutionContext } from "../../core/authz";
import { documentNumber } from "../../core/document-number";
import {
  approvalActor,
  approvalWrite,
  command,
  type ApprovalTx,
} from "../approvals/service";
import { ApiError } from "../auth/context";
import { expandPlanning, Qty, addQuantity, quantityAt } from "./planning-bom";
import { db } from "../db";
import { organizations } from "../db/schema";
import { salesDocuments } from "../sales/tables";
import { pendingSalesLines } from "./sales-demand";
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
import { conflict, forbidden as _forbidden } from "../errors";

const invalid = (message: string) =>
  new ApiError(400, "INVALID_PRODUCTION_PLAN", message);
const forbidden = () => _forbidden("이 조직의 제조 업무를 이용할 수 없습니다.");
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

function saleOrder(orgId: string) {
  return and(eq(salesDocuments.orgId, orgId), eq(salesDocuments.kind, "order"));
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
        .where(saleOrder(orgId))
        .orderBy(desc(salesDocuments.number));
      const pending = await pendingSalesLines(tx, orgId, salesRows);
      const generated = await tx
        .select({
          id: orders.id,
          code: orders.code,
          planId: orders.planId,
          targetId: orders.targetId,
        })
        .from(orders)
        .where(and(eq(orders.orgId, orgId), isNotNull(orders.planId)))
        .orderBy(orders.code);
      return {
        plans: planRows.map(({ plan, salesNumber }) => ({
          ...plan,
          salesOrderNumber:
            salesNumber === null
              ? null
              : documentNumber("salesOrder", salesNumber),
          workOrders: generated
            .filter((order) => order.planId === plan.id)
            .map(({ id, code, targetId }) => ({ id, code, targetId })),
        })),
        salesOrders: salesRows
          .filter(
            (row) => !unavailable.has(row.id) && pending.get(row.id)?.length,
          )
          .map((row) => ({
            id: row.id,
            number: documentNumber("salesOrder", row.number),
            lines: (pending.get(row.id) ?? []).map(({ itemId, quantity }) => ({
              itemId,
              quantity,
            })),
          })),
      };
    },
    { isolationLevel: "repeatable read" },
  );
}

async function selectedProducts(
  tx: ApprovalTx,
  orgId: string,
  demand: PlanDemand,
  allowFulfilled: boolean,
) {
  const bomRows = await tx.select().from(boms).where(eq(boms.orgId, orgId));
  const routingRows = await tx
    .select()
    .from(routings)
    .where(eq(routings.orgId, orgId));
  const quantityByItem = new Map<string, string>();
  if (demand.kind === "SALES") {
    const [sale] = await tx
      .select({ id: salesDocuments.id, lines: salesDocuments.lines })
      .from(salesDocuments)
      .where(and(saleOrder(orgId), eq(salesDocuments.id, demand.orderId)));
    const remaining = sale
      ? ((await pendingSalesLines(tx, orgId, [sale])).get(sale.id) ?? [])
      : [];
    if (!remaining.length)
      throw conflict(
        "수주가 이미 납품되었거나 이 조직의 미납 수주가 아닙니다.",
        "PRODUCTION_PLAN_CONFLICT",
      );
    for (const line of remaining)
      quantityByItem.set(line.itemId, line.quantity);
  }
  const activeLines =
    demand.kind === "SALES" && allowFulfilled
      ? demand.lines.filter((line) => quantityByItem.has(line.itemId))
      : demand.lines;
  if (demand.kind === "SALES" && activeLines.length !== quantityByItem.size)
    throw conflict(
      "수주 품목이 변경되었습니다. 새 계획을 등록하세요.",
      "PRODUCTION_PLAN_CONFLICT",
    );
  const products = activeLines.map((line) => {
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
  return {
    products: products.sort((a, b) =>
      a.bom.productId.localeCompare(b.bom.productId),
    ),
    bomRows,
  };
}

async function calculate(
  tx: ApprovalTx,
  orgId: string,
  plan: PlanSource,
  allowFulfilled = false,
) {
  await requireWarehouses(tx, orgId, [plan.sourceId, plan.targetId]);
  const selected = await selectedProducts(
    tx,
    orgId,
    plan.demand,
    allowFulfilled,
  );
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
    addQuantity(incoming, key(order.targetId, bom.productId), outstanding);
    for (const material of bom.materials)
      addQuantity(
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
      salesOrder: { id: salesDocuments.id, lines: salesDocuments.lines },
    })
    .from(plans)
    .innerJoin(salesDocuments, eq(plans.salesOrderId, salesDocuments.id))
    .where(
      and(
        eq(plans.orgId, orgId),
        eq(plans.status, "CONVERTED"),
        saleOrder(orgId),
      ),
    );
  const pending = await pendingSalesLines(
    tx,
    orgId,
    confirmed.map(({ salesOrder }) => salesOrder),
  );
  for (const other of confirmed) {
    if (other.id === plan.id) continue;
    const remaining = new Map(
      pending
        .get(other.salesOrder.id)
        ?.map((row) => [row.itemId, row.quantity]),
    );
    for (const product of other.calculation.products) {
      const outstanding = remaining.get(product.itemId);
      if (outstanding)
        addQuantity(
          committed,
          key(other.targetId, product.itemId),
          Qty.min(product.demand, outstanding),
        );
    }
  }

  function amounts(warehouse: string, item: string) {
    const bucket = key(warehouse, item);
    const onHand = quantityAt(stock, bucket);
    const arriving = quantityAt(incoming, bucket);
    const allocated = quantityAt(committed, bucket);
    return {
      onHand,
      incoming: arriving,
      committed: allocated,
      available: Qty.max(0, onHand.plus(arriving).minus(allocated)),
    };
  }
  return expandPlanning(
    selected.products,
    selected.bomRows,
    plan.demand.subassemblies ?? [],
    plan.sourceId,
    plan.targetId,
    amounts,
    (warehouseId, itemId, quantity) => {
      addQuantity(committed, key(warehouseId, itemId), quantity);
    },
    plan.demand.kind === "SALES" &&
      selected.products.length < plan.demand.lines.length,
  );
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
          const { calculation } = await calculate(tx, orgId, { ...input, id });
          const [row] = await tx
            .insert(plans)
            .values({ ...input, id, salesOrderId: orderId, calculation })
            .onConflictDoNothing()
            .returning({ id: plans.id });
          if (!row)
            throw conflict(
              "이미 등록된 계획 코드 또는 계획이 연결된 수주입니다.",
              "PRODUCTION_PLAN_CONFLICT",
            );
          return row;
        }
        const [plan] = await tx
          .select()
          .from(plans)
          .where(and(eq(plans.orgId, orgId), eq(plans.id, input.planId)));
        if (!plan) throw invalid("이 조직에 등록된 생산계획을 선택하세요.");
        if (plan.rowVersion !== input.rowVersion || plan.status !== "DRAFT")
          throw conflict(
            "생산계획 상태가 변경되었습니다. 다시 조회하세요.",
            "PRODUCTION_PLAN_CONFLICT",
          );
        const rowVersion = plan.rowVersion + 1;
        if (input.action === "cancel") {
          await tx
            .update(plans)
            .set({ status: "CANCELLED", rowVersion })
            .where(eq(plans.id, plan.id));
          return { id: plan.id };
        }
        const { calculation, work } = await calculate(tx, orgId, plan, true);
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
            "PRODUCTION_PLAN_CONFLICT",
          );
        const workOrderIds = [];
        for (const job of work) {
          const order = await createWorkOrder(tx, orgId, {
            planId: plan.id,
            code:
              "PL-" +
              plan.id.replaceAll("-", "") +
              "-" +
              (workOrderIds.length + 1),
            ...job,
            sourceId: plan.sourceId,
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
