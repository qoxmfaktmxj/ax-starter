import { randomUUID } from "node:crypto";
import { expect, it, beforeAll, afterAll } from "vitest";
import { and, eq, inArray, sql } from "drizzle-orm";
import { db } from "../../packages/server/db";
import {
  appUsers,
  approvalRequests,
  approvalSteps,
  commandResults,
  purchaseDrafts,
  purchaseLines,
  purchaseOrders,
  orderLines,
  purchaseReceipts,
  purchaseSubmissions,
  purchaseItems,
  suppliers,
  auditEvents,
} from "../../packages/server/db/schema";
import { resolveActorContext } from "../../packages/server/auth/context";
import {
  getPolicies,
  publishPolicy,
  previewPolicy,
} from "../../packages/server/approvals/policies";
import {
  savePurchaseDraft,
  reviewPurchase,
  submitPurchase,
  purchaseWorkspace,
  makeOrder,
  fulfillOrder,
  receiptRegister,
  orderWorkspace,
  orderSource,
} from "../../packages/server/purchasing/service";
import {
  transitionApproval,
  listApprovals,
} from "../../packages/server/approvals/service";
import { approvalDetail } from "../../packages/server/approvals/detail";

const user = "55555555-5555-4555-8555-555555555555",
  manager = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
  chief = "66666666-6666-4666-8666-666666666666",
  buyer = "77777777-7777-4777-8777-777777777777",
  admin = "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
  alt = "33333333-3333-4333-8333-333333333333";
const org = "11111111-1111-4111-8111-111111111111",
  orgB = "22222222-2222-4222-8222-222222222222",
  peer = randomUUID(),
  outside = randomUUID();
const ids: string[] = [],
  drafts: string[] = [];
beforeAll(async () => {
  await db.insert(appUsers).values(
    [peer, outside].map((id) => ({
      id,
      issuer: "purchase-test",
      subject: id,
      orgId: id === peer ? org : orgB,
      roleCode: "PURCHASER",
      dataScope: "ORG",
    })),
  );
});
afterAll(async () => {
  await db.transaction(async (tx) => {
    await tx
      .delete(purchaseReceipts)
      .where(
        inArray(
          purchaseReceipts.orderId,
          tx
            .select({ id: purchaseOrders.id })
            .from(purchaseOrders)
            .where(inArray(purchaseOrders.approvalId, ids)),
        ),
      );
    await tx.delete(orderLines).where(inArray(orderLines.approvalId, ids));
    await tx
      .delete(purchaseOrders)
      .where(inArray(purchaseOrders.approvalId, ids));
    await tx
      .delete(purchaseLines)
      .where(inArray(purchaseLines.approvalId, ids));
    await tx
      .delete(purchaseSubmissions)
      .where(inArray(purchaseSubmissions.approvalId, ids));
    await tx.delete(approvalSteps).where(inArray(approvalSteps.requestId, ids));
    await tx.delete(approvalRequests).where(inArray(approvalRequests.id, ids));
    await tx.delete(purchaseDrafts).where(inArray(purchaseDrafts.id, drafts));
    await tx
      .delete(commandResults)
      .where(inArray(commandResults.actorId, [peer, outside]));
    await tx.delete(appUsers).where(inArray(appUsers.id, [peer, outside]));
  });
});
async function prepare() {
  const ctx = await resolveActorContext(user);
  const { items } = await purchaseWorkspace(ctx);
  const lines = items.slice(0, 2).map((i, n) => ({
    id: randomUUID(),
    itemId: i.id,
    quantity: n === 0 ? 10 : 4,
  }));
  const draft = await savePurchaseDraft(ctx, {
    requestId: randomUUID(),
    lines,
  });
  drafts.push(draft.id);
  const review = await reviewPurchase(ctx, draft.id);
  const input = {
    rowVersion: draft.rowVersion,
    requestId: randomUUID(),
    reviewToken: review.reviewToken,
  };
  return { ctx, draft, review, input, lines };
}
async function submit() {
  const d = await prepare();
  const r = await submitPurchase(d.ctx, d.draft.id, d.input);
  ids.push(r.id);
  return { ...d, r };
}
const decision = async (actor: string, id: string, v: number) =>
  transitionApproval(await resolveActorContext(actor), id, "decision", {
    decision: "APPROVED",
    requestId: randomUUID(),
    rowVersion: v,
  });
