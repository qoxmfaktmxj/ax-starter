import { createHash, randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect } from "vitest";
import { z } from "zod";
import {
  rfqCreate,
  rfqCommand,
  type RfqDetail,
  type RfqWorkspace,
} from "../../../packages/contracts/purchasing-rfq";
import {
  purchaseReturnCommand,
  type PurchaseReturnWorkspace,
} from "../../../packages/contracts/purchase-return";
import { businessDate } from "../../../packages/core/time-zone";
import { documentNumber } from "../../../packages/core/document-number";
import { api, db, type Client } from "../harness";
import { request } from "../approval-fixtures";
import { timeRequest } from "../time-fixtures";
import { payrollUser } from "./payroll";
import { orderResult, idResult, checkOrderNumber } from "./purchasing";
import { issued } from "./finance-flow";
import { clearValuation, valuationAccounts } from "./valuation";
import { manufacturingPath, savedManufacturing } from "./manufacturing";

export const rfqPath = "/api/purchase-rfqs",
  returnPath = "/api/purchase-returns";
export const createdRfq = idResult.extend({
  number: z.string().regex(/^RFQ-\d{8,}$/),
});
export const appliedRfq = idResult.extend({
  rowVersion: z.int().positive(),
  orderId: z.uuid().nullable(),
});
export const savedReturn = idResult.extend({
  number: z.string().regex(/^PR-\d{8,}$/),
  debitNoteId: z.uuid().nullable(),
});
export function rfqRequest(
  client: Client,
  path: string,
  body?: unknown,
  headers?: Record<string, string>,
) {
  const direct = process.env.AX_RECORD_SIDE === "rust" && !client.direct;
  return request(
    direct ? api.via("rust", client) : client,
    path,
    body,
    headers,
  );
}

export async function rfqWorkspace(client: Client, page = 1) {
  const raw = await rfqRequest(client, rfqPath + "?page=" + page);
  z.strictObject({
    rows: z.array(createdRfq.loose()),
    hasNext: z.boolean(),
    requests: z.array(idResult.loose()),
    suppliers: z.array(idResult.loose()),
  }).parse(raw);
  return raw as RfqWorkspace;
}
export async function rfqDetail(client: Client, id: string) {
  const raw = await rfqRequest(client, rfqPath + "/" + id);
  createdRfq
    .loose()
    .extend({
      rowVersion: z.int(),
      today: z.iso.date(),
      status: z.enum(["OPEN", "SELECTED", "ORDERED"]),
      lines: z.array(z.object({ sourceLineId: z.uuid(), quantity: z.int() })),
      quotes: z.array(idResult.loose()),
      order: idResult.extend({ number: z.string() }).nullable(),
    })
    .parse(raw);
  const row = raw as RfqDetail;
  if (row.order) await checkOrderNumber(row.order);
  return row;
}
export async function createRfq(client: Client, input: unknown) {
  return createdRfq.parse(await rfqRequest(client, rfqPath, input));
}
export async function applyRfqCommand(
  client: Client,
  id: string,
  input: unknown,
  race?: string,
) {
  return appliedRfq.parse(
    await rfqRequest(
      client,
      rfqPath + "/" + id,
      input,
      race ? { "x-ax-test-race": race } : undefined,
    ),
  );
}
export async function purchaseReturnWorkspace(client: Client, page = 1) {
  const raw = await rfqRequest(client, returnPath + "?page=" + page);
  z.strictObject({
    rows: z.array(
      z.object({
        receiptId: z.uuid(),
        orderNumber: z.string(),
        returnable: z.int(),
        receivedAt: z.iso.datetime(),
      }),
    ),
    hasNext: z.boolean(),
    returns: z.array(
      z.object({
        id: z.uuid(),
        number: z.string(),
        receiptId: z.uuid(),
        cost: z.string().nullable(),
      }),
    ),
  }).parse(raw);
  return raw as PurchaseReturnWorkspace;
}
export async function postPurchaseReturn(
  client: Client,
  input: unknown,
  race?: string,
) {
  return savedReturn.parse(
    await rfqRequest(
      client,
      returnPath,
      input,
      race ? { "x-ax-test-race": race } : undefined,
    ),
  );
}

export type RfqAction = "create" | "quote" | "select" | "order" | "return";
export const rfqOperation = (action: RfqAction) =>
  action === "return" ? "purchase.return.create" : "purchase.rfq." + action;
