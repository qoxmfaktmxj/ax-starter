import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect } from "vitest";
import { z } from "zod";
import {
  fulfillmentCommand,
  orderCommand,
  purchaseSave,
} from "../../../packages/contracts/purchasing";
import { submitCommand } from "../../../packages/contracts/approvals";
import { documentNumber } from "../../../packages/core/document-number";
import { api, type Client, db } from "../harness";
import {
  checkedApproval,
  expectCommand,
  managerId,
  org,
  request,
  savedDraft,
} from "../approval-fixtures";
import { timeRequest } from "../time-fixtures";

export const purchasePath = "/api/purchase-requests";
export const ordersPath = "/api/purchase-orders";
export const receiptsPath = "/api/purchase-receipts";
export const chiefId = "66666666-6666-4666-8666-666666666666";
export const applicantEmployee = "00000000-0000-4000-8000-000000000007";
const otherOrg = "22222222-2222-4222-8222-222222222222";
export const idResult = z.strictObject({ id: z.uuid() });
export const orderResult = idResult.extend({
  number: z.string().regex(/^PO-[0-9]{8,}$/),
  approvalId: z.uuid(),
});
const option = idResult.extend({ code: z.string(), name: z.string() });
const item = option.extend({ unit: z.string() });
const line = item.extend({ sourceLineId: z.uuid(), quantity: z.int() });
const reviewSchema = z.strictObject({
  rowVersion: z.int(),
  reviewToken: submitCommand.shape.reviewToken,
  lines: z.array(line),
  steps: z.array(z.strictObject({ label: z.string(), name: z.string() })),
});
const orderHeader = idResult.extend({
  title: z.string(),
  organization: z.string(),
  receipt: z.string().regex(/^AX-[0-9]{8,}$/),
});
const sourceSchema = orderHeader.extend({
  lines: z.array(line.extend({ remaining: z.int() })),
  orders: z.array(
    z.strictObject({
      id: z.uuid(),
      number: z.string(),
      supplier: z.string(),
      createdAt: z.iso.datetime(),
      confirmedAt: z.iso.datetime().nullable(),
      lines: z.array(
        z.strictObject({
          sourceLineId: z.uuid(),
          quantity: z.int(),
          received: z.int(),
        }),
      ),
    }),
  ),
});

export function purchaseRequest(
  client: Client,
  path: string,
  body?: unknown,
  headers?: Record<string, string>,
) {
  // 입고 장부는 이미 Rust 경로다. 상호 비교 중에도 Caddy를 경유한다.
  const direct =
    !client.direct &&
    process.env.AX_RECORD_SIDE === "rust" &&
    (path.startsWith(purchasePath) || path.startsWith(ordersPath));
  return request(
    direct ? api.via("rust", client) : client,
    path,
    body,
    headers,
  );
}
export async function workspace(client: Client) {
  return z
    .strictObject({
      items: z.array(item),
      drafts: z.array(
        savedDraft.extend({
          lines: z.array(
            z.strictObject({
              id: z.uuid(),
              itemId: z.uuid().nullable(),
              quantity: z.int().nullable(),
            }),
          ),
        }),
      ),
    })
    .parse(await purchaseRequest(client, purchasePath));
}
export async function savePurchaseDraft(client: Client, input: unknown) {
  return savedDraft.parse(await purchaseRequest(client, purchasePath, input));
}
export async function reviewPurchase(client: Client, id: string) {
  return reviewSchema.parse(
    await purchaseRequest(client, purchasePath + "/" + id + "/review"),
  );
}
export async function submitPurchase(
  client: Client,
  id: string,
  input: unknown,
) {
  return checkedApproval(
    await purchaseRequest(client, purchasePath + "/" + id + "/submit", input),
  );
}
export async function orderWorkspace(client: Client, page = 1) {
  return z
    .strictObject({
      rows: z.array(orderHeader),
      hasNext: z.boolean(),
      suppliers: z.array(option),
    })
    .parse(await purchaseRequest(client, ordersPath + "?page=" + page));
}
export async function checkOrderNumber(order: { id: string; number: string }) {
  const result = await db.query(
    "select number from purchase_orders where id=$1",
    [order.id],
  );
  expect(result.rows).toHaveLength(1);
  expect(order.number).toBe(
    documentNumber("purchaseOrder", result.rows[0].number),
  );
}
export async function orderSource(client: Client, id: string) {
  const source = sourceSchema.parse(
    await purchaseRequest(client, purchasePath + "/" + id + "/orders"),
  );
  const { rows } = await db.query(
    "select receipt from approval_requests where id=$1",
    [id],
  );
  expect(source.receipt).toBe(
    documentNumber("approvalReceipt", rows[0].receipt),
  );
  for (const order of source.orders) await checkOrderNumber(order);
  return source;
}
export async function makeOrder(
  client: Client,
  id: string,
  input: unknown,
  race?: string,
) {
  const result = orderResult.parse(
    await purchaseRequest(
      client,
      purchasePath + "/" + id + "/orders",
      input,
      race ? { "x-ax-test-race": race } : undefined,
    ),
  );
  await checkOrderNumber(result);
  return result;
}
export async function fulfillOrder(
  client: Client,
  id: string,
  input: unknown,
  race?: string,
) {
  return idResult.parse(
    await purchaseRequest(
      client,
      purchasePath + "/" + id + "/fulfillment",
      input,
      race ? { "x-ax-test-race": race } : undefined,
    ),
  );
}
export async function receiptRegister(client: Client, page = 1) {
  const result = z
    .strictObject({
      rows: z.array(
        z.strictObject({
          id: z.uuid(),
          receivedAt: z.iso.datetime(),
          organization: z.string(),
          number: z.string(),
          code: z.string(),
          name: z.string(),
          unit: z.string(),
          quantity: z.int(),
          location: z.string(),
        }),
      ),
      hasNext: z.boolean(),
    })
    .parse(await purchaseRequest(client, receiptsPath + "?page=" + page));
  const { rows } = await db.query(
    "select r.id,o.number from purchase_receipts r join purchase_orders o on o.id=r.order_id where r.id=any($1)",
    [result.rows.map((row) => row.id)],
  );
  for (const row of result.rows)
    expect(row.number).toBe(
      documentNumber(
        "purchaseOrder",
        rows.find((r) => r.id === row.id)!.number,
      ),
    );
  return result;
}

