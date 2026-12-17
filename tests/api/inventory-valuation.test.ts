import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { z } from "zod";
import { inventoryValuationCommand } from "../../packages/contracts/inventory-valuation";
import type {
  InventoryLotWorkspace,
  LotOptions,
} from "../../packages/contracts/inventory-lot";
import type { PlanningRegister } from "../../packages/contracts/manufacturing-planning";
import type { SalesWorkspace, SalesLine } from "../../packages/contracts/sales";
import type { SalesReturnWorkspace } from "../../packages/contracts/sales-return";
import { manufacturingCommand } from "../../packages/contracts/manufacturing";
import { businessDate } from "../../packages/core/time-zone";
import { api, db, type Client } from "./harness";
import { timeRequest } from "./time-fixtures";
import {
  accountId,
  expectCommand,
  expectInvalid,
  financeFixture,
  reused,
} from "./fixtures/finance";
import {
  FinanceFlow,
  ledgerRows as journalLines,
  issued,
  saved,
} from "./fixtures/finance-flow";
import {
  clearValuation,
  linked,
  manufacturingWriter,
  openBehindInventoryLock,
  openInventoryValuation,
  operation,
  orderLegs,
  readInventoryValuation,
  valuationAccounts,
  valuationFields,
  valuationPath,
} from "./fixtures/valuation";

const {
  org: orgId,
  person: employeeId,
  users,
  journals: invoiceIds,
  accounts,
} = financeFixture("period");
const otherOrg = randomUUID(),
  periodId = randomUUID(),
  openingJournalId = randomUUID(),
  equity = randomUUID();
const executeManufacturing = manufacturingWriter(orgId);
const openLotTracking = async (c: Client, input: unknown) =>
  saved.parse(await linked(c, "/api/manufacturing/lots", input));
const executePlanning = async (c: Client, input: unknown) =>
  saved.parse(await linked(c, "/api/manufacturing/plans", input));
const readPlanning = (c: Client, org: string) =>
  linked(
    c,
    "/api/manufacturing/plans?orgId=" + org,
  ) as Promise<PlanningRegister>;
const readLotWorkspace = (c: Client, org: string, lot: string) =>
  linked(
    c,
    "/api/manufacturing/lots?" +
      new URLSearchParams({ orgId: org, lotId: lot }),
  ) as Promise<InventoryLotWorkspace>;
const readLotOptions = (
  c: Client,
  org: string,
  scope: Record<string, string | string[]>,
) => {
  const query = new URLSearchParams({ orgId: org });
  for (const [key, value] of Object.entries(scope))
    query.set(key, Array.isArray(value) ? value.join(",") : value);
  return linked(
    c,
    "/api/manufacturing/lots/options?" + query,
  ) as Promise<LotOptions>;
};
const documentResult = saved.extend({ number: z.string() });
const applySubcontractCommand = async (c: Client, input: unknown) =>
  documentResult.parse(await linked(c, "/api/subcontract", input));
const applySalesCommand = async (c: Client, input: unknown) =>
  documentResult.parse(await linked(c, "/api/sales", input));
const salesWorkspace = (c: Client) =>
  linked(c, "/api/sales?orgId=" + orgId) as Promise<SalesWorkspace>;
const readSalesReturnWorkspace = (c: Client, org: string, deliveryId: string) =>
  linked(
    c,
    "/api/sales/returns?" + new URLSearchParams({ orgId: org, deliveryId }),
  ) as Promise<SalesReturnWorkspace>;
const postPurchaseInvoice = async (c: Client, input: unknown) =>
  issued.parse(await timeRequest(c, "/api/finance/purchase-invoices", input));

async function order(meta: {
  orgId: string;
  customerId: string;
  customerName: string;
  title: string;
  createdBy: string;
  total: string;
  lines: SalesLine[];
}) {
  let source: string | null = null;
  for (const kind of ["opportunity", "quotation", "order"]) {
    const rows: { id: string }[] = (
      await db.query(
        `insert into sales_documents(org_id,kind,customer_id,customer_name,title,created_by,total,lines,source_id)
       values($1,$2,$3,$4,$5,$6,$7,$8,$9) returning id`,
        [
          meta.orgId,
          kind,
          meta.customerId,
          meta.customerName,
          meta.title,
          meta.createdBy,
          meta.total,
          JSON.stringify(meta.lines),
          source,
        ],
      )
    ).rows;
    source = rows[0].id;
  }
  return { id: source! };
}

async function deliveryStock(id: string): Promise<string> {
  const { rows } = await db.query(
    "select id from stock_entries where org_id=$1 and sales_delivery_id=$2",
    [orgId, id],
  );
  expect(rows).toHaveLength(1);
  return rows[0].id;
}
async function returnStock(id: string): Promise<string> {
  const { rows } = await db.query(
    "select stock_entry_id from sales_returns where org_id=$1 and id=$2",
    [orgId, id],
  );
  expect(rows).toHaveLength(1);
  return rows[0].stock_entry_id;
}

const checkClient = (c: Client) =>
  process.env.AX_RECORD_SIDE === "rust" ? api.via("rust", c) : c;

