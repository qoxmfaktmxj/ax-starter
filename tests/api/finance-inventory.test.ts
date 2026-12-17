import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { z } from "zod";
import { financePurchaseInvoice } from "../../packages/contracts/finance";
import { db, type Client } from "./harness";
import {
  accountId,
  expectCommand,
  expectInvalid,
  financeFixture,
  financeReports,
  reviewFinancePeriod,
  closeFinancePeriod,
  postFinanceJournal,
  saveFinanceJournal,
  saveFinanceAccount,
  reused,
} from "./fixtures/finance";
import {
  assertKeys,
  financeRequest,
  issued,
  FinanceFlow,
} from "./fixtures/finance-flow";

const {
  org,
  person,
  users,
  journals: journalIds,
  accounts,
} = financeFixture("period");
const day = "2075-06-15";
const postPurchaseInvoice = async (c: Client, body: unknown) =>
  issued.parse(await financeRequest(c, "/purchase-invoices", body));
const receipts = z.strictObject({
  rows: z.array(
    z.strictObject({
      id: z.uuid(),
      orderNumber: z.string(),
      supplier: z.string(),
      itemName: z.string(),
      quantity: z.int(),
      receivedDate: z.iso.date(),
      valuationStatus: z.enum(["LEGACY", "WAITING", "VALUED"]),
      valuationAmount: z.string().nullable(),
      valuationDate: z.iso.date().nullable(),
    }),
  ),
  hasNext: z.boolean(),
});
const billableFinanceReceipts = async (c: Client, page: number) =>
  receipts.parse(await financeRequest(c, "/receipts?page=" + page));

