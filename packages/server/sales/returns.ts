import { and, asc, desc, eq, inArray, isNull } from "drizzle-orm";
import type { SalesLine } from "../../contracts/sales";
import type {
  SalesReturnCommand,
  SalesReturnWorkspace,
} from "../../contracts/sales-return";
import type { ExecutionContext } from "../../core/authz";
import type { ApprovalTx } from "../approvals/service";

import { documentNumber } from "../../core/document-number";
import {
  inventoryLotMovements,
  inventoryLots,
  inventoryLotTracking,
} from "../manufacturing/lot-tables";
import { lockInventory, postSalesReturnStock } from "../manufacturing/service";
import { stockEntries, stockMovements } from "../manufacturing/tables";
import {
  InventoryNumber,
  valuationSettings,
} from "../manufacturing/valuation-post";
import { inventoryValuationMovements } from "../manufacturing/valuation-tables";
import { salesReturns, salesReturnLines } from "./return-tables";
import { salesDocuments } from "./tables";
import { conflict, invalid } from "../errors";

type Delivery = typeof salesDocuments.$inferSelect;
const quantity = (value: string) => new InventoryNumber(value);
const available = (total: string, used: string) =>
  InventoryNumber.max(0, quantity(total).minus(used)).toFixed();

export function unbilledReturns(
  tx: ApprovalTx,
  orgId: string,
  deliveryIds: string[],
) {
  return tx
    .select({
      deliveryId: salesReturns.deliveryId,
      itemId: salesReturnLines.itemId,
      quantity: salesReturnLines.quantity,
    })
    .from(salesReturnLines)
    .innerJoin(salesReturns, eq(salesReturns.id, salesReturnLines.returnId))
    .where(
      and(
        eq(salesReturns.orgId, orgId),
        inArray(salesReturns.deliveryId, deliveryIds),
        isNull(salesReturnLines.invoiceId),
      ),
    );
}

async function sourceFacts(tx: ApprovalTx, delivery: Delivery) {
  const { orgId } = delivery;
  const originals = await tx
    .select({
      id: stockMovements.id,
      itemId: stockMovements.itemId,
      quantity: stockMovements.quantity,
      amount: inventoryValuationMovements.amount,
    })
    .from(stockMovements)
    .innerJoin(stockEntries, eq(stockEntries.id, stockMovements.entryId))
    .leftJoin(
      inventoryValuationMovements,
      eq(inventoryValuationMovements.movementId, stockMovements.id),
    )
    .where(
      and(
        eq(stockEntries.orgId, orgId),
        eq(stockEntries.salesDeliveryId, delivery.id),
        eq(stockEntries.kind, "SALES_ISSUE"),
      ),
    );
  const invoices = await tx
    .select({
      id: salesDocuments.id,
      number: salesDocuments.number,
      lines: salesDocuments.lines,
    })
    .from(salesDocuments)
    .where(
      and(
        eq(salesDocuments.orgId, orgId),
        eq(salesDocuments.sourceId, delivery.id),
        eq(salesDocuments.kind, "invoice"),
      ),
    )
    .orderBy(asc(salesDocuments.number));
  const prior = await tx
    .select({ header: salesReturns, line: salesReturnLines })
    .from(salesReturns)
    .innerJoin(salesReturnLines, eq(salesReturnLines.returnId, salesReturns.id))
    .where(
      and(
        eq(salesReturns.orgId, orgId),
        eq(salesReturns.deliveryId, delivery.id),
      ),
    )
    .orderBy(desc(salesReturns.number), asc(salesReturnLines.id));
  const shippedLots = await tx
    .select({
      itemId: stockMovements.itemId,
      lotId: inventoryLotMovements.lotId,
      code: inventoryLots.code,
      quantity: inventoryLotMovements.quantity,
    })
    .from(inventoryLotMovements)
    .innerJoin(
      stockMovements,
      eq(stockMovements.id, inventoryLotMovements.movementId),
    )
    .innerJoin(inventoryLots, eq(inventoryLots.id, inventoryLotMovements.lotId))
    .where(
      inArray(
        inventoryLotMovements.movementId,
        originals.map((row) => row.id),
      ),
    );
  const returnedLots = await tx
    .select({
      itemId: stockMovements.itemId,
      lotId: inventoryLotMovements.lotId,
      quantity: inventoryLotMovements.quantity,
    })
    .from(inventoryLotMovements)
    .innerJoin(
      stockMovements,
      eq(stockMovements.id, inventoryLotMovements.movementId),
    )
    .innerJoin(
      salesReturns,
      eq(salesReturns.stockEntryId, stockMovements.entryId),
    )
    .where(
      and(
        eq(salesReturns.orgId, orgId),
        eq(salesReturns.deliveryId, delivery.id),
      ),
    );
  const tracked = await tx
    .select({ itemId: inventoryLotTracking.itemId })
    .from(inventoryLotTracking)
    .where(
      and(
        eq(inventoryLotTracking.orgId, orgId),
        inArray(
          inventoryLotTracking.itemId,
          delivery.lines.map((line) => line.itemId),
        ),
      ),
    );
  return { originals, invoices, prior, shippedLots, returnedLots, tracked };
}

