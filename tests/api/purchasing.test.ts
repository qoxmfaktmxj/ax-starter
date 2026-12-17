import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { z } from "zod";
import {
  purchaseSave,
  orderCommand,
  fulfillmentCommand,
} from "../../packages/contracts/purchasing";
import { api, type Client, db, RawBody } from "./harness";
import {
  checkedApproval,
  org,
  denied,
  invalid,
  missing,
  reused,
  stale,
} from "./approval-fixtures";
import { timeRequest } from "./time-fixtures";
import { expectInvalid } from "./fixtures/finance";
import {
  purchaseFixture,
  applicantEmployee,
  purchaseRequest,
  purchasePath,
  ordersPath,
  receiptsPath,
  workspace,
  savePurchaseDraft,
  reviewPurchase,
  submitPurchase,
  orderWorkspace,
  orderSource,
  makeOrder,
  fulfillOrder,
  receiptRegister,
  checkPurchaseCommand,
} from "./fixtures/purchasing";

const {
  users,
  approvals,
  items,
  suppliers,
  draftInput,
  prepare,
  submit,
  approved,
} = purchaseFixture("API81");

// 같은 조직의 두 발주 계정이 결재 헤더 잠금에 함께 대기한 뒤 잔량을 다시 읽게 한다.
async function raceRemaining<T>(
  id: string,
  send: (client: Client) => Promise<T>,
) {
  const lock = await db.connect();
  let pending: Promise<PromiseSettledResult<T>[]> | undefined;
  try {
    await lock.query("begin");
    const { rows } = await lock.query(
      "select pg_backend_pid() as pid from approval_requests where id=$1 and status='APPROVED' for update",
      [id],
    );
    expect(rows).toHaveLength(1);
    pending = Promise.allSettled(
      [users.buyer.client, users.peer.client].map(send),
    );
    await expect
      .poll(
        async () => {
          const blocked = await db.query(
            `with recursive waiting(pid) as (
           select $1::int union select a.pid from pg_stat_activity a
           join waiting w on w.pid=any(pg_blocking_pids(a.pid))
         ) select (count(*)-1)::int as n from waiting`,
            [rows[0].pid],
          );
          return blocked.rows[0].n;
        },
        { timeout: 5000 },
      )
      .toBeGreaterThanOrEqual(2);
    return pending;
  } finally {
    try {
      await lock.query("rollback");
    } finally {
      lock.release();
      await pending;
    }
  }
}
it("로그인 전 출처와 요청 형식, 문서 UUID, 페이지와 입력 계약을 검증한다", async () => {
  const anon = api.anonymous(),
    client = users.owner.client;
  for (const p of [purchasePath, ordersPath, receiptsPath]) {
    await expect(purchaseRequest(anon, p)).rejects.toMatchObject({
      status: 401,
    });
  }
  for (const p of [
    purchasePath,
    ...["submit", "orders", "fulfillment"].map(
      (route) => purchasePath + "/bad/" + route,
    ),
  ]) {
    await expect(
      purchaseRequest(
        anon,
        p,
        {},
        { origin: "https://invalid.example", "content-type": "text/plain" },
      ),
    ).rejects.toMatchObject(denied);
    await expect(
      purchaseRequest(anon, p, {}, { "content-type": "text/plain" }),
    ).rejects.toMatchObject({ ...invalid, message: "JSON 요청이 필요합니다" });
    await expect(purchaseRequest(anon, p, {})).rejects.toMatchObject({
      status: 401,
    });
  }
  for (const [route, body] of [
    ["review", undefined],
    ["submit", {}],
    ["orders", undefined],
    ["orders", {}],
    ["fulfillment", {}],
  ] as const) {
    await expect(
      purchaseRequest(client, purchasePath + "/bad/" + route, body),
    ).rejects.toMatchObject({
      ...missing,
      message: "신청서를 찾을 수 없습니다.",
    });
  }
  await expectInvalid(
    savePurchaseDraft(client, new RawBody("{")),
    purchaseSave,
    null,
  );
  const bad = { requestId: randomUUID(), supplierId: suppliers[0], lines: [] };
  await expectInvalid(makeOrder(client, randomUUID(), bad), orderCommand, bad);
  await expectInvalid(
    fulfillOrder(client, randomUUID(), {}),
    fulfillmentCommand,
    {},
  );
  const page = z.coerce.number().int().positive().max(100000);
  await expectInvalid(orderWorkspace(client, 0), page, "0");
  await expectInvalid(receiptRegister(client, 100001), page, "100001");
  await expect(orderWorkspace(client)).rejects.toMatchObject(denied);
  await expect(receiptRegister(client)).rejects.toMatchObject(denied);
  await expect(
    orderWorkspace(users.buyer.client, 100000),
  ).resolves.toMatchObject({ rows: [], hasNext: false });
  await expect(receiptRegister(users.buyer.client, 100000)).resolves.toEqual({
    rows: [],
    hasNext: false,
  });
});

