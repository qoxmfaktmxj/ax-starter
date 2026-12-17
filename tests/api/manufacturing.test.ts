import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { z } from "zod";
import { manufacturingCommand } from "../../packages/contracts/manufacturing";
import { api, db } from "./harness";
import { checkedApproval } from "./approval-fixtures";
import { timeRequest } from "./time-fixtures";
import { expectCommand, expectInvalid } from "./fixtures/finance";
import { saved } from "./fixtures/finance-flow";
import {
  Factory,
  executeManufacturing,
  manufacturingSnapshot,
  manufacturingPath,
  factoryClient,
  invalidManufacturing,
  manufacturedConflict,
  reusedManufacturing,
  orderedMaster,
  orderMovements,
  type FactoryUser,
  type MakeInput,
} from "./fixtures/manufacturing";

const f = new Factory("MFG82");
const org = f.org;
const master = orderedMaster(org);
let manager: FactoryUser,
  peer: FactoryUser,
  outsider: FactoryUser,
  approver: FactoryUser;
beforeAll(async () => {
  manager = await f.setup();
  peer = await f.login("peer", "PRODUCTION_MANAGER");
  outsider = await f.login("unauthorized", "PURCHASE_REQUESTER");
  approver = await f.login("approve", "PLATFORM_ADMIN", f.reviewer);
});
afterAll(async () => {
  await f.clear();
  await api.cleanup();
});
const envelope = (input: MakeInput) => ({
  ...input,
  orgId: org,
  requestId: randomUUID(),
});
const submit = (input: MakeInput) =>
  executeManufacturing(manager.client, envelope(input));

async function verify(
  user: FactoryUser,
  body: unknown,
  result: { id: string },
  changed: object,
) {
  const parsed = manufacturingCommand.parse(body);
  expect(
    await executeManufacturing(user.client, { ...parsed, ignored: true }),
  ).toEqual(result);
  await expect(
    executeManufacturing(user.client, { ...parsed, ...changed }),
  ).rejects.toMatchObject(reusedManufacturing);
  await expectCommand(
    user.actorId,
    "manufacturing." + parsed.action,
    parsed,
    result,
    [parsed.action],
    parsed.action === "jobCard" && parsed.transition === "COMPLETE" ? 2 : 1,
  );
}

async function once(input: MakeInput, changed: object) {
  const body = envelope(input);
  const result = await executeManufacturing(manager.client, body);
  await verify(manager, body, result, changed);
  if (input.action === "item" || input.action === "warehouse")
    return master(input.action, result.id, input.code.trim());
  return result;
}

