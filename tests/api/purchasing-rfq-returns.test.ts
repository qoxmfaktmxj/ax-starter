import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { z } from "zod";
import { rfqCreate, rfqCommand } from "../../packages/contracts/purchasing-rfq";
import { purchaseReturnCommand } from "../../packages/contracts/purchase-return";
import type { InventoryLotWorkspace } from "../../packages/contracts/inventory-lot";
import { shiftDay } from "../../packages/core/day-work";
import { api, type Client, db, RawBody } from "./harness";
import { expectInvalid, reused } from "./fixtures/finance";
import { ledgerRows as journalLines } from "./fixtures/finance-flow";
import { orderSource } from "./fixtures/purchasing";
import { linked } from "./fixtures/valuation";
import {
  rfqFixture,
  rfqPath,
  returnPath,
  rfqRequest,
  rfqDetail,
  rfqWorkspace,
  createRfq,
  applyRfqCommand,
  verifyRfqCommand,
  postPurchaseReturn,
  purchaseReturnWorkspace,
} from "./fixtures/rfq";
const f = rfqFixture("API83");
const {
  users,
  supplierIds,
  today,
  accounts,
  stockValue,
  stockItemIds,
  warehouseId,
  orgId,
} = f;
const nextMonth = shiftDay(today, 30),
  yesterday = shiftDay(today, -1);
const month = today.slice(0, 7);