// 다섯 명령에 default와 중첩 배열은 없다. 초안 행의 nullable 필드는 생략할 수 없다.
it("초안은 본인만 수정하고 유효한 품목과 수량만 상신한다", async () => {
  const { client: owner, actor } = users.owner;
  const admin = await api.as("hr-admin");
  const initial = draftInput();
  const partial = {
    ...initial,
    lines: [{ id: initial.lines[0].id, itemId: null, quantity: null }],
  };
  const saved = await savePurchaseDraft(owner, partial);
  await expect(reviewPurchase(owner, saved.id)).rejects.toMatchObject(invalid);
  const absent = {
    ...partial,
    lines: [{ id: partial.lines[0].id, itemId: null }],
  };
  await expectInvalid(savePurchaseDraft(owner, absent), purchaseSave, absent);
  const { create, draft, lines, input } = await prepare();
  await expect(savePurchaseDraft(owner, create)).resolves.toEqual(draft);
  await expect(
    savePurchaseDraft(owner, { ...create, lines: [...lines].reverse() }),
  ).rejects.toMatchObject(reused);
  await checkPurchaseCommand(actor, "purchase.save", draft.id, create, draft);
  const inbox = await workspace(owner);
  expect(inbox.items.map((row) => row.id)).toEqual(
    expect.arrayContaining(items),
  );
  expect(inbox.drafts).toContainEqual({ ...draft, lines });
  await expect(
    savePurchaseDraft(admin, { ...draft, lines, requestId: randomUUID() }),
  ).rejects.toMatchObject(missing);
  await expect(reviewPurchase(admin, draft.id)).rejects.toMatchObject(missing);
  for (const quantity of [0, -1, 0.1, 2147483648]) {
    const bad = {
      ...draft,
      lines: [{ ...lines[0], quantity }],
      requestId: randomUUID(),
    };
    await expectInvalid(savePurchaseDraft(owner, bad), purchaseSave, bad);
  }
  await expect(
    savePurchaseDraft(owner, {
      ...draft,
      lines: [lines[0], lines[0]],
      requestId: randomUUID(),
    }),
  ).rejects.toMatchObject({ ...invalid, message: "중복된 품목 행입니다." });
  await savePurchaseDraft(owner, {
    ...draft,
    lines: [lines[0], { ...lines[0], id: randomUUID() }],
    requestId: randomUUID(),
  });
  await expect(reviewPurchase(owner, draft.id)).rejects.toMatchObject(invalid);
  await expect(
    savePurchaseDraft(owner, { ...draft, lines, requestId: randomUUID() }),
  ).rejects.toMatchObject(stale);
  await savePurchaseDraft(owner, {
    ...draft,
    rowVersion: 2,
    lines,
    requestId: randomUUID(),
  });
  await expect(submitPurchase(owner, draft.id, input)).rejects.toMatchObject(
    stale,
  );
  await db.query("update purchase_items set active=false where id=$1", [
    items[0],
  ]);
  try {
    await expect(reviewPurchase(owner, draft.id)).rejects.toMatchObject(
      invalid,
    );
  } finally {
    await db.query("update purchase_items set active=true where id=$1", [
      items[0],
    ]);
  }
});