type Facts = Awaited<ReturnType<typeof sourceFacts>>;
function lineBalance(row: SalesLine, facts: Facts) {
  const prior = facts.prior.filter(({ line }) => line.itemId === row.itemId);
  const sum = (rows: { quantity: string }[]) =>
    rows
      .reduce((acc, line) => acc.plus(line.quantity), quantity("0"))
      .toFixed();
  const returned = sum(prior.map(({ line }) => line));
  const billed = facts.invoices.flatMap((invoice) =>
    invoice.lines.flatMap((line) =>
      line.itemId === row.itemId ? [{ invoice, line }] : [],
    ),
  );
  const unbilled = available(
    row.quantity,
    sum([
      ...billed.map(({ line }) => line),
      ...prior.flatMap(({ line }) => (line.invoiceId === null ? [line] : [])),
    ]),
  );
  return {
    itemId: row.itemId,
    code: row.code,
    name: row.name,
    unit: row.unit,
    delivered: row.quantity,
    returned,
    returnable: available(row.quantity, returned),
    unbilled,
    invoices: billed.map(({ invoice, line }) => ({
      id: invoice.id,
      number: documentNumber("salesInvoice", invoice.number),
      returnable: available(
        line.quantity,
        sum(
          prior.flatMap(({ line }) =>
            line.invoiceId === invoice.id ? [line] : [],
          ),
        ),
      ),
    })),
    lots: facts.shippedLots
      .filter((lot) => lot.itemId === row.itemId)
      .map((lot) => ({
        lotId: lot.lotId,
        code: lot.code,
        quantity: available(
          quantity(lot.quantity).abs().toFixed(),
          sum(
            facts.returnedLots.filter(
              (entry) =>
                entry.itemId === row.itemId && entry.lotId === lot.lotId,
            ),
          ),
        ),
      }))
      .filter((lot) => lot.quantity !== "0"),
  };
}

export async function salesReturnWorkspace(
  tx: ApprovalTx,
  delivery: Delivery,
): Promise<SalesReturnWorkspace> {
  const facts = await sourceFacts(tx, delivery);
  const histories = new Map<string, SalesReturnWorkspace["returns"][number]>();
  for (const { header, line } of facts.prior) {
    const history = histories.get(header.id) ?? {
      id: header.id,
      number: documentNumber("salesReturn", header.number),
      warehouseId: header.warehouseId,
      reason: header.reason,
      createdAt: header.createdAt.toISOString(),
      lines: [],
    };
    history.lines.push({
      id: line.id,
      itemId: line.itemId,
      invoiceId: line.invoiceId,
      quantity: quantity(line.quantity).toFixed(),
    });
    histories.set(header.id, history);
  }
  return {
    lines: delivery.lines.map((row) => lineBalance(row, facts)),
    returns: [...histories.values()],
  };
}

