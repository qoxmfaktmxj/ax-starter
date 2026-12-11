import { and, eq, gt, inArray, isNotNull, lte, sql } from "drizzle-orm";
import { z } from "zod";
import {
  financeMoney,
  type FinanceAccountType,
  type FinanceLine,
} from "../../contracts/finance";
import type { ExecutionContext } from "../../core/authz";
import type { ApprovalTx } from "../approvals/service";
import { ApiError } from "../auth/context";
import { auditEvents } from "../db/schema";
import { assertFinancePostingOpen } from "./posting-period";
import { createPostedJournal, payableCode, receivableCode } from "./service";
import {
  financeAccounts as accounts,
  financeJournals as journals,
  financeLedgerEntries as ledger,
} from "./tables";

export type InventoryAccountingAccounts = {
  inventoryAccountId: string;
  receivedNotBilledAccountId: string;
  cogsAccountId: string;
  adjustmentAccountId: string;
  priceVarianceAccountId?: string;
};
type InventoryAccountingSource = {
  id: string;
  postingDate: string;
  description: string;
  kind:
    | "PURCHASE_RECEIPT"
    | "RECEIPT"
    | "ISSUE"
    | "SALE"
    | "SALE_RETURN"
    | "PURCHASE_RETURN"
    | "SCRAP"
    | "NO_GL";
  amount: string;
  accounts: InventoryAccountingAccounts;
  lossAccountId?: string;
  clearingAmount?: string;
};

export const inventoryAccountTypes = {
  inventoryAccountId: "ASSET",
  receivedNotBilledAccountId: "LIABILITY",
  cogsAccountId: "EXPENSE",
  adjustmentAccountId: "EXPENSE",
  priceVarianceAccountId: "EXPENSE",
} as const satisfies Record<string, FinanceAccountType>;

const invalid = (message: string) => new ApiError(422, "VALIDATION", message);

export async function validateInventoryAccounts(
  tx: ApprovalTx,
  mapping: Partial<
    InventoryAccountingAccounts & { priceVarianceAccountId: string }
  >,
  lock: "share" | "update" = "share",
) {
  const entries = Object.keys(inventoryAccountTypes).flatMap((key) => {
    const role = key as keyof typeof inventoryAccountTypes;
    return mapping[role] ? [{ role, id: mapping[role] }] : [];
  });
  const ids = entries.map(({ id }) => id);
  if (new Set(ids).size !== ids.length)
    throw invalid("재고평가 역할마다 서로 다른 계정을 선택하세요.");
  const found = await tx
    .select()
    .from(accounts)
    .where(inArray(accounts.id, ids))
    .orderBy(accounts.id)
    .for(lock);
  for (const { role, id } of entries) {
    const row = found.find((account) => account.id === id);
    if (
      !row?.active ||
      row.type !== inventoryAccountTypes[role] ||
      row.isBank ||
      ["1010", "2200", "2300", "5100", payableCode, receivableCode].includes(
        row.code,
      )
    )
      throw invalid("재고평가 계정의 분류와 사용 상태를 확인하세요.");
  }
}

// Scrap losses post to an active expense account outside the valuation control roles.
async function validateLossAccount(
  tx: ApprovalTx,
  mapping: InventoryAccountingAccounts,
  id: string | undefined,
) {
  const [row] = id
    ? await tx.select().from(accounts).where(eq(accounts.id, id)).for("share")
    : [];
  if (
    !row?.active ||
    row.type !== "EXPENSE" ||
    row.isBank ||
    Object.values(mapping).includes(row.id) ||
    [payableCode, receivableCode].includes(row.code)
  )
    throw invalid("폐기 손실은 사용 중인 비용 계정을 선택하세요.");
}

export async function inventoryLedgerBalance(
  tx: ApprovalTx,
  id: string,
  cutoff: string,
) {
  const [row] = await tx
    .select({
      amount: sql<string>`coalesce(sum(${ledger.debit} - ${ledger.credit}), 0)::text`,
    })
    .from(ledger)
    .innerJoin(journals, eq(ledger.journalId, journals.id))
    .where(
      and(
        eq(ledger.accountId, id),
        lte(journals.postingDate, cutoff),
        isNotNull(journals.postedAt),
      ),
    );
  return row.amount;
}

export async function verifyInventoryOpening(
  tx: ApprovalTx,
  input: {
    inventoryAccountId: string;
    effectiveDate: string;
    amount: string;
    journalId?: string | null;
    receivedNotBilledAccountId?: string;
  },
) {
  const { inventoryAccountId, effectiveDate, journalId } = input;
  const amount = financeMoney.parse(input.amount);
  await assertFinancePostingOpen(tx, effectiveDate);
  await validateInventoryAccounts(tx, { inventoryAccountId }, "update");
  if (
    (await inventoryLedgerBalance(tx, inventoryAccountId, effectiveDate)) !==
    amount
  )
    throw invalid(
      "개시 재고평가액과 재고자산 계정 원장 잔액이 일치해야 합니다.",
    );
  const [future] = await tx
    .select({ id: ledger.id })
    .from(ledger)
    .innerJoin(journals, eq(ledger.journalId, journals.id))
    .where(
      and(
        inArray(
          ledger.accountId,
          input.receivedNotBilledAccountId
            ? [inventoryAccountId, input.receivedNotBilledAccountId]
            : [inventoryAccountId],
        ),
        gt(journals.postingDate, effectiveDate),
        isNotNull(journals.postedAt),
      ),
    )
    .limit(1);
  if (future)
    throw invalid("개시일 이후 재고자산 계정에 전기된 내역을 먼저 확인하세요.");
  if (amount === "0" && !journalId) return { journalId: null, amount };
  if (amount === "0" || !journalId)
    throw invalid("잔액이 있는 경우 기존 개시 전표를 선택하세요.");
  const [source] = await tx
    .select({
      amount: sql<string>`coalesce(sum(${ledger.debit} - ${ledger.credit}), 0)::text`,
    })
    .from(ledger)
    .innerJoin(journals, eq(ledger.journalId, journals.id))
    .where(
      and(
        eq(ledger.accountId, inventoryAccountId),
        eq(journals.id, journalId),
        lte(journals.postingDate, effectiveDate),
        isNotNull(journals.postedAt),
      ),
    );
  if (source.amount !== amount)
    throw invalid("선택한 기전기 개시 전표의 재고자산 금액을 확인하세요.");
  return { journalId, amount };
}