async function approved() {
  const d = await submit();
  await decision(manager, d.r.id, 1);
  await decision(chief, d.r.id, 2);
  return d;
}

it("정책 게시 경합, 이전 검토 만료와 기존 결재선 보존", async () => {
  const ctx = await resolveActorContext(admin);
  const old = (await getPolicies(ctx)).policies.find(
    (p) => p.kind === "purchase",
  )!;
  const before = await submit(),
    waiting = await prepare();
  const newSteps = old.steps.map((s) =>
    s.source === "NAMED_EMPLOYEE"
      ? { ...s, employeeId: "00000000-0000-4000-8000-000000000005" }
      : s,
  );
  const body = {
    kind: "purchase",
    revision: old.revision,
    steps: newSteps,
    requestId: randomUUID(),
  };
  await expect(publishPolicy(waiting.ctx, body)).rejects.toMatchObject({
    status: 403,
  });
  expect(
    (
      await previewPolicy(ctx, {
        kind: "purchase",
        revision: old.revision,
        steps: newSteps,
        applicantId: user,
      })
    )[1].name,
  ).toContain("05");
  try {
    const race = await Promise.allSettled([
      publishPolicy(ctx, body),
      publishPolicy(ctx, { ...body, requestId: randomUUID() }),
    ]);
    expect(race.filter((x) => x.status === "fulfilled")).toHaveLength(1);
    await expect(
      submitPurchase(waiting.ctx, waiting.draft.id, waiting.input),
    ).rejects.toMatchObject({ status: 409 });
    const after = await submit();
    await decision(manager, before.r.id, 1);
    await decision(manager, after.r.id, 1);
    expect(
      (
        await listApprovals(await resolveActorContext(chief), "pending", 1)
      ).rows.map((r) => r.id),
    ).toContain(before.r.id);
    await expect(
      approvalDetail(await resolveActorContext(chief), after.r.id),
    ).rejects.toMatchObject({ status: 404 });
    await decision(alt, after.r.id, 2);
    await decision(chief, before.r.id, 2);
  } finally {
    const latest = (await getPolicies(ctx)).policies.find(
      (p) => p.kind === "purchase",
    )!;
    await publishPolicy(ctx, {
      ...old,
      revision: latest.revision,
      requestId: randomUUID(),
    });
  }
});
it("초안은 본인만 수정하고 유효한 품목과 수량만 상신한다", async () => {
  const { ctx, draft, lines, input } = await prepare();
  await expect(
    savePurchaseDraft(await resolveActorContext(admin), {
      ...draft,
      lines,
      requestId: randomUUID(),
    }),
  ).rejects.toMatchObject({ status: 404 });
  await expect(
    reviewPurchase(await resolveActorContext(admin), draft.id),
  ).rejects.toMatchObject({ status: 404 });
  for (const quantity of [0, -1, 0.1, 2147483648])
    await expect(
      savePurchaseDraft(ctx, {
        ...draft,
        lines: [{ ...lines[0], quantity }],
        requestId: randomUUID(),
      }),
    ).rejects.toThrow();
  await savePurchaseDraft(ctx, {
    ...draft,
    lines: [lines[0], { ...lines[0], id: randomUUID() }],
    requestId: randomUUID(),
  });
  await expect(reviewPurchase(ctx, draft.id)).rejects.toMatchObject({
    status: 422,
  });
  await expect(
    savePurchaseDraft(ctx, { ...draft, lines, requestId: randomUUID() }),
  ).rejects.toMatchObject({ status: 409 });
  await savePurchaseDraft(ctx, {
    ...draft,
    rowVersion: 2,
    lines,
    requestId: randomUUID(),
  });
  await expect(submitPurchase(ctx, draft.id, input)).rejects.toMatchObject({
    status: 409,
  });
  try {
    await db
      .update(purchaseItems)
      .set({ active: false })
      .where(eq(purchaseItems.id, lines[0].itemId));
    await expect(reviewPurchase(ctx, draft.id)).rejects.toMatchObject({
      status: 422,
    });
  } finally {
    await db
      .update(purchaseItems)
      .set({ active: true })
      .where(eq(purchaseItems.id, lines[0].itemId));
  }
});
it("승인 전, 반려, 회수, 타 조직과 타 업무를 발주할 수 없다", async () => {
  const { r, ctx, lines } = await submit();
  const b = await resolveActorContext(buyer),
    supplier = (await orderWorkspace(b, 1)).suppliers[0];
  const input = {
    requestId: randomUUID(),
    supplierId: supplier.id,
    lines: [{ sourceLineId: lines[0].id, quantity: 1 }],
  };
  await expect(makeOrder(b, r.id, input)).rejects.toMatchObject({
    status: 404,
  });
  await transitionApproval(ctx, r.id, "withdraw", {
    rowVersion: 1,
    requestId: randomUUID(),
  });
  await expect(orderSource(b, r.id)).rejects.toMatchObject({ status: 404 });
  const denied = await submit();
  await transitionApproval(
    await resolveActorContext(manager),
    denied.r.id,
    "decision",
    {
      rowVersion: 1,
      requestId: randomUUID(),
      decision: "REJECTED",
      reason: "다시 확인",
    },
  );
  await expect(orderSource(b, denied.r.id)).rejects.toMatchObject({
    status: 404,
  });
  const ok = await approved();
  await expect(
    makeOrder(await resolveActorContext(outside), ok.r.id, input),
  ).rejects.toMatchObject({ status: 404 });
  await expect(
    orderSource(await resolveActorContext(chief), ok.r.id),
  ).rejects.toMatchObject({ status: 403 });
  await expect(makeOrder(b, ok.r.id, input)).rejects.toMatchObject({
    status: 422,
  });
  const [edu] = await db
    .insert(approvalRequests)
    .values({
      kind: "education",
      orgId: org,
      ownerId: user,
      employeeId: "00000000-0000-4000-8000-000000000007",
      organization: "A",
      applicant: "가상",
      title: "교육",
      status: "APPROVED",
    })
    .returning();
  ids.push(edu.id);
  await expect(orderSource(b, edu.id)).rejects.toMatchObject({ status: 404 });
});
it("공급사 분할, 행별 원거래, 잔량 경합과 멱등 재전송", async () => {
  const d = await approved(),
    b = await resolveActorContext(buyer),
    other = await resolveActorContext(peer);
  const [a, s] = (await orderWorkspace(b, 1)).suppliers;
  const inA = {
    requestId: randomUUID(),
    supplierId: a.id,
    lines: d.lines.map((l, i) => ({ sourceLineId: l.id, quantity: i ? 4 : 6 })),
  };
  const po = await makeOrder(b, d.r.id, inA);
  expect(
    await makeOrder(b, d.r.id, { ...inA, lines: [...inA.lines].reverse() }),
  ).toEqual(po);
  await expect(
    makeOrder(b, d.r.id, { ...inA, supplierId: s.id }),
  ).rejects.toMatchObject({ status: 409 });
  expect((await orderSource(b, d.r.id)).lines.map((l) => l.remaining)).toEqual([
    4, 0,
  ]);
  const inB = {
    requestId: randomUUID(),
    supplierId: s.id,
    lines: [{ sourceLineId: d.lines[0].id, quantity: 4 }],
  };
  const race = await Promise.allSettled([
    makeOrder(b, d.r.id, inB),
    makeOrder(other, d.r.id, { ...inB, requestId: randomUUID() }),
  ]);
  expect(race.filter((x) => x.status === "fulfilled")).toHaveLength(1);
  expect(race.find((x) => x.status === "rejected")).toMatchObject({
    reason: { status: 409, code: "INSUFFICIENT_REMAINING" },
  });
  const receipt = await orderSource(b, d.r.id);
  expect(receipt.lines.map((l) => l.remaining)).toEqual([0, 0]);
  expect(receipt.orders).toHaveLength(2);
  const detail = await approvalDetail(d.ctx, d.r.id);
  expect(detail.kind === "purchase" && detail.purchase.orders).toEqual(
    receipt.orders,
  );
});
it("두 번째 행 쓰기 실패는 PO, 수량, 성공 감사와 멱등 기록을 모두 롤백한다", async () => {
  const d = await approved(),
    b = await resolveActorContext(buyer);
  const [supplier] = (await orderWorkspace(b, 1)).suppliers;
  const input = {
    requestId: randomUUID(),
    supplierId: supplier.id,
    lines: d.lines.map((l) => ({ sourceLineId: l.id, quantity: 1 })),
  };
  if (new URL(process.env.DATABASE_URL!).pathname !== "/ax_integration")
    throw Error("격리 DB 필요");
  const guard = "test_order_" + d.r.id.replaceAll("-", "");
  await db.execute(
    sql.raw(
      `alter table purchase_order_lines add constraint "${guard}" check (source_line_id <> '${d.lines[1].id}'::uuid) not valid`,
    ),
  );
  const count = async () =>
    (
      await db
        .select({ id: auditEvents.id })
        .from(auditEvents)
        .where(
          and(
            eq(auditEvents.actorId, buyer),
            eq(auditEvents.action, "purchase.order.create"),
            eq(auditEvents.outcome, "SUCCESS"),
          ),
        )
    ).length;
  const baseline = await count();
  try {
    await expect(makeOrder(b, d.r.id, input)).rejects.toThrow();
  } finally {
    await db.execute(
      sql.raw(`alter table purchase_order_lines drop constraint "${guard}"`),
    );
  }
  const snapshot = await orderSource(b, d.r.id);
  expect(snapshot.orders).toHaveLength(0);
  expect(snapshot.lines.map((l) => l.remaining)).toEqual([10, 4]);
  expect(await count()).toBe(baseline);
  expect(
    await db
      .select()
      .from(commandResults)
      .where(eq(commandResults.idempotencyKey, input.requestId)),
  ).toHaveLength(0);
  try {
    await db
      .update(suppliers)
      .set({ active: false })
      .where(eq(suppliers.id, supplier.id));
    await expect(makeOrder(b, d.r.id, input)).rejects.toMatchObject({
      status: 422,
    });
  } finally {
    await db
      .update(suppliers)
      .set({ active: true })
      .where(eq(suppliers.id, supplier.id));
  }
  await makeOrder(b, d.r.id, input);
});

