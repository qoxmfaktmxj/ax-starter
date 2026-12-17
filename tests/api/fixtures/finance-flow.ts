import { randomUUID } from "node:crypto";
import { expect } from "vitest";
import { z } from "zod";
import { documentNumber } from "../../../packages/core/document-number";
import { api, db, type Client } from "../harness";
import { timeRequest } from "../time-fixtures";
import { request } from "./finance";

export const journalResult = z.strictObject({
  id: z.uuid(),
  number: z.string().regex(/^JV-\d{8,}$/),
});
export const issued = journalResult.extend({
  amount: z.string().regex(/^\d+$/),
});
export const saved = z.strictObject({ id: z.uuid() });

export async function financeRequest(
  c: Client,
  suffix: string,
  body?: unknown,
  race?: string,
) {
  const side = process.env.AX_RECORD_SIDE === "rust" ? api.via("rust", c) : c;
  return request(side, suffix, body, race);
}

export async function assertKeys(
  month: string,
  codes: string[],
  orderNo?: number,
  returnNo?: number,
) {
  const occupied = await db.query(
    `select 'period' where exists(select from finance_periods where month=$1)
      union all select 'journal' where exists(select from finance_journals where to_char(posting_date,'YYYY-MM')=$1)
      union all select 'account' from finance_accounts where code=any($2)
      union all select 'order' from purchase_orders where number=$3
      union all select 'return' from sales_returns where number=$4`,
    [month, codes, orderNo ?? null, returnNo ?? null],
  );
  expect(occupied.rows, "회계 시험 키 중복").toEqual([]);
}

// 고정 날짜 전표와 재고는 시험 조직에 연결한다. id 추적 목록은 직접 삽입한 전표와 HTTP 결과만 담는다.
export class FinanceFlow {
  readonly item = randomUUID();
  readonly warehouse = randomUUID();
  readonly draft = randomUUID();
  readonly approval = randomUUID();
  readonly purchaseItem = randomUUID();
  readonly supplier = randomUUID();
  readonly order = randomUUID();
  readonly line = randomUUID();
  constructor(
    readonly org: string,
    readonly actor: string,
    readonly journals: string[],
  ) {}

  async stock() {
    await db.query(
      "insert into manufacturing_items(id,org_id,code,name,unit) values($1,$2,'API-RET','가상 반품품','EA')",
      [this.item, this.org],
    );
    await db.query(
      "insert into manufacturing_warehouses(id,org_id,code,name) values($1,$2,'API-STOCK','검사 창고')",
      [this.warehouse, this.org],
    );
  }

  async purchase(person: string, number: number, quantity: number) {
    await db.query(
      "insert into purchase_suppliers(id,code,name) values($1,$2,'검사 공급사')",
      [this.supplier, "SF-" + this.supplier],
    );
    await db.query(
      "insert into purchase_items(id,code,name,unit) values($1,$2,'검사 소재','개')",
      [this.purchaseItem, "IF-" + this.purchaseItem],
    );
    await db.query(
      "insert into purchase_drafts(id,owner_id,lines) values($1,$2,'[]')",
      [this.draft, this.actor],
    );
    await db.query(
      `insert into approval_requests(id,kind,title,owner_id,employee_id,org_id,status,organization,applicant)
      values($1,'purchase','검사 재고 구매',$2,$3,$4,'APPROVED','검사 재고 조직','검사 직원')`,
      [this.approval, this.actor, person, this.org],
    );
    await db.query(
      "insert into purchase_submissions(approval_id,draft_id) values($1,$2)",
      [this.approval, this.draft],
    );
    await db.query(
      `insert into purchase_lines(approval_id,source_line_id,ordinal,item_id,code,name,unit,quantity)
       values($1,$2,1,$3,'API-RET','검사 소재','개',$4)`,
      [this.approval, this.line, this.purchaseItem, quantity],
    );
    await db.query(
      `insert into purchase_orders(id,number,approval_id,supplier_id,supplier,created_by)
      values($1,$2,$3,$4,'검사 공급사',$5)`,
      [this.order, number, this.approval, this.supplier, this.actor],
    );
    await db.query(
      "insert into purchase_order_lines(order_id,approval_id,source_line_id,quantity) values($1,$2,$3,$4)",
      [this.order, this.approval, this.line, quantity],
    );
  }

