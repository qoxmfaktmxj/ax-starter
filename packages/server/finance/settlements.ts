import { randomUUID } from "node:crypto";
import { and, desc, eq, isNull, or, sql } from "drizzle-orm";
import { z } from "zod";
import {
  financePurchaseInvoice,
  financeSettle,
  type FinanceOpenItems,
  type FinanceReceipts,
  type FinanceSettlement,
} from "../../contracts/finance";
import type { ExecutionContext } from "../../core/authz";
import { documentNumber } from "../../core/document-number";
import {
  approvalActor,
  approvalWrite,
  command,
  conflict,
  type ApprovalTx,
} from "../approvals/service";
import { ApiError } from "../auth/context";
import { db } from "../db";
import {
  approvalRequests,
  purchaseLines,
  purchaseOrders,
  purchaseReceipts,
} from "../db/schema";
import { lockInventory } from "../manufacturing/service";
import { stockEntries, stockMovements } from "../manufacturing/tables";
import {
  inventoryValuationMovements,
  inventoryValuationSettings,
} from "../manufacturing/valuation-tables";
import { purchaseReturns } from "../purchasing/tables";
import { inventoryInvoiceLines, validateInventoryAccounts } from "./inventory";
import { assertFinancePostingOpen } from "./posting-period";
import {
  assertInventoryAccountsUnrestricted,
  authorize,
  cashCode,
  createPostedJournal,
  journalNumber,
  pageNumber,
  pageSize,
  payableCode,
  receivableCode,
} from "./service";
import {
  financeAccounts as accounts,
  financeJournals as journals,
  financeOpenItems as items,
  financeSettlements as settlements,
} from "./tables";

const invalid = (message: string) => new ApiError(422, "VALIDATION", message);
const seoulDate = new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Seoul" });
const receiptFields = {
  id: purchaseReceipts.id,
  orderSequence: purchaseOrders.number,
  supplierId: purchaseOrders.supplierId,
  supplier: purchaseOrders.supplier,
  itemName: purchaseLines.name,
  quantity: purchaseReceipts.quantity,
  receivedAt: purchaseReceipts.receivedAt,
  valuedOrg: inventoryValuationSettings.orgId,
  valuedAmount: inventoryValuationMovements.amount,
  valuedDate: stockEntries.createdAt,
  receivedNotBilledAccountId:
    inventoryValuationSettings.receivedNotBilledAccountId,
  priceVarianceAccountId: inventoryValuationSettings.priceVarianceAccountId,
  // 청구 전 구매 반품은 청구할 수량과 미청구매입 상계액을 줄인다.
  returnedQuantity: sql<number>`(select coalesce(sum(${purchaseReturns.quantity}), 0)::int from ${purchaseReturns} where ${purchaseReturns.receiptId} = ${purchaseReceipts.id} and ${purchaseReturns.invoiceId} is null)`,
  returnedCost: sql<string>`(select coalesce(sum(${purchaseReturns.cost}), 0)::text from ${purchaseReturns} where ${purchaseReturns.receiptId} = ${purchaseReceipts.id} and ${purchaseReturns.invoiceId} is null)`,
};
const netValuation = (amount: string | null, returned: string) =>
  amount === null ? null : (BigInt(amount) - BigInt(returned)).toString();

function receiptRows(tx: ApprovalTx) {
  return tx
    .select(receiptFields)
    .from(purchaseReceipts)
    .innerJoin(purchaseOrders, eq(purchaseReceipts.orderId, purchaseOrders.id))
    .innerJoin(
      approvalRequests,
      eq(approvalRequests.id, purchaseOrders.approvalId),
    )
    .innerJoin(
      purchaseLines,
      and(
        eq(purchaseOrders.approvalId, purchaseLines.approvalId),
        eq(purchaseReceipts.sourceLineId, purchaseLines.sourceLineId),
      ),
    )
    .leftJoin(
      inventoryValuationSettings,
      eq(inventoryValuationSettings.orgId, approvalRequests.orgId),
    )
    .leftJoin(
      stockEntries,
      eq(stockEntries.purchaseReceiptId, purchaseReceipts.id),
    )
    .leftJoin(stockMovements, eq(stockMovements.entryId, stockEntries.id))
    .leftJoin(
      inventoryValuationMovements,
      eq(inventoryValuationMovements.movementId, stockMovements.id),
    );
}