it("확정 발주만 입고하고 다른 조직, 초과 수량, 중복 접수를 구분한다", async () => {
  const d = await approved(),
    ctx = await resolveActorContext(buyer);
  const supplier = (await orderWorkspace(ctx, 1)).suppliers[0];
  const source = (await orderSource(ctx, d.r.id)).lines[0];
  const order = await makeOrder(ctx, d.r.id, {
    supplierId: supplier.id,
    requestId: randomUUID(),
    lines: [{ sourceLineId: source.sourceLineId, quantity: 4 }],
  });
  const confirm = {
    action: "confirm",
    orderId: order.id,
    requestId: randomUUID(),
  };
  const receive = {
    action: "receive",
    orderId: order.id,
    sourceLineId: source.sourceLineId,
    requestId: randomUUID(),
    quantity: 3,
    location: "WH-A",
  };
  await expect(fulfillOrder(ctx, d.r.id, receive)).rejects.toMatchObject({
    status: 422,
  });
  await expect(
    fulfillOrder(await resolveActorContext(outside), d.r.id, confirm),
  ).rejects.toMatchObject({ status: 404 });
  await fulfillOrder(ctx, d.r.id, confirm);
  expect(await fulfillOrder(ctx, d.r.id, confirm)).toEqual({ id: order.id });
  const [first, second] = await Promise.all([
    fulfillOrder(ctx, d.r.id, receive),
    fulfillOrder(ctx, d.r.id, receive),
  ]);
  expect(first.id).toBe(second.id);
  await expect(
    fulfillOrder(ctx, d.r.id, { ...receive, quantity: 1 }),
  ).rejects.toMatchObject({ status: 409 });
  await expect(
    fulfillOrder(ctx, d.r.id, { ...receive, requestId: randomUUID() }),
  ).rejects.toMatchObject({ status: 409 });
  const race = await Promise.allSettled(
    [ctx, await resolveActorContext(peer)].map((actor) =>
      fulfillOrder(actor, d.r.id, {
        ...receive,
        quantity: 1,
        requestId: randomUUID(),
      }),
    ),
  );
  expect(race.filter((x) => x.status === "fulfilled")).toHaveLength(1);
  expect((await orderSource(ctx, d.r.id)).orders[0].lines[0].received).toBe(4);
  const own = (await receiptRegister(ctx, 1)).rows.filter(
    (row) => row.number === order.number,
  );
  expect(own.map((row) => row.quantity).sort()).toEqual([1, 3]);
  expect(own.every((row) => row.location === "WH-A")).toBe(true);
  expect(
    (await receiptRegister(await resolveActorContext(outside), 1)).rows.some(
      (row) => row.number === order.number,
    ),
  ).toBe(false);
});