it("제조 경로의 인증, 조직 범위, 쿼리와 중첩 입력 오류를 검증한다", async () => {
  const c = factoryClient(api.anonymous());
  await expect(
    timeRequest(
      c,
      manufacturingPath,
      {},
      { origin: "https://other.example.invalid", "content-type": "text/plain" },
    ),
  ).rejects.toMatchObject({
    status: 403,
    code: "FORBIDDEN",
    message: "허용되지 않은 요청 출처입니다",
  });
  await expect(
    timeRequest(c, manufacturingPath, {}, { "content-type": "text/plain" }),
  ).rejects.toMatchObject({
    status: 422,
    code: "VALIDATION",
    message: "JSON 요청이 필요합니다",
  });
  for (const body of [undefined, {}])
    await expect(timeRequest(c, manufacturingPath, body)).rejects.toMatchObject(
      { status: 401, code: "UNAUTHENTICATED" },
    );
  const query = z.object({
    orgId: z.uuid().nullable(),
    page: z.coerce.number().int().min(1).max(100000).default(1),
  });
  await expectInvalid(
    manufacturingSnapshot(manager.client, "bad", 100001),
    query,
    { orgId: "bad", page: "100001" },
  );
  const body = envelope({
    action: "item",
    code: "TEST",
    name: "품목",
    unit: "EA",
  });
  for (const bad of [
    { ...body, action: "unknown" },
    { ...body, action: "warehouse", quarantine: null },
    {
      ...body,
      action: "movement",
      kind: "RECEIPT",
      quantity: "0",
      itemId: "bad",
      sourceId: null,
      targetId: null,
      valuation: null,
      lotAllocations: null,
    },
    {
      ...body,
      action: "purchaseReceipt",
      receiptId: randomUUID(),
      targetId: randomUUID(),
      valuation: null,
      lotAllocations: null,
    },
    {
      ...body,
      action: "workOrder",
      routingId: null,
      bomId: "bad",
      quantity: "1.0000001",
    },
    {
      ...body,
      action: "production",
      orderId: randomUUID(),
      rowVersion: 1,
      quantity: "1",
      lotAllocations: null,
    },
    {
      ...body,
      action: "qualityStandard",
      itemId: randomUUID(),
      checks: [
        { kind: "VISUAL", name: " ", code: "" },
        {
          kind: "MEASURED",
          code: "1",
          name: "치수",
          min: "1.0000001",
          max: "bad",
        },
      ],
    },
    {
      ...body,
      action: "movement",
      kind: "RECEIPT",
      itemId: randomUUID(),
      quantity: "1",
      valuation: { unitCost: "0", reference: "시험" },
      lotAllocations: [
        {
          itemId: randomUUID(),
          warehouseId: randomUUID(),
          quantity: "1",
          direction: "IN",
          newLot: {
            code: "L",
            manufacturedOn: "2025-05-04",
            expiresOn: "2025-05-03",
          },
        },
      ],
    },
  ])
    await expectInvalid(
      executeManufacturing(manager.client, bad),
      manufacturingCommand,
      bad,
    );
  await expect(
    executeManufacturing(outsider.client, body),
  ).rejects.toMatchObject({ status: 403, code: "FORBIDDEN" });
  await expect(
    executeManufacturing(manager.client, { ...body, orgId: f.other }),
  ).rejects.toMatchObject({ status: 403, code: "FORBIDDEN" });
  await expect(
    manufacturingSnapshot(manager.client, org.toUpperCase()),
  ).rejects.toMatchObject({ status: 403, code: "FORBIDDEN" });
  expect(await manufacturingSnapshot(manager.client)).toMatchObject({
    orgId: org,
    items: [],
    movements: [],
    hasNext: false,
  });
  for (const suffix of ["plans", "lots", "nonconformances"]) {
    const view = await timeRequest(
      manager.client,
      manufacturingPath + "/" + suffix + "?orgId=" + org,
    );
    expect(view).toBeTruthy();
  }
});

// 이 시험 조직의 잠금과 같은 키에서 모든 요청이 대기한 뒤 해제한다.
async function inventoryRace(send: Array<() => Promise<{ id: string }>>) {
  const blocker = await db.connect();
  let pending: Promise<PromiseSettledResult<{ id: string }>[]> | undefined;
  try {
    await blocker.query("begin");
    const {
      rows: [{ pid }],
    } = await blocker.query(
      "select pg_backend_pid() as pid,pg_advisory_xact_lock(hashtextextended($1,0))",
      ["inventory:" + org],
    );
    pending = Promise.allSettled(
      send.map((start) => Promise.resolve().then(start)),
    );
    await expect
      .poll(
        async () =>
          (
            await db.query(
              `select count(distinct waiting.pid)::int as count
         from pg_locks held join pg_locks waiting using(locktype,database,classid,objid,objsubid)
         where held.pid=$1 and held.locktype='advisory' and held.granted and not waiting.granted`,
              [pid],
            )
          ).rows[0].count,
        { timeout: 3000 },
      )
      .toBe(send.length);
  } finally {
    try {
      await blocker.query("rollback");
    } finally {
      blocker.release();
      // 대기 확인에 실패해도 전송한 요청이 종료되기 전에 다음 시험이나 fixture 정리를 시작하지 않는다.
      await pending;
    }
  }
  return pending;
}