  async receipt(date: string, quantity: number) {
    const { rows } = await db.query<{ id: string }>(
      `insert into purchase_receipts(order_id,source_line_id,quantity,location,received_by,received_at)
      values($1,$2,$3,'검사 창고',$4,$5) returning id`,
      [this.order, this.line, quantity, this.actor, date],
    );
    return rows[0].id;
  }

  async posted(
    day: string,
    debit: string,
    credit: string,
    amount: string,
    id: string = randomUUID(),
  ) {
    const lines = [
      { accountId: debit, debit: amount, credit: "0" },
      { accountId: credit, debit: "0", credit: amount },
    ];
    await db.query(
      "insert into finance_journals(id,posting_date,description,lines,posted_at) values($1,$2,'검사 원천 전표',$3,now())",
      [id, day, JSON.stringify(lines)],
    );
    this.journals.push(id);
    const { rows } = await db.query<{ id: string; ordinal: number }>(
      `insert into finance_ledger_entries(journal_id,ordinal,account_id,debit,credit)
       values($1,1,$2,$4,0),($1,2,$3,0,$4) returning id,ordinal`,
      [id, debit, credit, amount],
    );
    return rows.find((row) => row.ordinal === 1)!.id;
  }

  async customer(suffix: string) {
    const { rows } = await db.query<{ id: string; name: string }>(
      "insert into sales_customers(org_id,code,name,created_by) values($1,$2,$3,$4) returning id,name",
      [this.org, "RET-" + suffix, "가상 고객 " + suffix, this.actor],
    );
    return rows[0];
  }

  async invoice(
    c: Client,
    customer: { id: string; name: string },
    amount: string,
    reference: string,
  ) {
    const quantity = (BigInt(amount) / 100n).toString();
    const lines = [
      {
        itemId: this.item,
        code: "API-RET",
        name: "가상 반품품",
        unit: "EA",
        quantity,
        unitPrice: "100",
      },
    ];
    let sourceId: string | null = null;
    for (const kind of ["opportunity", "quotation", "order", "delivery"]) {
      const saved: { id: string }[] = (
        await db.query(
          `insert into sales_documents(org_id,customer_id,customer_name,title,lines,total,created_by,kind,source_id,warehouse_id)
          values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) returning id`,
          [
            this.org,
            customer.id,
            customer.name,
            reference,
            JSON.stringify(lines),
            amount,
            this.actor,
            kind,
            sourceId,
            kind === "delivery" ? this.warehouse : null,
          ],
        )
      ).rows;
      sourceId = saved[0].id;
    }
    const bill = z.strictObject({ id: z.uuid(), number: z.string() }).parse(
      await timeRequest(c, "/api/sales", {
        action: "invoice",
        orgId: this.org,
        sourceId,
        requestId: randomUUID(),
      }),
    );
    this.journals.push(bill.id);
    const { rows } = await db.query(
      `select d.number,i.reference,i.amount::text,i.party_id from sales_documents d join finance_open_items i on i.id=d.id where d.id=$1 and d.org_id=$2`,
      [bill.id, this.org],
    );
    expect(rows).toHaveLength(1);
    expect(bill.number).toBe(documentNumber("salesInvoice", rows[0].number));
    expect(rows[0]).toMatchObject({
      reference: bill.number,
      amount,
      party_id: customer.id,
    });
    // 판매 API는 오늘 날짜를 쓴다. 원천 청구 확인 뒤 기존 수납과 마감 시험의 과거 날짜를 재현한다.
    await db.query(
      "update finance_journals set posting_date='2004-02-01',description=$2 where id=$1",
      [bill.id, reference],
    );
    await db.query("update finance_open_items set reference=$2 where id=$1", [
      bill.id,
      reference,
    ]);
    return { id: bill.id, delivery: sourceId! };
  }

