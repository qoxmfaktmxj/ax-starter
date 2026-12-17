import { and, asc, desc, eq, inArray, notExists, sql } from "drizzle-orm";
import { db } from "../db";
import {
  purchaseItems as items,
  purchaseDrafts as drafts,
  purchaseSubmissions as submissions,
  purchaseLines,
  approvalRequests,
  appUsers,
  purchaseOrders,
  orderLines,
  purchaseReceipts,
  suppliers,
} from "../db/schema";
import { ApiError } from "../auth/context";
import type { ExecutionContext } from "../../core/authz";
import {
  approvalActor,
  approvalWrite,
  command,
  conflict,
  notFound,
  requireGrant,
  createApproval,
  digest,
  type ApprovalTx,
} from "../approvals/service";
import { documentNumber } from "../../core/document-number";
import { resolvePolicy } from "../approvals/policies";
import {
  purchaseSave,
  orderCommand,
  fulfillmentCommand,
  type PurchaseReview,
  type OrderView,
  type OrderSource,
  type PurchaseSnapshot,
} from "../../contracts/purchasing";
import { submitCommand } from "../../contracts/approvals";
import { forbidden, invalid } from "../errors";

type Actor = typeof appUsers.$inferSelect;
export async function purchaseWorkspace(ctx: ExecutionContext) {
  return db.transaction(async (tx) => {
    const actor = await approvalActor(tx, ctx);
    requireGrant(ctx, actor, "purchase.request");
    return {
      items: await tx
        .select({
          id: items.id,
          code: items.code,
          name: items.name,
          unit: items.unit,
        })
        .from(items)
        .where(eq(items.active, true))
        .orderBy(items.code),
      drafts: await tx
        .select({
          id: drafts.id,
          lines: drafts.lines,
          rowVersion: drafts.rowVersion,
        })
        .from(drafts)
        .where(
          and(
            eq(drafts.ownerId, actor.id),
            notExists(
              tx
                .select({ id: submissions.draftId })
                .from(submissions)
                .where(eq(submissions.draftId, drafts.id)),
            ),
          ),
        )
        .orderBy(desc(drafts.updatedAt), drafts.id),
    };
  });
}
async function ownedDraft(tx: ApprovalTx, actor: Actor, id: string) {
  const [d] = await tx
    .select()
    .from(drafts)
    .where(and(eq(drafts.id, id), eq(drafts.ownerId, actor.id)))
    .for("update");
  if (!d) throw notFound();
  return d;
}
async function assertOpen(tx: ApprovalTx, id: string) {
  const [used] = await tx
    .select()
    .from(submissions)
    .where(eq(submissions.draftId, id));
  if (used)
    throw new ApiError(
      409,
      "ALREADY_SUBMITTED",
      "이미 상신한 구매요청입니다.",
      used.approvalId,
    );
}
// UUID 비교에만 DB와 같은 값을 사용한다. 서명과 검토 토큰은 입력 원문을 보존한다.
function checkLineIds(lines: { id: string }[]) {
  if (new Set(lines.map((line) => line.id.toLowerCase())).size !== lines.length)
    throw invalid("중복된 품목 행입니다.");
}