it("서로 다른 유효 품목도 행 UUID의 대소문자만 다르면 생성과 수정을 거부한다", async () => {
  const { client, actor } = users.owner;
  const { draft, lines } = await prepare();
  const duplicate = {
    requestId: randomUUID(),
    lines: [lines[0], { ...lines[1], id: lines[0].id.toUpperCase() }],
  };
  expect(duplicate.lines[0].itemId).not.toBe(duplicate.lines[1].itemId);
  expect(duplicate.lines[0].id).not.toBe(duplicate.lines[1].id);
  const update = { ...duplicate, ...draft, requestId: randomUUID() };
  const count = async () =>
    (
      await db.query(
        "select count(*)::int as n from purchase_drafts where owner_id=$1",
        [actor],
      )
    ).rows[0].n;
  const before = await count();
  for (const input of [duplicate, update]) {
    await expect(savePurchaseDraft(client, input)).rejects.toMatchObject({
      ...invalid,
      message: "중복된 품목 행입니다.",
    });
  }
  expect(await count()).toBe(before);
  const unchanged = await db.query(
    "select lines,row_version from purchase_drafts where id=$1 and owner_id=$2",
    [draft.id, actor],
  );
  expect(unchanged.rows).toEqual([{ lines, row_version: draft.rowVersion }]);
  expect(
    (
      await db.query(
        "select result from command_results where actor_id=$1 and operation='purchase.save' and idempotency_key=any($2)",
        [actor, [duplicate.requestId, update.requestId]],
      )
    ).rows,
  ).toEqual([]);
});

it("기존 구매 초안의 대소문자 중복 행은 검토와 상신 모두 422로 거부한다", async () => {
  const { client, actor } = users.owner;
  const { draft, input, lines } = await prepare();
  // 과거에 저장된 중복 행을 재현한다. 두 품목과 수량은 유효한 검토본 그대로 둔다.
  const legacy = [lines[0], { ...lines[1], id: lines[0].id.toUpperCase() }];
  const seeded = await db.query(
    "update purchase_drafts set lines=$1 where id=$2 and owner_id=$3 and row_version=$4",
    [JSON.stringify(legacy), draft.id, actor, draft.rowVersion],
  );
  expect(seeded.rowCount).toBe(1);
  const approvals = async () =>
    (
      await db.query(
        "select count(*)::int as n from approval_requests where owner_id=$1",
        [actor],
      )
    ).rows[0].n;
  const before = await approvals();
  // 미수정 서버는 검토 토큰을 발급하므로 해당 토큰으로 상신까지 진행해 구매 행 충돌을 재현한다.
  const [reviewed] = await Promise.allSettled([
    reviewPurchase(client, draft.id),
  ]);
  const [submitted] = await Promise.allSettled([
    submitPurchase(client, draft.id, {
      ...input,
      reviewToken:
        reviewed.status === "fulfilled"
          ? reviewed.value.reviewToken
          : input.reviewToken,
    }),
  ]);
  const rejection = {
    status: "rejected",
    reason: { ...invalid, message: "중복된 품목 행입니다." },
  };
  expect(submitted).toMatchObject(rejection);
  expect(reviewed.status === "rejected" && reviewed.reason).toMatchObject(
    rejection.reason,
  );
  expect(await approvals()).toBe(before);
  const effects = await db.query(
    `select (select count(*) from purchase_submissions where draft_id=$1)::int as submissions,
      (select count(*) from command_results where actor_id=$2 and operation='purchase.submit' and idempotency_key=$3)::int as commands`,
    [draft.id, actor, input.requestId],
  );
  expect(effects.rows).toEqual([{ submissions: 0, commands: 0 }]);
});