it("전사 계정의 대문자 조직 ID도 같은 재고 잠금을 기다린다", async () => {
  const body = {
    ...envelope({
      action: "item",
      code: "LOCK",
      name: "잠금 검증",
      unit: "개",
    }),
    orgId: org.toUpperCase(),
  };
  expect(body.orgId).not.toBe(org);
  const [request] = await inventoryRace([
    () => executeManufacturing(approver.client, body),
  ]);
  if (request.status === "rejected") throw request.reason;
  const result = request.value;
  await verify(approver, body, result, { orgId: org });
  expect(
    (
      await db.query(
        "select id from manufacturing_items where org_id=$1 and code='LOCK'",
        [org],
      )
    ).rows,
  ).toEqual([result]);
});

it("구매 승인 및 발주 확정 뒤 입고 원본 수량을 재고에 한 번만 반영한다", async () => {
  const flow = f.flow,
    c = manager.client;
  await db.query(
    "update approval_requests set status='PENDING' where id=$1 and org_id=$2",
    [flow.approval, org],
  );
  await db.query(
    `insert into approval_steps(request_id,ordinal,label,account_id,employee_id,required_org_id,name,status)
   values ($1,1,'입고 검토',$2,$3,$4,'구매 결재자','PENDING')`,
    [flow.approval, approver.actorId, f.reviewer, org],
  );
  const fulfillment =
    "/api/purchase-requests/" + flow.approval + "/fulfillment";
  const confirm = {
    action: "confirm",
    orderId: flow.order,
    requestId: randomUUID(),
  };
  await expect(
    timeRequest(approver.client, fulfillment, confirm),
  ).rejects.toMatchObject({ status: 404, code: "NOT_FOUND" });
  const decided = await checkedApproval(
    await timeRequest(
      approver.client,
      "/api/approvals/" + flow.approval + "/decision",
      { requestId: randomUUID(), decision: "APPROVED", rowVersion: 1 },
    ),
  );
  expect(decided).toMatchObject({
    id: flow.approval,
    status: "APPROVED",
    rowVersion: 2,
  });
  const receive = {
    action: "receive",
    requestId: randomUUID(),
    sourceLineId: flow.line,
    orderId: flow.order,
    location: "현장 임시 위치",
    quantity: 3,
  };
  await expect(
    timeRequest(approver.client, fulfillment, receive),
  ).rejects.toMatchObject({ status: 422, code: "VALIDATION" });
  expect(await timeRequest(approver.client, fulfillment, confirm)).toEqual({
    id: flow.order,
  });
  const { id: purchaseReceipt } = saved.parse(
    await timeRequest(approver.client, fulfillment, receive),
  );
  expect(await timeRequest(approver.client, fulfillment, receive)).toEqual({
    id: purchaseReceipt,
  });
  const { id: warehouse } = await once(
    { action: "warehouse", code: " PUR ", name: " 구매 입고 창고 " },
    { quarantine: false },
  );
  const initial = await manufacturingSnapshot(c, org);
  expect(initial.purchaseReceipts).toEqual([
    {
      id: purchaseReceipt,
      itemId: null,
      code: "API-RET",
      name: "검사 소재",
      unit: "개",
      quantity: 3,
      location: "현장 임시 위치",
    },
  ]);
  const post = {
    action: "purchaseReceipt",
    receiptId: purchaseReceipt,
    targetId: warehouse,
  } as const;
  await expect(submit(post)).rejects.toMatchObject(invalidManufacturing);
  const { id: item } = await once(
    { action: "item", code: "API-RET", name: " 검사 소재 ", unit: " 개 " },
    { unit: "EA" },
  );
  const pair = [manager, peer].map((user) => ({ user, body: envelope(post) }));
  const results = await inventoryRace(
    pair.map(
      ({ user, body }) =>
        () =>
          executeManufacturing(user.client, body, "receipt"),
    ),
  );
  expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  expect(results.find((r) => r.status === "rejected")).toMatchObject({
    reason: manufacturedConflict,
  });
  const winner = results.find((r) => r.status === "fulfilled")!;
  const captured = pair[results.indexOf(winner)];
  await verify(captured.user, captured.body, winner.value, {
    lotAllocations: [],
  });
  const posted = await manufacturingSnapshot(c, org);
  expect(posted.purchaseReceipts).toEqual([]);
  expect(
    posted.movements.filter((r) => r.purchaseReceiptId === purchaseReceipt),
  ).toMatchObject([
    {
      entryId: winner.value.id,
      itemId: item,
      warehouseId: warehouse,
      kind: "PURCHASE_RECEIPT",
      quantity: "3.000000",
    },
  ]);
  expect(
    (
      await db.query(
        "select id from stock_entries where org_id=$1 and purchase_receipt_id=$2",
        [org, purchaseReceipt],
      )
    ).rows,
  ).toEqual([winner.value]);
});