// The inventory service owns organization authorization, the valuation, and the transaction.
export async function postInventoryAccounting(
  tx: ApprovalTx,
  ctx: ExecutionContext,
  source: InventoryAccountingSource,
) {
  if (ctx.principal.kind !== "user")
    throw new ApiError(403, "FORBIDDEN", "사용자 계정이 필요합니다.");
  const date = z.iso
    .date()
    .refine((value) => !value.startsWith("0000-"))
    .parse(source.postingDate);
  const amount = financeMoney.parse(source.amount);
  await assertFinancePostingOpen(tx, date);
  if (source.kind === "SCRAP")
    await validateLossAccount(tx, source.accounts, source.lossAccountId);
  if (source.kind === "PURCHASE_RETURN")
    return postPurchaseReturnAccounting(tx, ctx, source, amount);
  if (source.kind === "NO_GL" || amount === "0") {
    return null;
  }
  const {
    inventoryAccountId,
    receivedNotBilledAccountId,
    cogsAccountId,
    adjustmentAccountId,
  } = source.accounts;
  await validateInventoryAccounts(tx, source.accounts);
  const [debit, credit] = {
    PURCHASE_RECEIPT: [inventoryAccountId, receivedNotBilledAccountId],
    RECEIPT: [inventoryAccountId, adjustmentAccountId],
    ISSUE: [adjustmentAccountId, inventoryAccountId],
    SALE: [cogsAccountId, inventoryAccountId],
    SALE_RETURN: [inventoryAccountId, cogsAccountId],
    SCRAP: [source.lossAccountId!, inventoryAccountId],
  }[source.kind];
  const posted = await createPostedJournal(tx, source, [
    { accountId: debit, debit: amount, credit: "0" },
    { accountId: credit, debit: "0", credit: amount },
  ]);
  await tx.insert(auditEvents).values({
    actorId: ctx.principal.actorId,
    correlationId: ctx.correlationId,
    action: "finance.inventory.post",
    outcome: "SUCCESS",
    subjectIds: [posted.id],
    changedFields: ["ledger"],
    source: "web",
  });
  return posted;
}

// 미청구매입 차변은 원입고 평가액, 재고자산 대변은 실제 감소액이며 차액은 매입가격차이로 보낸다.
async function postPurchaseReturnAccounting(
  tx: ApprovalTx,
  ctx: ExecutionContext,
  source: InventoryAccountingSource,
  amount: string,
) {
  const clearing = financeMoney.parse(source.clearingAmount ?? amount);
  const {
    inventoryAccountId,
    receivedNotBilledAccountId,
    priceVarianceAccountId,
  } = source.accounts;
  const variance = BigInt(clearing) - BigInt(amount);
  if (variance !== 0n && !priceVarianceAccountId)
    throw invalid("매입가격차이 계정을 확인하세요.");
  const lines: FinanceLine[] = [
    { accountId: receivedNotBilledAccountId, debit: clearing, credit: "0" },
    { accountId: inventoryAccountId, debit: "0", credit: amount },
  ];
  if (variance !== 0n)
    lines.push({
      accountId: priceVarianceAccountId!,
      debit: variance < 0n ? (-variance).toString() : "0",
      credit: variance > 0n ? variance.toString() : "0",
    });
  const posting = lines.filter(
    (line) => line.debit !== "0" || line.credit !== "0",
  );
  if (!posting.length) return null;
  await validateInventoryAccounts(tx, source.accounts);
  const posted = await createPostedJournal(tx, source, posting);
  await tx.insert(auditEvents).values({
    actorId: ctx.principal.actorId,
    correlationId: ctx.correlationId,
    action: "finance.inventory.post",
    outcome: "SUCCESS",
    subjectIds: [posted.id],
    changedFields: ["ledger"],
    source: "web",
  });
  return posted;
}

export function inventoryInvoiceLines(input: {
  payableAccountId: string;
  receivedNotBilledAccountId: string;
  priceVarianceAccountId: string;
  amount: string;
  receiptAmount: string;
}): FinanceLine[] {
  const {
    payableAccountId,
    receivedNotBilledAccountId,
    priceVarianceAccountId,
    amount,
    receiptAmount,
  } = input;
  const difference = BigInt(amount) - BigInt(receiptAmount);
  const lines: FinanceLine[] = [
    { accountId: payableAccountId, debit: "0", credit: amount },
  ];
  if (receiptAmount !== "0")
    lines.push({
      accountId: receivedNotBilledAccountId,
      debit: receiptAmount,
      credit: "0",
    });
  if (difference !== 0n)
    lines.push({
      accountId: priceVarianceAccountId,
      debit: difference > 0n ? difference.toString() : "0",
      credit: difference < 0n ? (-difference).toString() : "0",
    });
  return lines;
}