it("상신 재전송은 같은 접수번호를 반환하고 새 요청에는 원래 결재 ID를 제공한다", async () => {
  const { client, actor } = users.owner;
  const { draft, input, review, lines } = await prepare();
  expect(review.steps).toHaveLength(2);
  const [a, b] = await Promise.all([
    submitPurchase(client, draft.id, input),
    submitPurchase(client, draft.id, input),
  ]);
  expect(a).toEqual(b);
  expect(a.status).toBe("PENDING");
  await expect(
    submitPurchase(client, draft.id, { ...input, rowVersion: 2 }),
  ).rejects.toMatchObject(reused);
  const locked = {
    status: 409,
    code: "ALREADY_SUBMITTED",
    approvalId: a.id,
    message: "이미 상신한 구매요청입니다.",
  };
  await expect(
    submitPurchase(client, draft.id, { ...input, requestId: randomUUID() }),
  ).rejects.toMatchObject(locked);
  await expect(reviewPurchase(client, draft.id)).rejects.toMatchObject(locked);
  await expect(
    savePurchaseDraft(client, { ...draft, lines, requestId: randomUUID() }),
  ).rejects.toMatchObject(locked);
  expect((await workspace(client)).drafts.map((row) => row.id)).not.toContain(
    draft.id,
  );
  const detail = await timeRequest(client, "/api/approvals/" + a.id);
  expect(detail).toMatchObject({
    kind: "purchase",
    receipt: a.receipt,
    purchase: { lines: review.lines, orders: [] },
  });
  await checkPurchaseCommand(actor, "purchase.submit", draft.id, input, a);
});

it("승인 전, 반려, 회수, 타 조직과 타 업무를 발주할 수 없다", async () => {
  const { r, lines } = await submit();
  const buyer = users.buyer.client;
  const list = await orderWorkspace(buyer);
  expect(list.suppliers.map((row) => row.id)).toEqual(
    expect.arrayContaining(suppliers),
  );
  const input = {
    requestId: randomUUID(),
    supplierId: suppliers[0],
    lines: [{ sourceLineId: lines[0].id, quantity: 1 }],
  };
  await expect(makeOrder(buyer, r.id, input)).rejects.toMatchObject(missing);
  const withdrawn = await checkedApproval(
    await timeRequest(
      users.owner.client,
      "/api/approvals/" + r.id + "/withdraw",
      { requestId: randomUUID(), rowVersion: 1 },
    ),
  );
  expect(withdrawn.status).toBe("WITHDRAWN");
  await expect(orderSource(buyer, r.id)).rejects.toMatchObject(missing);
  const declined = await submit();
  const rejected = await checkedApproval(
    await timeRequest(
      approvals.manager,
      "/api/approvals/" + declined.r.id + "/decision",
      {
        requestId: randomUUID(),
        rowVersion: 1,
        decision: "REJECTED",
        reason: "다시 확인",
      },
    ),
  );
  expect(rejected.status).toBe("REJECTED");
  await expect(orderSource(buyer, declined.r.id)).rejects.toMatchObject(
    missing,
  );
  const ok = await approved();
  await expect(
    makeOrder(users.outside.client, ok.r.id, input),
  ).rejects.toMatchObject(missing);
  await expect(orderSource(approvals.chief, ok.r.id)).rejects.toMatchObject(
    denied,
  );
  await expect(makeOrder(buyer, ok.r.id, input)).rejects.toMatchObject(invalid);
  const { rows } = await db.query(
    `insert into approval_requests(kind,org_id,owner_id,employee_id,organization,applicant,title,status)
     values ('education',$1,$2,$3,'A','가상','교육','APPROVED') returning id`,
    [org, users.owner.actor, applicantEmployee],
  );
  await expect(orderSource(buyer, rows[0].id)).rejects.toMatchObject(missing);
});