export type PurchaseOperation =
  | "purchase.save"
  | "purchase.submit"
  | "purchase.order.create"
  | "purchase.order.confirm"
  | "purchase.receipt.create";
export async function checkPurchaseCommand(
  actor: string,
  operation: PurchaseOperation,
  id: string,
  body: unknown,
  result: { id: string },
) {
  const { requestId } = z.object({ requestId: z.uuid() }).parse(body);
  let payload: unknown, fields: string[];
  if (operation === "purchase.save") {
    payload = purchaseSave.parse(body);
    fields = ["lines"];
  } else if (operation === "purchase.submit") {
    payload = { id, input: submitCommand.parse(body) };
    fields = ["status", "steps"];
  } else if (operation === "purchase.order.create") {
    const { supplierId, lines } = orderCommand.parse(body);
    payload = {
      id,
      supplierId,
      lines: lines.sort((a, b) => a.sourceLineId.localeCompare(b.sourceLineId)),
    };
    fields = ["supplier", "lines"];
    await checkOrderNumber(orderResult.parse(result));
  } else {
    const input = fulfillmentCommand.parse(body);
    payload = { approvalId: id, ...input };
    fields =
      input.action === "confirm" ? ["confirmedAt"] : ["quantity", "location"];
  }
  const audit = await expectCommand(
    actor,
    operation,
    requestId,
    payload,
    result,
  );
  expect(audit.changed_fields).toEqual(fields);
}
export async function decide(client: Client, id: string, rowVersion: number) {
  return checkedApproval(
    await timeRequest(client, "/api/approvals/" + id + "/decision", {
      requestId: randomUUID(),
      rowVersion,
      decision: "APPROVED",
    }),
  );
}