// 견적은 행 잠금, 반품은 해당 조직의 재고 잠금에 서로 다른 두 담당자가 실제 대기한 뒤 처리한다.
async function race<T>(
  rfqId: string | null,
  send: (client: Client) => Promise<T>,
) {
  const lock = await db.connect();
  let pending: Promise<PromiseSettledResult<T>[]> | undefined;
  try {
    await lock.query("begin");
    const { rows } = rfqId
      ? await lock.query(
          "select pg_backend_pid() as pid from purchase_rfqs where id=$1 for update",
          [rfqId],
        )
      : await lock.query(
          "select pg_backend_pid() as pid,pg_advisory_xact_lock(hashtextextended($1,0))",
          ["inventory:" + orgId],
        );
    pending = Promise.allSettled(
      [users.buyer.client, users.peer.client].map(send),
    );
    await expect
      .poll(
        async () =>
          (
            await db.query(
              `with recursive blocked(pid) as (
         select $1::int union select a.pid from pg_stat_activity a
         join blocked b on b.pid=any(pg_blocking_pids(a.pid)))
       select (count(*)-1)::int as n from blocked`,
              [rows[0].pid],
            )
          ).rows[0].n,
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

it("견적과 반품에서 출처, 로그인, 페이지, 문서 번호와 권한을 검사한다", async () => {
  const anon = api.anonymous(),
    buyer = users.buyer.client;
  for (const path of [rfqPath, rfqPath + "/bad", returnPath]) {
    await expect(rfqRequest(anon, path)).rejects.toMatchObject({ status: 401 });
    await expect(
      rfqRequest(
        anon,
        path,
        {},
        { origin: "https://invalid.example", "content-type": "text/plain" },
      ),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      rfqRequest(anon, path, {}, { "content-type": "text/plain" }),
    ).rejects.toMatchObject({ status: 422 });
    await expect(rfqRequest(anon, path, {})).rejects.toMatchObject({
      status: 401,
    });
    await expect(rfqRequest(users.maker.client, path)).rejects.toMatchObject({
      status: path.endsWith("/bad") ? 404 : 403,
    });
  }
  const page = z.coerce.number().int().positive().max(100000);
  await expectInvalid(rfqWorkspace(buyer, 0), page, "0");
  await expectInvalid(purchaseReturnWorkspace(buyer, 100001), page, "100001");
  await expectInvalid(createRfq(buyer, new RawBody("{")), rfqCreate, null);
  await expectInvalid(applyRfqCommand(buyer, randomUUID(), {}), rfqCommand, {});
  await expectInvalid(postPurchaseReturn(buyer, {}), purchaseReturnCommand, {});
  await expect(applyRfqCommand(buyer, "bad", {})).rejects.toMatchObject({
    status: 404,
  });
  await expect(rfqDetail(buyer, randomUUID())).rejects.toMatchObject({
    status: 404,
  });
  await expect(
    postPurchaseReturn(buyer, {
      requestId: randomUUID(),
      receiptId: randomUUID(),
      quantity: 1,
      reason: "없는 입고",
    }),
  ).rejects.toMatchObject({ status: 404 });
});

// 다섯 명령에는 default와 중첩 배열이 없다. 견적 요청의 공급사 배열만 해시 전에 정렬한다.
it("공급사 3곳의 유효 견적을 비교하고 선정과 발주 전환의 재전송을 검증한다", async () => {
  const { client: ctx, actorId: buyer } = users.buyer;
  const foreign = users.outsider.client;
  const { approvalId, lineIds } = await f.approved();
  const single = {
    requestId: randomUUID(),
    approvalId,
    supplierIds: supplierIds.slice(0, 1),
  };
  await expectInvalid(createRfq(ctx, single), rfqCreate, single);
  await expect(
    createRfq(foreign, { ...single, supplierIds }),
  ).rejects.toMatchObject({ status: 404 });
  const create = { requestId: randomUUID(), approvalId, supplierIds };
  const rfq = await createRfq(ctx, create);
  await expect(
    createRfq(ctx, { ...create, supplierIds: [...supplierIds].reverse() }),
  ).resolves.toEqual(rfq);
  await expect(
    createRfq(ctx, { ...create, supplierIds: supplierIds.slice(0, 2) }),
  ).rejects.toMatchObject(reused);
  await verifyRfqCommand(buyer, "create", "", create, rfq);
  expect(rfq.number).toMatch(/^RFQ-\d{8}$/);
  expect((await rfqWorkspace(ctx, 1)).rows.map((row) => row.id)).toContain(
    rfq.id,
  );
  expect(
    (await rfqWorkspace(foreign, 1)).rows.map((row) => row.id),
  ).not.toContain(rfq.id);
  await expect(rfqDetail(foreign, rfq.id)).rejects.toMatchObject({
    status: 404,
  });

  let version = (await rfqDetail(ctx, rfq.id)).rowVersion;
  const quote = async (
    index: number,
    validUntil: string,
    prices: [string, string],
    lead: [number, number],
  ) => {
    const payload = {
      action: "quote",
      requestId: randomUUID(),
      rowVersion: version,
      supplierId: supplierIds[index],
      validUntil,
      lines: lineIds.map((sourceLineId, n) => ({
        sourceLineId,
        unitPrice: prices[n],
        leadTimeDays: lead[n],
      })),
    };
    const result = await applyRfqCommand(ctx, rfq.id, payload);
    await expect(applyRfqCommand(ctx, rfq.id, payload)).resolves.toEqual(
      result,
    );
    await expect(
      applyRfqCommand(ctx, rfq.id, {
        ...payload,
        lines: [...payload.lines].reverse(),
      }),
    ).rejects.toMatchObject(reused);
    await verifyRfqCommand(buyer, "quote", rfq.id, payload, result);
    version = result.rowVersion;
    return result;
  };
  await quote(0, nextMonth, ["100", "500"], [7, 3]);
  await quote(1, nextMonth, ["90", "600"], [14, 10]);
  await quote(2, yesterday, ["80", "400"], [5, 5]);
  await expect(
    applyRfqCommand(ctx, rfq.id, {
      action: "quote",
      requestId: randomUUID(),
      rowVersion: version - 1,
      supplierId: supplierIds[0],
      validUntil: nextMonth,
      lines: lineIds.map((sourceLineId) => ({
        sourceLineId,
        unitPrice: "1",
        leadTimeDays: 1,
      })),
    }),
  ).rejects.toMatchObject({ status: 409 });
  await expect(
    applyRfqCommand(ctx, rfq.id, {
      action: "quote",
      requestId: randomUUID(),
      rowVersion: version,
      supplierId: randomUUID(),
      validUntil: nextMonth,
      lines: lineIds.map((sourceLineId) => ({
        sourceLineId,
        unitPrice: "1",
        leadTimeDays: 1,
      })),
    }),
  ).rejects.toMatchObject({ status: 422 });

  const detail = await rfqDetail(ctx, rfq.id);
  const bySupplier = (index: number) =>
    detail.quotes.find((row) => row.supplierId === supplierIds[index])!;
  expect(detail.lowestTotal).toBe("3000");
  expect(
    [0, 1, 2].map((index) => {
      const row = bySupplier(index);
      return [row.total, row.expired, row.lowest, row.leadTimeDays];
    }),
  ).toEqual([
    ["3000", false, true, 7],
    ["3300", false, false, 14],
    ["2400", true, false, 5],
  ]);
  expect(detail.lines.map((row) => row.lowestQuoteIds)).toEqual([
    [bySupplier(1).id],
    [bySupplier(0).id],
  ]);

  await expect(
    applyRfqCommand(ctx, rfq.id, {
      action: "select",
      requestId: randomUUID(),
      rowVersion: version,
      quoteId: bySupplier(2).id,
      reason: "단가 최저",
    }),
  ).rejects.toMatchObject({ status: 422, code: "QUOTE_EXPIRED" });
  await expect(
    applyRfqCommand(ctx, rfq.id, {
      action: "select",
      requestId: randomUUID(),
      rowVersion: version,
      quoteId: bySupplier(1).id,
    }),
  ).rejects.toMatchObject({ status: 422, code: "SELECTION_REASON_REQUIRED" });

  async function select() {
    const input = {
      action: "select",
      requestId: randomUUID(),
      rowVersion: version,
      quoteId: bySupplier(1).id,
      reason: "1번 품목 단가와 품질 이력 우선",
    };
    const result = await applyRfqCommand(ctx, rfq.id, input);
    await expect(
      applyRfqCommand(ctx, rfq.id, {
        ...input,
        reason: " " + input.reason + " ",
      }),
    ).resolves.toEqual(result);
    await expect(
      applyRfqCommand(ctx, rfq.id, { ...input, reason: undefined }),
    ).rejects.toMatchObject(reused);
    await expect(
      applyRfqCommand(ctx, rfq.id, { ...input, reason: null }),
    ).rejects.toMatchObject({ status: 422 });
    await verifyRfqCommand(buyer, "select", rfq.id, input, result);
    return result;
  }
  version = (await select()).rowVersion;
  // 선정 후 다른 공급사 견적이 바뀌면 선정을 풀고 다시 비교한다.
  await quote(0, nextMonth, ["100", "500"], [6, 3]);
  expect(await rfqDetail(ctx, rfq.id)).toMatchObject({
    status: "OPEN",
    selectedQuoteId: null,
    selectionReason: null,
  });
  const selected = await select();
  const orderInput = {
    action: "order" as const,
    requestId: randomUUID(),
    rowVersion: selected.rowVersion,
  };
  const setValidity = (date: string) =>
    db.query(
      "update purchase_rfq_quotes set valid_until=$1 where id=$2 and rfq_id=$3",
      [date, bySupplier(1).id, rfq.id],
    );
  await setValidity(yesterday);
  try {
    await expect(
      applyRfqCommand(ctx, rfq.id, orderInput),
    ).rejects.toMatchObject({
      status: 422,
      code: "QUOTE_EXPIRED",
      message: "선정한 견적의 유효기한이 지났습니다. 견적을 다시 받으세요.",
    });
  } finally {
    await setValidity(nextMonth);
  }

  const otherInput = { ...orderInput, requestId: randomUUID() };
  const results = await race(rfq.id, (client) =>
    applyRfqCommand(
      client,
      rfq.id,
      client === ctx ? orderInput : otherInput,
      "rfq-order",
    ),
  );
  const winners = results.filter((result) => result.status === "fulfilled");
  expect(winners).toHaveLength(1);
  expect(results.find((result) => result.status === "rejected")).toMatchObject({
    reason: { status: 409, code: "VERSION_CONFLICT" },
  });
  const ordered = winners[0].value;
  const winner = results[0].status === "fulfilled" ? users.buyer : users.peer;
  const winning = winner === users.buyer ? orderInput : otherInput;
  await expect(
    applyRfqCommand(winner.client, rfq.id, winning),
  ).resolves.toEqual(ordered);
  await expect(
    applyRfqCommand(winner.client, rfq.id, {
      ...winning,
      rowVersion: ordered.rowVersion,
    }),
  ).rejects.toMatchObject(reused);
  await verifyRfqCommand(winner.actorId, "order", rfq.id, winning, ordered);
  const after = await rfqDetail(ctx, rfq.id);
  expect(after).toMatchObject({
    status: "ORDERED",
    selectedQuoteId: bySupplier(1).id,
    selectionReason: "1번 품목 단가와 품질 이력 우선",
  });
  expect(after.order?.number).toMatch(/^PO-\d{8}$/);

  const [po] = (
    await db.query(
      'select supplier_id as "supplierId" from purchase_orders where id=$1',
      [after.order!.id],
    )
  ).rows;
  expect(po.supplierId).toBe(supplierIds[1]);
  const source = await orderSource(ctx, approvalId);
  expect(source.lines.map((row) => row.remaining)).toEqual([0, 0]);
  expect(source.orders.map((row) => row.id)).toEqual([after.order!.id]);
  await expect(
    applyRfqCommand(ctx, rfq.id, {
      ...orderInput,
      requestId: randomUUID(),
      rowVersion: after.rowVersion,
    }),
  ).rejects.toMatchObject({ status: 409, code: "RFQ_ORDERED" });
  await expect(
    createRfq(ctx, { requestId: randomUUID(), approvalId, supplierIds }),
  ).rejects.toMatchObject({ status: 409, code: "INSUFFICIENT_REMAINING" });

  expect(
    (await rfqWorkspace(ctx)).rows.find((r) => r.id === rfq.id),
  ).toMatchObject({ status: "ORDERED", orderNumber: after.order!.number });
  const events = await db.query(
    `select action,count(*)::int as n from audit_events
    where actor_id=any($1) and subject_ids=jsonb_build_array($2::text) and outcome='SUCCESS'
    group by action order by action`,
    [[buyer, users.peer.actorId], rfq.id],
  );
  expect(events.rows).toEqual([
    { action: "purchase.rfq.create", n: 1 },
    { action: "purchase.rfq.order", n: 1 },
    { action: "purchase.rfq.quote", n: 4 },
    { action: "purchase.rfq.select", n: 2 },
  ]);
});

it("청구 후 반품의 채무 감소, 미청구 반품의 청구 수량, 로트와 경합을 검증한다", async () => {
  const { client: ctx, actorId: buyer } = users.buyer;
  const makerCtx = users.maker.client,
    foreign = users.outsider.client,
    financeCtx = users.finance.client;
  const { plain, lotted } = await f.received(true);
  if (!lotted) throw Error("검사 로트 입고가 없습니다.");
  const tag = "API83";
  const stock = f.stock;
  await stock(plain.id, {
    valuation: { unitCost: "100", reference: "구매 단가 100" },
  });
  const returnInput = {
    requestId: randomUUID(),
    receiptId: lotted.id,
    quantity: 2,
    reason: "포장 불량",
  };
  await expect(postPurchaseReturn(ctx, returnInput)).rejects.toMatchObject({
    status: 409,
    code: "RETURN_NOT_POSTED",
  });
  await stock(lotted.id, {
    valuation: { unitCost: "50", reference: "구매 단가 50" },
    lotAllocations: ["LA", "LB"].map((code, n) => ({
      itemId: stockItemIds[1],
      warehouseId,
      direction: "IN",
      quantity: n ? "2" : "3",
      newLot: { code: code + tag, manufacturedOn: today },
    })),
  });

  const invoice = await f.invoice(plain.id, "110");
  expect(invoice.amount).toBe("1100");

  await expect(
    postPurchaseReturn(foreign, {
      ...returnInput,
      receiptId: plain.id,
      quantity: 3,
    }),
  ).rejects.toMatchObject({ status: 404 });
  const first = {
    requestId: randomUUID(),
    receiptId: plain.id,
    quantity: 3,
    reason: "수입검사 불합격",
  };
  const returned = await postPurchaseReturn(ctx, first);
  expect(await postPurchaseReturn(ctx, first)).toEqual(returned);
  expect(returned.number).toMatch(/^PR-\d{8}$/);
  expect(await stockValue(stockItemIds[0])).toEqual({
    quantity: 7,
    amount: "700",
  });

  await expect(
    postPurchaseReturn(ctx, { ...first, reason: " " + first.reason + " " }),
  ).resolves.toEqual(returned);
  await expect(
    postPurchaseReturn(ctx, { ...first, quantity: 1 }),
  ).rejects.toMatchObject(reused);
  await expect(
    postPurchaseReturn(ctx, { ...first, lotAllocations: null }),
  ).rejects.toMatchObject({ status: 422 });
  await verifyRfqCommand(buyer, "return", "", first, returned);
  const header = (
    await db.query(
      'select cost,invoice_id as "invoiceId",stock_entry_id as "stockEntryId" from purchase_returns where id=$1',
      [returned.id],
    )
  ).rows[0];
  expect(header).toMatchObject({ cost: "300", invoiceId: invoice.id });
  expect(await journalLines(header.stockEntryId)).toEqual([
    {
      accountId: accounts.receivedNotBilledAccountId,
      debit: "300",
      credit: "0",
    },
    { accountId: accounts.inventoryAccountId, debit: "0", credit: "300" },
  ]);

  const note = (
    await db.query(
      'select id,invoice_id as "invoiceId",quantity,unit_price as "unitPrice",amount,applied from purchase_debit_notes where return_id=$1',
      [returned.id],
    )
  ).rows[0];
  expect(note.id).toBe(returned.debitNoteId);
  expect(note).toMatchObject({
    invoiceId: invoice.id,
    quantity: 3,
    unitPrice: "110",
    amount: "330",
    applied: "330",
  });
  const noteLines = await journalLines(note.id);
  expect(noteLines).toHaveLength(3);
  expect(noteLines).toEqual(
    expect.arrayContaining([
      {
        accountId: accounts.receivedNotBilledAccountId,
        debit: "0",
        credit: "300",
      },
      { accountId: accounts.priceVarianceAccountId, debit: "0", credit: "30" },
      expect.objectContaining({ debit: "330", credit: "0" }),
    ]),
  );

  const payable = async () =>
    (
      await db.query(
        'select amount,credited,row_version as "rowVersion" from finance_open_items where id=$1',
        [invoice.id],
      )
    ).rows[0];
  expect(await payable()).toMatchObject({
    amount: "1100",
    credited: "330",
    rowVersion: 2,
  });

  await expect(
    postPurchaseReturn(ctx, { ...first, requestId: randomUUID(), quantity: 8 }),
  ).rejects.toMatchObject({ status: 409, code: "RETURN_EXCEEDS_RECEIPT" });

  const second = { ...first, requestId: randomUUID(), quantity: 4 },
    peerInput = { ...second, requestId: randomUUID() };
  const pending = await race(null, (client) =>
    postPurchaseReturn(
      client,
      client === ctx ? second : peerInput,
      "return-remaining",
    ),
  );
  const successes = pending.filter((row) => row.status === "fulfilled");
  expect(successes).toHaveLength(1);
  expect(pending.find((row) => row.status === "rejected")).toMatchObject({
    reason: { status: 409, code: "RETURN_EXCEEDS_RECEIPT" },
  });
  const winner = pending[0].status === "fulfilled" ? users.buyer : users.peer;
  await verifyRfqCommand(
    winner.actorId,
    "return",
    "",
    winner === users.buyer ? second : peerInput,
    successes[0].value,
  );
  expect(await stockValue(stockItemIds[0])).toEqual({
    quantity: 3,
    amount: "300",
  });
  expect(await payable()).toMatchObject({ credited: "770", rowVersion: 3 });
  const workspace = await purchaseReturnWorkspace(ctx, 1);
  const lotRow = workspace.rows.find((row) => row.receiptId === lotted.id)!;
  expect(lotRow).toMatchObject({
    received: 5,
    returnable: 5,
    invoice: null,
    valuationAmount: "250",
  });
  expect(lotRow.lots.map((row) => row.returnable)).toEqual(["3", "2"]);
  expect(
    workspace.rows.find((row) => row.receiptId === plain.id),
  ).toMatchObject({ received: 10, returned: 7, returnable: 3 });
  expect(
    (await purchaseReturnWorkspace(foreign, 1)).rows.map(
      (row) => row.receiptId,
    ),
  ).not.toContain(plain.id);

  await expect(
    postPurchaseReturn(ctx, { ...returnInput, requestId: randomUUID() }),
  ).rejects.toMatchObject({ status: 422 });
  const [lotA, lotB] = lotRow.lots;
  await expect(
    postPurchaseReturn(ctx, {
      ...returnInput,
      requestId: randomUUID(),
      quantity: 3,
      lotAllocations: [{ lotId: lotB.lotId, quantity: "3" }],
    }),
  ).rejects.toMatchObject({ status: 409, code: "RETURN_EXCEEDS_LOT" });

  const lotInput = {
    ...returnInput,
    requestId: randomUUID(),
    lotAllocations: [
      { lotId: lotA.lotId, quantity: "1" },
      { lotId: lotB.lotId, quantity: "1" },
    ],
  };
  const lotReturn = await postPurchaseReturn(ctx, lotInput);
  expect(lotReturn.debitNoteId).toBeNull();
  await expect(
    postPurchaseReturn(ctx, {
      ...lotInput,
      lotAllocations: [...lotInput.lotAllocations].reverse(),
    }),
  ).rejects.toMatchObject(reused);
  await verifyRfqCommand(buyer, "return", "", lotInput, lotReturn);
  const lotHeader = (
    await db.query(
      'select cost,invoice_id as "invoiceId" from purchase_returns where id=$1',
      [lotReturn.id],
    )
  ).rows[0];
  expect(lotHeader).toMatchObject({ cost: "100", invoiceId: null });
  for (const lot of [lotA, lotB]) {
    const result = (await linked(
      makerCtx,
      "/api/manufacturing/lots?" +
        new URLSearchParams({ orgId, lotId: lot.lotId }),
    )) as InventoryLotWorkspace;
    expect(
      result.trace?.movements.find((row) => row.kind === "PURCHASE_RETURN"),
    ).toMatchObject({ sourceReference: lotReturn.number });
  }
  const remaining = await purchaseReturnWorkspace(ctx);
  expect(
    remaining.rows
      .find((row) => row.receiptId === lotted.id)
      ?.lots.map((row) => row.returnable),
  ).toEqual(["2", "1"]);
  expect(remaining.returns).toHaveLength(3);
  expect(
    remaining.returns.find((row) => row.id === returned.id)?.debitNote,
  ).toMatchObject({ id: note.id, amount: "330", applied: "330" });
  expect(await stockValue(stockItemIds[1])).toEqual({
    quantity: 3,
    amount: "150",
  });
  const billable = z
    .object({
      rows: z.array(
        z.object({
          id: z.uuid(),
          quantity: z.number(),
          valuationAmount: z.string().nullable().optional(),
        }),
      ),
    })
    .parse(await linked(financeCtx, "/api/finance/receipts?page=1"));
  expect(billable.rows.find((row) => row.id === lotted.id)).toMatchObject({
    quantity: 3,
    valuationAmount: "150",
  });
  const lotInvoice = await f.invoice(lotted.id, "60");
  expect(lotInvoice.amount).toBe("180");
  expect(await journalLines(lotInvoice.id)).toEqual(
    expect.arrayContaining([
      {
        accountId: accounts.receivedNotBilledAccountId,
        debit: "150",
        credit: "0",
      },
      { accountId: accounts.priceVarianceAccountId, debit: "30", credit: "0" },
    ]),
  );

  const period = await db.query(
    "insert into finance_periods(month,evidence,reviewed_by,closed_by,closed_at) values ($1,$2,$3,$4,now()) returning id",
    [
      month,
      {
        journalCount: 0,
        ledgerCount: 0,
        debit: "0",
        credit: "0",
        accounts: [],
      },
      users.finance.actorId,
      users.peer.actorId,
    ],
  );
  try {
    await expect(
      postPurchaseReturn(ctx, {
        ...first,
        requestId: randomUUID(),
        quantity: 1,
      }),
    ).rejects.toMatchObject({ status: 409, code: "PERIOD_CLOSED" });
  } finally {
    await db.query(
      "delete from finance_periods where id=$1 and reviewed_by=$2",
      [period.rows[0].id, users.finance.actorId],
    );
  }
  expect(await payable()).toMatchObject({ credited: "770", rowVersion: 3 });
  const events = await db.query(
    `select action,count(*)::int as n from audit_events
    where actor_id=any($1) and action like 'purchase.return.%' and outcome='SUCCESS' group by action order by action`,
    [[buyer, users.peer.actorId]],
  );
  expect(events.rows).toEqual([
    { action: "purchase.return.create", n: 3 },
    { action: "purchase.return.debit-note", n: 2 },
  ]);
});

it("견적 총액이 16자리를 넘으면 저장하지 않고 같은 요청 ID로 최대 허용액을 저장한다", async () => {
  const { client, actorId } = users.buyer;
  const { approvalId, lineIds } = await f.approved();
  await db.query(
    "update purchase_lines set quantity=case when ordinal=1 then 10001 else 1 end where approval_id=$1",
    [approvalId],
  );
  const rfq = await createRfq(client, {
    requestId: randomUUID(),
    approvalId,
    supplierIds,
  });
  const before = await rfqDetail(client, rfq.id);
  expect(before.lines.map((row) => row.quantity)).toEqual([10001, 1]);
  const requestId = randomUUID();
  const quote = (first: string, second: string) =>
    rfqCommand.parse({
      action: "quote",
      requestId,
      rowVersion: before.rowVersion,
      supplierId: supplierIds[0],
      validUntil: nextMonth,
      lines: lineIds.map((sourceLineId, i) => ({
        sourceLineId,
        unitPrice: i === 0 ? first : second,
        leadTimeDays: 1,
      })),
    });
  // 첫 행부터 넘는 경우와 두 행을 합칠 때만 1원이 초과되는 경우를 구분한다.
  for (const body of [quote("999999999999", "1"), quote("999900009999", "1")]) {
    await expect(applyRfqCommand(client, rfq.id, body)).rejects.toMatchObject({
      status: 422,
      code: "VALIDATION",
      message: "요청 품목마다 견적 단가를 한 번씩 입력하세요.",
    });
    expect(await rfqDetail(client, rfq.id)).toEqual(before);
  }
  const effects = await db.query(
    `select
       (select count(*) from purchase_rfq_quotes where rfq_id=$1)::int as quotes,
       (select count(*) from command_results where actor_id=$2 and operation='purchase.rfq.quote' and idempotency_key=$3)::int as commands,
       (select count(*) from audit_events where actor_id=$2 and action='purchase.rfq.quote' and outcome='SUCCESS'
         and subject_ids=jsonb_build_array($1::uuid::text))::int as audits`,
    [rfq.id, actorId, requestId],
  );
  expect(effects.rows).toEqual([{ quotes: 0, commands: 0, audits: 0 }]);
  const valid = quote("999900009998", "10001");
  const result = await applyRfqCommand(client, rfq.id, valid);
  expect(result.rowVersion).toBe(before.rowVersion + 1);
  await verifyRfqCommand(actorId, "quote", rfq.id, valid, result);
  expect((await rfqDetail(client, rfq.id)).lowestTotal).toBe(
    "9999999999999999",
  );
});

it("승인과 재고 조직이 다른 과거 입고는 조직 담당자의 조회와 반품에서 제외한다", async () => {
  const { approvalId, plain, lotted } = await f.received(true);
  if (!lotted) throw Error("검사 로트 입고가 없습니다.");
  await f.stock(lotted.id, {
    valuation: { unitCost: "145", reference: "타 조직 매입 근거" },
    lotAllocations: [
      {
        itemId: stockItemIds[1],
        warehouseId,
        direction: "IN",
        quantity: "5",
        newLot: { code: "RF-PRIVATE-83", manufacturedOn: today },
      },
    ],
  });
  const stockUser = users.buyer.client;
  const approvalUser = users.outsider.client;
  const before = await purchaseReturnWorkspace(stockUser);
  const posted = before.rows.find((row) => row.receiptId === lotted.id)!;
  expect(posted).toMatchObject({
    warehouse: "검사 창고",
    posted: true,
    valuationAmount: "725",
    lots: [{ code: "RF-PRIVATE-83", returnable: "5" }],
  });
  const input = {
    requestId: randomUUID(),
    receiptId: lotted.id,
    quantity: 1,
    reason: "기존 타 조직 반품",
    lotAllocations: [{ lotId: posted.lots[0].lotId, quantity: "1" }],
  };
  const existing = await postPurchaseReturn(stockUser, input);
  const balance = await stockValue(stockItemIds[1]);
  // 재고, 창고, 평가원가와 로트 이력은 원래 조직에 남기고 승인 조직만 바꾼다.
  const moved = await db.query(
    "update approval_requests set org_id=$1 where id=$2 and org_id=$3",
    [f.otherOrg, approvalId, orgId],
  );
  try {
    expect(moved.rowCount).toBe(1);
    const globalView = await purchaseReturnWorkspace(users.global.client);
    expect(
      globalView.rows.find((row) => row.receiptId === lotted.id),
    ).toMatchObject({
      warehouse: posted.warehouse,
      valuationAmount: posted.valuationAmount,
      lots: [{ lotId: posted.lots[0].lotId, returnable: "4" }],
    });
    expect(
      globalView.returns.find((row) => row.id === existing.id),
    ).toMatchObject({ receiptId: lotted.id, reason: input.reason });
    const stockView = await purchaseReturnWorkspace(stockUser);
    expect(stockView.rows.map((row) => row.receiptId)).not.toContain(lotted.id);
    expect(stockView.returns.map((row) => row.id)).not.toContain(existing.id);
    const visible = await purchaseReturnWorkspace(approvalUser);
    expect(visible.rows).toMatchObject([
      {
        receiptId: plain.id,
        posted: false,
        warehouse: null,
        valuationAmount: null,
        lots: [],
      },
    ]);
    expect(visible.returns).toEqual([]);
    for (const secret of [
      lotted.id,
      existing.id,
      existing.number,
      posted.lots[0].lotId,
      posted.lots[0].code,
      input.reason,
    ]) {
      expect(JSON.stringify(visible)).not.toContain(secret);
    }
    const denied = {
      status: 404,
      code: "NOT_FOUND",
      message: "신청서를 찾을 수 없습니다.",
    };
    const fresh = { ...input, requestId: randomUUID() };
    await expect(postPurchaseReturn(approvalUser, fresh)).rejects.toMatchObject(
      denied,
    );
    await expect(postPurchaseReturn(stockUser, input)).rejects.toMatchObject(
      denied,
    );
    expect(await stockValue(stockItemIds[1])).toEqual(balance);
    expect(
      (
        await db.query("select id from purchase_returns where receipt_id=$1", [
          lotted.id,
        ])
      ).rows,
    ).toEqual([{ id: existing.id }]);
    expect(
      (
        await db.query(
          "select result from command_results where actor_id=$1 and operation='purchase.return.create' and idempotency_key=$2",
          [users.outsider.actorId, fresh.requestId],
        )
      ).rows,
    ).toEqual([]);
  } finally {
    await db.query(
      "update approval_requests set org_id=$1 where id=$2 and org_id=$3",
      [orgId, approvalId, f.otherOrg],
    );
  }
});
