import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import {
  rfqCommand,
  rfqCreate,
  type RfqDetail,
  type RfqWorkspace,
} from "../../contracts/purchasing-rfq";
import type { ExecutionContext } from "../../core/authz";
import { compareQuotes, quoteSelection } from "../../core/purchasing-rfq";
import {
  approvalActor,
  approvalWrite,
  command,
  conflict,
  notFound,
  requireGrant,
  type ApprovalTx,
} from "../approvals/service";
import { ApiError } from "../auth/context";
import { db } from "../db";
import {
  approvalRequests,
  purchaseLines,
  purchaseOrders,
  suppliers,
} from "../db/schema";
import { documentNumber } from "../../core/document-number";
import { businessDate } from "../../core/time-zone";
import { approvedSource, insertOrder, orderScope, poNumber } from "./service";
import {
  purchaseRfqQuotes as quotes,
  purchaseRfqs as rfqs,
  purchaseRfqSuppliers as invited,
} from "./tables";

type Actor = Awaited<ReturnType<typeof approvalActor>>;
const permission = "purchase.order.create";
const invalid = (code: string, message: string) =>
  new ApiError(422, code, message);

export function rfqWorkspace(
  ctx: ExecutionContext,
  page: number,
): Promise<RfqWorkspace> {
  return db.transaction(
    async (tx) => {
      const actor = await approvalActor(tx, ctx);
      requireGrant(ctx, actor, permission);
      const scope = orderScope(actor);
      const rows = await tx
        .select({
          rfq: rfqs,
          receipt: approvalRequests.receipt,
          title: approvalRequests.title,
          organization: approvalRequests.organization,
          orderNumber: purchaseOrders.number,
          suppliers: sql<number>`(select count(*)::int from ${invited} where ${invited.rfqId} = ${rfqs.id})`,
          quotes: sql<number>`(select count(*)::int from ${quotes} where ${quotes.rfqId} = ${rfqs.id})`,
        })
        .from(rfqs)
        .innerJoin(approvalRequests, eq(approvalRequests.id, rfqs.approvalId))
        .leftJoin(purchaseOrders, eq(purchaseOrders.id, rfqs.orderId))
        .where(scope)
        .orderBy(desc(rfqs.number))
        .limit(21)
        .offset((page - 1) * 20);
      const requests = await tx
        .select({
          id: approvalRequests.id,
          receipt: approvalRequests.receipt,
          title: approvalRequests.title,
          organization: approvalRequests.organization,
        })
        .from(approvalRequests)
        .where(
          and(
            eq(approvalRequests.kind, "purchase"),
            eq(approvalRequests.status, "APPROVED"),
            scope,
          ),
        )
        .orderBy(desc(approvalRequests.submittedAt), desc(approvalRequests.id))
        .limit(50);
      return {
        rows: rows.slice(0, 20).map((row) => ({
          id: row.rfq.id,
          number: documentNumber("purchaseRfq", row.rfq.number),
          receipt: documentNumber("approvalReceipt", row.receipt),
          title: row.title,
          organization: row.organization,
          status: row.rfq.status,
          suppliers: row.suppliers,
          quotes: row.quotes,
          createdAt: row.rfq.createdAt.toISOString(),
          orderNumber:
            row.orderNumber === null ? null : poNumber(row.orderNumber),
        })),
        hasNext: rows.length > 20,
        requests: requests.map((row) => ({
          ...row,
          receipt: documentNumber("approvalReceipt", row.receipt),
        })),
        suppliers: await tx
          .select({
            id: suppliers.id,
            code: suppliers.code,
            name: suppliers.name,
          })
          .from(suppliers)
          .where(eq(suppliers.active, true))
          .orderBy(suppliers.code),
      };
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}

export async function createRfq(ctx: ExecutionContext, body: unknown) {
  const input = rfqCreate.parse(body);
  const supplierIds = [...input.supplierIds].sort();
  return approvalWrite(ctx, "purchase.rfq.create", async (tx, actor) => {
    requireGrant(ctx, actor, permission);
    const source = await approvedSource(tx, actor, input.approvalId, true);
    return command(
      tx,
      ctx,
      actor,
      "purchase.rfq.create",
      input.requestId,
      { approvalId: input.approvalId, supplierIds },
      async () => {
        const lines = source.lines
          .filter((line) => line.remaining > 0)
          .map((line) => ({
            sourceLineId: line.sourceLineId,
            quantity: line.remaining,
          }));
        if (!lines.length)
          throw new ApiError(
            409,
            "INSUFFICIENT_REMAINING",
            "발주할 잔량이 없는 요청입니다.",
          );
        const active = await tx
          .select({ id: suppliers.id })
          .from(suppliers)
          .where(
            and(inArray(suppliers.id, supplierIds), eq(suppliers.active, true)),
          )
          .for("share");
        if (active.length !== supplierIds.length)
          throw invalid("VALIDATION", "활성 공급사를 2곳 이상 선택하세요.");
        const [row] = await tx
          .insert(rfqs)
          .values({ approvalId: source.id, lines, createdBy: actor.id })
          .returning({ id: rfqs.id, number: rfqs.number });
        await tx
          .insert(invited)
          .values(
            supplierIds.map((supplierId) => ({ rfqId: row.id, supplierId })),
          );
        return {
          id: row.id,
          number: documentNumber("purchaseRfq", row.number),
        };
      },
      ["lines", "suppliers"],
    );
  });
}

async function scopedRfq(
  tx: ApprovalTx,
  actor: Actor,
  id: string,
  lock = false,
) {
  const query = tx
    .select({ rfq: rfqs, request: approvalRequests })
    .from(rfqs)
    .innerJoin(approvalRequests, eq(approvalRequests.id, rfqs.approvalId))
    .where(and(eq(rfqs.id, id), orderScope(actor)));
  const [row] = await (lock ? query.for("update", { of: rfqs }) : query);
  if (!row) throw notFound();
  return row;
}

async function loadDetail(
  tx: ApprovalTx,
  row: Awaited<ReturnType<typeof scopedRfq>>,
): Promise<RfqDetail> {
  const { rfq, request } = row;
  const today = businessDate();
  const items = await tx
    .select()
    .from(purchaseLines)
    .where(eq(purchaseLines.approvalId, rfq.approvalId))
    .orderBy(asc(purchaseLines.ordinal));
  const supplierRows = await tx
    .select({ id: suppliers.id, code: suppliers.code, name: suppliers.name })
    .from(invited)
    .innerJoin(suppliers, eq(suppliers.id, invited.supplierId))
    .where(eq(invited.rfqId, rfq.id))
    .orderBy(suppliers.code);
  const quoteRows = await tx
    .select()
    .from(quotes)
    .where(eq(quotes.rfqId, rfq.id))
    .orderBy(asc(quotes.recordedAt), asc(quotes.id));
  const comparison = compareQuotes(rfq.lines, quoteRows, today);
  const [order] = rfq.orderId
    ? await tx
        .select({ id: purchaseOrders.id, number: purchaseOrders.number })
        .from(purchaseOrders)
        .where(eq(purchaseOrders.id, rfq.orderId))
    : [];
  return {
    id: rfq.id,
    number: documentNumber("purchaseRfq", rfq.number),
    status: rfq.status,
    rowVersion: rfq.rowVersion,
    receipt: documentNumber("approvalReceipt", request.receipt),
    title: request.title,
    organization: request.organization,
    createdAt: rfq.createdAt.toISOString(),
    today,
    lowestTotal: comparison.lowestTotal,
    lines: rfq.lines.map((line, index) => {
      const item = items.find((row) => row.sourceLineId === line.sourceLineId);
      return {
        ...line,
        code: item?.code ?? "",
        name: item?.name ?? "",
        unit: item?.unit ?? "",
        lowestQuoteIds: comparison.lines[index].lowestQuoteIds,
      };
    }),
    suppliers: supplierRows.map((supplier) => ({
      ...supplier,
      quoteId:
        quoteRows.find((quote) => quote.supplierId === supplier.id)?.id ?? null,
    })),
    quotes: quoteRows.map((quote, index) => {
      const compared = comparison.quotes[index];
      const supplier = supplierRows.find((row) => row.id === quote.supplierId);
      return {
        id: quote.id,
        supplierId: quote.supplierId,
        supplier: supplier ? supplier.code + " / " + supplier.name : "",
        validUntil: quote.validUntil,
        expired: compared.expired,
        lowest: compared.lowest,
        total: compared.total,
        leadTimeDays: compared.leadTimeDays,
        recordedAt: quote.recordedAt.toISOString(),
        lines: rfq.lines.map((line, n) => ({
          ...quote.lines.find((row) => row.sourceLineId === line.sourceLineId)!,
          amount: compared.amounts[n],
        })),
      };
    }),
    selectedQuoteId: rfq.selectedQuoteId,
    selectionReason: rfq.selectionReason,
    order: order ? { id: order.id, number: poNumber(order.number) } : null,
  };
}

export function rfqDetail(ctx: ExecutionContext, id: string) {
  return db.transaction(
    async (tx) => {
      const actor = await approvalActor(tx, ctx);
      requireGrant(ctx, actor, permission);
      return loadDetail(tx, await scopedRfq(tx, actor, id));
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}

export async function applyRfqCommand(
  ctx: ExecutionContext,
  id: string,
  body: unknown,
) {
  const input = rfqCommand.parse(body);
  const operation = "purchase.rfq." + input.action;
  return approvalWrite(ctx, operation, async (tx, actor) => {
    requireGrant(ctx, actor, permission);
    const row = await scopedRfq(tx, actor, id, true);
    const { rfq } = row;
    return command(
      tx,
      ctx,
      actor,
      operation,
      input.requestId,
      { id, ...input },
      async () => {
        if (rfq.rowVersion !== input.rowVersion) throw conflict();
        if (rfq.status === "ORDERED")
          throw new ApiError(
            409,
            "RFQ_ORDERED",
            "이미 발주로 전환한 견적 요청입니다.",
          );
        const today = businessDate();
        const next = { rowVersion: rfq.rowVersion + 1 };
        let changes: Partial<typeof rfqs.$inferInsert> = next;
        let orderId: string | null = null;
        if (input.action === "quote") {
          const [supplier] = await tx
            .select({ id: invited.supplierId })
            .from(invited)
            .innerJoin(suppliers, eq(suppliers.id, invited.supplierId))
            .where(
              and(
                eq(invited.rfqId, rfq.id),
                eq(invited.supplierId, input.supplierId),
                eq(suppliers.active, true),
              ),
            );
          if (!supplier)
            throw invalid("VALIDATION", "견적을 요청한 공급사를 선택하세요.");
          const invalidQuote = () =>
            invalid(
              "VALIDATION",
              "요청 품목마다 견적 단가를 한 번씩 입력하세요.",
            );
          let compared;
          try {
            compared = compareQuotes(
              rfq.lines,
              [{ id: "new", ...input }],
              today,
            );
          } catch {
            throw invalidQuote();
          }
          if (compared.quotes[0].total.length > 16) throw invalidQuote();
          const values = {
            validUntil: input.validUntil,
            lines: rfq.lines.map(
              (line) =>
                input.lines.find(
                  (row) => row.sourceLineId === line.sourceLineId,
                )!,
            ),
            total: compared.quotes[0].total,
            recordedBy: actor.id,
            recordedAt: new Date(),
          };
          await tx
            .insert(quotes)
            .values({ ...values, rfqId: rfq.id, supplierId: input.supplierId })
            .onConflictDoUpdate({
              target: [quotes.rfqId, quotes.supplierId],
              set: values,
            });
          // 선정 후 견적이 바뀌면 최저가와 사유 판단이 달라지므로 선정을 풀고 다시 비교한다.
          if (rfq.selectedQuoteId)
            changes = {
              ...next,
              status: "OPEN",
              selectedQuoteId: null,
              selectionReason: null,
            };
        } else if (input.action === "select") {
          const all = await tx
            .select()
            .from(quotes)
            .where(eq(quotes.rfqId, rfq.id));
          const decision = quoteSelection(
            compareQuotes(rfq.lines, all, today),
            input.quoteId,
            input.reason,
          );
          if (!decision.ok)
            throw decision.code === "NOT_FOUND"
              ? notFound()
              : decision.code === "EXPIRED"
                ? invalid(
                    "QUOTE_EXPIRED",
                    "유효기한이 지난 견적은 선정할 수 없습니다.",
                  )
                : invalid(
                    "SELECTION_REASON_REQUIRED",
                    "최저가가 아닌 견적을 선정하려면 사유를 입력하세요.",
                  );
          changes = {
            ...next,
            status: "SELECTED",
            selectedQuoteId: input.quoteId,
            selectionReason: input.reason?.trim() || null,
          };
        } else {
          const [selected] = rfq.selectedQuoteId
            ? await tx
                .select()
                .from(quotes)
                .where(eq(quotes.id, rfq.selectedQuoteId))
            : [];
          if (!selected)
            throw invalid("VALIDATION", "발주할 견적을 먼저 선정하세요.");
          if (selected.validUntil < today)
            throw invalid(
              "QUOTE_EXPIRED",
              "선정한 견적의 유효기한이 지났습니다. 견적을 다시 받으세요.",
            );
          const source = await approvedSource(tx, actor, rfq.approvalId, true);
          const order = await insertOrder(
            tx,
            actor,
            source,
            selected.supplierId,
            [...rfq.lines].sort((a, b) =>
              a.sourceLineId.localeCompare(b.sourceLineId),
            ),
          );
          orderId = order.id;
          changes = { ...next, status: "ORDERED", orderId: order.id };
        }
        await tx.update(rfqs).set(changes).where(eq(rfqs.id, rfq.id));
        return { id: rfq.id, rowVersion: next.rowVersion, orderId };
      },
      input.action === "quote"
        ? ["quotes"]
        : input.action === "select"
          ? ["status", "selectedQuoteId", "selectionReason"]
          : ["status", "orderId"],
    );
  });
}
