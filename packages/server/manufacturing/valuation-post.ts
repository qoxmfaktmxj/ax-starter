import Decimal from "decimal.js";
import { and, eq, sql } from "drizzle-orm";
import type { ReceiptValuation } from "../../contracts/inventory-valuation";
import type { StockMovementKind } from "../../contracts/manufacturing";
import type { ApprovalTx } from "../approvals/service";
import { ApiError } from "../auth/context";
import { postInventoryAccounting } from "../finance/inventory";
import { assertFinancePostingOpen } from "../finance/posting-period";
import type { ExecutionContext } from "../../core/authz";
import { businessDate } from "../../core/time-zone";
import { stockMovements } from "./tables";
import {
  inventoryValuationBalances as balances,
  inventoryValuationMovements as values,
  inventoryValuationSettings as settings,
} from "./valuation-tables";
import { conflict } from "../errors";

export const InventoryNumber = Decimal.clone({
  precision: 72,
  rounding: Decimal.ROUND_HALF_UP,
});
const invalid = (message: string) =>
  new ApiError(400, "INVALID_INVENTORY_VALUATION", message);
type Balance = { quantity: string; amount: string };
type Leg = {
  id: string;
  itemId: string;
  warehouseId: string;
  quantity: string;
};

export async function valuationSettings(tx: ApprovalTx, orgId: string) {
  const [row] = await tx
    .select()
    .from(settings)
    .where(eq(settings.orgId, orgId));
  return row;
}