export async function verifyRfqCommand(
  actor: string,
  action: RfqAction,
  documentId: string,
  body: unknown,
  result: { id: string },
) {
  const { requestId } = z.object({ requestId: z.uuid() }).parse(body);
  let payload: unknown;
  if (action === "create") {
    const { approvalId, supplierIds } = rfqCreate.parse(body);
    payload = { approvalId, supplierIds: supplierIds.sort() };
  } else if (action === "return") payload = purchaseReturnCommand.parse(body);
  else payload = { id: documentId, ...rfqCommand.parse(body) };
  const rows = await db.query(
    `select payload_hash,http_status,result from command_results
    where actor_id=$1 and operation=$2 and idempotency_key=$3`,
    [actor, rfqOperation(action), requestId],
  );
  expect(rows.rows).toEqual([
    {
      http_status: 200,
      payload_hash: createHash("sha256")
        .update(JSON.stringify(payload))
        .digest("hex"),
      result,
    },
  ]);
  const fields = {
    create: ["lines", "suppliers"],
    quote: ["quotes"],
    select: ["status", "selectedQuoteId", "selectionReason"],
    order: ["status", "orderId"],
    return: ["quantity", "stock", "ledger"],
  };
  const events = await db.query(
    `select changed_fields from audit_events where actor_id=$1 and action=$2 and outcome='SUCCESS' and subject_ids=jsonb_build_array($3::text)`,
    [actor, rfqOperation(action), result.id],
  );
  expect(events.rows.length).toBeGreaterThan(0);
  for (const row of events.rows)
    expect(row.changed_fields).toEqual(fields[action]);
  if (action === "return") {
    const receipt = savedReturn.parse(result);
    const stored = (
      await db.query(
        "select number,invoice_id,stock_entry_id from purchase_returns where id=$1 and created_by=$2",
        [receipt.id, actor],
      )
    ).rows[0];
    expect(receipt.number).toBe(
      documentNumber("purchaseReturn", stored.number),
    );
    const inventory = await db.query(
      `select changed_fields from audit_events where actor_id=$1 and action='finance.inventory.post'
       and outcome='SUCCESS' and subject_ids=jsonb_build_array($2::text)`,
      [actor, stored.stock_entry_id],
    );
    expect(inventory.rows).toEqual([{ changed_fields: ["ledger"] }]);
    const notes = await db.query(
      `select subject_ids,changed_fields from audit_events where actor_id=$1 and action='purchase.return.debit-note'
      and outcome='SUCCESS' and subject_ids->>1=$2`,
      [actor, receipt.id],
    );
    expect(notes.rows).toEqual(
      receipt.debitNoteId
        ? [
            {
              subject_ids: [receipt.debitNoteId, receipt.id, stored.invoice_id],
              changed_fields: ["ledger", "credited"],
            },
          ]
        : [],
    );
  } else if (action === "create") {
    const stored = (
      await db.query(
        "select number from purchase_rfqs where id=$1 and created_by=$2",
        [result.id, actor],
      )
    ).rows[0];
    expect(createdRfq.parse(result).number).toBe(
      documentNumber("purchaseRfq", stored.number),
    );
  }
}