it("재고평가의 출처, 로그인, 조회 형식과 권한을 구분한다", async () => {
  const anon = checkClient(api.anonymous());
  await expect(
    timeRequest(
      anon,
      valuationPath,
      {},
      { origin: "https://other.example.invalid", "content-type": "text/plain" },
    ),
  ).rejects.toMatchObject({
    status: 403,
    code: "FORBIDDEN",
    message: "허용되지 않은 요청 출처입니다",
  });
  await expect(
    timeRequest(anon, valuationPath, {}, { "content-type": "text/plain" }),
  ).rejects.toMatchObject({
    status: 422,
    code: "VALIDATION",
    message: "JSON 요청이 필요합니다",
  });
  for (const body of [undefined, {}])
    await expect(timeRequest(anon, valuationPath, body)).rejects.toMatchObject({
      status: 401,
      code: "UNAUTHENTICATED",
    });
  const finance = users.reviewer.client;
  await expectInvalid(
    readInventoryValuation(finance, "bad", 0),
    z.uuid().nullable(),
    "bad",
  );
  await expectInvalid(
    readInventoryValuation(finance, orgId, 10001),
    z.coerce.number().int().min(1).max(10000),
    "10001",
  );
  await expect(
    readInventoryValuation(finance, randomUUID()),
  ).rejects.toMatchObject({ status: 404, code: "NOT_FOUND" });
  await expect(
    readInventoryValuation(users.limited.client, orgId),
  ).rejects.toMatchObject({ status: 403, code: "FORBIDDEN" });
  const bad = {
    action: "open",
    orgId,
    requestId: randomUUID(),
    openingJournalId: null,
    reference: " ",
    balances: [
      { itemId: "bad", warehouseId: orgId, quantity: "0", amount: "000" },
    ],
  };
  await expectInvalid(
    openInventoryValuation(finance, bad),
    inventoryValuationCommand,
    bad,
  );
});

it("대문자 조직 UUID로 개시해도 소문자 재고 잠금을 기다리고 요청 해시에는 원문을 유지한다", async () => {
  const canonical = "a" + randomUUID().slice(1);
  const { actor, client } = users.reviewer;
  await db.query(
    "insert into organizations(id,code,name) values ($1,'APIIVLOCK','재고 잠금 검사 조직')",
    [canonical],
  );
  const accountIds: string[] = [];
  try {
    const mapping = await valuationAccounts("997401");
    accountIds.push(...Object.values(mapping));
    const input = inventoryValuationCommand.parse({
      action: "open",
      requestId: randomUUID(),
      orgId: canonical.toUpperCase(),
      ...mapping,
      reference: "재고 잠금 대조",
      balances: [],
    });
    expect(input.orgId).not.toBe(canonical);
    const opened = await openBehindInventoryLock(client, input);
    expect(opened).toEqual({ id: input.orgId });
    await expect(openInventoryValuation(client, input)).resolves.toEqual(
      opened,
    );
    await expect(
      openInventoryValuation(client, { ...input, orgId: canonical }),
    ).rejects.toMatchObject(reused);
    await expectCommand(actor, operation, input, opened, valuationFields);
    const settings = await db.query(
      "select org_id,opened_by from inventory_valuation_settings where org_id=$1",
      [canonical],
    );
    expect(settings.rows).toEqual([{ org_id: canonical, opened_by: actor }]);
  } finally {
    await clearValuation(canonical);
    await db.query("delete from finance_accounts where id=any($1)", [
      accountIds,
    ]);
    await db.query(
      "delete from organizations where id=$1 and code='APIIVLOCK'",
      [canonical],
    );
  }
});

