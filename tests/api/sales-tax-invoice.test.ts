import { randomUUID } from "node:crypto";
import { z } from "zod";
import { expect, it } from "vitest";
import { salesTaxInvoiceCommand as command } from "../../packages/contracts/sales-tax-invoice";
import { api, db, type Client } from "./harness";
import { request, denied, missing, reused, org } from "./approval-fixtures";
import { expectInvalid } from "./fixtures/finance";

const salesPath = "/api/sales";

const path = "/api/sales/tax-invoices";
const taxResult = { id: z.uuid(), number: z.string().regex(/^TI-\d{8}$/) };

it("세금계산서 수정 사유와 승인번호의 입력 오류를 계약 순서대로 반환한다", async () => {
  const portal = await api.as("sales-manager");
  const seller =
    process.env.AX_RECORD_SIDE === "rust" ? api.via("rust", portal) : portal;
  const base = { requestId: randomUUID(), orgId: org };
  const issueDate = "2026-03-05";
  const amend = { ...base, action: "amend", originalId: randomUUID() };
  const buyer = {
    registrationNo: "1234567890",
    name: "가상 거래처",
    representative: "가상 대표",
  };
  const transition = { ...base, id: randomUUID(), rowVersion: 1 };
  for (const input of [
    {
      ...base,
      action: "create",
      invoiceId: randomUUID(),
      issueDate: "0000-03-05",
      buyer: { ...buyer, registrationNo: "1234" },
    },
    { ...amend, reason: "RETURN", issueDate },
    { ...amend, reason: "PRICE_CHANGE", issueDate, supplyAmount: "0" },
    { ...amend, reason: "ERROR_CORRECTION", buyer, issueDate },
    { ...transition, action: "issue", rowVersion: 0 },
    { ...transition, action: "transmit", approvalNo: "A--B" },
    { ...transition, action: "transmit", approvalNo: "1".repeat(31) },
    { ...transition, action: "cancel", rowVersion: 1.5 },
  ]) {
    await expectInvalid(request(seller, path, input), command, input);
  }
});

it("타 조직의 발행 요청과 권한 없는 계정을 거부하고 명령 결과를 남기지 않는다", async () => {
  const requestId = randomUUID();
  const input = command.parse({
    action: "issue",
    orgId: "22222222-2222-4222-8222-222222222222",
    id: randomUUID(),
    requestId,
    rowVersion: 1,
  });
  for (const [name, error] of [
    ["sales-manager", missing],
    ["org-manager", denied],
  ] as const) {
    const portal = await api.as(name);
    const client =
      process.env.AX_RECORD_SIDE === "rust" ? api.via("rust", portal) : portal;
    await expect(request(client, path, input)).rejects.toMatchObject(error);
  }
  const saved = await db.query(
    "select operation from command_results where operation='sales.taxInvoice.issue' and idempotency_key=$1",
    [requestId],
  );
  expect(saved.rows).toEqual([]);
});