// The quantity and value ledgers own the same organization transaction lock.
export async function postInventoryValuation(
  tx: ApprovalTx,
  ctx: ExecutionContext,
  orgId: string,
  entry: { id: string; kind: StockMovementKind; createdAt: Date },
  legs: Leg[],
  receipt?: ReceiptValuation,
  returnCosts?: ReadonlyMap<string, string>,
  lossAccountId?: string,
) {
  const config = await valuationSettings(tx, orgId);
  const receivesCost =
    entry.kind === "RECEIPT" || entry.kind === "PURCHASE_RECEIPT";
  const postingDate = businessDate(entry.createdAt);
  const returning = entry.kind === "SALES_RETURN";
  const purchaseReturn = entry.kind === "PURCHASE_RETURN";
  if (!config) {
    if (receipt || lossAccountId)
      throw invalid("먼저 이 조직의 재고평가를 개시하세요.");
    if (returning || purchaseReturn)
      await assertFinancePostingOpen(tx, postingDate);
    return;
  }
  if (receivesCost && !receipt) throw invalid("입고 단가와 근거를 입력하세요.");
  if (!receivesCost && receipt)
    throw invalid("이 수불 유형에는 입고 단가를 입력할 수 없습니다.");
  if (postingDate < config.openedDate)
    throw conflict(
      "재고평가 개시일 이전에는 평가 전기할 수 없습니다.",
      "INVENTORY_VALUATION_CONFLICT",
    );

  const outgoingByItem = new Map<string, Decimal>();
  let outgoing = new InventoryNumber(0);
  let incoming = new InventoryNumber(0);
  let clearing = new InventoryNumber(0);
  const computed: (typeof values.$inferInsert)[] = [];
  async function record(
    leg: Leg,
    before: Balance,
    change: Decimal,
    value: Decimal,
  ) {
    const quantity = new InventoryNumber(before.quantity).plus(change);
    const amount = new InventoryNumber(before.amount).plus(value);
    if (
      quantity.isNegative() ||
      amount.isNegative() ||
      (quantity.isZero() && !amount.isZero())
    )
      throw conflict(
        "평가 잔액이 수량 원장과 일치하지 않습니다.",
        "INVENTORY_VALUATION_CONFLICT",
      );
    const next = {
      orgId,
      itemId: leg.itemId,
      warehouseId: leg.warehouseId,
      quantity: quantity.toFixed(),
      amount: amount.toFixed(),
    };
    await tx
      .insert(balances)
      .values(next)
      .onConflictDoUpdate({
        target: [balances.orgId, balances.itemId, balances.warehouseId],
        set: { quantity: next.quantity, amount: next.amount },
      });
    computed.push({
      movementId: leg.id,
      orgId,
      amount: value.toFixed(),
      quantityAfter: next.quantity,
      amountAfter: next.amount,
      reference: receipt?.reference,
      inputUnitCost: receipt?.unitCost,
    });
  }
  async function balance(leg: Leg) {
    const [row] = await tx
      .select({ quantity: balances.quantity, amount: balances.amount })
      .from(balances)
      .where(
        and(
          eq(balances.orgId, orgId),
          eq(balances.itemId, leg.itemId),
          eq(balances.warehouseId, leg.warehouseId),
        ),
      );
    return row ?? { quantity: "0", amount: "0" };
  }

  const inward = legs.filter((leg) =>
    new InventoryNumber(leg.quantity).isPositive(),
  );
  if (
    !receivesCost &&
    ["PRODUCTION", "SUBCONTRACT_RECEIPT", "REWORK"].includes(entry.kind) &&
    inward.length !== 1
  )
    throw invalid("생산 또는 외주 입고 전표에는 완제품 한 행이 필요합니다.");
  for (const leg of legs) {
    const change = new InventoryNumber(leg.quantity);
    if (!change.isNegative()) continue;
    const before = await balance(leg);
    const amount = new InventoryNumber(before.amount);
    const quantity = new InventoryNumber(before.quantity);
    if (quantity.lt(change.abs()))
      throw conflict(
        "평가 잔액과 실제 재고 수량을 대사하세요.",
        "INVENTORY_VALUATION_CONFLICT",
      );
    let cost = quantity.eq(change.abs())
      ? amount
      : amount.times(change.abs()).div(quantity).toDecimalPlaces(0);
    // 구매 반품은 원입고 평가액으로 환원한다. 잔량이 비거나 평가액이 모자라면 남은 금액만 줄이고 차액은 가격차이로 보낸다.
    if (purchaseReturn) {
      const restored = returnCosts?.get(leg.itemId);
      if (restored === undefined)
        throw conflict(
          "원입고 평가원가를 확인할 수 없습니다.",
          "INVENTORY_VALUATION_CONFLICT",
        );
      clearing = clearing.plus(restored);
      if (!quantity.eq(change.abs()))
        cost = InventoryNumber.min(amount, restored);
    }
    outgoing = outgoing.plus(cost);
    outgoingByItem.set(
      leg.itemId,
      (outgoingByItem.get(leg.itemId) ?? new InventoryNumber(0)).plus(cost),
    );
    await record(leg, before, change, cost.neg());
  }
  for (const leg of inward) {
    const change = new InventoryNumber(leg.quantity);
    let value: Decimal;
    if (receipt) {
      value = new InventoryNumber(receipt.unitCost)
        .times(change)
        .toDecimalPlaces(0);
      if (value.isZero() && !receipt.zeroCost)
        throw invalid(
          "입고 수량과 단가로 계산한 재고금액은 1원 이상이어야 합니다.",
        );
    } else if (returning) {
      const restored = returnCosts?.get(leg.itemId);
      if (restored === undefined)
        throw conflict(
          "원출고 평가원가를 확인할 수 없습니다.",
          "INVENTORY_VALUATION_CONFLICT",
        );
      value = new InventoryNumber(restored);
    } else if (
      [
        "TRANSFER",
        "SUBCONTRACT_SEND",
        "QUARANTINE",
        "QUARANTINE_RELEASE",
      ].includes(entry.kind)
    ) {
      const cost = outgoingByItem.get(leg.itemId);
      if (!cost)
        throw conflict(
          "이동 입고와 대응하는 출고 원가가 없습니다.",
          "INVENTORY_VALUATION_CONFLICT",
        );
      outgoingByItem.delete(leg.itemId);
      value = cost;
    } else value = outgoing;
    incoming = incoming.plus(value);
    await record(leg, await balance(leg), change, value);
  }

  const kind =
    entry.kind === "SALES_ISSUE"
      ? "SALE"
      : returning
        ? "SALE_RETURN"
        : purchaseReturn
          ? "PURCHASE_RETURN"
          : entry.kind === "SCRAP" ||
              entry.kind === "ISSUE" ||
              entry.kind === "RECEIPT" ||
              entry.kind === "PURCHASE_RECEIPT"
            ? entry.kind
            : "NO_GL";
  if (kind === "NO_GL" && !incoming.eq(outgoing))
    throw conflict(
      "입출고 원가 합계가 일치하지 않습니다.",
      "INVENTORY_VALUATION_CONFLICT",
    );
  const touched = new Map(
    legs.map((leg) => [leg.itemId + leg.warehouseId, leg]),
  );
  for (const leg of touched.values()) {
    const [actual] = await tx
      .select({
        quantity: sql<string>`coalesce(sum(${stockMovements.quantity}), 0)`,
      })
      .from(stockMovements)
      .where(
        and(
          eq(stockMovements.itemId, leg.itemId),
          eq(stockMovements.warehouseId, leg.warehouseId),
        ),
      );
    if (!new InventoryNumber(actual.quantity).eq((await balance(leg)).quantity))
      throw conflict(
        "평가 잔액과 실제 재고 수량을 대사하세요.",
        "INVENTORY_VALUATION_CONFLICT",
      );
  }
  const journal = await postInventoryAccounting(tx, ctx, {
    id: entry.id,
    postingDate,
    description: "재고평가 " + entry.kind + " " + entry.id,
    kind,
    amount: (receivesCost || returning ? incoming : outgoing).toFixed(),
    accounts: config,
    lossAccountId,
    clearingAmount: purchaseReturn ? clearing.toFixed() : undefined,
  });
  await tx
    .insert(values)
    .values(computed.map((row) => ({ ...row, journalId: journal?.id })));
}
