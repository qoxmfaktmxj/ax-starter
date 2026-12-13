import { randomUUID } from "node:crypto";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import {
  financeAllocateCredit,
  financeIssueCredit,
  financeRefundCredit,
  type FinanceCreditWorkspace,
} from "../../contracts/finance";
import { businessDate } from "../../core/time-zone";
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
import { salesReturns, salesReturnLines } from "../sales/return-tables";
import { salesDocuments as sales } from "../sales/tables";
import { assertFinancePostingOpen } from "./posting-period";
import {
  authorize,
  createPostedJournal,
  journalNumber,
  receivableCode,
} from "./service";
import {
  financeAccounts as accounts,
  financeCreditApplications as applications,
  financeCustomerCredits as credits,
  financeJournals as journals,
  financeLedgerEntries as ledger,
  financeOpenItems as items,
} from "./tables";

const invalid = (message: string) => new ApiError(422, "VALIDATION", message);
const notFound = () =>
  new ApiError(
    404,
    "NOT_FOUND",
    "판매 반품 크레딧 또는 원천을 찾을 수 없습니다.",
  );

function invoiceBalance(row: {
  amount: string;
  paid: string;
  credited: string;
}) {
  return BigInt(row.amount) - BigInt(row.paid) - BigInt(row.credited);
}

function creditBalance(row: {
  amount: string;
  allocated: string;
  refunded: string;
}) {
  return BigInt(row.amount) - BigInt(row.allocated) - BigInt(row.refunded);
}

function returnSources(tx: ApprovalTx) {
  return tx
    .select({
      line: salesReturnLines,
      document: salesReturns,
      invoice: sales,
      control: items.accountId,
      invoiceReference: items.reference,
      invoiceDate: journals.postingDate,
    })
    .from(salesReturnLines)
    .innerJoin(salesReturns, eq(salesReturns.id, salesReturnLines.returnId))
    .innerJoin(
      sales,
      and(
        eq(sales.id, salesReturnLines.invoiceId),
        eq(sales.orgId, salesReturns.orgId),
        eq(sales.sourceId, salesReturns.deliveryId),
        eq(sales.kind, "invoice"),
      ),
    )
    .innerJoin(
      items,
      and(
        eq(items.id, sales.id),
        eq(items.side, "AR"),
        eq(items.partyId, sales.customerId),
      ),
    )
    .innerJoin(journals, eq(journals.id, sales.id));
}

type CreditSource = Awaited<ReturnType<typeof returnSources>>[number];
type Issued = {
  invoiceId: string;
  returnLineId: string;
  itemId: string;
  quantity: string;
};
function issuedTotals(issued: Issued[]) {
  const byLine = new Map<string, bigint>();
  const byInvoiceItem = new Map<string, bigint>();
  for (const row of issued) {
    const quantity = BigInt(row.quantity);
    const key = row.invoiceId + ":" + row.itemId;
    byLine.set(
      row.returnLineId,
      (byLine.get(row.returnLineId) ?? 0n) + quantity,
    );
    byInvoiceItem.set(key, (byInvoiceItem.get(key) ?? 0n) + quantity);
  }
  return { byLine, byInvoiceItem };
}

function eligible(
  source: CreditSource,
  issued: ReturnType<typeof issuedTotals>,
) {
  const sold = source.invoice.lines.find(
    ({ itemId }) => itemId === source.line.itemId,
  );
  if (!sold || !/^\d+(\.0+)?$/.test(source.line.quantity)) return null;
  const alreadyOnLine = issued.byLine.get(source.line.id) ?? 0n;
  const alreadyOnInvoiceItem =
    issued.byInvoiceItem.get(source.invoice.id + ":" + sold.itemId) ?? 0n;
  const physicalLeft =
    BigInt(source.line.quantity.split(".")[0]) - alreadyOnLine;
  const billedLeft = BigInt(sold.quantity) - alreadyOnInvoiceItem;
  const returned = businessDate(source.document.createdAt);
  return {
    id: source.line.id,
    returnNumber: documentNumber("salesReturn", source.document.number),
    invoiceId: source.invoice.id,
    invoiceNumber: source.invoiceReference,
    customer: source.invoice.customerName,
    itemCode: sold.code,
    itemName: sold.name,
    remainingQuantity: (physicalLeft < billedLeft
      ? physicalLeft
      : billedLeft
    ).toString(),
    unitPrice: sold.unitPrice,
    earliestDate: returned > source.invoiceDate ? returned : source.invoiceDate,
  };
}