it("세금계산서 수명주기: 생성-발행-전송-취소와 수정 4사유, PERIOD_CLOSED, rowVersion 충돌, 대사 상태를 HTTP로 검증한다", async () => {
  const portal = await api.as("sales-manager");
  const seller = "b39fe2e5-d523-4a11-95e0-d748e089de03";
  const client: Client =
    process.env.AX_RECORD_SIDE === "rust" ? api.via("rust", portal) : portal;
  const salesCmd = (input: unknown) => request(client, salesPath, input);
  const taxCmd = (input: unknown) => request(client, path, input);
  const taxGet = (params: Record<string, string> = {}) =>
    request(
      client,
      path + "?" + new URLSearchParams({ orgId: org, ...params }),
    );

  const customerId = randomUUID(),
    itemId = randomUUID(),
    warehouseId = randomUUID(),
    entryId = randomUUID();
  const keys: string[] = [];
  function key() {
    const id = randomUUID();
    keys.push(id);
    return id;
  }

  const buyer = {
    registrationNo: "1234567890",
    name: "가상 과세 고객",
    representative: "가상 대표",
    address: "가상시 가상로 1",
  };

  await db.query(
    "insert into sales_customers(id,org_id,code,name,created_by) values ($1,$2,'TAXTEST','가상 과세 고객',$3)",
    [customerId, org, seller],
  );
  await db.query(
    "insert into manufacturing_items(id,org_id,code,name,unit) values ($1,$2,'TAXITEM','과세품','EA')",
    [itemId, org],
  );
  await db.query(
    "insert into manufacturing_warehouses(id,org_id,code,name) values ($1,$2,'TAXWH','과세 창고')",
    [warehouseId, org],
  );
  await db.query(
    "insert into stock_entries(id,org_id,kind) values ($1,$2,'RECEIPT')",
    [entryId, org],
  );
  await db.query(
    "insert into stock_movements(entry_id,item_id,warehouse_id,quantity) values ($1,$2,$3,10)",
    [entryId, itemId, warehouseId],
  );

  const sourceId = randomUUID();
  const lines = [{ itemId, quantity: "2", unitPrice: "105" }];
  await db.query(
    "insert into sales_documents(id,org_id,kind,customer_id,customer_name,title,lines,total,created_by) values ($1,$2,'opportunity',$3,'가상 과세 고객','과세 시험','[]',0,$4)",
    [sourceId, org, customerId, seller],
  );
  await db.query(
    "insert into sales_opportunities(document_id,owner_id,stage,loss_reason) values ($1,$2,'OPEN','')",
    [sourceId, "00000000-0000-4000-8000-000000000001"],
  );

  const quoteInput = {
    requestId: key(),
    action: "quotation",
    orgId: org,
    sourceId,
    lines,
  };
  const quote = z.object({ id: z.uuid() }).parse(await salesCmd(quoteInput));

  const orderInput = {
    requestId: key(),
    action: "order",
    orgId: org,
    sourceId: quote.id,
  };
  const order = z.object({ id: z.uuid() }).parse(await salesCmd(orderInput));

  const deliveryInput = {
    requestId: key(),
    action: "delivery",
    orgId: org,
    sourceId: order.id,
    warehouseId,
  };
  const delivered = z
    .object({ id: z.uuid(), number: z.string() })
    .parse(await salesCmd(deliveryInput));

  const invoiceInput = {
    requestId: key(),
    action: "invoice",
    orgId: org,
    sourceId: delivered.id,
  };
  const billed = z
    .object({ id: z.uuid(), number: z.string() })
    .parse(await salesCmd(invoiceInput));

  try {
    const createInput = {
      action: "create",
      requestId: key(),
      orgId: org,
      invoiceId: billed.id,
      issueDate: "2026-01-15",
      buyer,
    };
    const original = z.object(taxResult).parse(await taxCmd(createInput));
    expect(await taxCmd(createInput)).toEqual(original);
    await expect(
      taxCmd({ ...createInput, issueDate: "2026-01-16" }),
    ).rejects.toMatchObject(reused);

    const ws1 = await taxGet();
    const invoiceRow1 = z
      .object({
        invoiceId: z.string(),
        status: z.string(),
        draftCount: z.number(),
      })
      .passthrough()
      .parse(
        (ws1 as { invoices: unknown[] }).invoices.find(
          (inv: unknown) =>
            (inv as { invoiceId: string }).invoiceId === billed.id,
        ),
      );
    expect(invoiceRow1).toMatchObject({ status: "MISSING", draftCount: 1 });

    const issueWrong = {
      action: "issue",
      requestId: key(),
      orgId: org,
      id: original.id,
      rowVersion: 99,
    };
    await expect(taxCmd(issueWrong)).rejects.toMatchObject({
      status: 409,
      code: "VERSION_CONFLICT",
    });

    const issueInput = { ...issueWrong, requestId: key(), rowVersion: 1 };
    const issueResult = z.object(taxResult).parse(await taxCmd(issueInput));
    expect(await taxCmd(issueInput)).toEqual(issueResult);

    const ws2 = await taxGet();
    const invoiceRow2 = (ws2 as { invoices: unknown[] }).invoices.find(
      (inv: unknown) => (inv as { invoiceId: string }).invoiceId === billed.id,
    );
    expect(invoiceRow2).toMatchObject({
      status: "MATCHED",
      issuedSupply: "210",
      issuedVat: "21",
      draftCount: 0,
    });

    const priceAmend = {
      action: "amend",
      requestId: key(),
      orgId: org,
      originalId: original.id,
      reason: "PRICE_CHANGE",
      supplyAmount: "-50",
      issueDate: "2026-01-16",
    };
    const minus = z.object(taxResult).parse(await taxCmd(priceAmend));
    await taxCmd({
      action: "issue",
      requestId: key(),
      orgId: org,
      id: minus.id,
      rowVersion: 1,
    });

    const ws3 = await taxGet();
    const invoiceRow3 = (ws3 as { invoices: unknown[] }).invoices.find(
      (inv: unknown) => (inv as { invoiceId: string }).invoiceId === billed.id,
    );
    expect(invoiceRow3).toMatchObject({
      status: "MISMATCH",
      supplyDifference: "-50",
    });
    const mismatchWs = await taxGet({ mismatch: "1" });
    expect(
      (mismatchWs as { invoices: unknown[] }).invoices.some(
        (inv: unknown) =>
          (inv as { invoiceId: string }).invoiceId === billed.id,
      ),
    ).toBe(true);

    const transmitInput = {
      action: "transmit",
      requestId: key(),
      orgId: org,
      id: original.id,
      rowVersion: 2,
      approvalNo: "20260115-10000000-00000001",
    };
    const transmitted = await taxCmd(transmitInput);
    expect(transmitted).toEqual({ id: original.id, number: original.number });
    expect(await taxCmd(transmitInput)).toEqual(transmitted);

    const ws4 = await taxGet();
    const taxRow = (ws4 as { taxInvoices: unknown[] }).taxInvoices.find(
      (t: unknown) => (t as { id: string }).id === original.id,
    );
    expect(taxRow).toMatchObject({
      status: "TRANSMITTED",
      approvalNo: "20260115-10000000-00000001",
    });

    await expect(
      taxCmd({
        action: "cancel",
        requestId: key(),
        orgId: org,
        id: original.id,
        rowVersion: 3,
      }),
    ).rejects.toMatchObject({ status: 409 });

    const contractAmend = {
      action: "amend",
      requestId: key(),
      orgId: org,
      originalId: original.id,
      reason: "CONTRACT_CANCEL",
      issueDate: "2026-02-01",
    };
    const cancelDraft = z.object(taxResult).parse(await taxCmd(contractAmend));
    await taxCmd({
      action: "cancel",
      requestId: key(),
      orgId: org,
      id: cancelDraft.id,
      rowVersion: 1,
    });
    const ws5 = await taxGet();
    const cancelRow = (ws5 as { taxInvoices: unknown[] }).taxInvoices.find(
      (t: unknown) => (t as { id: string }).id === cancelDraft.id,
    );
    expect(cancelRow).toMatchObject({ status: "CANCELLED" });

    const errorAmend = {
      action: "amend",
      requestId: key(),
      orgId: org,
      originalId: original.id,
      reason: "ERROR_CORRECTION",
      buyer: { ...buyer, registrationNo: "1234567891" },
    };
    const correction = z.object(taxResult).parse(await taxCmd(errorAmend));
    const ws6 = await taxGet();
    const errorPair = (ws6 as { taxInvoices: unknown[] }).taxInvoices.filter(
      (t: unknown) =>
        (t as { reason: string | null }).reason === "ERROR_CORRECTION",
    );
    expect(errorPair).toHaveLength(2);

    // 회계 기간은 조직 구분이 없으므로 다른 시험과 겹치지 않는 월을 마감한다. 검토자와 마감자는 달라야 한다.
    const closed = await db.query(
      "insert into finance_periods(month,evidence,reviewed_by,closed_by,closed_at) values ($1,$2,$3,(select id from app_users where id<>$3 order by id limit 1),now()) returning id",
      [
        "2096-07",
        {
          journalCount: 0,
          ledgerCount: 0,
          debit: "0",
          credit: "0",
          accounts: [],
        },
        seller,
      ],
    );
    try {
      await expect(
        taxCmd({
          ...contractAmend,
          requestId: key(),
          issueDate: "2096-07-20",
        }),
      ).rejects.toMatchObject({ status: 409, code: "PERIOD_CLOSED" });
    } finally {
      await db.query("delete from finance_periods where id=$1", [
        closed.rows[0].id,
      ]);
    }

    const ws7 = await taxGet();
    // 이 청구에는 반품이 없으므로 연결할 크레딧도 없다. 환입 수정과 크레딧 연결은 이 시험에서 확인하지 않는다.
    expect(
      (ws7 as { credits: { invoiceId: string }[] }).credits.filter(
        (credit) => credit.invoiceId === billed.id,
      ),
    ).toEqual([]);

    const { rows: taxIds } = await db.query(
      "select id from sales_tax_invoices where invoice_id=$1",
      [billed.id],
    );
    await db.query(
      "update sales_tax_invoices set status='DRAFT' where id=any($1) and status!='TRANSMITTED'",
      [taxIds.map((r: { id: string }) => r.id)],
    );
    await db.query(
      "delete from sales_tax_invoices where invoice_id=$1 and status='DRAFT'",
      [billed.id],
    );
    await db.query(
      "delete from sales_tax_invoices where invoice_id=$1 and status!='TRANSMITTED'",
      [billed.id],
    );
    await db.query("delete from sales_tax_invoices where invoice_id=$1", [
      billed.id,
    ]);

    const { rows: correctionIds } = await db.query(
      "select id from sales_tax_invoices where id=$1 or id=$2",
      [original.id, correction.id],
    );
    void correctionIds;
  } finally {
    await db.query("delete from sales_tax_invoices where invoice_id=$1", [
      billed.id,
    ]);
    const { rows } = await db.query(
      "delete from command_results where actor_id=$1 and idempotency_key=any($2) returning operation,result->>'id' as id",
      [seller, keys],
    );
    const invoiceIds = rows
      .filter((r: { operation: string }) => r.operation === "sales.invoice")
      .map((r: { id: string }) => r.id);
    await db.query("delete from finance_open_items where id=any($1)", [
      invoiceIds,
    ]);
    await db.query(
      "delete from finance_ledger_entries where journal_id=any($1)",
      [invoiceIds],
    );
    await db.query("delete from finance_journals where id=any($1)", [
      invoiceIds,
    ]);
    const deliveryIds = rows
      .filter((r: { operation: string }) => r.operation === "sales.delivery")
      .map((r: { id: string }) => r.id);
    await db.query(
      "delete from stock_movements where entry_id in (select id from stock_entries where id=$1 or sales_delivery_id=any($2))",
      [entryId, deliveryIds],
    );
    await db.query(
      "delete from stock_entries where id=$1 or sales_delivery_id=any($2)",
      [entryId, deliveryIds],
    );
    await db.query("delete from sales_opportunities where document_id=$1", [
      sourceId,
    ]);
    await db.query(
      "delete from sales_documents where created_by=$1 and id=any($2)",
      [seller, [sourceId, ...rows.map((r: { id: string }) => r.id)]],
    );
    await db.query("delete from manufacturing_items where id=$1", [itemId]);
    await db.query("delete from manufacturing_warehouses where id=$1", [
      warehouseId,
    ]);
    await db.query("delete from sales_customers where id=$1", [customerId]);
  }
});