export async function savePurchaseDraft(ctx: ExecutionContext, body: unknown) {
  const input = purchaseSave.parse(body);
  return approvalWrite(ctx, "purchase.save", async (tx, actor) => {
    requireGrant(ctx, actor, "purchase.request");
    const d = "id" in input ? await ownedDraft(tx, actor, input.id) : null;
    if (d) await assertOpen(tx, d.id);
    return command(
      tx,
      ctx,
      actor,
      "purchase.save",
      input.requestId,
      input,
      async () => {
        checkLineIds(input.lines);
        if (d && "rowVersion" in input && d.rowVersion !== input.rowVersion)
          throw conflict();
        const fields = { id: drafts.id, rowVersion: drafts.rowVersion };
        const [saved] = d
          ? await tx
              .update(drafts)
              .set({
                lines: input.lines,
                rowVersion: d.rowVersion + 1,
                updatedAt: new Date(),
              })
              .where(eq(drafts.id, d.id))
              .returning(fields)
          : await tx
              .insert(drafts)
              .values({ ownerId: actor.id, lines: input.lines })
              .returning(fields);
        return saved;
      },
      ["lines"],
    );
  });
}
async function validated(
  tx: ApprovalTx,
  actor: Actor,
  d: typeof drafts.$inferSelect,
) {
  await assertOpen(tx, d.id);
  checkLineIds(d.lines);
  const ids = d.lines.flatMap((l) => (l.itemId ? [l.itemId] : []));
  if (
    !ids.length ||
    ids.length !== d.lines.length ||
    new Set(ids).size !== ids.length
  )
    throw invalid("중복 없이 각 행의 품목을 선택하세요.");
  const available = await tx
    .select()
    .from(items)
    .where(and(inArray(items.id, ids), eq(items.active, true)))
    .orderBy(items.id)
    .for("share");
  const byId = new Map(available.map((i) => [i.id, i]));
  const lines = d.lines.map((l) => {
    const item = l.itemId && byId.get(l.itemId);
    if (!item || !l.quantity)
      throw invalid("활성 품목과 양의 정수 수량을 입력하세요.");
    return {
      sourceLineId: l.id,
      id: item.id,
      name: item.name,
      code: item.code,
      unit: item.unit,
      quantity: l.quantity,
    };
  });
  const { line, identity, policyVersionId } = await resolvePolicy(
    tx,
    actor,
    "purchase",
  );
  const title =
    lines[0].name + (lines.length > 1 ? ` 외 ${lines.length - 1}종` : "");
  const header = { kind: "purchase", title, ...identity };
  const review: PurchaseReview = {
    steps: line.map(({ label, name }) => ({ label, name })),
    lines,
    rowVersion: d.rowVersion,
    reviewToken: digest({
      id: d.id,
      version: d.rowVersion,
      lines,
      header,
      line,
      policyVersionId,
    }),
  };
  return { review, header, line, policyVersionId };
}
export function reviewPurchase(ctx: ExecutionContext, id: string) {
  return db.transaction(async (tx) => {
    const actor = await approvalActor(tx, ctx);
    requireGrant(ctx, actor, "purchase.request");
    return (await validated(tx, actor, await ownedDraft(tx, actor, id))).review;
  });
}
export async function submitPurchase(
  ctx: ExecutionContext,
  id: string,
  body: unknown,
) {
  const input = submitCommand.parse(body);
  return approvalWrite(ctx, "purchase.submit", async (tx, actor) => {
    requireGrant(ctx, actor, "purchase.request");
    const d = await ownedDraft(tx, actor, id);
    return command(
      tx,
      ctx,
      actor,
      "purchase.submit",
      input.requestId,
      { id, input },
      async () => {
        const { review, header, line, policyVersionId } = await validated(
          tx,
          actor,
          d,
        );
        if (
          input.rowVersion !== d.rowVersion ||
          review.reviewToken !== input.reviewToken
        )
          throw conflict();
        const result = await createApproval(tx, header, line, policyVersionId);
        await tx
          .insert(submissions)
          .values({ approvalId: result.id, draftId: id });
        await tx.insert(purchaseLines).values(
          review.lines.map((l, i) => ({
            ...l,
            approvalId: result.id,
            ordinal: i + 1,
          })),
        );
        return result;
      },
    );
  });
}
export const poNumber = (n: bigint) => documentNumber("purchaseOrder", n);
export async function purchaseSnapshot(
  tx: ApprovalTx,
  id: string,
): Promise<PurchaseSnapshot> {
  const rows = await tx
    .select()
    .from(purchaseLines)
    .where(eq(purchaseLines.approvalId, id))
    .orderBy(asc(purchaseLines.ordinal));
  if (!rows.length) throw notFound();
  const orders = await tx
    .select({
      order: purchaseOrders,
      line: orderLines,
      received: sql<number>`(select coalesce(sum(${purchaseReceipts.quantity}),0)::integer from ${purchaseReceipts} where ${purchaseReceipts.orderId}=${orderLines.orderId} and ${purchaseReceipts.sourceLineId}=${orderLines.sourceLineId})`,
    })
    .from(purchaseOrders)
    .innerJoin(orderLines, eq(orderLines.orderId, purchaseOrders.id))
    .where(eq(purchaseOrders.approvalId, id))
    .orderBy(purchaseOrders.number, orderLines.sourceLineId);
  const views = new Map<string, OrderView>();
  for (const { order, line, received } of orders) {
    const v: OrderView = views.get(order.id) ?? {
      id: order.id,
      number: poNumber(order.number),
      supplier: order.supplier,
      createdAt: order.createdAt.toISOString(),
      confirmedAt: order.confirmedAt?.toISOString() ?? null,
      lines: [],
    };
    v.lines.push({
      sourceLineId: line.sourceLineId,
      quantity: line.quantity,
      received,
    });
    views.set(v.id, v);
  }
  return {
    lines: rows.map(({ sourceLineId, id, code, name, unit, quantity }) => ({
      sourceLineId,
      id,
      code,
      name,
      unit,
      quantity,
    })),
    orders: [...views.values()],
  };
}
export function orderScope(actor: Actor) {
  if (actor.dataScope === "ALL") return undefined;
  if (actor.dataScope === "ORG" && actor.orgId)
    return eq(approvalRequests.orgId, actor.orgId);
  throw forbidden("발주 담당 조직이 필요합니다.");
}
export async function approvedSource(
  tx: ApprovalTx,
  actor: Actor,
  id: string,
  lock = false,
): Promise<OrderSource> {
  const query = tx
    .select()
    .from(approvalRequests)
    .where(
      and(
        eq(approvalRequests.id, id),
        eq(approvalRequests.kind, "purchase"),
        eq(approvalRequests.status, "APPROVED"),
        orderScope(actor),
      ),
    );
  const [h] = await (lock ? query.for("update") : query);
  if (!h) throw notFound();
  const snapshot = await purchaseSnapshot(tx, h.id);
  const used = new Map<string, number>();
  for (const o of snapshot.orders)
    for (const l of o.lines)
      used.set(l.sourceLineId, (used.get(l.sourceLineId) ?? 0) + l.quantity);
  return {
    id: h.id,
    title: h.title,
    organization: h.organization,
    receipt: documentNumber("approvalReceipt", h.receipt),
    orders: snapshot.orders,
    lines: snapshot.lines.map((l) => ({
      ...l,
      remaining: l.quantity - (used.get(l.sourceLineId) ?? 0),
    })),
  };
}
export function orderWorkspace(ctx: ExecutionContext, page: number) {
  return db.transaction(async (tx) => {
    const actor = await approvalActor(tx, ctx);
    requireGrant(ctx, actor, "purchase.order.create");
    const rows = await tx
      .select({
        id: approvalRequests.id,
        title: approvalRequests.title,
        receipt: approvalRequests.receipt,
        organization: approvalRequests.organization,
      })
      .from(approvalRequests)
      .where(
        and(
          eq(approvalRequests.kind, "purchase"),
          eq(approvalRequests.status, "APPROVED"),
          orderScope(actor),
        ),
      )
      .orderBy(desc(approvalRequests.submittedAt), desc(approvalRequests.id))
      .limit(21)
      .offset((page - 1) * 20);
    return {
      rows: rows.slice(0, 20).map((r) => ({
        ...r,
        receipt: documentNumber("approvalReceipt", r.receipt),
      })),
      hasNext: rows.length > 20,
      suppliers: await tx
        .select({
          id: suppliers.id,
          name: suppliers.name,
          code: suppliers.code,
        })
        .from(suppliers)
        .where(eq(suppliers.active, true))
        .orderBy(suppliers.code),
    };
  });
}
export function orderSource(ctx: ExecutionContext, id: string) {
  return db.transaction(
    async (tx) => {
      const actor = await approvalActor(tx, ctx);
      requireGrant(ctx, actor, "purchase.order.create");
      return approvedSource(tx, actor, id);
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}
// 공급사 견적 선정과 직접 배정이 같은 발주 생성 규칙을 사용한다.
export async function insertOrder(
  tx: ApprovalTx,
  actor: Actor,
  source: OrderSource,
  supplierId: string,
  lines: { sourceLineId: string; quantity: number }[],
) {
  const [supplier] = await tx
    .select()
    .from(suppliers)
    .where(and(eq(suppliers.id, supplierId), eq(suppliers.active, true)))
    .for("share");
  if (!supplier) throw invalid("활성 공급사를 선택하세요.");
  if (new Set(lines.map((l) => l.sourceLineId)).size !== lines.length)
    throw invalid("같은 요청 행을 두 번 배정할 수 없습니다.");
  for (const l of lines) {
    const item = source.lines.find(
      (row) => row.sourceLineId === l.sourceLineId,
    );
    if (!item) throw invalid("원요청의 품목 행을 확인하세요.");
    if (l.quantity > item.remaining)
      throw new ApiError(
        409,
        "INSUFFICIENT_REMAINING",
        "발주 가능 수량이 변경되었습니다. 최신 잔량을 확인하세요.",
      );
  }
  const [order] = await tx
    .insert(purchaseOrders)
    .values({
      approvalId: source.id,
      supplierId: supplier.id,
      supplier: supplier.code + " / " + supplier.name,
      createdBy: actor.id,
    })
    .returning();
  await tx
    .insert(orderLines)
    .values(
      lines.map((l) => ({ ...l, approvalId: source.id, orderId: order.id })),
    );
  return {
    id: order.id,
    number: poNumber(order.number),
    approvalId: source.id,
  };
}
export async function makeOrder(
  ctx: ExecutionContext,
  id: string,
  body: unknown,
) {
  const input = orderCommand.parse(body);
  const lines = [...input.lines].sort((a, b) =>
    a.sourceLineId.localeCompare(b.sourceLineId),
  );
  return approvalWrite(ctx, "purchase.order.create", async (tx, actor) => {
    requireGrant(ctx, actor, "purchase.order.create");
    const source = await approvedSource(tx, actor, id, true);
    return command(
      tx,
      ctx,
      actor,
      "purchase.order.create",
      input.requestId,
      { id, supplierId: input.supplierId, lines },
      () => insertOrder(tx, actor, source, input.supplierId, lines),
      ["supplier", "lines"],
    );
  });
}

export function fulfillOrder(
  ctx: ExecutionContext,
  approvalId: string,
  body: unknown,
) {
  const input = fulfillmentCommand.parse(body);
  const operation =
    input.action === "confirm"
      ? "purchase.order.confirm"
      : "purchase.receipt.create";
  return approvalWrite(ctx, operation, async (tx, actor) => {
    requireGrant(ctx, actor, "purchase.order.create");
    const source = await approvedSource(tx, actor, approvalId, true);
    const order = source.orders.find((row) => row.id === input.orderId);
    if (!order) throw notFound();
    return command(
      tx,
      ctx,
      actor,
      operation,
      input.requestId,
      { approvalId, ...input },
      async () => {
        if (input.action === "confirm") {
          if (order.confirmedAt) throw conflict();
          await tx
            .update(purchaseOrders)
            .set({ confirmedAt: new Date() })
            .where(eq(purchaseOrders.id, order.id));
          return { id: order.id };
        }
        const line = order.lines.find(
          (row) => row.sourceLineId === input.sourceLineId,
        );
        if (!line) throw notFound();
        if (!order.confirmedAt) throw invalid("발주를 먼저 확정하세요.");
        if (input.quantity > line.quantity - line.received)
          throw new ApiError(
            409,
            "RECEIPT_EXCEEDS_ORDER",
            "미입고 수량이 변경되었습니다. 잔량을 확인하세요.",
          );
        const [receipt] = await tx
          .insert(purchaseReceipts)
          .values({
            orderId: order.id,
            sourceLineId: line.sourceLineId,
            quantity: input.quantity,
            location: input.location,
            receivedBy: actor.id,
          })
          .returning({ id: purchaseReceipts.id });
        return receipt;
      },
      input.action === "confirm" ? ["confirmedAt"] : ["quantity", "location"],
    );
  });
}

async function receiptActor(tx: ApprovalTx, ctx: ExecutionContext) {
  const actor = await approvalActor(tx, ctx);
  requireGrant(ctx, actor, "purchase.order.create");
  return actor;
}

export function receiptReadAccess(ctx: ExecutionContext, page: number) {
  return db.transaction(async (tx) => {
    const actor = await receiptActor(tx, ctx);
    orderScope(actor);
    return {
      actorId: actor.id,
      authzVersion: actor.authzVersion,
      roleCode: actor.roleCode,
      dataScope: actor.dataScope,
      orgId: actor.orgId,
      page,
    };
  });
}

export function receiptRegister(ctx: ExecutionContext, page: number) {
  return db.transaction(async (tx) => {
    const actor = await receiptActor(tx, ctx);
    const rows = await tx
      .select({
        id: purchaseReceipts.id,
        receivedAt: purchaseReceipts.receivedAt,
        organization: approvalRequests.organization,
        number: purchaseOrders.number,
        code: purchaseLines.code,
        name: purchaseLines.name,
        unit: purchaseLines.unit,
        quantity: purchaseReceipts.quantity,
        location: purchaseReceipts.location,
      })
      .from(purchaseReceipts)
      .innerJoin(
        purchaseOrders,
        eq(purchaseOrders.id, purchaseReceipts.orderId),
      )
      .innerJoin(
        approvalRequests,
        eq(approvalRequests.id, purchaseOrders.approvalId),
      )
      .innerJoin(
        purchaseLines,
        and(
          eq(purchaseLines.approvalId, approvalRequests.id),
          eq(purchaseLines.sourceLineId, purchaseReceipts.sourceLineId),
        ),
      )
      .where(orderScope(actor))
      .orderBy(desc(purchaseReceipts.receivedAt), desc(purchaseReceipts.id))
      .offset((page - 1) * 20)
      .limit(21);
    return {
      rows: rows.slice(0, 20).map((row) => ({
        ...row,
        number: poNumber(row.number),
        receivedAt: row.receivedAt.toISOString(),
      })),
      hasNext: rows.length > 20,
    };
  });
}