it("기초 재고에 평가된 입고를 반영하고 자산의 이중 전기 없이 매입가격차이를 대사한다", async () => {
  const ctx = users.reviewer.client,
    actorId = users.reviewer.actor;
  const prefix = "997202",
    orderNumber = 72000001;
  const accountIds: string[] = [];
  const flow = new FinanceFlow(org, actorId, journalIds);
  try {
    const definitions = [
      { code: "01", name: "재고자산", type: "ASSET" },
      { code: "02", name: "미청구매입", type: "LIABILITY" },
      { code: "03", name: "매출원가", type: "EXPENSE" },
      { code: "04", name: "재고조정", type: "EXPENSE" },
      { code: "05", name: "매입가격차이", type: "EXPENSE" },
      { code: "06", name: "기초 자본", type: "EQUITY" },
    ] as const;
    await assertKeys(
      "2075-06",
      definitions.map((d) => prefix + d.code),
      orderNumber,
    );
    await flow.stock();
    await flow.purchase(person, orderNumber, 9);
    const receiptIds = [
      await flow.receipt(day + "T00:00:00Z", 3),
      await flow.receipt(day + "T00:00:01Z", 3),
    ];
    const returned = await flow.receipt(day + "T00:00:02Z", 3);
    const legacy = {
      requestId: randomUUID(),
      postingDate: day,
      receiptId: returned,
      unitPrice: "100",
      reference: "전량 반품",
      accountId: await accountId("1500"),
    };
    await db.query(
      `with entry as (insert into stock_entries(org_id,kind) values($1,'PURCHASE_RETURN') returning id)
     insert into purchase_returns(org_id,receipt_id,item_id,warehouse_id,stock_entry_id,quantity,reason,created_by)
     select $1,$2,$3,$4,id,3,'전량 반품',$5 from entry`,
      [org, returned, flow.item, flow.warehouse, actorId],
    );
    await expect(postPurchaseInvoice(ctx, legacy)).rejects.toMatchObject({
      status: 409,
      code: "ALREADY_RETURNED",
    });
    await expect(
      postPurchaseInvoice(ctx, { ...legacy, receiptId: randomUUID() }),
    ).rejects.toMatchObject({ status: 404, code: "NOT_FOUND" });
    await expect(
      postPurchaseInvoice(users.limited.client, legacy),
    ).rejects.toMatchObject({ status: 403, code: "FORBIDDEN" });
    await expect(
      billableFinanceReceipts(users.limited.client, 1),
    ).rejects.toMatchObject({ status: 403, code: "FORBIDDEN" });
    for (const definition of definitions) {
      const saved = await saveFinanceAccount(ctx, {
        ...definition,
        code: prefix + definition.code,
        requestId: randomUUID(),
        active: true,
      });
      accountIds.push(saved.id);
      accounts.push(saved.id);
    }
    const [
      inventoryAccountId,
      receivedNotBilledAccountId,
      cogsAccountId,
      adjustmentAccountId,
      priceVarianceAccountId,
      equity,
    ] = accountIds;
    const opening = await saveFinanceJournal(ctx, {
      requestId: randomUUID(),
      postingDate: day,
      description: "검사 기초 재고",
      lines: [
        { accountId: inventoryAccountId, debit: "700", credit: "0" },
        { accountId: equity, debit: "0", credit: "700" },
      ],
    });
    journalIds.push(opening.id);
    await postFinanceJournal(ctx, {
      requestId: randomUUID(),
      id: opening.id,
      rowVersion: opening.rowVersion,
    });
    // 개시 전표의 금액과 선택 검증은 Rust inventory.rs에서 직접 대조한다.
    await db.query(
      `insert into inventory_valuation_settings(org_id,inventory_account_id,received_not_billed_account_id,cogs_account_id,adjustment_account_id,price_variance_account_id,reference,opening_journal_id,opened_date,opened_by)
   values($1,$2,$3,$4,$5,$6,'검사 개시 재고',$7,$8,$9)`,
      [
        org,
        inventoryAccountId,
        receivedNotBilledAccountId,
        cogsAccountId,
        adjustmentAccountId,
        priceVarianceAccountId,
        opening.id,
        day,
        actorId,
      ],
    );
    const manual = saveFinanceJournal(ctx, {
      requestId: randomUUID(),
      postingDate: day,
      description: "검사 직접 전기",
      lines: opening.lines,
    });
    await expect(manual).rejects.toMatchObject({ status: 422 });

    const requestIds = [randomUUID(), randomUUID()];
    for (const [index, receiptId] of receiptIds.entries()) {
      const input = {
        requestId: requestIds[index],
        receiptId,
        postingDate: day,
        reference: "검사 매입 " + index,
        unitPrice: index ? "90" : "110",
      };
      await expect(postPurchaseInvoice(ctx, input)).rejects.toMatchObject({
        status: 422,
      });
      expect((await billableFinanceReceipts(ctx, 1)).rows).toContainEqual(
        expect.objectContaining({ id: receiptId, valuationStatus: "WAITING" }),
      );
      const entryId = randomUUID();
      const movementId = randomUUID();
      await db.query(
        "insert into stock_entries(id,org_id,kind,purchase_receipt_id,created_at) values($1,$2,'PURCHASE_RECEIPT',$3,$4)",
        [entryId, org, receiptId, day + "T00:00:00Z"],
      );
      await db.query(
        "insert into stock_movements(id,entry_id,item_id,warehouse_id,quantity) values($1,$2,$3,$4,3)",
        [movementId, entryId, flow.item, flow.warehouse],
      );
      await flow.posted(
        day,
        inventoryAccountId,
        receivedNotBilledAccountId,
        "300",
        entryId,
      );
      await db.query(
        "insert into inventory_valuation_movements(org_id,movement_id,journal_id,amount,quantity_after,amount_after) values ($1,$2,$3,300,3,300)",
        [org, movementId, entryId],
      );
      expect((await billableFinanceReceipts(ctx, 1)).rows).toContainEqual(
        expect.objectContaining({
          id: receiptId,
          valuationStatus: "VALUED",
          valuationAmount: "300",
        }),
      );
      await expect(
        postPurchaseInvoice(ctx, { ...input, accountId: inventoryAccountId }),
      ).rejects.toMatchObject({ status: 422 });
      const invoice = await postPurchaseInvoice(ctx, input);
      journalIds.push(invoice.id);
      expect(
        await postPurchaseInvoice(ctx, {
          ...input,
          reference: " " + input.reference + " ",
          ignored: true,
        }),
      ).toEqual(invoice);
      await expectCommand(
        actorId,
        "finance.purchase.invoice",
        financePurchaseInvoice.parse(input),
        invoice,
        ["invoice", "ledger"],
      );
      await expect(
        postPurchaseInvoice(ctx, { ...input, unitPrice: "120" }),
      ).rejects.toMatchObject(reused);
      await expect(
        postPurchaseInvoice(ctx, { ...input, requestId: randomUUID() }),
      ).rejects.toMatchObject({ status: 409, code: "ALREADY_BILLED" });
      const bad = { ...input, accountId: null };
      await expectInvalid(
        postPurchaseInvoice(ctx, bad),
        financePurchaseInvoice,
        bad,
      );
      const { rows } = await db.query(
        "select debit::text,credit::text from finance_ledger_entries where journal_id=$1 and account_id=$2",
        [invoice.id, priceVarianceAccountId],
      );
      expect(rows).toMatchObject(
        index ? [{ credit: "30", debit: "0" }] : [{ debit: "30", credit: "0" }],
      );
    }
    const report = await financeReports(ctx, { from: day, to: day });
    expect(report.trial).toContainEqual(
      expect.objectContaining({ id: inventoryAccountId, closingDebit: "1300" }),
    );
    expect(report.trial).toContainEqual(
      expect.objectContaining({
        id: receivedNotBilledAccountId,
        debit: "600",
        credit: "600",
        closingCredit: "0",
      }),
    );
    expect(report.statements.difference).toBe("0");
    const reviewed = await reviewFinancePeriod(ctx, {
      month: "2075-06",
      requestId: randomUUID(),
    });
    await closeFinancePeriod(users.closer.client, {
      month: "2075-06",
      requestId: randomUUID(),
      rowVersion: reviewed.rowVersion,
    });
  } finally {
    await flow.clear();
  }
});