export function rfqFixture(tag: "API83" | "HO83") {
  const orgId = randomUUID(),
    other = randomUUID(),
    employeeId = randomUUID(),
    warehouseId = randomUUID();
  const roles = [
    ["buyer", "PURCHASER"],
    ["peer", "PURCHASER"],
    ["outsider", "PURCHASER"],
    ["global", "PURCHASER"],
    ["maker", "PRODUCTION_MANAGER"],
    ["finance", "FINANCE_MANAGER"],
  ] as const;
  const users = {} as Record<
    (typeof roles)[number][0],
    Awaited<ReturnType<typeof payrollUser>>
  >;
  const supplierIds: string[] = [],
    purchaseItems: string[] = [],
    stockItemIds: string[] = [];
  const accounts = {} as Awaited<ReturnType<typeof valuationAccounts>>;
  const accountPrefix = tag === "API83" ? "99831" : "99832";
  const today = businessDate();
  let owns = false;
  beforeAll(async () => {
    const { rows } = await db.query(
      `select code from purchase_items where code like $1 union all select code from purchase_suppliers where code like $1
       union all select month from finance_periods where month=$2 union all select code from finance_accounts where code=any($3)`,
      [
        tag + "-%",
        today.slice(0, 7),
        Array.from({ length: 5 }, (_, i) => accountPrefix + i),
      ],
    );
    expect(rows, "이미 사용 중인 견적 반품 시험 키 또는 회계 기간").toEqual([]);
    await db.query(
      "insert into organizations(id,code,name) values ($1,$2,'견적 반품 검사 조직'),($3,$4,'다른 검사 조직')",
      [orgId, tag + "-A", other, tag + "-B"],
    );
    owns = true;
    await db.query(
      "insert into employees(id,org_id,employee_no,name,hire_date) values ($1,$2,$3,'검사 직원','2026-01-01')",
      [employeeId, orgId, tag + "-EMP"],
    );
    for (const [key, role] of roles)
      users[key] = await payrollUser(
        "api-" + tag.toLowerCase() + "-" + key,
        role,
        key === "finance" || key === "global" ? "ALL" : "ORG",
        key === "outsider" ? other : orgId,
      );
    for (const n of [0, 1, 2]) {
      const supplier = await db.query(
        "insert into purchase_suppliers(code,name) values ($1,$2) returning id",
        [tag + "-SUP" + n, "검사 공급사 " + (n + 1)],
      );
      supplierIds.push(supplier.rows[0].id);
    }
    for (const n of [0, 1]) {
      const code = tag + "-ITEM" + n,
        name = n ? "로트 소재" : "일반 소재";
      const item = await db.query(
        "insert into purchase_items(code,name,unit) values ($1,$2,'EA') returning id",
        [code, name],
      );
      purchaseItems.push(item.rows[0].id);
      const stock = await db.query(
        "insert into manufacturing_items(org_id,code,name,unit) values ($1,$2,$3,'EA') returning id",
        [orgId, code, name],
      );
      stockItemIds.push(stock.rows[0].id);
    }
    await db.query(
      "insert into manufacturing_warehouses(id,org_id,code,name) values ($1,$2,$3,'검사 창고')",
      [warehouseId, orgId, tag + "-WH"],
    );
    await db.query(
      "insert into inventory_lot_tracking(org_id,item_id,reference,opened_by) values ($1,$2,'검사 로트 추적',$3)",
      [orgId, stockItemIds[1], users.maker.actorId],
    );
    Object.assign(accounts, await valuationAccounts(accountPrefix));
    await db.query(
      `insert into inventory_valuation_settings(org_id,inventory_account_id,received_not_billed_account_id,cogs_account_id,adjustment_account_id,price_variance_account_id,opened_date,opened_by,reference)
       values ($1,$2,$3,$4,$5,$6,$7,$8,'검사 개시')`,
      [
        orgId,
        accounts.inventoryAccountId,
        accounts.receivedNotBilledAccountId,
        accounts.cogsAccountId,
        accounts.adjustmentAccountId,
        accounts.priceVarianceAccountId,
        today,
        users.finance.actorId,
      ],
    );
  });
  async function approved(returns = false) {
    const buyer = users.buyer.actorId;
    const draft = await db.query(
      "insert into purchase_drafts(owner_id,lines) values ($1,'[]') returning id",
      [buyer],
    );
    const approval = await db.query(
      `insert into approval_requests(kind,title,owner_id,employee_id,org_id,status,organization,applicant)
      values ('purchase',$1,$2,$3,$4,'APPROVED','견적 반품 검사 조직','검사 직원') returning id`,
      [returns ? "반품 검사 구매" : "견적 검사 구매", buyer, employeeId, orgId],
    );
    const approvalId = approval.rows[0].id as string;
    await db.query(
      "insert into purchase_submissions(approval_id,draft_id) values ($1,$2)",
      [approvalId, draft.rows[0].id],
    );
    const lineIds = ["a", "b"].map((letter) => letter + randomUUID().slice(1));
    for (const [n, id] of lineIds.entries()) {
      await db.query(
        `insert into purchase_lines(approval_id,source_line_id,ordinal,item_id,code,name,unit,quantity)
        select $1,$2,$3,id,code,name,unit,$4 from purchase_items where id=$5`,
        [approvalId, id, n + 1, n ? (returns ? 5 : 4) : 10, purchaseItems[n]],
      );
    }
    return { approvalId, lineIds };
  }
  async function received(withLots = false) {
    const { approvalId, lineIds } = await approved(true);
    const path = "/api/purchase-requests/" + approvalId;
    const buyer = users.buyer.client;
    const order = orderResult.parse(
      await timeRequest(buyer, path + "/orders", {
        requestId: randomUUID(),
        supplierId: supplierIds[0],
        lines: lineIds
          .slice(0, withLots ? 2 : 1)
          .map((sourceLineId, n) => ({ sourceLineId, quantity: n ? 5 : 10 })),
      }),
    );
    await checkOrderNumber(order);
    await timeRequest(buyer, path + "/fulfillment", {
      action: "confirm",
      requestId: randomUUID(),
      orderId: order.id,
    });
    const receive = async (n: number) =>
      idResult.parse(
        await timeRequest(buyer, path + "/fulfillment", {
          requestId: randomUUID(),
          orderId: order.id,
          action: "receive",
          sourceLineId: lineIds[n],
          quantity: n ? 5 : 10,
          location: "검사 창고",
        }),
      );
    const plain = await receive(0);
    const lotted = withLots ? await receive(1) : null;
    return { approvalId, plain, lotted };
  }
  async function stock(receiptId: string, extra: object) {
    const input = {
      action: "purchaseReceipt",
      requestId: randomUUID(),
      orgId,
      targetId: warehouseId,
      receiptId,
      ...extra,
    };
    const result = idResult.parse(
      await timeRequest(users.maker.client, manufacturingPath, input),
    );
    await savedManufacturing(users.maker, input, result);
    return result;
  }
  async function invoice(receiptId: string, unitPrice: string) {
    return issued.parse(
      await timeRequest(
        users.finance.client,
        "/api/finance/purchase-invoices",
        {
          requestId: randomUUID(),
          receiptId,
          postingDate: today,
          reference: "검사 매입 청구 " + receiptId,
          unitPrice,
        },
      ),
    );
  }
  async function stockValue(itemId: string) {
    const row = (
      await db.query(
        "select quantity,amount from inventory_valuation_balances where org_id=$1 and item_id=$2 and warehouse_id=$3",
        [orgId, itemId, warehouseId],
      )
    ).rows[0];
    return { quantity: Number(row.quantity), amount: row.amount };
  }
  afterAll(async () => {
    if (!owns) return;
    const ids = Object.values(users).map((user) => user.actorId);
    const args = [orgId];
    const docs = "select id from approval_requests where org_id=$1";
    const pos =
      "select id from purchase_orders where approval_id in (" + docs + ")";
    const orders =
      "select id from purchase_rfqs where approval_id in (" + docs + ")";
    const receipts =
      "select id from purchase_receipts where order_id in (" + pos + ")";
    const lots = "select id from inventory_lots where org_id=$1";
    const journals = (
      await db.query(
        `select id from stock_entries where org_id=$1
        union select id from finance_open_items where receipt_id in (${receipts})
        union select id from purchase_debit_notes where return_id in (select id from purchase_returns where org_id=$1)`,
        args,
      )
    ).rows.map((row) => row.id);
    await db.query("delete from finance_periods where reviewed_by=any($1)", [
      ids,
    ]);
    await db.query(
      "delete from purchase_debit_notes where return_id in (select id from purchase_returns where org_id=$1)",
      args,
    );
    await db.query("delete from purchase_returns where org_id=$1", args);
    await db.query(
      `delete from inventory_lot_movements where lot_id in (${lots})`,
      args,
    );
    await db.query("delete from inventory_lots where org_id=$1", args);
    await db.query("delete from inventory_lot_tracking where org_id=$1", args);
    await clearValuation(orgId);
    await db.query(
      "delete from stock_movements where entry_id in (select id from stock_entries where org_id=$1)",
      args,
    );
    await db.query("delete from stock_entries where org_id=$1", args);
    await db.query("delete from finance_open_items where id=any($1)", [
      journals,
    ]);
    await db.query(
      "delete from finance_ledger_entries where journal_id=any($1)",
      [journals],
    );
    await db.query("delete from finance_journals where id=any($1)", [journals]);
    await db.query(
      `update purchase_rfqs set status='OPEN',selected_quote_id=null,order_id=null where approval_id in (${docs})`,
      args,
    );
    await db.query(
      `delete from purchase_rfq_quotes where rfq_id in (${orders})`,
      args,
    );
    await db.query(
      `delete from purchase_rfq_suppliers where rfq_id in (${orders})`,
      args,
    );
    await db.query(
      `delete from purchase_rfqs where approval_id in (${docs})`,
      args,
    );
    await db.query(
      `delete from purchase_receipts where order_id in (${pos})`,
      args,
    );
    await db.query(
      `delete from purchase_order_lines where approval_id in (${docs})`,
      args,
    );
    await db.query(
      `delete from purchase_orders where approval_id in (${docs})`,
      args,
    );
    await db.query(
      `delete from purchase_lines where approval_id in (${docs})`,
      args,
    );
    await db.query(
      `delete from purchase_submissions where approval_id in (${docs})`,
      args,
    );
    await db.query("delete from approval_requests where org_id=$1", args);
    await db.query("delete from purchase_drafts where owner_id=any($1)", [ids]);
    await db.query("delete from purchase_items where id=any($1)", [
      purchaseItems,
    ]);
    await db.query("delete from purchase_suppliers where id=any($1)", [
      supplierIds,
    ]);
    await db.query("delete from manufacturing_items where org_id=$1", args);
    await db.query(
      "delete from manufacturing_warehouses where org_id=$1",
      args,
    );
    await db.query("delete from finance_accounts where id=any($1)", [
      Object.values(accounts),
    ]);
    await db.query("delete from command_results where actor_id=any($1)", [ids]);
    await db.query("delete from app_users where id=any($1)", [ids]);
    if (tag === "API83") await api.cleanup();
    await db.query("delete from employees where id=$1 and org_id=$2", [
      employeeId,
      orgId,
    ]);
    await db.query("delete from organizations where id=any($1)", [
      [orgId, other],
    ]);
  });
  return {
    orgId,
    otherOrg: other,
    users,
    stockItemIds,
    warehouseId,
    supplierIds,
    accounts,
    today,
    approved,
    received,
    stock,
    invoice,
    stockValue,
  };
}