export async function billableFinanceReceipts(
  ctx: ExecutionContext,
  rawPage: unknown,
): Promise<FinanceReceipts> {
  return db.transaction(async (tx) => {
    authorize(ctx, await approvalActor(tx, ctx));
    const page = pageNumber.parse(rawPage);
    const rows = await receiptRows(tx)
      .leftJoin(items, eq(items.receiptId, purchaseReceipts.id))
      .where(
        and(
          isNull(items.id),
          sql`${purchaseReceipts.quantity} > ${receiptFields.returnedQuantity}`,
        ),
      )
      .orderBy(desc(purchaseReceipts.receivedAt), purchaseReceipts.id)
      .limit(pageSize + 1)
      .offset((page - 1) * pageSize);
    return {
      rows: rows
        .slice(0, pageSize)
        .map(
          ({
            id,
            orderSequence,
            supplier,
            itemName,
            quantity,
            receivedAt,
            valuedOrg,
            valuedAmount,
            valuedDate,
            returnedQuantity,
            returnedCost,
          }) => ({
            id,
            orderNumber: documentNumber("purchaseOrder", orderSequence),
            supplier,
            itemName,
            quantity: quantity - returnedQuantity,
            receivedDate: seoulDate.format(receivedAt),
            valuationStatus:
              valuedAmount !== null
                ? "VALUED"
                : valuedOrg
                  ? "WAITING"
                  : "LEGACY",
            valuationAmount: netValuation(valuedAmount, returnedCost),
            valuationDate:
              valuedAmount !== null && valuedDate
                ? seoulDate.format(valuedDate)
                : null,
          }),
        ),
      hasNext: rows.length > pageSize,
    };
  });
}