export function purchaseFixture(tag: "API81" | "HO81") {
  const users = {} as Record<
    "owner" | "buyer" | "peer" | "outside",
    { client: Client; actor: string }
  >;
  const approvals = {} as Record<"manager" | "chief", Client>;
  const items: string[] = [],
    suppliers: string[] = [];
  const actors: string[] = [];
  beforeAll(async () => {
    expect(
      (await db.query("select current_database() as name")).rows[0].name,
    ).toBe("ax_e2e");
    const keys =
      tag === "API81"
        ? (["owner", "buyer", "peer", "outside"] as const)
        : (["owner", "buyer"] as const);
    const names = keys.map((key) => "api-" + tag.toLowerCase() + "-" + key);
    const occupied = await db.query(
      `select username from "user" where username=any($1) or email=any($2)
      union all select subject from app_users where issuer='local-password' and subject=any($1)
      union all select code from purchase_items where code like $3
      union all select code from purchase_suppliers where code like $3`,
      [
        names,
        names.map((name) => name + "@password.example.invalid"),
        tag + "-%",
      ],
    );
    expect(occupied.rows, "이미 사용 중인 구매 시험 키").toEqual([]);
    for (const [i, key] of keys.entries()) {
      const username = names[i];
      const client = await api.createUser({
        username,
        role: key === "owner" ? "PURCHASE_REQUESTER" : "PURCHASER",
        dataScope: key === "owner" ? "SELF" : "ORG",
        orgId: key === "outside" ? otherOrg : org,
        employeeId: key === "owner" ? applicantEmployee : undefined,
      });
      const actor = (
        await db.query(
          "select id from app_users where issuer='local-password' and subject=$1",
          [username],
        )
      ).rows[0].id as string;
      users[key] = { client, actor };
      actors.push(actor);
    }
    approvals.manager = await api.as("org-manager");
    approvals.chief = await api.as("purchase-manager");
    for (const n of [1, 2]) {
      items.push(
        (
          await db.query(
            "insert into purchase_items(code,name,unit) values ($1,$2,'개') returning id",
            [tag + "-ITEM" + n, "구매 검사 품목 " + n],
          )
        ).rows[0].id,
      );
      suppliers.push(
        (
          await db.query(
            "insert into purchase_suppliers(code,name) values ($1,$2) returning id",
            [tag + "-SUP" + n, "구매 검사 공급사 " + n],
          )
        ).rows[0].id,
      );
    }
  });
  afterAll(async () => {
    const ids = (
      await db.query(
        "select id from approval_requests where owner_id=any($1)",
        [actors],
      )
    ).rows.map((row) => row.id);
    await db.query(
      "delete from purchase_receipts where order_id in (select id from purchase_orders where approval_id=any($1))",
      [ids],
    );
    await db.query(
      "delete from purchase_order_lines where approval_id=any($1)",
      [ids],
    );
    await db.query("delete from purchase_orders where approval_id=any($1)", [
      ids,
    ]);
    await db.query("delete from purchase_lines where approval_id=any($1)", [
      ids,
    ]);
    await db.query(
      "delete from purchase_submissions where approval_id=any($1)",
      [ids],
    );
    await db.query("delete from approval_steps where request_id=any($1)", [
      ids,
    ]);
    await db.query("delete from approval_requests where id=any($1)", [ids]);
    await db.query("delete from purchase_drafts where owner_id=any($1)", [
      actors,
    ]);
    await db.query("delete from purchase_items where id=any($1)", [items]);
    await db.query("delete from purchase_suppliers where id=any($1)", [
      suppliers,
    ]);
    await db.query(
      "delete from command_results where actor_id=any($1) or (operation='approval.decision' and actor_id=any($2) and result->>'id'=any($3))",
      [actors, [managerId, chiefId], ids],
    );
    if (tag === "API81") await api.cleanup();
  });

  // 원요청 행은 UUID로 정렬되므로 첫 자리만 다르게 고정해 부분 발주 수량의 비교 순서를 보존한다.
  function draftInput() {
    return {
      requestId: randomUUID(),
      lines: items.map((itemId, i) => ({
        id: (i ? "b" : "a") + randomUUID().slice(1),
        itemId,
        quantity: i ? 4 : 10,
      })),
    };
  }
  async function prepare(client = users.owner.client) {
    const create = draftInput();
    const draft = await savePurchaseDraft(client, create);
    const review = await reviewPurchase(client, draft.id);
    const input = submitCommand.parse({
      requestId: randomUUID(),
      rowVersion: draft.rowVersion,
      reviewToken: review.reviewToken,
    });
    return { create, draft, review, input, lines: create.lines };
  }
  async function submit(client = users.owner.client) {
    const d = await prepare(client);
    const r = await submitPurchase(client, d.draft.id, d.input);
    return { ...d, r };
  }
  async function approved(client = users.owner.client) {
    const d = await submit(client);
    await expect(decide(approvals.manager, d.r.id, 1)).resolves.toMatchObject({
      status: "PENDING",
      rowVersion: 2,
    });
    await expect(decide(approvals.chief, d.r.id, 2)).resolves.toMatchObject({
      status: "APPROVED",
      rowVersion: 3,
    });
    return d;
  }
  return {
    users,
    approvals,
    items,
    suppliers,
    draftInput,
    prepare,
    submit,
    approved,
  };
}