// 쓰기 명령에는 default가 없다. 선택 필드는 생략과 null, 배열은 순서, 문자열은 trim 후 해시를 대조한다.
it("생산 실적, 선행 카드, 품질 판정과 재고 수량의 원자성을 검사한다", async () => {
  const c = manager.client;
  await expect(
    manufacturingSnapshot(outsider.client, org),
  ).rejects.toMatchObject({ status: 403 });
  await expect(manufacturingSnapshot(c, f.other)).rejects.toMatchObject({
    status: 403,
  });
  const { id: material } = await once(
    { action: "item", code: "RAW", name: "자재", unit: "kg" },
    { code: "RAW-X" },
  );
  const { id: finished } = await once(
    { action: "item", code: "FG", name: "완제품", unit: "kg" },
    { name: "변경" },
  );
  const { id: source } = await once(
    { action: "warehouse", code: "IN", name: "자재 창고" },
    { quarantine: true },
  );
  const { id: target } = await once(
    { action: "warehouse", code: "OUT", name: "완제품 창고" },
    { name: "변경" },
  );
  await once(
    {
      action: "movement",
      kind: "RECEIPT",
      itemId: material,
      targetId: source,
      quantity: " 5.5 ",
    },
    { quantity: "5.50" },
  );
  await submit({
    action: "movement",
    kind: "TRANSFER",
    itemId: material,
    sourceId: source,
    targetId: target,
    quantity: "0.5",
  });
  await orderMovements(org);
  const materials = [{ itemId: material, quantity: " 1.25 " }];
  const { id: bom } = await once(
    { action: "bom", code: " BOM ", productId: finished, materials },
    { materials: [{ itemId: material, quantity: "1.250" }] },
  );
  await expect(
    submit({
      action: "bom",
      code: "BAD",
      productId: finished,
      materials: [...materials, ...materials],
    }),
  ).rejects.toMatchObject(invalidManufacturing);
  const { id: center } = await once(
    { action: "workCenter", code: "C01", name: " 조립 작업장 " },
    { code: "C02" },
  );
  const operations = [
    { workCenterId: center, name: " 조립 " },
    { workCenterId: center, name: "포장" },
  ];
  const { id: routing } = await once(
    { action: "routing", code: " RT ", bomId: bom, operations },
    { operations: [...operations].reverse() },
  );
  const { id: order } = await once(
    {
      action: "workOrder",
      code: "WO",
      bomId: bom,
      routingId: routing,
      sourceId: source,
      targetId: target,
      quantity: " 5 ",
    },
    { routingId: undefined },
  );
  const cards = (await manufacturingSnapshot(c, org)).jobCards;
  expect(cards.map((card) => card.name)).toEqual(["조립", "포장"]);
  await expect(
    submit({ action: "jobCard", cardId: cards[1].id, transition: "START" }),
  ).rejects.toMatchObject({
    ...manufacturedConflict,
    message: "선행 작업카드를 먼저 완료하세요.",
  });
  const production = {
    action: "production",
    orderId: order,
    quantity: "2",
    rowVersion: 1,
  } as const;
  await expect(submit(production)).rejects.toMatchObject({
    ...manufacturedConflict,
    message: "모든 작업카드를 완료한 뒤 생산 실적을 등록하세요.",
  });
  for (const { id: cardId } of cards) {
    await once(
      { action: "jobCard", cardId, transition: "START" },
      { transition: "COMPLETE" },
    );
    await once(
      { action: "jobCard", cardId, transition: "COMPLETE" },
      { transition: "START" },
    );
  }
  await expect(submit({ ...production, quantity: "5" })).rejects.toMatchObject({
    ...manufacturedConflict,
    message: "창고의 재고 수량이 부족합니다.",
  });
  let snapshot = await manufacturingSnapshot(c, org);
  expect(snapshot.orders[0]).toMatchObject({
    rowVersion: 1,
    completed: "0.000000",
  });
  expect(
    snapshot.movements.filter((row) => row.itemId === material),
  ).toHaveLength(3);
  const body = envelope(production);
  const [first, retry] = await Promise.all([
    executeManufacturing(c, body),
    executeManufacturing(c, body),
  ]);
  expect(retry).toEqual(first);
  await verify(manager, body, first, { quantity: "1" });
  await orderMovements(org);
  const races = await inventoryRace(
    [manager, peer].map(
      (user) => () =>
        executeManufacturing(
          user.client,
          envelope({
            action: "movement",
            kind: "ISSUE",
            itemId: material,
            sourceId: source,
            quantity: "2",
          }),
          "issue",
        ),
    ),
  );
  expect(races.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  expect(races.find((r) => r.status === "rejected")).toMatchObject({
    reason: manufacturedConflict,
  });
  await expect(submit({ ...production, quantity: "1" })).rejects.toMatchObject({
    ...manufacturedConflict,
    message: "작업지시가 갱신되었습니다. 다시 조회하세요.",
  });
  const checks = [
    {
      code: "M",
      name: " 두께 ",
      kind: "MEASURED" as const,
      min: "1",
      max: "2",
    },
    { code: "V", name: "외관", kind: "VISUAL" as const },
  ];
  const { id: standard } = await once(
    { action: "qualityStandard", code: "QC", itemId: finished, checks },
    { checks: [...checks].reverse() },
  );
  const inspection = {
    action: "inspection" as const,
    entryId: first.id,
    standardId: standard,
    readings: [
      { code: "M", value: "2.1", note: "" },
      { code: "V", value: "PASS", note: "" },
    ],
  };
  await expect(submit(inspection)).rejects.toMatchObject({
    ...invalidManufacturing,
    message: "부적합 항목의 내용을 입력하세요.",
  });
  inspection.readings[0].note = " 허용 두께 초과 ";
  await once(inspection, { readings: [...inspection.readings].reverse() });
  await expect(submit(inspection)).rejects.toMatchObject(manufacturedConflict);
  snapshot = await manufacturingSnapshot(c, org);
  expect(snapshot.productionRecords).toMatchObject([
    { id: first.id, itemId: finished, quantity: "2.000000" },
  ]);
  expect(snapshot.inspections).toMatchObject([
    {
      entryId: first.id,
      passed: false,
      findings: [{ passed: false, note: "허용 두께 초과" }, { passed: true }],
    },
  ]);
  expect(snapshot.balances).toEqual(
    expect.arrayContaining([
      { itemId: material, warehouseId: source, quantity: "0.500000" },
      { itemId: material, warehouseId: target, quantity: "0.500000" },
      { itemId: finished, warehouseId: target, quantity: "2.000000" },
    ]),
  );
  expect(
    (
      await db.query(
        "select subject_ids from audit_events where actor_id=$1 and action='manufacturing.production' and outcome='SUCCESS'",
        [manager.actorId],
      )
    ).rows,
  ).toEqual([{ subject_ids: [first.id] }]);

  // TS는 원문 문자열을 Set으로 중복 제거한 뒤 조회된 창고 수와 비교한다.
  const commonWarehouse = "a" + randomUUID().slice(1);
  await db.query(
    "insert into manufacturing_warehouses(id,org_id,code,name) values($1,$2,'SAME','공통 창고')",
    [commonWarehouse, org],
  );
  const same = {
    action: "workOrder" as const,
    code: "WO-SAME",
    sourceId: commonWarehouse,
    targetId: commonWarehouse,
    bomId: bom,
    quantity: "1",
  };
  const mixed = { targetId: commonWarehouse.toUpperCase() };
  await expect(submit({ ...same, ...mixed })).rejects.toMatchObject({
    ...invalidManufacturing,
    message: "이 조직에 등록된 창고를 선택하세요.",
  });
  const accepted = await once(same, mixed);
  expect(
    (await manufacturingSnapshot(c, org)).orders.find(
      (o) => o.id === accepted.id,
    ),
  ).toMatchObject({ sourceId: commonWarehouse, targetId: commonWarehouse });
});
it("로트 수량과 계보를 보존하고 부적합한 이동이나 실적은 함께 롤백한다", async () => {
  const { id: raw } = await once(
    { action: "item", code: "LOT-R", name: "로트 원료", unit: "kg" },
    { code: "LOT-X" },
  );
  const { id: fg } = await once(
    { action: "item", code: "LOT-F", name: "로트 완제품", unit: "EA" },
    { name: "변경" },
  );
  const { id: src } = await once(
    { action: "warehouse", code: "LOT-S", name: "시작 창고" },
    { name: "변경" },
  );
  const { id: dst } = await once(
    { action: "warehouse", code: "LOT-T", name: "도착 창고" },
    { name: "변경" },
  );
  for (const itemId of [raw, fg]) {
    expect(
      await timeRequest(manager.client, manufacturingPath + "/lots", {
        action: "open",
        orgId: org,
        itemId,
        requestId: randomUUID(),
        reference: "추적 시작",
        balances: [],
      }),
    ).toEqual({ id: itemId });
  }
  const incoming = (code: string, quantity: string) => ({
    itemId: raw,
    warehouseId: src,
    direction: "IN" as const,
    quantity,
    newLot: { code, manufacturedOn: "2025-01-01" },
  });
  const receipt = {
    action: "movement" as const,
    kind: "RECEIPT" as const,
    itemId: raw,
    targetId: src,
    quantity: "2.000001",
  };
  const lotInvalid = { status: 400, code: "INVALID_LOT_ALLOCATION" };
  const lotConflict = { status: 409, code: "LOT_ALLOCATION_CONFLICT" };
  await expect(submit(receipt)).rejects.toMatchObject(lotInvalid);
  await expect(
    submit({ ...receipt, lotAllocations: [incoming("BAD", "2")] }),
  ).rejects.toMatchObject(lotInvalid);
  const allocations = [incoming("A", "1.000001"), incoming("B", "1")];
  await once(
    { ...receipt, lotAllocations: allocations },
    { lotAllocations: [...allocations].reverse() },
  );
  await expect(
    submit({ ...receipt, lotAllocations: allocations }),
  ).rejects.toMatchObject(lotConflict);
  const { rows: lots } = await db.query<{ id: string; code: string }>(
    "select id,code from inventory_lots where item_id=$1 and org_id=$2 order by code",
    [raw, org],
  );
  expect(lots.map((l) => l.code)).toEqual(["A", "B"]);
  const out = (lotId: string, quantity: string) => ({
    itemId: raw,
    warehouseId: src,
    direction: "OUT" as const,
    quantity,
    lotId,
  });
  const { id: transfer } = await submit({
    action: "movement",
    kind: "TRANSFER",
    sourceId: src,
    targetId: dst,
    itemId: raw,
    quantity: "0.500001",
    lotAllocations: [out(lots[0].id, "0.500001")],
  });
  await expect(
    submit({
      action: "movement",
      kind: "ISSUE",
      sourceId: src,
      itemId: raw,
      quantity: "0.500001",
      lotAllocations: [out(lots[0].id, "0.500001")],
    }),
  ).rejects.toMatchObject(lotConflict);
  expect(
    (
      await db.query(
        `select l.lot_id,l.quantity::text,m.warehouse_id from inventory_lot_movements l
   join stock_movements m on m.id=l.movement_id where m.entry_id=$1 order by l.quantity`,
        [transfer],
      )
    ).rows,
  ).toEqual([
    { lot_id: lots[0].id, quantity: "-0.500001", warehouse_id: src },
    { lot_id: lots[0].id, quantity: "0.500001", warehouse_id: dst },
  ]);
  const { id: bomId } = await submit({
    action: "bom",
    code: "LOT-B",
    productId: fg,
    materials: [{ itemId: raw, quantity: "0.5" }],
  });
  const { id: orderId } = await submit({
    action: "workOrder",
    code: "LOT-W",
    sourceId: src,
    targetId: dst,
    bomId,
    quantity: "3",
  });
  const next = {
    itemId: fg,
    warehouseId: dst,
    direction: "IN" as const,
    quantity: "1",
  };
  const legs = [
    out(lots[1].id, "0.5"),
    { ...next, newLot: { code: "FG", manufacturedOn: "2025-01-01" } },
  ];
  const production = {
    action: "production" as const,
    orderId,
    rowVersion: 1,
    quantity: "1",
  };
  const produced = await once(
    { ...production, lotAllocations: legs },
    { lotAllocations: [...legs].reverse() },
  );
  const { rows: links } = await db.query(
    "select source_lot_id,target_lot_id from inventory_lot_links where entry_id=$1",
    [produced.id],
  );
  expect(links).toEqual([
    { source_lot_id: lots[1].id, target_lot_id: expect.any(String) },
  ]);
  const lotId = links[0].target_lot_id;
  await submit({
    action: "movement",
    kind: "ISSUE",
    sourceId: dst,
    itemId: fg,
    quantity: "0.25",
    lotAllocations: [{ ...next, direction: "OUT", quantity: "0.25", lotId }],
  });
  await expect(
    submit({
      ...production,
      rowVersion: 2,
      lotAllocations: [out(lots[1].id, "0.5"), { ...next, lotId }],
    }),
  ).rejects.toMatchObject(lotConflict);
  await orderMovements(org);
  const result = await manufacturingSnapshot(manager.client, org);
  expect(result.orders.find((r) => r.id === orderId)).toMatchObject({
    completed: "1.000000",
    rowVersion: 2,
  });
  expect(result.balances.filter((r) => r.itemId === fg)).toEqual([
    { itemId: fg, warehouseId: dst, quantity: "0.750000" },
  ]);
  expect(
    result.balances.find((r) => r.itemId === raw && r.warehouseId === src)
      ?.quantity,
  ).toBe("1.000000");
  expect(
    result.productionRecords.filter((r) => r.orderId === orderId),
  ).toHaveLength(1);
});

it("수불 조회는 50행 경계를 지키고 합계에는 전체 수량을 포함한다", async () => {
  const { id: item } = await once(
    { action: "item", code: "PAGE", name: "수량 경계", unit: "EA" },
    { unit: "개" },
  );
  const { id: warehouse } = await once(
    { action: "warehouse", code: "PAGE", name: "경계 창고" },
    { quarantine: true },
  );
  await db.query(
    `with entries as (
     insert into stock_entries(org_id,kind,created_at)
     select $1,'RECEIPT','2099-01-01'::timestamptz+i*interval '1 second' from generate_series(1,51) as i returning id)
   insert into stock_movements(entry_id,item_id,warehouse_id,quantity) select id,$2,$3,0.000001 from entries`,
    [org, item, warehouse],
  );
  const first = await manufacturingSnapshot(manager.client, org, 1);
  const second = await manufacturingSnapshot(manager.client, org, 2);
  expect(first.hasNext).toBe(true);
  expect(first.movements).toHaveLength(50);
  expect(second.hasNext).toBe(false);
  expect(second.movements[0].itemId).toBe(item);
  expect(second.balances).toEqual(first.balances);
  expect(first.balances.find((b) => b.itemId === item)?.quantity).toBe(
    "0.000051",
  );
  const all = first.movements.concat(second.movements);
  expect(new Set(all.map((m) => m.id)).size).toBe(all.length);
  expect(
    (await manufacturingSnapshot(manager.client, org, 100000)).movements,
  ).toEqual([]);
});
