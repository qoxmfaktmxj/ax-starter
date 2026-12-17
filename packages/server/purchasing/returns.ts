import { randomUUID } from "node:crypto";
import { and, asc, desc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import {
  purchaseReturnCommand,
  type PurchaseReturnWorkspace,
} from "../../contracts/purchase-return";
import type { FinanceLine } from "../../contracts/finance";
import type { ExecutionContext } from "../../core/authz";
import { documentNumber } from "../../core/document-number";
import {
  purchaseReturnPostings,
  receiptReturnCost,
} from "../../core/purchasing-rfq";
import {
  approvalActor,
  approvalWrite,
  command,
  notFound,
  requireGrant,
  type ApprovalTx,
} from "../approvals/service";
import { ApiError } from "../auth/context";
import { db } from "../db";
import {
  approvalRequests,
  auditEvents,
  purchaseLines,
  purchaseOrders,
  purchaseReceipts,
} from "../db/schema";
import { validateInventoryAccounts } from "../finance/inventory";
import { createPostedJournal } from "../finance/service";
import {
  financeAccounts,
  financeJournals,
  financeOpenItems,
} from "../finance/tables";
import {
  inventoryLotMovements,
  inventoryLots,
  inventoryLotTracking,
} from "../manufacturing/lot-tables";
import {
  lockInventory,
  postPurchaseReturnStock,
} from "../manufacturing/service";
import {
  manufacturingWarehouses,
  stockEntries,
  stockMovements,
} from "../manufacturing/tables";
import {
  InventoryNumber,
  valuationSettings,
} from "../manufacturing/valuation-post";
import { businessDate } from "../../core/time-zone";
import { inventoryValuationMovements } from "../manufacturing/valuation-tables";
import { orderScope, poNumber } from "./service";
import { purchaseDebitNotes, purchaseReturns } from "./tables";
import { invalid } from "../errors";

const permission = "purchase.order.create";
const pageSize = 20;
const conflict = (code: string, message: string) =>
  new ApiError(409, code, message);

function returnScope(actor: Awaited<ReturnType<typeof approvalActor>>) {
  const scope = orderScope(actor);
  if (!scope) return undefined;
  return and(
    scope,
    or(isNull(stockEntries.id), eq(stockEntries.orgId, approvalRequests.orgId)),
  );
}

function receiptRows(tx: ApprovalTx) {
  return tx
    .select({
      id: purchaseReceipts.id,
      quantity: purchaseReceipts.quantity,
      receivedAt: purchaseReceipts.receivedAt,
      orgId: approvalRequests.orgId,
      organization: approvalRequests.organization,
      orderNumber: purchaseOrders.number,
      supplier: purchaseOrders.supplier,
      code: purchaseLines.code,
      name: purchaseLines.name,
      unit: purchaseLines.unit,
      entryId: stockEntries.id,
      entryOrgId: stockEntries.orgId,
      movementId: stockMovements.id,
      itemId: stockMovements.itemId,
      warehouseId: stockMovements.warehouseId,
      warehouse: manufacturingWarehouses.name,
      valuationAmount: inventoryValuationMovements.amount,
      invoiceId: financeOpenItems.id,
      invoiceReference: financeOpenItems.reference,
      invoiceUnitPrice: financeOpenItems.unitPrice,
      returned: sql<number>`(select coalesce(sum(${purchaseReturns.quantity}), 0)::int from ${purchaseReturns} where ${purchaseReturns.receiptId} = ${purchaseReceipts.id})`,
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
      stockEntries,
      eq(stockEntries.purchaseReceiptId, purchaseReceipts.id),
    )
    .leftJoin(stockMovements, eq(stockMovements.entryId, stockEntries.id))
    .leftJoin(
      manufacturingWarehouses,
      eq(manufacturingWarehouses.id, stockMovements.warehouseId),
    )
    .leftJoin(
      inventoryValuationMovements,
      eq(inventoryValuationMovements.movementId, stockMovements.id),
    )
    .leftJoin(
      financeOpenItems,
      eq(financeOpenItems.receiptId, purchaseReceipts.id),
    )
    .$dynamic();
}
type Receipt = Awaited<ReturnType<typeof receiptRows>>[number];

// 원입고 로트별 입고 수량에서 이 입고의 반품 출고 수량을 뺀 잔량.
async function receiptLots(tx: ApprovalTx, receipts: Receipt[]) {
  const movementIds = receipts.flatMap((row) =>
    row.movementId ? [row.movementId] : [],
  );
  if (!movementIds.length) return [];
  const received = await tx
    .select({
      movementId: inventoryLotMovements.movementId,
      lotId: inventoryLotMovements.lotId,
      code: inventoryLots.code,
      quantity: inventoryLotMovements.quantity,
    })
    .from(inventoryLotMovements)
    .innerJoin(inventoryLots, eq(inventoryLots.id, inventoryLotMovements.lotId))
    .where(inArray(inventoryLotMovements.movementId, movementIds))
    .orderBy(asc(inventoryLots.code));
  const returned = await tx
    .select({
      receiptId: purchaseReturns.receiptId,
      lotId: inventoryLotMovements.lotId,
      quantity: inventoryLotMovements.quantity,
    })
    .from(inventoryLotMovements)
    .innerJoin(
      stockMovements,
      eq(stockMovements.id, inventoryLotMovements.movementId),
    )
    .innerJoin(
      purchaseReturns,
      eq(purchaseReturns.stockEntryId, stockMovements.entryId),
    )
    .where(
      inArray(
        purchaseReturns.receiptId,
        receipts.map((row) => row.id),
      ),
    );
  return received.map((lot) => {
    const receiptId = receipts.find(
      (row) => row.movementId === lot.movementId,
    )!.id;
    const used = returned
      .filter((row) => row.receiptId === receiptId && row.lotId === lot.lotId)
      .reduce(
        (sum, row) => sum.plus(new InventoryNumber(row.quantity).abs()),
        new InventoryNumber(0),
      );
    return {
      receiptId,
      lotId: lot.lotId,
      code: lot.code,
      returnable: new InventoryNumber(lot.quantity).minus(used).toFixed(),
    };
  });
}

export function purchaseReturnWorkspace(
  ctx: ExecutionContext,
  page: number,
): Promise<PurchaseReturnWorkspace> {
  return db.transaction(
    async (tx) => {
      const actor = await approvalActor(tx, ctx);
      requireGrant(ctx, actor, permission);
      const rows = await receiptRows(tx)
        .where(returnScope(actor))
        .orderBy(desc(purchaseReceipts.receivedAt), desc(purchaseReceipts.id))
        .limit(pageSize + 1)
        .offset((page - 1) * pageSize);
      const visible = rows.slice(0, pageSize);
      const lots = await receiptLots(tx, visible);
      const history = visible.length
        ? await tx
            .select({ header: purchaseReturns, note: purchaseDebitNotes })
            .from(purchaseReturns)
            .leftJoin(
              purchaseDebitNotes,
              eq(purchaseDebitNotes.returnId, purchaseReturns.id),
            )
            .where(
              inArray(
                purchaseReturns.receiptId,
                visible.map((row) => row.id),
              ),
            )
            .orderBy(desc(purchaseReturns.number))
        : [];
      return {
        rows: visible.map((row) => ({
          receiptId: row.id,
          receivedAt: row.receivedAt.toISOString(),
          orderNumber: poNumber(row.orderNumber),
          supplier: row.supplier,
          organization: row.organization,
          code: row.code,
          name: row.name,
          unit: row.unit,
          received: row.quantity,
          returned: row.returned,
          returnable: row.quantity - row.returned,
          posted: row.entryId !== null,
          warehouse: row.warehouse,
          valuationAmount: row.valuationAmount,
          invoice:
            row.invoiceId && row.invoiceUnitPrice
              ? {
                  id: row.invoiceId,
                  reference: row.invoiceReference ?? "",
                  unitPrice: row.invoiceUnitPrice,
                }
              : null,
          lots: lots
            .filter((lot) => lot.receiptId === row.id)
            .map(({ lotId, code, returnable }) => ({
              lotId,
              code,
              returnable,
            })),
        })),
        hasNext: rows.length > pageSize,
        returns: history.map(({ header, note }) => ({
          id: header.id,
          number: documentNumber("purchaseReturn", header.number),
          receiptId: header.receiptId,
          quantity: header.quantity,
          cost: header.cost,
          reason: header.reason,
          createdAt: header.createdAt.toISOString(),
          debitNote: note
            ? { id: note.id, amount: note.amount, applied: note.applied }
            : null,
        })),
      };
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}

export async function postPurchaseReturn(ctx: ExecutionContext, body: unknown) {
  const input = purchaseReturnCommand.parse(body);
  const operation = "purchase.return.create";
  return approvalWrite(ctx, operation, async (tx, actor) => {
    requireGrant(ctx, actor, permission);
    const [scoped] = await receiptRows(tx).where(
      and(
        eq(purchaseReceipts.id, input.receiptId),
        eq(approvalRequests.status, "APPROVED"),
        returnScope(actor),
      ),
    );
    if (!scoped) throw notFound();
    return command(
      tx,
      ctx,
      actor,
      operation,
      input.requestId,
      input,
      async () => {
        // 같은 조직의 입고 평가, 매입 청구, 반품을 직렬화한 뒤 최신 잔량을 다시 읽는다.
        const lockedOrgId = scoped.entryOrgId ?? scoped.orgId;
        await lockInventory(tx, lockedOrgId);
        const [receipt] = await receiptRows(tx)
          .where(
            and(
              eq(purchaseReceipts.id, input.receiptId),
              eq(approvalRequests.status, "APPROVED"),
              returnScope(actor),
            ),
          )
          .for("update", { of: purchaseReceipts });
        if (!receipt) throw notFound();
        if (
          !receipt.entryId ||
          !receipt.entryOrgId ||
          !receipt.itemId ||
          !receipt.warehouseId
        )
          throw conflict(
            "RETURN_NOT_POSTED",
            "재고에 반영한 구매 입고만 반품할 수 있습니다.",
          );
        const orgId = receipt.entryOrgId;
        if (orgId !== lockedOrgId) throw notFound();
        const returnable = receipt.quantity - receipt.returned;
        if (input.quantity > returnable)
          throw conflict(
            "RETURN_EXCEEDS_RECEIPT",
            "반품 가능 수량이 변경되었습니다. 입고 수량에서 반품한 수량을 뺀 잔량을 확인하세요.",
          );
        const valued = Boolean(await valuationSettings(tx, orgId));
        if (valued && receipt.valuationAmount === null)
          throw conflict(
            "RETURN_COST_UNKNOWN",
            "원입고 평가원가를 확인할 수 없습니다.",
          );
        const [tracked] = await tx
          .select({ itemId: inventoryLotTracking.itemId })
          .from(inventoryLotTracking)
          .where(
            and(
              eq(inventoryLotTracking.orgId, orgId),
              eq(inventoryLotTracking.itemId, receipt.itemId),
            ),
          );
        const lots = tracked ? await receiptLots(tx, [receipt]) : [];
        if (!tracked && input.lotAllocations)
          throw invalid("로트 추적 품목이 아니면 로트를 배부할 수 없습니다.");
        if (tracked) {
          if (!lots.length)
            throw conflict(
              "RETURN_LOT_UNKNOWN",
              "로트 추적 개시 이전 입고의 원본 로트를 확인할 수 없습니다.",
            );
          const allocations = input.lotAllocations ?? [];
          const total = allocations.reduce(
            (sum, row) => sum.plus(row.quantity),
            new InventoryNumber(0),
          );
          if (!total.eq(input.quantity))
            throw invalid("반품 수량만큼 원입고 로트를 배부하세요.");
          for (const row of allocations) {
            const lot = lots.find((entry) => entry.lotId === row.lotId);
            if (!lot || new InventoryNumber(row.quantity).gt(lot.returnable))
              throw conflict(
                "RETURN_EXCEEDS_LOT",
                "원입고 로트의 반품 가능 수량을 초과했습니다.",
              );
          }
        }
        const cost =
          receipt.valuationAmount === null
            ? null
            : receiptReturnCost(
                new InventoryNumber(receipt.valuationAmount).abs().toFixed(),
                receipt.quantity,
                receipt.returned,
                input.quantity,
              );
        const [invoice] = receipt.invoiceId
          ? await tx
              .select({ item: financeOpenItems, journal: financeJournals })
              .from(financeOpenItems)
              .innerJoin(
                financeJournals,
                eq(financeJournals.id, financeOpenItems.id),
              )
              .where(eq(financeOpenItems.id, receipt.invoiceId))
              .for("update", { of: financeOpenItems })
          : [];
        const entry = await postPurchaseReturnStock(
          tx,
          ctx,
          orgId,
          {
            itemId: receipt.itemId,
            warehouseId: receipt.warehouseId,
            quantity: input.quantity,
            cost,
          },
          input.lotAllocations?.map((row) => ({
            ...row,
            itemId: receipt.itemId!,
            warehouseId: receipt.warehouseId!,
            direction: "OUT" as const,
          })),
        );
        const [posted] = await tx
          .select({ createdAt: stockEntries.createdAt })
          .from(stockEntries)
          .where(eq(stockEntries.id, entry.id));
        const [header] = await tx
          .insert(purchaseReturns)
          .values({
            orgId,
            receiptId: receipt.id,
            itemId: receipt.itemId,
            warehouseId: receipt.warehouseId,
            stockEntryId: entry.id,
            invoiceId: invoice?.item.id ?? null,
            quantity: input.quantity,
            cost,
            reason: input.reason,
            createdBy: actor.id,
            createdAt: posted.createdAt,
          })
          .returning({
            id: purchaseReturns.id,
            number: purchaseReturns.number,
          });
        const number = documentNumber("purchaseReturn", header.number);
        let debitNoteId: string | null = null;
        if (invoice) {
          const { item, journal } = invoice;
          const postingDate = businessDate(posted.createdAt);
          if (postingDate < journal.postingDate)
            throw invalid("원청구일 이후에 반품 채무 감소를 기록하세요.");
          const plan = purchaseReturnPostings({
            quantity: input.quantity,
            receiptCost: cost ?? "0",
            inventoryRelief: cost ?? "0",
            invoiceUnitPrice: item.unitPrice!,
            invoiceOpen: (
              BigInt(item.amount) -
              BigInt(item.paid) -
              BigInt(item.credited)
            ).toString(),
          }).debitNote!;
          const [payableAccount] = await tx
            .select()
            .from(financeAccounts)
            .where(eq(financeAccounts.id, item.accountId))
            .for("share");
          if (!payableAccount?.active)
            throw invalid(
              "청구에 사용한 매입채무 계정의 사용 상태를 확인하세요.",
            );
          const lines: FinanceLine[] = [
            { accountId: item.accountId, debit: plan.payable, credit: "0" },
          ];
          if (cost !== null) {
            // 평가 입고의 원청구는 미청구매입과 가격차이로 전기했으므로 같은 계정으로 되돌린다.
            const settings = await valuationSettings(tx, orgId);
            const accounts = {
              receivedNotBilledAccountId: settings.receivedNotBilledAccountId,
              priceVarianceAccountId: settings.priceVarianceAccountId,
            };
            await validateInventoryAccounts(tx, accounts);
            const variance = BigInt(plan.variance);
            if (plan.clearing !== "0")
              lines.push({
                accountId: accounts.receivedNotBilledAccountId,
                debit: "0",
                credit: plan.clearing,
              });
            if (variance !== 0n)
              lines.push({
                accountId: accounts.priceVarianceAccountId,
                debit: variance < 0n ? (-variance).toString() : "0",
                credit: variance > 0n ? variance.toString() : "0",
              });
          } else {
            const original = journal.lines.find(
              (line) => line.debit !== "0" && line.accountId !== item.accountId,
            );
            if (!original)
              throw conflict(
                "RETURN_INVOICE_UNKNOWN",
                "원청구의 차변 계정을 확인할 수 없습니다.",
              );
            lines.push({
              accountId: original.accountId,
              debit: "0",
              credit: plan.payable,
            });
          }
          const note = await createPostedJournal(
            tx,
            {
              id: randomUUID(),
              postingDate,
              description: "매입 반품 " + number + " / " + item.reference,
            },
            lines,
          );
          await tx.insert(purchaseDebitNotes).values({
            id: note.id,
            returnId: header.id,
            invoiceId: item.id,
            quantity: input.quantity,
            unitPrice: item.unitPrice!,
            amount: plan.payable,
            applied: plan.applied,
          });
          await tx
            .update(financeOpenItems)
            .set({
              credited: (
                BigInt(item.credited) + BigInt(plan.applied)
              ).toString(),
              rowVersion: item.rowVersion + 1,
            })
            .where(eq(financeOpenItems.id, item.id));
          await tx.insert(auditEvents).values({
            actorId: actor.id,
            correlationId: ctx.correlationId,
            action: "purchase.return.debit-note",
            outcome: "SUCCESS",
            subjectIds: [note.id, header.id, item.id],
            changedFields: ["ledger", "credited"],
            source: "web",
          });
          debitNoteId = note.id;
        }
        return { id: header.id, number, debitNoteId };
      },
      ["quantity", "stock", "ledger"],
    );
  });
}