function issuedRows(tx: ApprovalTx) {
  return tx
    .select({
      returnLineId: credits.returnLineId,
      invoiceId: credits.invoiceId,
      itemId: salesReturnLines.itemId,
      quantity: credits.quantity,
    })
    .from(credits)
    .innerJoin(salesReturnLines, eq(salesReturnLines.id, credits.returnLineId));
}

export async function readFinanceCredits(
  ctx: ExecutionContext,
): Promise<FinanceCreditWorkspace> {
  return db.transaction(
    async (tx) => {
      authorize(ctx, await approvalActor(tx, ctx));
      const source = await returnSources(tx).orderBy(
        desc(salesReturns.number),
        salesReturnLines.id,
      );
      const issued = issuedTotals(await issuedRows(tx));
      const creditRows = await tx
        .select({
          credit: credits,
          sequence: journals.sequence,
          postingDate: journals.postingDate,
          customer: items.partyName,
          customerId: items.partyId,
          invoiceNumber: items.reference,
          returnSequence: salesReturns.number,
        })
        .from(credits)
        .innerJoin(items, eq(items.id, credits.invoiceId))
        .innerJoin(journals, eq(journals.id, credits.id))
        .innerJoin(
          salesReturnLines,
          eq(salesReturnLines.id, credits.returnLineId),
        )
        .innerJoin(salesReturns, eq(salesReturns.id, salesReturnLines.returnId))
        .orderBy(desc(journals.sequence));
      const invoiceRows = await tx
        .select({
          invoice: items,
          postingDate: journals.postingDate,
          sequence: journals.sequence,
        })
        .from(items)
        .innerJoin(
          sales,
          and(eq(sales.id, items.id), eq(sales.kind, "invoice")),
        )
        .innerJoin(journals, eq(journals.id, items.id))
        .where(
          and(
            eq(items.side, "AR"),
            sql`${items.paid} + ${items.credited} < ${items.amount}`,
          ),
        );
      const banks = await tx
        .select({ id: accounts.id, code: accounts.code, name: accounts.name })
        .from(accounts)
        .where(and(eq(accounts.isBank, true), eq(accounts.active, true)))
        .orderBy(accounts.code);
      const [open] = await tx
        .select({
          total: sql<string>`coalesce(sum(${items.amount} - ${items.paid} - ${items.credited}), 0)::text`,
        })
        .from(items)
        .where(eq(items.side, "AR"));
      const [book] = await tx
        .select({
          total: sql<string>`coalesce(sum(${ledger.debit} - ${ledger.credit}), 0)::text`,
        })
        .from(ledger)
        .innerJoin(accounts, eq(accounts.id, ledger.accountId))
        .where(eq(accounts.code, receivableCode));
      const receivable = BigInt(open.total);
      const creditTotal = creditRows.reduce(
        (sum, row) => sum + creditBalance(row.credit),
        0n,
      );
      const netReceivable = receivable - creditTotal;
      return {
        sources: source.flatMap((row) => {
          const option = eligible(row, issued);
          return option && BigInt(option.remainingQuantity) > 0n
            ? [option]
            : [];
        }),
        credits: creditRows.map(
          ({ credit, sequence, returnSequence, ...row }) => ({
            ...credit,
            ...row,
            returnNumber: documentNumber("salesReturn", returnSequence),
            number: journalNumber(sequence),
            balance: creditBalance(credit).toString(),
          }),
        ),
        invoices: invoiceRows.map(({ invoice, sequence, postingDate }) => ({
          id: invoice.id,
          side: invoice.side,
          reference: invoice.reference,
          partyName: invoice.partyName,
          customerId: invoice.partyId,
          amount: invoice.amount,
          paid: invoice.paid,
          credited: invoice.credited,
          rowVersion: invoice.rowVersion,
          number: journalNumber(sequence),
          postingDate,
          balance: invoiceBalance(invoice).toString(),
        })),
        banks,
        receivableTotal: receivable.toString(),
        creditTotal: creditTotal.toString(),
        netReceivable: netReceivable.toString(),
        ledgerReceivable: book.total,
        reconciliationDifference: (
          BigInt(book.total) - netReceivable
        ).toString(),
      };
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}

export async function issueFinanceCredit(ctx: ExecutionContext, body: unknown) {
  return approvalWrite(ctx, "finance.credit.issue", async (tx, actor) => {
    authorize(ctx, actor);
    const input = financeIssueCredit.parse(body);
    return command(
      tx,
      ctx,
      actor,
      "finance.credit.issue",
      input.requestId,
      input,
      async () => {
        const [source] = await returnSources(tx).where(
          eq(salesReturnLines.id, input.returnLineId),
        );
        if (!source) throw notFound();
        await tx
          .select({ id: sales.id })
          .from(sales)
          .where(eq(sales.id, source.document.deliveryId))
          .for("share");
        await tx
          .select({ id: sales.id })
          .from(sales)
          .where(eq(sales.id, source.invoice.id))
          .for("update");
        const available = eligible(
          source,
          issuedTotals(
            await issuedRows(tx).where(
              eq(credits.invoiceId, source.invoice.id),
            ),
          ),
        );
        if (
          !available ||
          BigInt(input.quantity) > BigInt(available.remainingQuantity)
        )
          throw invalid(
            "반품 및 원청구에 남은 수량 이내로 크레딧을 발행하세요.",
          );
        if (input.postingDate < available.earliestDate)
          throw invalid("크레딧 전기일은 반품일과 원청구일 이후로 입력하세요.");
        await assertFinancePostingOpen(tx, input.postingDate);
        const revenue = await tx
          .select({ id: ledger.accountId })
          .from(ledger)
          .innerJoin(accounts, eq(accounts.id, ledger.accountId))
          .where(
            and(
              eq(ledger.journalId, source.invoice.id),
              eq(accounts.type, "INCOME"),
              sql`${ledger.credit} > 0`,
            ),
          );
        if (revenue.length !== 1)
          throw invalid("원청구의 매출 계정을 확인하세요.");
        const linkedAccounts = await tx
          .select()
          .from(accounts)
          .where(inArray(accounts.id, [source.control, revenue[0].id]))
          .orderBy(accounts.id)
          .for("share");
        if (
          linkedAccounts.length !== 2 ||
          linkedAccounts.some(({ active }) => !active)
        )
          throw invalid("원청구에 사용한 회계 계정의 사용 상태를 확인하세요.");
        const amount = (
          BigInt(input.quantity) * BigInt(available.unitPrice)
        ).toString();
        const posted = await createPostedJournal(
          tx,
          { ...input, id: randomUUID() },
          [
            { accountId: revenue[0].id, debit: amount, credit: "0" },
            { accountId: source.control, debit: "0", credit: amount },
          ],
        );
        await tx.insert(credits).values({
          id: posted.id,
          returnLineId: input.returnLineId,
          invoiceId: source.invoice.id,
          quantity: input.quantity,
          amount,
        });
        return { id: posted.id, number: posted.number, amount };
      },
      ["returnLineId", "invoiceId", "quantity", "ledger"],
    );
  });
}

async function lockCredit(
  tx: ApprovalTx,
  id: string,
  version: number,
  amount: string,
  date: string,
) {
  const [row] = await tx
    .select({
      credit: credits,
      origin: items,
      postingDate: journals.postingDate,
      orgId: sales.orgId,
    })
    .from(credits)
    .innerJoin(items, eq(items.id, credits.invoiceId))
    .innerJoin(journals, eq(journals.id, credits.id))
    .innerJoin(sales, eq(sales.id, credits.invoiceId))
    .where(eq(credits.id, id))
    .for("update", { of: credits });
  if (!row) throw notFound();
  if (row.credit.rowVersion !== version) throw conflict();
  if (BigInt(amount) > creditBalance(row.credit))
    throw invalid("남은 고객크레딧 이하의 금액을 입력하세요.");
  if (date < row.postingDate)
    throw invalid("크레딧 조정일은 발행일과 같거나 이후여야 합니다.");
  return row;
}

export async function allocateFinanceCredit(
  ctx: ExecutionContext,
  body: unknown,
) {
  return approvalWrite(ctx, "finance.credit.allocate", async (tx, actor) => {
    authorize(ctx, actor);
    const input = financeAllocateCredit.parse(body);
    return command(
      tx,
      ctx,
      actor,
      "finance.credit.allocate",
      input.requestId,
      input,
      async () => {
        const { credit, origin, orgId } = await lockCredit(
          tx,
          input.id,
          input.rowVersion,
          input.amount,
          input.postingDate,
        );
        const [target] = await tx
          .select({ invoice: items, postingDate: journals.postingDate })
          .from(items)
          .innerJoin(
            sales,
            and(
              eq(sales.id, items.id),
              eq(sales.orgId, orgId),
              eq(sales.kind, "invoice"),
            ),
          )
          .innerJoin(journals, eq(journals.id, items.id))
          .where(
            and(
              eq(items.id, input.invoiceId),
              eq(items.side, "AR"),
              eq(items.partyId, origin.partyId),
              eq(items.accountId, origin.accountId),
            ),
          )
          .for("update", { of: items });
        if (!target) throw notFound();
        if (target.invoice.rowVersion !== input.invoiceRowVersion)
          throw conflict();
        if (input.postingDate < target.postingDate)
          throw invalid("배부일은 대상 청구일과 같거나 이후여야 합니다.");
        if (BigInt(input.amount) > invoiceBalance(target.invoice))
          throw invalid("대상 청구의 미수 잔액 이하로 배부하세요.");
        await assertFinancePostingOpen(tx, input.postingDate);
        const [saved] = await tx
          .insert(applications)
          .values({
            creditId: credit.id,
            invoiceId: target.invoice.id,
            postingDate: input.postingDate,
            amount: input.amount,
          })
          .returning({ id: applications.id });
        await tx
          .update(items)
          .set({
            credited: (
              BigInt(target.invoice.credited) + BigInt(input.amount)
            ).toString(),
            rowVersion: target.invoice.rowVersion + 1,
          })
          .where(eq(items.id, target.invoice.id));
        await tx
          .update(credits)
          .set({
            allocated: (
              BigInt(credit.allocated) + BigInt(input.amount)
            ).toString(),
            rowVersion: credit.rowVersion + 1,
          })
          .where(eq(credits.id, credit.id));
        return saved;
      },
      ["creditId", "invoiceId", "credited"],
    );
  });
}

export async function refundFinanceCredit(
  ctx: ExecutionContext,
  body: unknown,
) {
  return approvalWrite(ctx, "finance.credit.refund", async (tx, actor) => {
    authorize(ctx, actor);
    const input = financeRefundCredit.parse(body);
    return command(
      tx,
      ctx,
      actor,
      "finance.credit.refund",
      input.requestId,
      input,
      async () => {
        const { credit, origin } = await lockCredit(
          tx,
          input.id,
          input.rowVersion,
          input.amount,
          input.postingDate,
        );
        await assertFinancePostingOpen(tx, input.postingDate);
        const chart = await tx
          .select()
          .from(accounts)
          .where(inArray(accounts.id, [input.bankAccountId, origin.accountId]))
          .orderBy(accounts.id)
          .for("share");
        const bank = chart.find(({ id }) => id === input.bankAccountId);
        if (
          !bank?.isBank ||
          chart.length !== 2 ||
          chart.some(({ active }) => !active)
        )
          throw invalid(
            "환불에 사용할 은행 계정과 매출채권 계정의 사용 상태를 확인하세요.",
          );
        const posted = await createPostedJournal(
          tx,
          { ...input, id: randomUUID() },
          [
            { accountId: origin.accountId, debit: input.amount, credit: "0" },
            { accountId: bank.id, debit: "0", credit: input.amount },
          ],
        );
        await tx.insert(applications).values({
          creditId: credit.id,
          refundJournalId: posted.id,
          postingDate: input.postingDate,
          amount: input.amount,
        });
        await tx
          .update(credits)
          .set({
            refunded: (
              BigInt(credit.refunded) + BigInt(input.amount)
            ).toString(),
            rowVersion: credit.rowVersion + 1,
          })
          .where(eq(credits.id, credit.id));
        return { id: posted.id, number: posted.number };
      },
      ["creditId", "refunded", "ledger"],
    );
  });
}