it("개시 대사, GRNI, 이동평균, 생산 원가와 판매 원가를 수량/회계 원장에 한 번 반영한다", async () => {
  const financeCtx = users.reviewer.client,
    financePeer = users.closer.client;
  const finance = users.reviewer.actor,
    reviewer = users.closer.actor;
  const today = businessDate();
  const names = ["api-iv-maker", "api-iv-seller", "api-iv-peer"];
  const { rows: occupied } = await db.query(
    `select 'actor' from app_users where issuer='local-password' and subject=any($1)
       union all select 'user' from "user" where username=any($1) or email=any($2)
       union all select 'org' from organizations where code='APIIVOTHER' or id=$3
       union all select 'account' from finance_accounts where code=any($4)
       union all select 'order' from purchase_orders where number=74000001
       union all select 'period' from finance_periods where month=$5`,
    [
      names,
      names.map((n) => n + "@password.example.invalid"),
      otherOrg,
      Array.from({ length: 6 }, (_, i) => "997400" + i),
      today.slice(0, 7),
    ],
  );
  expect(occupied, "재고평가 시험 키 충돌").toEqual([]);
  const login = (username: string, role: string) =>
    api.createUser({ username, role, orgId, dataScope: "ORG" });
  const makerCtx = await login(names[0], "PRODUCTION_MANAGER");
  const salesCtx = await login(names[1], "SALES_MANAGER");
  const peer = await login(names[2], "SALES_MANAGER");
  const actors = (
    await db.query<{ id: string; subject: string }>(
      "select id,subject from app_users where issuer='local-password' and org_id=$1 and subject=any($2)",
      [orgId, names],
    )
  ).rows;
  const maker = actors.find((a) => a.subject === names[0])!.id;
  const seller = actors.find((a) => a.subject === names[1])!.id;
  const flow = new FinanceFlow(orgId, maker, invoiceIds);
  await db.query(
    "insert into organizations(id,code,name) values($1,'APIIVOTHER','대사 검사 조직')",
    [otherOrg],
  );
  try {
    const mapping = await valuationAccounts("997400");
    accounts.push(...Object.values(mapping));
    const {
      inventoryAccountId,
      receivedNotBilledAccountId,
      cogsAccountId,
      adjustmentAccountId,
      priceVarianceAccountId,
    } = mapping;
    await db.query(
      "insert into finance_accounts(id,code,name,type) values($1,'9974005','기초 자본','EQUITY')",
      [equity],
    );
    accounts.push(equity);
    const manufacturing = z
      .object({ orgId: z.uuid() })
      .parse(await linked(makerCtx, "/api/manufacturing?orgId=" + orgId));
    expect(manufacturing.orgId).toBe(orgId);
    const payload = (input: object) => ({
      ...input,
      orgId,
      requestId: randomUUID(),
    });
    const make = (input: object) =>
      executeManufacturing(makerCtx, payload(input));
    const rawCode = "API-RET";
    const { id: raw } = await make({
      action: "item",
      code: rawCode,
      name: "소재",
      unit: "EA",
    });
    const { id: finished } = await make({
      action: "item",
      code: "FG",
      name: "완제품",
      unit: "EA",
    });
    const { id: source } = await make({
      action: "warehouse",
      code: "S",
      name: "구매 창고",
    });
    const { id: target } = await make({
      action: "warehouse",
      code: "T",
      name: "생산 창고",
    });
    const receipt = {
      action: "movement",
      kind: "RECEIPT",
      itemId: raw,
      targetId: source,
    };
    const legacy = await make({ ...receipt, quantity: "11" });
    const legacyBuyer = await flow.customer("LEGACY");
    const legacySale = {
      orgId,
      createdBy: seller,
      customerId: legacyBuyer.id,
      customerName: legacyBuyer.name,
      title: "개시 전 출고",
      total: "20",
      lines: [
        {
          itemId: raw,
          code: rawCode,
          name: "소재",
          unit: "EA",
          quantity: "2",
          unitPrice: "10",
        },
      ],
    };
    const legacyOrder = await order(legacySale);
    const legacyDelivery = await applySalesCommand(
      salesCtx,
      payload({
        action: "delivery",
        sourceId: legacyOrder.id,
        warehouseId: source,
      }),
    );
    const legacyBack = {
      action: "return",
      sourceId: legacyDelivery.id,
      warehouseId: source,
      reason: "개시 전 수량 복귀",
      lines: [{ itemId: raw, invoiceId: null, quantity: "1" }],
    };
    const recorded = await applySalesCommand(salesCtx, payload(legacyBack));
    expect(await journalLines(await returnStock(recorded.id))).toEqual([]);
    await expect(
      readInventoryValuation(makerCtx, orgId, 1),
    ).rejects.toMatchObject({ status: 403 });
    expect(await readInventoryValuation(financeCtx, orgId, 1)).toMatchObject({
      active: false,
      balances: [
        {
          itemId: raw,
          warehouseId: source,
          quantity: "10.000000",
          amount: null,
        },
      ],
    });

    await flow.posted(
      today,
      inventoryAccountId,
      equity,
      "100",
      openingJournalId,
    );
    const open = {
      ...mapping,
      action: "open",
      reference: "대사표 A-1",
      openingJournalId,
    };
    const candidates = await readInventoryValuation(financeCtx, orgId, 1);
    expect(candidates.openingJournals).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: openingJournalId,
          accountId: inventoryAccountId,
          amount: "100",
        }),
      ]),
    );
    const initial = {
      itemId: raw,
      warehouseId: source,
      quantity: "10",
      amount: "100",
    };
    await expect(
      openInventoryValuation(
        financeCtx,
        payload({ ...open, balances: [{ ...initial, quantity: "9" }] }),
      ),
    ).rejects.toMatchObject({ status: 409 });
    await expect(
      openInventoryValuation(
        financeCtx,
        payload({ ...open, balances: [{ ...initial, amount: "90" }] }),
      ),
    ).rejects.toMatchObject({ status: 422 });
    const opening = payload({ ...open, balances: [initial] });
    const malformed = { ...opening, openingJournalId: null };
    await expectInvalid(
      openInventoryValuation(financeCtx, malformed),
      inventoryValuationCommand,
      malformed,
    );
    await expect(
      openInventoryValuation(makerCtx, opening),
    ).rejects.toMatchObject({ status: 403, code: "FORBIDDEN" });
    await expect(
      openInventoryValuation(financeCtx, { ...opening, orgId: randomUUID() }),
    ).rejects.toMatchObject({ status: 404, code: "NOT_FOUND" });
    const opening2 = payload({ ...open, balances: [initial] });
    const pair = [
      { actor: finance, c: financeCtx, body: opening },
      { actor: reviewer, c: financePeer, body: opening2 },
    ];
    const results = await Promise.allSettled(
      pair.map(({ c, body }) =>
        openInventoryValuation(c, body, "valuation-open"),
      ),
    );
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(results.find((r) => r.status === "rejected")).toMatchObject({
      reason: {
        status: 409,
        code: "INVENTORY_VALUATION_CONFLICT",
        message: "이미 재고평가를 개시했습니다.",
      },
    });
    const winner = pair[results.findIndex((r) => r.status === "fulfilled")];
    const input = inventoryValuationCommand.parse(winner.body);
    const replay = await openInventoryValuation(winner.c, {
      ...input,
      reference: "  대사표 A-1  ",
      balances: [
        { ...initial, quantity: " 10 ", amount: " 100 ", ignored: true },
      ],
    });
    expect(replay).toEqual({ id: orgId });
    await expect(
      openInventoryValuation(winner.c, {
        ...input,
        balances: [{ ...initial, amount: "99" }],
      }),
    ).rejects.toMatchObject(reused);
    await expectCommand(
      winner.actor,
      operation,
      input,
      replay,
      valuationFields,
    );
    const settings = await db.query(
      "select opened_by,reference,opening_journal_id from inventory_valuation_settings where org_id=$1",
      [orgId],
    );
    expect(settings.rows).toEqual([
      {
        opened_by: winner.actor,
        reference: input.reference,
        opening_journal_id: openingJournalId,
      },
    ]);
    await expect(
      openInventoryValuation(financeCtx, {
        ...payload(open),
        orgId: otherOrg,
        openingJournalId: undefined,
        balances: [],
      }),
    ).rejects.toMatchObject({ status: 409 });
    expect(
      (await readInventoryValuation(financeCtx, otherOrg, 1)).accounts.some(
        (row) => row.id === adjustmentAccountId,
      ),
    ).toBe(false);
    expect(await journalLines(legacy.id)).toEqual([]);
    await expect(
      applySalesCommand(salesCtx, payload(legacyBack)),
    ).rejects.toThrow("원출고 평가원가");
    expect(
      (await readInventoryValuation(financeCtx, orgId, 1)).entries,
    ).toEqual([]);
    await expect(make({ ...receipt, quantity: "3" })).rejects.toMatchObject({
      status: 400,
      code: "INVALID_INVENTORY_VALUATION",
      message: "입고 단가와 근거를 입력하세요.",
    });
    const zero = payload({
      ...receipt,
      quantity: "3",
      valuation: { unitCost: "0", reference: "근거 없음" },
    });
    await expectInvalid(
      executeManufacturing(makerCtx, zero),
      manufacturingCommand,
      zero,
    );

    await flow.purchase(employeeId, 74000001, 2);
    await db.query(
      "update purchase_lines set unit='EA', name='소재' where approval_id=$1 and item_id=$2",
      [flow.approval, flow.purchaseItem],
    );
    await db.query(
      "update purchase_orders set confirmed_at=now() where id=$1",
      [flow.order],
    );
    const purchase = {
      supplier: flow.supplier,
      receipt: await flow.receipt(new Date().toISOString(), 2),
    };
    const bill = {
      receiptId: purchase.receipt,
      postingDate: today,
      unitPrice: "24",
      reference: "거래명세 1",
    };
    await expect(
      postPurchaseInvoice(financeCtx, payload(bill)),
    ).rejects.toMatchObject({ status: 422 });
    const purchaseStock = payload({
      action: "purchaseReceipt",
      receiptId: purchase.receipt,
      targetId: source,
      valuation: { unitCost: "20", reference: "구매계약 1" },
    });
    const purchased = await executeManufacturing(makerCtx, purchaseStock);
    await expect(
      executeManufacturing(makerCtx, purchaseStock),
    ).resolves.toEqual(purchased);
    await expect(make(purchaseStock)).rejects.toMatchObject({ status: 409 });
    expect(await journalLines(purchased.id)).toEqual([
      { accountId: inventoryAccountId, debit: "40", credit: "0" },
      { accountId: receivedNotBilledAccountId, debit: "0", credit: "40" },
    ]);
    const payable = await postPurchaseInvoice(financeCtx, payload(bill));
    invoiceIds.push(payable.id);
    expect(await journalLines(payable.id)).toEqual(
      expect.arrayContaining([
        { accountId: receivedNotBilledAccountId, debit: "40", credit: "0" },
        { accountId: priceVarianceAccountId, debit: "8", credit: "0" },
      ]),
    );
    await make({
      ...receipt,
      quantity: "3",
      valuation: { unitCost: "10.000000", reference: "입고 명세 2" },
    });
    const transfer = {
      action: "movement",
      kind: "TRANSFER",
      sourceId: source,
      targetId: target,
      itemId: raw,
      quantity: "5",
    };
    const moved = await make(transfer);
    expect(await journalLines(moved.id)).toEqual([]);

    const { id: bomId } = await make({
      action: "bom",
      code: "FG",
      productId: finished,
      materials: [{ itemId: raw, quantity: "2" }],
    });
    const { id: orderId } = await make({
      action: "workOrder",
      code: "WO",
      sourceId: target,
      targetId: target,
      bomId,
      quantity: "2",
    });
    const produced = await make({
      action: "production",
      orderId,
      rowVersion: 1,
      quantity: "2",
    });
    expect(await journalLines(produced.id)).toEqual([]);
    const gratis = await make({
      action: "item",
      code: "FREE",
      name: "무상 입고",
      unit: "EA",
    });
    await openLotTracking(
      makerCtx,
      payload({
        action: "open",
        itemId: gratis.id,
        balances: [],
        reference: "무상 품목 추적 개시",
      }),
    );
    const freeReceipt = {
      ...receipt,
      itemId: gratis.id,
      quantity: "1",
      lotAllocations: [
        {
          itemId: gratis.id,
          warehouseId: source,
          direction: "IN",
          quantity: "1",
          newLot: { code: "FREE-LOT", manufacturedOn: today },
        },
      ],
    };
    await expect(make(freeReceipt)).rejects.toMatchObject({ status: 400 });
    expect(
      (await readLotOptions(makerCtx, orgId, { purpose: "manufacturing" }))
        .lots,
    ).toEqual([]);
    await make({
      ...freeReceipt,
      valuation: {
        unitCost: "0",
        zeroCost: true,
        reference: "무상 샘플 확인서",
      },
    });
    expect(
      (await readLotOptions(makerCtx, orgId, { purpose: "manufacturing" }))
        .balances,
    ).toMatchObject([{ warehouseId: source, quantity: "1.000000" }]);

    const customer = await flow.customer("TEST");
    const lines = [
      {
        itemId: finished,
        code: "FG",
        name: "완제품",
        unit: "EA",
        quantity: "1",
        unitPrice: "100",
      },
    ];
    const meta = {
      orgId,
      customerId: customer.id,
      customerName: customer.name,
      title: "납품 검사",
      createdBy: seller,
      total: "100",
      lines,
    };
    const sale = await order(meta);
    const command = payload({
      action: "delivery",
      sourceId: sale.id,
      warehouseId: target,
    });
    const delivery = await applySalesCommand(salesCtx, command);
    await expect(applySalesCommand(salesCtx, command)).resolves.toEqual(
      delivery,
    );
    expect(await journalLines(await deliveryStock(delivery.id))).toEqual([
      { accountId: cogsAccountId, debit: "23", credit: "0" },
      { accountId: inventoryAccountId, debit: "0", credit: "23" },
    ]);
    const invoice = await applySalesCommand(
      salesCtx,
      payload({ action: "invoice", sourceId: delivery.id }),
    );
    invoiceIds.push(invoice.id);
    expect(await journalLines(invoice.id)).not.toEqual(
      expect.arrayContaining([
        expect.objectContaining({ accountId: cogsAccountId }),
      ]),
    );

    await orderLegs(orgId);
    const valuation = await readInventoryValuation(financeCtx, orgId, 1);
    expect(valuation.totalAmount).toBe("147");
    expect(valuation.balances).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          itemId: raw,
          warehouseId: source,
          quantity: "10.000000",
          amount: "113",
        }),
        expect.objectContaining({
          itemId: raw,
          warehouseId: target,
          quantity: "1.000000",
          amount: "11",
        }),
        expect.objectContaining({
          itemId: finished,
          warehouseId: target,
          quantity: "1.000000",
          amount: "23",
        }),
      ]),
    );
    expect(
      valuation.entries
        .filter((entry) => entry.entryId === produced.id)
        .map((entry) => entry.amount)
        .sort(),
    ).toEqual(["-46", "46"]);
    expect(valuation.entries.some((entry) => entry.entryId === legacy.id)).toBe(
      false,
    );
    expect(
      valuation.entries.find((entry) => entry.itemId === gratis.id),
    ).toMatchObject({
      amount: "0",
      journalId: null,
      reference: "무상 샘플 확인서",
    });

    const outsourced = await applySubcontractCommand(
      makerCtx,
      payload({
        action: "order",
        quantity: "1",
        supplierId: purchase.supplier,
        bomId,
        sourceId: source,
        targetId: target,
      }),
    );
    await applySubcontractCommand(
      makerCtx,
      payload({
        action: "send",
        quantity: "1",
        orderId: outsourced.id,
        rowVersion: 1,
      }),
    );
    await applySubcontractCommand(
      makerCtx,
      payload({
        action: "receive",
        quantity: "1",
        orderId: outsourced.id,
        rowVersion: 2,
      }),
    );
    await orderLegs(orgId);
    const outsourcedValuation = await readInventoryValuation(
      financeCtx,
      orgId,
      1,
    );
    expect(outsourcedValuation.totalAmount).toBe("147");
    const outsourcedEntries = outsourcedValuation.entries.filter((entry) =>
      entry.kind.startsWith("SUBCONTRACT"),
    );
    expect(outsourcedEntries.map((entry) => entry.amount).sort()).toEqual([
      "-23",
      "-23",
      "23",
      "23",
    ]);
    expect(outsourcedEntries.every((entry) => entry.journalId === null)).toBe(
      true,
    );
    const issued = await make({
      action: "movement",
      kind: "ISSUE",
      sourceId: target,
      itemId: raw,
      quantity: "1",
    });
    expect(await journalLines(issued.id)).toEqual([
      { accountId: adjustmentAccountId, debit: "11", credit: "0" },
      { accountId: inventoryAccountId, debit: "0", credit: "11" },
    ]);
    expect(
      (await readInventoryValuation(financeCtx, orgId, 1)).totalAmount,
    ).toBe("136");

    const partialItem = await make({
      action: "item",
      code: "PARTIAL",
      name: "부분 납품 검사품",
      unit: "EA",
    });
    const partialBom = await make({
      action: "bom",
      code: "PARTIAL",
      productId: partialItem.id,
      materials: [{ itemId: raw, quantity: "1" }],
    });
    await openLotTracking(
      makerCtx,
      payload({
        action: "open",
        itemId: partialItem.id,
        balances: [],
        reference: "부분납품 검사용 로트",
      }),
    );
    await make({
      action: "movement",
      kind: "RECEIPT",
      targetId: target,
      itemId: partialItem.id,
      quantity: "10",
      valuation: { unitCost: "20", reference: "부분납품 원가 근거" },
      lotAllocations: [
        {
          itemId: partialItem.id,
          warehouseId: target,
          direction: "IN",
          quantity: "10",
          newLot: { code: "PARTIAL", manufacturedOn: today },
        },
      ],
    });
    const partialLine = {
      itemId: partialItem.id,
      code: "PARTIAL",
      name: "부분 납품 검사품",
      unit: "EA",
      quantity: "10",
      unitPrice: "100",
    };
    const partialMeta = {
      ...meta,
      title: "부분납품 검사",
      total: "1000",
      lines: [partialLine],
    };
    const partialOrder = await order(partialMeta);
    const lotScope = {
      purpose: "sales",
      sourceId: partialOrder.id,
      warehouseId: target,
    } as const;
    const [lot] = (
      await readLotOptions(salesCtx, orgId, {
        ...lotScope,
        itemIds: [partialItem.id],
      })
    ).lots;
    expect(lot).toMatchObject({ code: "PARTIAL" });
    await expect(
      readLotOptions(salesCtx, otherOrg, lotScope),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      readLotOptions(salesCtx, orgId, { ...lotScope, itemIds: [gratis.id] }),
    ).rejects.toMatchObject({ status: 404 });
    const demand = {
      kind: "SALES",
      orderId: partialOrder.id,
      lines: [{ itemId: partialItem.id, bomId: partialBom.id }],
    };
    const plan = await executePlanning(
      makerCtx,
      payload({
        action: "create",
        code: "PARTIAL",
        sourceId: source,
        targetId: target,
        demand,
      }),
    );

    const partialDelivery = async (quantity: string) =>
      applySalesCommand(
        salesCtx,
        payload({
          action: "delivery",
          sourceId: partialOrder.id,
          warehouseId: target,
          lines: [{ itemId: partialItem.id, quantity }],
          lotAllocations: [
            {
              itemId: partialItem.id,
              warehouseId: target,
              direction: "OUT",
              quantity,
              lotId: lot.id,
            },
          ],
        }),
      );
    const firstPart = await partialDelivery("4");
    expect(
      (await readLotOptions(salesCtx, orgId, lotScope)).balances,
    ).toMatchObject([{ lotId: lot.id, quantity: "6.000000" }]);
    await expect(
      executePlanning(
        makerCtx,
        payload({ action: "convert", planId: plan.id, rowVersion: 1 }),
      ),
    ).rejects.toMatchObject({ status: 409 });
    await executePlanning(
      makerCtx,
      payload({ action: "refresh", planId: plan.id, rowVersion: 1 }),
    );
    expect(
      (await readPlanning(makerCtx, orgId)).plans.find(
        ({ id }) => id === plan.id,
      )?.calculation.products,
    ).toMatchObject([{ itemId: partialItem.id, demand: "6", onHand: "6" }]);
    await executePlanning(
      makerCtx,
      payload({ action: "cancel", planId: plan.id, rowVersion: 2 }),
    );
    expect(
      (await readPlanning(makerCtx, orgId)).salesOrders.find(
        ({ id }) => id === partialOrder.id,
      )?.lines,
    ).toEqual([{ itemId: partialItem.id, quantity: "6" }]);
    const secondPart = await partialDelivery("6");
    expect(
      (await readPlanning(makerCtx, orgId)).salesOrders.some(
        ({ id }) => id === partialOrder.id,
      ),
    ).toBe(false);
    expect((await readLotOptions(salesCtx, orgId, lotScope)).balances).toEqual(
      [],
    );
    for (const [part, amount] of [
      [firstPart, "80"],
      [secondPart, "120"],
    ] as const) {
      expect(await journalLines(await deliveryStock(part.id))).toEqual([
        { accountId: cogsAccountId, debit: amount, credit: "0" },
        { accountId: inventoryAccountId, debit: "0", credit: amount },
      ]);
    }
    const ar = await accountId("1100"),
      revenue = await accountId("4100");
    const valuationBeforeBilling = await readInventoryValuation(
      financeCtx,
      orgId,
      1,
    );
    for (const [part, quantity] of [
      [firstPart, "2"],
      [firstPart, "2"],
      [secondPart, "6"],
    ] as const) {
      const invoiceCommand = payload({
        action: "invoice",
        sourceId: part.id,
        lines: [{ itemId: partialItem.id, quantity }],
      });
      const billed = await applySalesCommand(salesCtx, invoiceCommand);
      invoiceIds.push(billed.id);
      expect(await applySalesCommand(salesCtx, invoiceCommand)).toEqual(billed);
      const amount = (BigInt(quantity) * 100n).toString();
      expect(await journalLines(billed.id)).toEqual([
        { accountId: ar, debit: amount, credit: "0" },
        { accountId: revenue, debit: "0", credit: amount },
      ]);
      const open = await db.query(
        "select amount::text,paid::text from finance_open_items where id=$1",
        [billed.id],
      );
      expect(open.rows).toEqual([{ amount, paid: "0" }]);
    }
    expect(await readInventoryValuation(financeCtx, orgId, 1)).toEqual(
      valuationBeforeBilling,
    );
    await make({
      action: "movement",
      kind: "RECEIPT",
      targetId: target,
      itemId: partialItem.id,
      quantity: "3",
      valuation: { unitCost: "33.333333", reference: "100원 원가" },
      lotAllocations: [
        {
          itemId: partialItem.id,
          warehouseId: target,
          direction: "IN",
          quantity: "3",
          newLot: { code: "ROUNDING", manufacturedOn: today },
        },
      ],
    });
    const roundMeta = {
      ...partialMeta,
      total: "300",
      lines: [{ ...partialLine, quantity: "3" }],
    };
    const roundOrder = await order(roundMeta);
    const roundLot = (
      await readLotOptions(makerCtx, orgId, { purpose: "manufacturing" })
    ).lots.find((row) => row.code === "ROUNDING")!;
    const roundDelivery = await applySalesCommand(
      salesCtx,
      payload({
        action: "delivery",
        sourceId: roundOrder.id,
        warehouseId: target,
        lotAllocations: [
          {
            itemId: partialItem.id,
            warehouseId: target,
            direction: "OUT",
            quantity: "3",
            lotId: roundLot.id,
          },
        ],
      }),
    );
    const roundInvoice = await applySalesCommand(
      salesCtx,
      payload({
        action: "invoice",
        sourceId: roundDelivery.id,
        lines: [{ itemId: partialItem.id, quantity: "1" }],
      }),
    );
    invoiceIds.push(roundInvoice.id);
    const reverseLot = {
      itemId: partialItem.id,
      warehouseId: target,
      direction: "IN",
      quantity: "1",
      lotId: roundLot.id,
    };
    const reverse = {
      action: "return",
      sourceId: roundDelivery.id,
      warehouseId: target,
      reason: "실물 회수",
      lines: [{ itemId: partialItem.id, invoiceId: null, quantity: "1" }],
      lotAllocations: [reverseLot],
    };
    await expect(
      applySalesCommand(
        salesCtx,
        payload({
          ...reverse,
          lotAllocations: [{ ...reverseLot, lotId: lot.id }],
        }),
      ),
    ).rejects.toMatchObject({ status: 409 });
    const firstReturnRequest = payload(reverse);
    const firstReturn = await applySalesCommand(salesCtx, firstReturnRequest);
    await expect(
      applySalesCommand(salesCtx, firstReturnRequest),
    ).resolves.toEqual(firstReturn);
    const afterUnbilled = (await salesWorkspace(salesCtx)).documents.find(
      (row) => row.id === roundDelivery.id,
    );
    expect(afterUnbilled?.remainingLines).toMatchObject([{ quantity: "1" }]);
    const secondReturn = await applySalesCommand(
      salesCtx,
      payload({
        ...reverse,
        lines: [
          { itemId: partialItem.id, invoiceId: roundInvoice.id, quantity: "1" },
        ],
      }),
    );
    expect(
      (await salesWorkspace(salesCtx)).documents.find(
        (row) => row.id === roundDelivery.id,
      )?.remainingLines,
    ).toMatchObject([{ quantity: "1" }]);

    const attempts = await Promise.allSettled([
      applySalesCommand(salesCtx, payload(reverse)),
      applySalesCommand(peer, payload(reverse)),
    ]);
    expect(attempts.filter((row) => row.status === "fulfilled")).toHaveLength(
      1,
    );
    expect(attempts.find((row) => row.status === "rejected")).toMatchObject({
      reason: { status: 409 },
    });
    const lastReturn = attempts.find(
      (row) => row.status === "fulfilled",
    )!.value;
    for (const [returnDoc, cost] of [
      [firstReturn, "33"],
      [secondReturn, "34"],
      [lastReturn, "33"],
    ] as const) {
      expect(await journalLines(await returnStock(returnDoc.id))).toEqual([
        { accountId: inventoryAccountId, debit: cost, credit: "0" },
        { accountId: cogsAccountId, debit: "0", credit: cost },
      ]);
    }
    const returnRegister = await readSalesReturnWorkspace(
      salesCtx,
      orgId,
      roundDelivery.id,
    );
    expect(returnRegister.lines[0]).toMatchObject({
      returnable: "0",
      unbilled: "0",
      lots: [],
    });
    expect(
      returnRegister.returns.find((row) => row.id === secondReturn.id)?.lines,
    ).toMatchObject([{ invoiceId: roundInvoice.id, quantity: "1" }]);
    expect(
      (await readPlanning(makerCtx, orgId)).salesOrders.some(
        (row) => row.id === roundOrder.id,
      ),
    ).toBe(false);
    const beforeClose = await readInventoryValuation(financeCtx, orgId, 1);
    expect(
      beforeClose.balances.find(
        (row) => row.itemId === partialItem.id && row.warehouseId === target,
      ),
    ).toMatchObject({ quantity: "3.000000", amount: "100" });
    const restoredLot = await readLotWorkspace(makerCtx, orgId, roundLot.id);
    expect(
      restoredLot.balances.find((row) => row.lotId === roundLot.id),
    ).toMatchObject({ warehouseId: target, quantity: "3.000000" });
    expect(
      restoredLot.trace?.movements.filter((row) => row.kind === "SALES_RETURN"),
    ).toHaveLength(3);
    const finishedBalance = beforeClose.balances.find(
      (row) => row.itemId === finished && row.warehouseId === target,
    );
    await openLotTracking(
      makerCtx,
      payload({
        action: "open",
        itemId: finished,
        reference: "기존 완제품 실사",
        balances: [
          {
            warehouseId: target,
            quantity: finishedBalance!.quantity,
            lot: { code: "OPEN-FG", manufacturedOn: today },
          },
        ],
      }),
    );
    await expect(
      applySalesCommand(
        salesCtx,
        payload({
          action: "return",
          sourceId: delivery.id,
          warehouseId: target,
          reason: "개시 전 출고",
          lines: [{ itemId: finished, invoiceId: invoice.id, quantity: "1" }],
        }),
      ),
    ).rejects.toThrow("원본 로트");

    await db.query(
      `insert into finance_periods(id,month,evidence,reviewed_by,closed_by,closed_at) values ($1,$2,$3,$4,$5,now())`,
      [
        periodId,
        today.slice(0, 7),
        {
          journalCount: 0,
          ledgerCount: 0,
          debit: "0",
          credit: "0",
          accounts: [],
        },
        finance,
        reviewer,
      ],
    );
    await expect(make({ ...transfer, quantity: "1" })).rejects.toMatchObject({
      status: 409,
    });
    const originalInvoice = (
      await readSalesReturnWorkspace(salesCtx, orgId, firstPart.id)
    ).lines[0].invoices[0].id;
    await expect(
      applySalesCommand(
        salesCtx,
        payload({
          ...reverse,
          sourceId: firstPart.id,
          lines: [
            {
              itemId: partialItem.id,
              invoiceId: originalInvoice,
              quantity: "1",
            },
          ],
          lotAllocations: [{ ...reverseLot, lotId: lot.id }],
        }),
      ),
    ).rejects.toMatchObject({ code: "PERIOD_CLOSED" });
    expect(
      (await readInventoryValuation(financeCtx, orgId, 1)).balances,
    ).toEqual(beforeClose.balances);
  } finally {
    await db.query(
      "delete from finance_periods where id=$1 and reviewed_by=$2 and closed_by=$3",
      [periodId, finance, reviewer],
    );
    const posted = await db.query(
      "select distinct journal_id as id from inventory_valuation_movements where org_id=$1 and journal_id is not null",
      [orgId],
    );
    invoiceIds.push(...posted.rows.map((r) => r.id));
    const lots = "select id from inventory_lots where org_id=$1";
    await db.query(
      `delete from inventory_lot_links where source_lot_id in (${lots})`,
      [orgId],
    );
    await db.query(
      `delete from inventory_lot_movements where lot_id in (${lots})`,
      [orgId],
    );
    await db.query(
      `delete from inventory_lot_openings where lot_id in (${lots})`,
      [orgId],
    );
    await db.query("delete from inventory_lots where org_id=$1", [orgId]);
    await db.query("delete from inventory_lot_tracking where org_id=$1", [
      orgId,
    ]);
    await db.query(
      "delete from subcontract_operations where order_id in(select id from subcontract_orders where org_id=$1)",
      [orgId],
    );
    await db.query("delete from subcontract_orders where org_id=$1", [orgId]);
    await clearValuation(orgId);
    // 수탁 창고가 공급사를 참조하므로 외주 이동 내역과 해당 창고를 먼저 정리한다.
    await db.query(
      "delete from stock_movements where warehouse_id in(select id from manufacturing_warehouses where org_id=$1 and custody_supplier_id=$2)",
      [orgId, flow.supplier],
    );
    await db.query(
      "delete from manufacturing_warehouses where org_id=$1 and custody_supplier_id=$2",
      [orgId, flow.supplier],
    );
    await db.query("delete from manufacturing_plans where org_id=$1", [orgId]);
    await flow.clear();
    await db.query("delete from manufacturing_orders where org_id=$1", [orgId]);
    await db.query("delete from manufacturing_boms where org_id=$1", [orgId]);
    await db.query("delete from manufacturing_items where org_id=$1", [orgId]);
    await db.query("delete from manufacturing_warehouses where org_id=$1", [
      orgId,
    ]);
    await db.query("delete from command_results where actor_id=any($1)", [
      actors.map((a) => a.id),
    ]);
    await db.query(
      "delete from organizations where id=$1 and code='APIIVOTHER'",
      [otherOrg],
    );
  }
}, 120_000);
