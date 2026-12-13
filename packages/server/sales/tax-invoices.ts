import { and, asc, desc, eq, inArray, ne, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import {
  salesTaxInvoiceCommand,
  salesTaxInvoiceQuery,
  type SalesTaxInvoice,
  type SalesTaxInvoiceWorkspace,
  type TaxInvoiceBuyer,
} from "../../contracts/sales-tax-invoice";
import type { ExecutionContext } from "../../core/authz";
import {
  planTaxInvoiceAmendment,
  taxInvoiceChainWithin,
  taxInvoiceReconciliation,
  taxInvoiceVat,
} from "../../core/sales-tax-invoice";
import { documentNumber } from "../../core/document-number";
import {
  approvalActor,
  approvalWrite,
  command,
  conflict,
  requireGrant,
  type ApprovalTx,
} from "../approvals/service";
import { db } from "../db";
import { organizations } from "../db/schema";
import { assertFinancePostingOpen } from "../finance/posting-period";
import {
  financeCustomerCredits as credits,
  financeJournals as journals,
} from "../finance/tables";
import { permittedOrg } from "./service";
import { salesDocuments } from "./tables";
import { salesTaxInvoices as taxes } from "./tax-invoice-tables";
import { conflict as _conflict, forbidden, invalid, notFound } from "../errors";

const missing = () => notFound("청구 또는 세금계산서를 찾을 수 없습니다.");
const pageSize = 30;

type TaxRow = typeof taxes.$inferSelect;
function buyerOf(row: TaxRow): TaxInvoiceBuyer {
  return {
    registrationNo: row.buyerRegistrationNo,
    name: row.buyerName,
    representative: row.buyerRepresentative,
    address: row.buyerAddress,
  };
}
function buyerColumns(buyer: TaxInvoiceBuyer) {
  return {
    buyerRegistrationNo: buyer.registrationNo,
    buyerName: buyer.name,
    buyerRepresentative: buyer.representative,
    buyerAddress: buyer.address,
  };
}

export function salesTaxInvoiceWorkspace(
  ctx: ExecutionContext,
  query: unknown,
): Promise<SalesTaxInvoiceWorkspace> {
  return db.transaction(
    async (tx) => {
      const actor = await approvalActor(tx, ctx);
      requireGrant(ctx, actor, "sales.manage");
      const {
        orgId: requested,
        page,
        mismatch,
      } = salesTaxInvoiceQuery.parse(query);
      if (requested && !permittedOrg(ctx, actor, requested)) throw missing();
      const all = ctx.dataScope === "ALL" && actor.dataScope === "ALL";
      const scopedOrg =
        actor.orgId && permittedOrg(ctx, actor, actor.orgId)
          ? actor.orgId
          : null;
      if (!all && !scopedOrg)
        throw forbidden("판매 업무를 처리할 조직 권한이 필요합니다.");
      const allowed = await tx
        .select({ id: organizations.id, name: organizations.name })
        .from(organizations)
        .where(!all && scopedOrg ? eq(organizations.id, scopedOrg) : undefined)
        .orderBy(asc(organizations.code));
      const orgId = requested ?? scopedOrg ?? allowed[0]?.id ?? null;
      const empty = {
        orgId,
        organizations: allowed,
        invoices: [],
        taxInvoices: [],
        credits: [],
        hasNext: false,
      };
      if (!orgId) return empty;
      if (!allowed.some((org) => org.id === orgId)) throw missing();

      const creditSums = tx
        .select({
          invoiceId: credits.invoiceId,
          supply: sql<string>`sum(${credits.amount})`.as("credit_supply"),
          vat: sql<string>`sum(floor(${credits.amount} / 10))`.as("credit_vat"),
        })
        .from(credits)
        .groupBy(credits.invoiceId)
        .as("credit_sums");
      const issued = sql`${taxes.status} in ('ISSUED', 'TRANSMITTED')`;
      const taxSums = tx
        .select({
          invoiceId: taxes.invoiceId,
          supply:
            sql<string>`coalesce(sum(${taxes.supplyAmount}) filter (where ${issued}), 0)`.as(
              "issued_supply",
            ),
          vat: sql<string>`coalesce(sum(${taxes.vatAmount}) filter (where ${issued}), 0)`.as(
            "issued_vat",
          ),
          drafts:
            sql<number>`(count(*) filter (where ${taxes.status} = 'DRAFT'))::int`.as(
              "draft_count",
            ),
        })
        .from(taxes)
        .groupBy(taxes.invoiceId)
        .as("tax_sums");
      const issuedSupply = sql`coalesce(${taxSums.supply}, 0)`;
      const issuedVat = sql`coalesce(${taxSums.vat}, 0)`;
      // 청구 공급가액과 반품 크레딧으로 계산한 기대값을 발행분 합계와 비교한다.
      const expectedSupply = sql`${salesDocuments.total} - coalesce(${creditSums.supply}, 0)`;
      const expectedVat = sql`floor(${salesDocuments.total} / 10) - coalesce(${creditSums.vat}, 0)`;
      const rows = await tx
        .select({
          document: salesDocuments,
          postingDate: journals.postingDate,
          issuedSupply: sql<string>`(${issuedSupply})::text`,
          issuedVat: sql<string>`(${issuedVat})::text`,
          drafts: sql<number>`coalesce(${taxSums.drafts}, 0)`,
        })
        .from(salesDocuments)
        .innerJoin(journals, eq(journals.id, salesDocuments.id))
        .leftJoin(creditSums, eq(creditSums.invoiceId, salesDocuments.id))
        .leftJoin(taxSums, eq(taxSums.invoiceId, salesDocuments.id))
        .where(
          and(
            eq(salesDocuments.orgId, orgId),
            eq(salesDocuments.kind, "invoice"),
            mismatch
              ? sql`(${issuedSupply} <> ${expectedSupply} or ${issuedVat} <> ${expectedVat})`
              : undefined,
          ),
        )
        .orderBy(desc(salesDocuments.number))
        .limit(pageSize + 1)
        .offset((page - 1) * pageSize);
      const invoices = rows.slice(0, pageSize);
      const ids = invoices.map(({ document }) => document.id);
      if (!ids.length) return { ...empty, hasNext: rows.length > pageSize };

      const linked = alias(taxes, "linked");
      const creditRows = await tx
        .select({
          id: credits.id,
          invoiceId: credits.invoiceId,
          amount: credits.amount,
          postingDate: journals.postingDate,
          linkedTaxInvoiceId: linked.id,
        })
        .from(credits)
        .innerJoin(journals, eq(journals.id, credits.id))
        .leftJoin(
          linked,
          and(eq(linked.creditId, credits.id), ne(linked.status, "CANCELLED")),
        )
        .where(inArray(credits.invoiceId, ids))
        .orderBy(asc(journals.sequence));
      const original = alias(taxes, "original");
      const taxRows = await tx
        .select({
          row: taxes,
          originalNumber: original.number,
          originalIssueDate: original.issueDate,
        })
        .from(taxes)
        .leftJoin(original, eq(original.id, taxes.originalId))
        .where(and(eq(taxes.orgId, orgId), inArray(taxes.invoiceId, ids)))
        .orderBy(asc(taxes.number));

      return {
        ...empty,
        invoices: invoices.map(({ document, postingDate, ...sums }) => {
          const result = taxInvoiceReconciliation({
            invoiceSupply: BigInt(document.total),
            credits: creditRows
              .filter((credit) => credit.invoiceId === document.id)
              .map((credit) => BigInt(credit.amount)),
            issued: {
              supply: BigInt(sums.issuedSupply),
              vat: BigInt(sums.issuedVat),
            },
          });
          return {
            invoiceId: document.id,
            invoiceNumber: documentNumber("salesInvoice", document.number),
            customerName: document.customerName,
            invoiceDate: postingDate,
            invoiceSupply: document.total,
            creditedSupply: (
              BigInt(document.total) - result.expectedSupply
            ).toString(),
            expectedSupply: result.expectedSupply.toString(),
            expectedVat: result.expectedVat.toString(),
            issuedSupply: sums.issuedSupply,
            issuedVat: sums.issuedVat,
            draftCount: Number(sums.drafts),
            supplyDifference: result.supplyDifference.toString(),
            vatDifference: result.vatDifference.toString(),
            status: result.status,
          };
        }),
        taxInvoices: taxRows.map(
          ({ row, originalNumber, originalIssueDate }): SalesTaxInvoice => ({
            id: row.id,
            number: documentNumber("taxInvoice", row.number),
            invoiceId: row.invoiceId,
            originalId: row.originalId,
            originalNumber:
              originalNumber === null
                ? null
                : documentNumber("taxInvoice", originalNumber),
            originalIssueDate,
            reason: row.reason,
            creditId: row.creditId,
            status: row.status,
            issueDate: row.issueDate,
            supplyAmount: row.supplyAmount,
            vatAmount: row.vatAmount,
            totalAmount: row.totalAmount,
            buyer: buyerOf(row),
            approvalNo: row.approvalNo,
            rowVersion: row.rowVersion,
          }),
        ),
        credits: creditRows,
        hasNext: rows.length > pageSize,
      };
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}

// 같은 청구의 세금계산서 변경은 청구 행 잠금으로 직렬화한다.
async function lockInvoice(tx: ApprovalTx, orgId: string, invoiceId: string) {
  const [invoice] = await tx
    .select()
    .from(salesDocuments)
    .where(
      and(
        eq(salesDocuments.orgId, orgId),
        eq(salesDocuments.id, invoiceId),
        eq(salesDocuments.kind, "invoice"),
      ),
    )
    .for("update");
  if (!invoice) throw missing();
  return invoice;
}

async function findTax(tx: ApprovalTx, orgId: string, id: string) {
  const [row] = await tx
    .select()
    .from(taxes)
    .where(and(eq(taxes.orgId, orgId), eq(taxes.id, id)));
  if (!row) throw missing();
  return row;
}

async function chainOf(tx: ApprovalTx, originalId: string, except?: string) {
  const [sum] = await tx
    .select({
      supply: sql<string>`coalesce(sum(${taxes.supplyAmount}), 0)::text`,
      vat: sql<string>`coalesce(sum(${taxes.vatAmount}), 0)::text`,
      count: sql<number>`count(*)::int`,
    })
    .from(taxes)
    .where(
      and(
        or(eq(taxes.id, originalId), eq(taxes.originalId, originalId)),
        ne(taxes.status, "CANCELLED"),
        except ? ne(taxes.id, except) : undefined,
      ),
    );
  return {
    supply: BigInt(sum.supply),
    vat: BigInt(sum.vat),
    count: Number(sum.count),
  };
}

const changed = {
  create: ["invoiceId", "issueDate", "supplyAmount", "vatAmount", "buyer"],
  amend: [
    "originalId",
    "reason",
    "creditId",
    "issueDate",
    "supplyAmount",
    "vatAmount",
    "buyer",
  ],
  issue: ["status", "rowVersion"],
  transmit: ["status", "approvalNo", "rowVersion"],
  cancel: ["status", "rowVersion"],
};

export function applySalesTaxInvoiceCommand(
  ctx: ExecutionContext,
  body: unknown,
) {
  const input = salesTaxInvoiceCommand.parse(body);
  const operation = "sales.taxInvoice." + input.action;
  return approvalWrite(ctx, operation, async (tx, actor) => {
    requireGrant(ctx, actor, "sales.manage");
    if (!permittedOrg(ctx, actor, input.orgId)) throw missing();
    return command(
      tx,
      ctx,
      actor,
      operation,
      input.requestId,
      input,
      async () => {
        const meta = { orgId: input.orgId, createdBy: actor.id };
        if (input.action === "create") {
          const invoice = await lockInvoice(tx, input.orgId, input.invoiceId);
          await assertFinancePostingOpen(tx, input.issueDate);
          const [current] = await tx
            .select({ id: taxes.id })
            .from(taxes)
            .where(
              and(
                eq(taxes.invoiceId, invoice.id),
                sql`${taxes.originalId} is null`,
                ne(taxes.status, "CANCELLED"),
              ),
            );
          if (current)
            throw _conflict(
              "이 청구에는 이미 유효한 세금계산서가 있습니다.",
              "VERSION_CONFLICT",
            );
          const supply = BigInt(invoice.total);
          const vat = taxInvoiceVat(supply);
          const [row] = await tx
            .insert(taxes)
            .values({
              ...meta,
              invoiceId: invoice.id,
              issueDate: input.issueDate,
              supplyAmount: supply.toString(),
              vatAmount: vat.toString(),
              totalAmount: (supply + vat).toString(),
              ...buyerColumns(input.buyer),
            })
            .returning();
          return {
            id: row.id,
            number: documentNumber("taxInvoice", row.number),
          };
        }

        if (input.action === "amend") {
          const found = await findTax(tx, input.orgId, input.originalId);
          const invoice = await lockInvoice(tx, input.orgId, found.invoiceId);
          const original = await findTax(tx, input.orgId, found.id);
          if (original.originalId) throw missing();
          if (original.status !== "ISSUED" && original.status !== "TRANSMITTED")
            throw _conflict(
              "발행한 원 세금계산서에만 수정세금계산서를 작성할 수 있습니다.",
              "VERSION_CONFLICT",
            );
          const issueDate =
            input.reason === "ERROR_CORRECTION"
              ? original.issueDate
              : (input.issueDate ?? "");
          if (issueDate < original.issueDate)
            throw invalid("수정 작성일자는 당초 작성일자 이후여야 합니다.");
          await assertFinancePostingOpen(tx, issueDate);
          let creditAmount: bigint | undefined;
          if (input.reason === "RETURN" && input.creditId) {
            const [credit] = await tx
              .select({ amount: credits.amount, linked: taxes.id })
              .from(credits)
              .leftJoin(
                taxes,
                and(
                  eq(taxes.creditId, credits.id),
                  ne(taxes.status, "CANCELLED"),
                ),
              )
              .where(
                and(
                  eq(credits.id, input.creditId),
                  eq(credits.invoiceId, invoice.id),
                ),
              );
            if (!credit) throw missing();
            if (credit.linked)
              throw _conflict(
                "이미 수정세금계산서에 연결된 크레딧입니다.",
                "VERSION_CONFLICT",
              );
            creditAmount = BigInt(credit.amount);
          }
          const plan = planTaxInvoiceAmendment({
            reason: input.reason,
            chain: await chainOf(tx, original.id),
            cap: BigInt(invoice.total),
            creditAmount,
            supplyAmount: input.supplyAmount
              ? BigInt(input.supplyAmount)
              : undefined,
          });
          if (!plan.ok) throw invalid(plan.message);
          let last: TaxRow | undefined;
          for (const planned of plan.rows)
            [last] = await tx
              .insert(taxes)
              .values({
                ...meta,
                invoiceId: invoice.id,
                originalId: original.id,
                reason: input.reason,
                creditId: input.reason === "RETURN" ? input.creditId : null,
                issueDate,
                supplyAmount: planned.supply.toString(),
                vatAmount: planned.vat.toString(),
                totalAmount: (planned.supply + planned.vat).toString(),
                ...buyerColumns(
                  planned.corrected && input.buyer
                    ? input.buyer
                    : buyerOf(original),
                ),
              })
              .returning();
          if (!last) throw invalid("작성할 수정세금계산서가 없습니다.");
          return {
            id: last.id,
            number: documentNumber("taxInvoice", last.number),
          };
        }

        const found = await findTax(tx, input.orgId, input.id);
        const invoice = await lockInvoice(tx, input.orgId, found.invoiceId);
        const row = await findTax(tx, input.orgId, found.id);
        if (row.rowVersion !== input.rowVersion) throw conflict();
        let next: Partial<TaxRow>;
        if (input.action === "issue") {
          if (row.status !== "DRAFT") throw conflict();
          await assertFinancePostingOpen(tx, row.issueDate);
          next = { status: "ISSUED" };
        } else if (input.action === "transmit") {
          // 실제 국세청 전송은 하지 않는다. 담당자가 확인한 결과와 승인번호만 기록한다.
          if (row.status !== "ISSUED") throw conflict();
          next = { status: "TRANSMITTED", approvalNo: input.approvalNo };
        } else {
          if (row.status === "TRANSMITTED")
            throw _conflict(
              "국세청 전송을 완료한 세금계산서는 취소할 수 없습니다. 수정세금계산서를 작성하세요.",
              "VERSION_CONFLICT",
            );
          if (row.status === "CANCELLED") throw conflict();
          await assertFinancePostingOpen(tx, row.issueDate);
          const rest = await chainOf(tx, row.originalId ?? row.id, row.id);
          if (!row.originalId && rest.count > 0)
            throw _conflict(
              "연결된 수정세금계산서를 먼저 취소하세요.",
              "VERSION_CONFLICT",
            );
          if (
            row.originalId &&
            !taxInvoiceChainWithin(rest, BigInt(invoice.total))
          )
            throw invalid(
              "취소 후 공급가액은 0원 이상, 청구 공급가액 이하여야 합니다.",
            );
          next = { status: "CANCELLED" };
        }
        const [saved] = await tx
          .update(taxes)
          .set({ ...next, rowVersion: row.rowVersion + 1 })
          .where(eq(taxes.id, row.id))
          .returning();
        return {
          id: saved.id,
          number: documentNumber("taxInvoice", saved.number),
        };
      },
      changed[input.action],
    );
  });
}