  async returned(
    source: { id: string; delivery: string },
    quantity: number,
    returned: number,
    number: number,
  ) {
    const issue = randomUUID(),
      physical = randomUUID(),
      movement = randomUUID(),
      returnId = randomUUID();
    await db.query(
      `insert into stock_entries(id,org_id,kind,sales_delivery_id)
        values ($1,$3,'SALES_ISSUE',$4),($2,$3,'SALES_RETURN',null)`,
      [issue, physical, this.org, source.delivery],
    );
    await db.query(
      `insert into stock_movements(id,entry_id,item_id,warehouse_id,quantity)
       values ($1,$2,$4,$5,$6),($3,$7,$4,$5,$8)`,
      [
        movement,
        issue,
        randomUUID(),
        this.item,
        this.warehouse,
        -quantity,
        physical,
        returned + 1,
      ],
    );
    await db.query(
      `insert into sales_returns(id,number,org_id,warehouse_id,delivery_id,stock_entry_id,reason,created_by,created_at)
      values($1,$2,$3,$4,$5,$6,'가상 반품',$7,'2004-02-03T00:00:00Z')`,
      [
        returnId,
        number,
        this.org,
        this.warehouse,
        source.delivery,
        physical,
        this.actor,
      ],
    );
    const billed = randomUUID(),
      nonBilled = randomUUID();
    await db.query(
      `insert into sales_return_lines(id,return_id,item_id,original_movement_id,invoice_id,quantity)
      values($1,$3,$4,$5,$6,$7),($2,$3,$4,$5,null,1)`,
      [billed, nonBilled, returnId, this.item, movement, source.id, returned],
    );
    return { billed, nonBilled };
  }

  async clear() {
    // 응답 파싱 도중 시험이 중단된 경우도 이번 조직과 전용 계정이 발행한 전표만 찾는다.
    const issued = await db.query<{ id: string }>(
      `select result->>'id' as id from command_results
       where actor_id in (select id from app_users where org_id=$1 or id=$2)
       and operation in ('finance.purchase.invoice','finance.settle','finance.credit.issue','finance.credit.refund','sales.invoice')`,
      [this.org, this.actor],
    );
    this.journals.push(...issued.rows.map((r) => r.id));
    await db.query(
      "delete from finance_credit_applications where credit_id=any($1)",
      [this.journals],
    );
    await db.query("delete from finance_customer_credits where id=any($1)", [
      this.journals,
    ]);
    await db.query(
      "delete from sales_return_lines where return_id in (select id from sales_returns where org_id=$1)",
      [this.org],
    );
    await db.query("delete from sales_returns where org_id=$1", [this.org]);
    await db.query("delete from purchase_returns where org_id=$1", [this.org]);
    await db.query(
      "delete from inventory_valuation_movements where org_id=$1",
      [this.org],
    );
    await db.query("delete from inventory_valuation_settings where org_id=$1", [
      this.org,
    ]);
    await db.query(
      "delete from stock_movements where entry_id in(select id from stock_entries where org_id=$1)",
      [this.org],
    );
    await db.query("delete from stock_entries where org_id=$1", [this.org]);
    await db.query("delete from finance_settlements where id=any($1)", [
      this.journals,
    ]);
    await db.query("delete from finance_open_items where id=any($1)", [
      this.journals,
    ]);
    await db.query("delete from sales_documents where org_id=$1", [this.org]);
    await db.query("delete from sales_customers where org_id=$1", [this.org]);
    await db.query("delete from purchase_receipts where order_id=$1", [
      this.order,
    ]);
    await db.query("delete from purchase_order_lines where order_id=$1", [
      this.order,
    ]);
    await db.query("delete from purchase_orders where id=$1", [this.order]);
    await db.query("delete from purchase_lines where approval_id=$1", [
      this.approval,
    ]);
    await db.query("delete from purchase_submissions where approval_id=$1", [
      this.approval,
    ]);
    await db.query("delete from approval_requests where id=$1", [
      this.approval,
    ]);
    await db.query("delete from purchase_drafts where id=$1", [this.draft]);
    await db.query("delete from purchase_items where id=$1", [
      this.purchaseItem,
    ]);
    await db.query("delete from purchase_suppliers where id=$1", [
      this.supplier,
    ]);
    await db.query(
      "delete from manufacturing_items where id=$1 and org_id=$2",
      [this.item, this.org],
    );
    await db.query(
      "delete from manufacturing_warehouses where id=$1 and org_id=$2",
      [this.warehouse, this.org],
    );
  }
}

export const ledgerRows = async (id: string) =>
  (
    await db.query(
      'select account_id as "accountId",debit::text,credit::text from finance_ledger_entries where journal_id=$1 order by ordinal',
      [id],
    )
  ).rows;