export async function postPurchaseInvoice(
  ctx: ExecutionContext,
  body: unknown,
) {
  return approvalWrite(ctx, "finance.purchase.invoice", async (tx, actor) => {
    authorize(ctx, actor);
    const input = financePurchaseInvoice.parse(body);
    return command(
      tx,
      ctx,
      actor,
      "finance.purchase.invoice",
      input.requestId,
      input,
      async () => {
        const [source] = await tx
          .select({ orgId: approvalRequests.orgId })
          .from(purchaseReceipts)
          .innerJoin(
            purchaseOrders,
            eq(purchaseOrders.id, purchaseReceipts.orderId),
          )
          .innerJoin(
            approvalRequests,
            eq(approvalRequests.id, purchaseOrders.approvalId),
          )
          .where(eq(purchaseReceipts.id, input.receiptId));
        if (!source)
          throw new ApiError(404, "NOT_FOUND", "입고 행을 찾을 수 없습니다.");
        await lockInventory(tx, source.orgId);
        const [receipt] = await receiptRows(tx)
          .where(eq(purchaseReceipts.id, input.receiptId))
          .for("update", { of: purchaseReceipts });
        if (!receipt)
          throw new ApiError(404, "NOT_FOUND", "입고 행을 찾을 수 없습니다.");
        const [existing] = await tx
          .select({ id: items.id })
          .from(items)
          .where(eq(items.receiptId, receipt.id));
        if (existing)
          throw new ApiError(
            409,
            "ALREADY_BILLED",
            "이미 청구를 등록한 입고 행입니다.",
          );
        if (input.postingDate < seoulDate.format(receipt.receivedAt))
          throw invalid("매입 청구일은 입고일과 같거나 이후여야 합니다.");
        if (receipt.valuedOrg && receipt.valuedAmount === null)
          throw invalid("이 조직의 구매 입고를 재고평가에 먼저 반영하세요.");
        if (
          receipt.valuedAmount !== null &&
          receipt.valuedDate &&
          input.postingDate < seoulDate.format(receipt.valuedDate)
        )
          throw invalid("매입 청구일은 입고 평가일과 같거나 이후여야 합니다.");
        await assertFinancePostingOpen(tx, input.postingDate);
        const accountRows = await tx
          .select()
          .from(accounts)
          .where(
            or(
              input.accountId ? eq(accounts.id, input.accountId) : undefined,
              eq(accounts.code, payableCode),
            ),
          )
          .orderBy(accounts.id)
          .for("share");
        const debit = accountRows.find(
          (account) => account.id === input.accountId,
        );
        const credit = accountRows.find(
          (account) => account.code === payableCode,
        );
        if (!credit?.active || credit.type !== "LIABILITY")
          throw invalid("매입채무(2100) 계정의 사용 상태와 분류를 확인하세요.");
        const billable = receipt.quantity - receipt.returnedQuantity;
        if (billable <= 0)
          throw new ApiError(
            409,
            "ALREADY_RETURNED",
            "전량 반품한 입고 행은 청구할 수 없습니다.",
          );
        const amount = (BigInt(billable) * BigInt(input.unitPrice)).toString();
        let lines;
        if (
          receipt.valuedAmount !== null &&
          receipt.receivedNotBilledAccountId &&
          receipt.priceVarianceAccountId
        ) {
          if (input.accountId)
            throw invalid(
              "평가 입고의 매입 청구는 미청구매입과 가격차이 계정으로 전기합니다.",
            );
          const stockAccounts = {
            receivedNotBilledAccountId: receipt.receivedNotBilledAccountId,
            priceVarianceAccountId: receipt.priceVarianceAccountId,
          };
          await validateInventoryAccounts(tx, stockAccounts);
          lines = inventoryInvoiceLines({
            ...stockAccounts,
            payableAccountId: credit.id,
            amount,
            receiptAmount: netValuation(
              receipt.valuedAmount,
              receipt.returnedCost,
            )!,
          });
        } else {
          if (
            !debit?.active ||
            !["ASSET", "EXPENSE"].includes(debit.type) ||
            debit.isBank ||
            [cashCode, receivableCode].includes(debit.code)
          )
            throw invalid("매입 청구의 자산 또는 비용 계정을 선택하세요.");
          await assertInventoryAccountsUnrestricted(tx, [debit.id]);
          lines = [
            { accountId: debit.id, debit: amount, credit: "0" },
            { accountId: credit.id, debit: "0", credit: amount },
          ];
        }
        const journal = await createPostedJournal(
          tx,
          {
            id: randomUUID(),
            postingDate: input.postingDate,
            description: "매입 청구 " + input.reference,
          },
          lines,
        );
        await tx.insert(items).values({
          id: journal.id,
          side: "AP",
          receiptId: receipt.id,
          partyId: receipt.supplierId,
          partyName: receipt.supplier,
          reference: input.reference,
          accountId: credit.id,
          amount,
          unitPrice: input.unitPrice,
        });
        return { id: journal.id, number: journal.number, amount };
      },
      ["invoice", "ledger"],
    );
  });
}

export async function financeOpenItemList(
  ctx: ExecutionContext,
  filter: unknown,
): Promise<FinanceOpenItems> {
  return db.transaction(async (tx) => {
    authorize(ctx, await approvalActor(tx, ctx));
    const { side, page, openOnly } = z
      .object({
        side: z.enum(["AR", "AP"]).optional(),
        page: pageNumber,
        openOnly: z.enum(["true", "false"]).optional(),
      })
      .parse(filter);
    const rows = await tx
      .select({
        id: items.id,
        side: items.side,
        reference: items.reference,
        partyName: items.partyName,
        amount: items.amount,
        paid: items.paid,
        credited: items.credited,
        rowVersion: items.rowVersion,
        postingDate: journals.postingDate,
        sequence: journals.sequence,
      })
      .from(items)
      .innerJoin(journals, eq(items.id, journals.id))
      .where(
        and(
          side ? eq(items.side, side) : undefined,
          openOnly === "true"
            ? sql`${items.paid} + ${items.credited} < ${items.amount}`
            : undefined,
        ),
      )
      .orderBy(desc(journals.postingDate), desc(journals.sequence))
      .limit(pageSize + 1)
      .offset((page - 1) * pageSize);
    return {
      rows: rows.slice(0, pageSize).map(({ sequence, ...row }) => ({
        ...row,
        number: journalNumber(sequence),
        balance: (
          BigInt(row.amount) -
          BigInt(row.paid) -
          BigInt(row.credited)
        ).toString(),
      })),
      hasNext: rows.length > pageSize,
    };
  });
}