export async function postSalesReturn(
  tx: ApprovalTx,
  ctx: ExecutionContext,
  actorId: string,
  delivery: Delivery,
  input: SalesReturnCommand,
) {
  const { orgId } = delivery;
  await lockInventory(tx, orgId);
  const facts = await sourceFacts(tx, delivery);
  const valued = Boolean(await valuationSettings(tx, orgId));
  const balances = new Map(
    delivery.lines.map((row) => [row.itemId, lineBalance(row, facts)]),
  );
  const quantities = new Map<string, InstanceType<typeof InventoryNumber>>();
  const prepared = [];
  for (const line of input.lines) {
    const balance = balances.get(line.itemId);
    const original = facts.originals.find((row) => row.itemId === line.itemId);
    if (
      !balance ||
      !original ||
      !quantity(original.quantity).eq(quantity(balance.delivered).neg())
    )
      throw conflict(
        "원납품 품목의 출고 수량을 확인할 수 없습니다.",
        "SALES_RETURN_CONFLICT",
      );
    const eligible =
      line.invoiceId === null
        ? balance.unbilled
        : balance.invoices.find((row) => row.id === line.invoiceId)?.returnable;
    if (eligible === undefined || quantity(line.quantity).gt(eligible))
      throw conflict(
        "원납품의 미청구 또는 선택한 원청구 반품 가능 수량을 초과했습니다.",
        "SALES_RETURN_CONFLICT",
      );
    const already = quantities.get(line.itemId) ?? quantity("0");
    const total = already.plus(line.quantity);
    if (total.gt(balance.returnable))
      throw conflict(
        "원납품의 남은 반품 수량을 초과했습니다.",
        "SALES_RETURN_CONFLICT",
      );
    if (valued && original.amount === null)
      throw conflict(
        "원출고 평가원가를 확인할 수 없습니다.",
        "SALES_RETURN_CONFLICT",
      );
    if (
      facts.tracked.some((row) => row.itemId === line.itemId) &&
      !facts.shippedLots.some((row) => row.itemId === line.itemId)
    )
      throw conflict(
        "로트 추적 개시 이전 출고의 원본 로트를 확인할 수 없습니다.",
        "SALES_RETURN_CONFLICT",
      );
    let cost: string | null = null;
    if (original.amount !== null) {
      const before = quantity(balance.returned).plus(already);
      const sourceCost = quantity(original.amount).abs();
      const cumulative = (n: InstanceType<typeof InventoryNumber>) =>
        sourceCost.times(n).div(balance.delivered).toDecimalPlaces(0);
      cost = cumulative(before.plus(line.quantity))
        .minus(cumulative(before))
        .toFixed();
    }
    quantities.set(line.itemId, total);
    prepared.push({ ...line, originalMovementId: original.id, cost });
  }
  for (const lot of input.lotAllocations ?? []) {
    const option = balances
      .get(lot.itemId)
      ?.lots.find((row) => row.lotId === lot.lotId);
    if (lot.warehouseId !== input.warehouseId || !quantities.has(lot.itemId))
      throw invalid("반품 품목과 창고에 맞춰 원납품 로트를 배부하세요.");
    if (!option || quantity(lot.quantity).gt(option.quantity))
      throw conflict(
        "원납품 로트의 남은 반품 수량을 초과했습니다.",
        "SALES_RETURN_CONFLICT",
      );
  }
  const entry = await postSalesReturnStock(
    tx,
    ctx,
    orgId,
    input.warehouseId,
    prepared,
    input.lotAllocations,
  );
  const [posted] = await tx
    .select({ createdAt: stockEntries.createdAt })
    .from(stockEntries)
    .where(eq(stockEntries.id, entry.id));
  const [header] = await tx
    .insert(salesReturns)
    .values({
      orgId,
      deliveryId: delivery.id,
      warehouseId: input.warehouseId,
      reason: input.reason,
      stockEntryId: entry.id,
      createdBy: actorId,
      createdAt: posted.createdAt,
    })
    .returning({ id: salesReturns.id, number: salesReturns.number });
  await tx
    .insert(salesReturnLines)
    .values(prepared.map((line) => ({ ...line, returnId: header.id })));
  return {
    id: header.id,
    number: documentNumber("salesReturn", header.number),
  };
}