it("공급사 분할, 잔량 경합과 발주 행 재정렬의 멱등 처리를 검증한다", async () => {
  const d = await approved(),
    b = users.buyer.client;
  const { id } = d.r;
  const rows = (await orderWorkspace(b)).rows;
  expect(rows.find((row) => row.id === id)?.receipt).toBe(d.r.receipt);
  const inA = {
    requestId: randomUUID(),
    supplierId: suppliers[0],
    lines: d.lines.map((row, i) => ({
      sourceLineId: row.id,
      quantity: i ? 4 : 6,
    })),
  };
  const po = await makeOrder(b, id, inA);
  await expect(
    makeOrder(b, id, { ...inA, lines: [...inA.lines].reverse() }),
  ).resolves.toEqual(po);
  await expect(
    makeOrder(b, id, { ...inA, supplierId: suppliers[1] }),
  ).rejects.toMatchObject(reused);
  await checkPurchaseCommand(
    users.buyer.actor,
    "purchase.order.create",
    id,
    inA,
    po,
  );
  expect((await orderSource(b, id)).lines.map((row) => row.remaining)).toEqual([
    4, 0,
  ]);
  const inB = {
    requestId: randomUUID(),
    supplierId: suppliers[1],
    lines: [{ sourceLineId: d.lines[0].id, quantity: 4 }],
  };
  const results = await raceRemaining(id, (actor) =>
    makeOrder(actor, id, { ...inB, requestId: randomUUID() }, "po-remaining"),
  );
  expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  expect(results.find((r) => r.status === "rejected")).toMatchObject({
    reason: { status: 409, code: "INSUFFICIENT_REMAINING" },
  });
  const source = await orderSource(b, id);
  expect(source.lines.map((row) => row.remaining)).toEqual([0, 0]);
  expect(source.orders).toHaveLength(2);
  expect(source.orders[0].supplier).not.toBe(source.orders[1].supplier);
  await expect(
    timeRequest(users.owner.client, "/api/approvals/" + id),
  ).resolves.toMatchObject({
    kind: "purchase",
    purchase: { orders: source.orders },
  });
});

it("두 번째 발주 행 쓰기가 실패하면 발주, 수량, 성공 감사와 멱등 기록을 모두 롤백한다", async () => {
  const d = await approved(),
    b = users.buyer.client;
  const input = {
    requestId: randomUUID(),
    supplierId: suppliers[0],
    lines: d.lines.map((line) => ({ sourceLineId: line.id, quantity: 1 })),
  };
  const count = async () =>
    (
      await db.query(
        "select count(*)::int as n from audit_events where actor_id=$1 and action='purchase.order.create' and outcome='SUCCESS'",
        [users.buyer.actor],
      )
    ).rows[0].n;
  const baseline = await count();
  expect(
    (await db.query("select current_database() as name")).rows[0].name,
  ).toBe("ax_e2e");
  const guard = "test_order_" + d.r.id.replaceAll("-", "");
  // 이 시험의 결재 ID와 두 번째 행에만 적용한다. 두 값은 UUID 계약을 검증한 뒤 사용한다.
  const second = z.uuid().parse(d.lines[1].id);
  await db.query(`alter table purchase_order_lines add constraint "${guard}"
    check (approval_id <> '${d.r.id}'::uuid or source_line_id <> '${second}'::uuid) not valid`);
  try {
    await expect(makeOrder(b, d.r.id, input)).rejects.toMatchObject({
      status: 500,
      code: "INTERNAL",
    });
  } finally {
    await db.query(
      `alter table purchase_order_lines drop constraint "${guard}"`,
    );
  }
  const snapshot = await orderSource(b, d.r.id);
  expect(snapshot.orders).toEqual([]);
  expect(snapshot.lines.map((line) => line.remaining)).toEqual([10, 4]);
  expect(await count()).toBe(baseline);
  expect(
    (
      await db.query(
        "select idempotency_key from command_results where actor_id=$1 and operation='purchase.order.create' and idempotency_key=$2",
        [users.buyer.actor, input.requestId],
      )
    ).rows,
  ).toEqual([]);
  await db.query("update purchase_suppliers set active=false where id=$1", [
    input.supplierId,
  ]);
  try {
    await expect(makeOrder(b, d.r.id, input)).rejects.toMatchObject(invalid);
  } finally {
    await db.query("update purchase_suppliers set active=true where id=$1", [
      input.supplierId,
    ]);
  }
  await makeOrder(b, d.r.id, input);
});