export async function financeSettlementHistory(
  ctx: ExecutionContext,
  rawId: unknown,
): Promise<FinanceSettlement[]> {
  return db.transaction(async (tx) => {
    authorize(ctx, await approvalActor(tx, ctx));
    const id = z.uuid().parse(rawId);
    const rows = await tx
      .select({
        id: settlements.id,
        amount: settlements.amount,
        sequence: journals.sequence,
        postingDate: journals.postingDate,
        description: journals.description,
      })
      .from(settlements)
      .innerJoin(journals, eq(settlements.id, journals.id))
      .where(eq(settlements.itemId, id))
      .orderBy(desc(journals.postingDate), desc(journals.sequence));
    return rows.map(({ sequence, ...row }) => ({
      ...row,
      number: journalNumber(sequence),
    }));
  });
}

export async function settleFinanceItem(ctx: ExecutionContext, body: unknown) {
  return approvalWrite(ctx, "finance.settle", async (tx, actor) => {
    authorize(ctx, actor);
    const input = financeSettle.parse(body);
    return command(
      tx,
      ctx,
      actor,
      "finance.settle",
      input.requestId,
      input,
      async () => {
        const [row] = await tx
          .select({ item: items, invoiceDate: journals.postingDate })
          .from(items)
          .innerJoin(journals, eq(items.id, journals.id))
          .where(eq(items.id, input.id))
          .for("update", { of: items });
        if (!row)
          throw new ApiError(404, "NOT_FOUND", "청구를 찾을 수 없습니다.");
        if (row.item.rowVersion !== input.rowVersion) throw conflict();
        if (input.postingDate < row.invoiceDate)
          throw invalid("수납/지급일은 청구일과 같거나 이후여야 합니다.");
        const nextPaid = BigInt(row.item.paid) + BigInt(input.amount);
        if (
          input.amount === "0" ||
          nextPaid + BigInt(row.item.credited) > BigInt(row.item.amount)
        )
          throw invalid(
            "수납/지급 금액을 0원 초과, 미결 잔액 이하로 입력하세요.",
          );
        const accountRows = await tx
          .select()
          .from(accounts)
          .where(
            or(
              eq(accounts.id, row.item.accountId),
              eq(accounts.code, cashCode),
            ),
          )
          .orderBy(accounts.id)
          .for("share");
        const cash = accountRows.find((account) => account.code === cashCode);
        const control = accountRows.find(
          (account) => account.id === row.item.accountId,
        );
        if (!cash?.active || cash.type !== "ASSET")
          throw invalid("보통예금(1010) 계정의 사용 상태와 분류를 확인하세요.");
        if (!control?.active)
          throw invalid("청구에 사용한 계정과목의 사용 상태를 확인하세요.");
        const [debit, credit] =
          row.item.side === "AR" ? [cash, control] : [control, cash];
        const journal = await createPostedJournal(
          tx,
          {
            id: randomUUID(),
            postingDate: input.postingDate,
            description: input.description,
          },
          [
            { accountId: debit.id, debit: input.amount, credit: "0" },
            { accountId: credit.id, debit: "0", credit: input.amount },
          ],
        );
        await tx.insert(settlements).values({
          id: journal.id,
          itemId: row.item.id,
          amount: input.amount,
        });
        await tx
          .update(items)
          .set({
            paid: nextPaid.toString(),
            rowVersion: row.item.rowVersion + 1,
          })
          .where(eq(items.id, row.item.id));
        return { id: journal.id, number: journal.number };
      },
      ["settlement", "paid", "ledger"],
    );
  });
}