it("확정 발주만 입고하고 다른 조직, 초과 수량, 중복 접수를 구분한다", async () => {
  const d = await approved(),
    b = users.buyer.client;
  const { id } = d.r;
  const source = (await orderSource(b, id)).lines[0];
  const order = await makeOrder(b, id, {
    supplierId: suppliers[0],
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
  await expect(fulfillOrder(b, id, receive)).rejects.toMatchObject(invalid);
  await expect(
    fulfillOrder(users.outside.client, id, confirm),
  ).rejects.toMatchObject(missing);
  const done = await fulfillOrder(b, id, confirm);
  expect(done).toEqual({ id: order.id });
  await expect(fulfillOrder(b, id, confirm)).resolves.toEqual(done);
  await expect(
    fulfillOrder(b, id, { ...confirm, requestId: randomUUID() }),
  ).rejects.toMatchObject(stale);
  const otherOrder = await makeOrder(b, id, {
    supplierId: suppliers[1],
    requestId: randomUUID(),
    lines: [{ sourceLineId: d.lines[1].id, quantity: 1 }],
  });
  await expect(
    fulfillOrder(b, id, { ...confirm, orderId: otherOrder.id }),
  ).rejects.toMatchObject(reused);
  await checkPurchaseCommand(
    users.buyer.actor,
    "purchase.order.confirm",
    id,
    confirm,
    done,
  );
  const [first, second] = await Promise.all([
    fulfillOrder(b, id, receive),
    fulfillOrder(b, id, receive),
  ]);
  expect(first).toEqual(second);
  await expect(
    fulfillOrder(b, id, { ...receive, location: " WH-A " }),
  ).resolves.toEqual(first);
  await expect(
    fulfillOrder(b, id, { ...receive, quantity: 1 }),
  ).rejects.toMatchObject(reused);
  await checkPurchaseCommand(
    users.buyer.actor,
    "purchase.receipt.create",
    id,
    receive,
    first,
  );
  await expect(
    fulfillOrder(b, id, { ...receive, requestId: randomUUID() }),
  ).rejects.toMatchObject({ status: 409, code: "RECEIPT_EXCEEDS_ORDER" });
  const race = await raceRemaining(id, (actor) =>
    fulfillOrder(
      actor,
      id,
      { ...receive, requestId: randomUUID(), quantity: 1 },
      "receipt-remaining",
    ),
  );
  expect(race.filter((row) => row.status === "fulfilled")).toHaveLength(1);
  expect(race.find((row) => row.status === "rejected")).toMatchObject({
    reason: { status: 409, code: "RECEIPT_EXCEEDS_ORDER" },
  });
  expect((await orderSource(b, id)).orders[0].lines[0].received).toBe(4);
  const own = (await receiptRegister(b)).rows.filter(
    (row) => row.number === order.number,
  );
  expect(own.map((row) => row.quantity).sort()).toEqual([1, 3]);
  expect(own.every((row) => row.location === "WH-A")).toBe(true);
  expect(
    (await receiptRegister(users.outside.client)).rows.some(
      (row) => row.number === order.number,
    ),
  ).toBe(false);
});
