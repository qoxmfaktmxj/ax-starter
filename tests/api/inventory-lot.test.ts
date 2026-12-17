import { createHash, randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { z } from "zod";
import { inventoryLotCommand } from "../../packages/contracts/inventory-lot";
import { api, db } from "./harness";
import { timeRequest } from "./time-fixtures";
import { executeManufacturing } from "./fixtures/manufacturing";
import { payrollUser } from "./fixtures/payroll";
import type { FactoryUser } from "./fixtures/manufacturing";

// 재고 로트 API(GET/POST /api/manufacturing/lots, GET /api/manufacturing/lots/options) 검증.
// 고유 UUID 조직으로 병렬 실행 충돌을 피한다.

const LOTS = "/api/manufacturing/lots";
const OPTIONS = "/api/manufacturing/lots/options";

const org = randomUUID();
const other = randomUUID();
const employee = randomUUID();
const suffix = org.slice(0, 6).toUpperCase();
let manager: FactoryUser;
let outsider: FactoryUser;

async function mfgCmd(body: object) {
  return executeManufacturing(manager.client, {
    ...body,
    orgId: org,
    requestId: randomUUID(),
  });
}

async function openLot(body: object): Promise<{ id: string }> {
  return z.object({ id: z.uuid() }).parse(
    await timeRequest(manager.client, LOTS, {
      ...body,
      orgId: org,
      requestId: randomUUID(),
    }),
  );
}

beforeAll(async () => {
  const occupied = await db.query(
    `select 'org' from organizations where id=$1
     union all select 'emp' from employees where id=$2`,
    [org, employee],
  );
  expect(occupied.rows, "로트 시험 키 충돌").toEqual([]);
  await db.query(
    "insert into organizations(id,code,name) values($1,$3,'로트 검사 조직'),($2,$4,'다른 로트 조직')",
    [org, other, "LOTA" + suffix, "LOTB" + suffix],
  );
  await db.query(
    "insert into employees(id,org_id,employee_no,name,hire_date) values($1,$2,$3,'로트 담당자','2025-01-01')",
    [employee, org, "LOTA" + suffix],
  );
  manager = await payrollUser(
    "api-lot82-manager",
    "PRODUCTION_MANAGER",
    "ORG",
    org,
    employee,
  );
  outsider = await payrollUser(
    "api-lot82-outsider",
    "PURCHASE_REQUESTER",
    "ORG",
    org,
  );
});

afterAll(async () => {
  const lots = "select id from inventory_lots where org_id=$1";
  await db.query(
    `delete from inventory_lot_links where source_lot_id in (${lots})`,
    [org],
  );
  await db.query(
    `delete from inventory_lot_movements where lot_id in (${lots})`,
    [org],
  );
  await db.query(
    `delete from inventory_lot_openings where lot_id in (${lots})`,
    [org],
  );
  await db.query("delete from inventory_lots where org_id=$1", [org]);
  await db.query("delete from inventory_lot_tracking where org_id=$1", [org]);
  await db.query(
    "delete from stock_movements where entry_id in (select id from stock_entries where org_id=$1)",
    [org],
  );
  await db.query("delete from stock_entries where org_id=$1", [org]);
  await db.query("delete from manufacturing_boms where org_id=$1", [org]);
  await db.query("delete from manufacturing_items where org_id=$1", [org]);
  await db.query("delete from manufacturing_warehouses where org_id=$1", [org]);
  await db.query("delete from command_results where actor_id=any($1)", [
    [manager.actorId, outsider.actorId],
  ]);
  await db.query("delete from app_users where id=any($1)", [
    [manager.actorId, outsider.actorId],
  ]);
  await db.query("delete from employees where id=$1", [employee]);
  await db.query("delete from organizations where id=any($1)", [[org, other]]);
  await api.cleanup();
});

// lots GET.
it("lots GET: orgId가 없으면 담당 조직을 고르고 UUID 형식 오류는 422 반환", async () => {
  await expect(timeRequest(manager.client, LOTS)).resolves.toMatchObject({
    orgId: org,
    trace: null,
  });
  await expect(
    timeRequest(manager.client, LOTS + "?orgId=bad"),
  ).rejects.toMatchObject({ status: 422, code: "VALIDATION" });
});

it("lots GET: 다른 조직이나 권한 없는 계정은 403 반환", async () => {
  await expect(
    timeRequest(manager.client, LOTS + "?orgId=" + other),
  ).rejects.toMatchObject({ status: 403, code: "FORBIDDEN" });
  await expect(
    timeRequest(outsider.client, LOTS + "?orgId=" + org),
  ).rejects.toMatchObject({ status: 403, code: "FORBIDDEN" });
});

it("lots GET: 빈 조직은 빈 목록 반환", async () => {
  const result = (await timeRequest(
    manager.client,
    LOTS + "?orgId=" + org,
  )) as {
    lots: unknown[];
    balances: unknown[];
    items: unknown[];
    warehouses: unknown[];
  };
  expect(result).toMatchObject({
    lots: [],
    balances: [],
    items: [],
    warehouses: [],
  });
});

// lots/options GET.
it("lots/options GET: purpose 없으면 manufacturing 기본값으로 처리", async () => {
  const { id: itemId } = await mfgCmd({
    action: "item",
    code: "LOT-I1",
    name: "로트품목",
    unit: "EA",
  });
  const result = (await timeRequest(
    manager.client,
    OPTIONS + "?orgId=" + org + "&itemIds=" + itemId,
  )) as { lots: unknown[]; balances: unknown[] };
  expect(result).toMatchObject({
    lots: expect.any(Array),
    balances: expect.any(Array),
  });
});

it("lots/options GET: 유효하지 않은 itemIds는 422 반환", async () => {
  await expect(
    timeRequest(
      manager.client,
      OPTIONS +
        "?orgId=" +
        org +
        "&purpose=sales&sourceId=" +
        org +
        "&warehouseId=" +
        org +
        "&itemIds=not-uuid",
    ),
  ).rejects.toMatchObject({ status: 422, code: "VALIDATION" });
});

it("lots/options GET: 다른 조직이나 권한 없는 계정은 403 반환", async () => {
  await expect(
    timeRequest(
      manager.client,
      OPTIONS + "?orgId=" + other + "&purpose=manufacturing",
    ),
  ).rejects.toMatchObject({ status: 403, code: "FORBIDDEN" });
  await expect(
    timeRequest(
      outsider.client,
      OPTIONS + "?orgId=" + org + "&purpose=manufacturing",
    ),
  ).rejects.toMatchObject({ status: 403, code: "FORBIDDEN" });
});

// lots POST - 입력 검증.
it("lots POST: 계약 위반 본문은 422 반환", async () => {
  const base = { action: "open", orgId: org, requestId: randomUUID() };
  for (const bad of [
    // itemId 없음
    { ...base, reference: "REF", balances: [] },
    // reference 없음
    { ...base, itemId: randomUUID(), balances: [] },
    // balances 항목에 lot 없음
    {
      ...base,
      itemId: randomUUID(),
      reference: "REF",
      balances: [{ warehouseId: randomUUID(), quantity: "1" }],
    },
    // quantity가 0
    {
      ...base,
      itemId: randomUUID(),
      reference: "REF",
      balances: [
        {
          warehouseId: randomUUID(),
          quantity: "0",
          lot: { code: "L1", manufacturedOn: "2026-01-01" },
        },
      ],
    },
    // action이 아닌 값
    {
      ...base,
      action: "close",
      itemId: randomUUID(),
      reference: "REF",
      balances: [],
    },
  ]) {
    const result = inventoryLotCommand.safeParse(bad);
    expect(result.success).toBe(false);
    await expect(timeRequest(manager.client, LOTS, bad)).rejects.toMatchObject({
      status: 422,
      code: "VALIDATION",
    });
  }
});

it("lots POST: 다른 조직이나 권한 없는 계정은 403 반환", async () => {
  const body = {
    action: "open",
    orgId: org,
    requestId: randomUUID(),
    itemId: randomUUID(),
    reference: "DENY",
    balances: [],
  };
  await expect(timeRequest(outsider.client, LOTS, body)).rejects.toMatchObject({
    status: 403,
    code: "FORBIDDEN",
  });
  await expect(
    timeRequest(manager.client, LOTS, { ...body, orgId: other }),
  ).rejects.toMatchObject({ status: 403, code: "FORBIDDEN" });
});

// lots POST - 핵심 흐름.
it("lots POST: open 단일 업무 효과와 audit 기록 검증", async () => {
  const { id: itemId } = await mfgCmd({
    action: "item",
    code: "LOT-OPEN-I",
    name: "로트 개통 품목",
    unit: "EA",
  });
  const { id: warehouseId } = await mfgCmd({
    action: "warehouse",
    code: "LOT-OPEN-W",
    name: "로트 창고",
  });
  await mfgCmd({
    action: "movement",
    kind: "RECEIPT",
    itemId,
    targetId: warehouseId,
    quantity: "5",
  });

  const reqId = randomUUID();
  const bodyRaw = {
    action: "open" as const,
    orgId: org,
    requestId: reqId,
    itemId,
    reference: "LOT-OPEN-REF-001",
    balances: [
      {
        warehouseId,
        quantity: "5",
        lot: { code: "LOT-2026-001", manufacturedOn: "2026-01-15" },
      },
    ],
  };
  const result = z
    .object({ id: z.uuid() })
    .parse(await timeRequest(manager.client, LOTS, bodyRaw));
  expect(result.id).toBe(itemId);

  const parsed = inventoryLotCommand.parse(bodyRaw);
  const { rows: cr } = await db.query(
    "select payload_hash,result from command_results where actor_id=$1 and operation='manufacturing.lot.open' and idempotency_key=$2",
    [manager.actorId, reqId],
  );
  expect(cr).toEqual([
    {
      payload_hash: createHash("sha256")
        .update(JSON.stringify(parsed))
        .digest("hex"),
      result,
    },
  ]);
  const { rows: ca } = await db.query(
    "select changed_fields from audit_events where actor_id=$1 and action='manufacturing.lot.open' and subject_ids=jsonb_build_array($2::text) and outcome='SUCCESS'",
    [manager.actorId, itemId],
  );
  expect(ca).toEqual([{ changed_fields: ["reference", "balances"] }]);

  // 로트 개통 후 lots GET에 나타남.
  const workspace = (await timeRequest(
    manager.client,
    LOTS + "?orgId=" + org,
  )) as {
    lots: { code: string }[];
    tracking: { itemId: string }[];
  };
  expect(workspace.lots.some((l) => l.code === "LOT-2026-001")).toBe(true);
  expect(workspace.tracking.some((t) => t.itemId === itemId)).toBe(true);

  // 멱등: 같은 requestId 재전송은 같은 결과.
  expect(await timeRequest(manager.client, LOTS, bodyRaw)).toEqual(result);
});

// lots POST - 대문자 requestId 멱등성.
it("lots POST: 대문자 requestId는 소문자와 같은 결과 반환", async () => {
  const { id: itemId } = await mfgCmd({
    action: "item",
    code: "LOT-UC-I",
    name: "대문자로트품목",
    unit: "EA",
  });
  const reqId = randomUUID().toUpperCase();
  const body = {
    action: "open" as const,
    orgId: org,
    requestId: reqId,
    itemId,
    reference: "LOT-UC-REF",
    balances: [],
  };
  const first = z
    .object({ id: z.uuid() })
    .parse(await timeRequest(manager.client, LOTS, body));
  expect(first.id).toBe(itemId);
  expect(await timeRequest(manager.client, LOTS, body)).toEqual(first);
  const { rows } = await db.query(
    "select idempotency_key from command_results where actor_id=$1 and operation='manufacturing.lot.open' and upper(idempotency_key)=$2",
    [manager.actorId, reqId],
  );
  expect(
    rows.map((r: { idempotency_key: string }) => r.idempotency_key),
  ).toEqual([reqId]);
});

// lots POST - 재고 원장과 다른 개시 수량(409).
it("lots POST: 재고가 없는 창고의 개시 수량은 409 LOT_ALLOCATION_CONFLICT 반환", async () => {
  const { id: itemId } = await mfgCmd({
    action: "item",
    code: "LOT-INV-I",
    name: "잘못잔액품목",
    unit: "EA",
  });
  await expect(
    timeRequest(manager.client, LOTS, {
      action: "open",
      orgId: org,
      requestId: randomUUID(),
      itemId,
      reference: "LOT-INV-REF",
      balances: [
        {
          warehouseId: randomUUID(),
          quantity: "3",
          lot: { code: "BAD-WH-LOT", manufacturedOn: "2026-01-01" },
        },
      ],
    }),
  ).rejects.toMatchObject({
    status: 409,
    code: "LOT_ALLOCATION_CONFLICT",
    message: "창고별 로트 개시 수량이 현재 재고 원장과 일치해야 합니다.",
  });
});

// lots POST - 중복 로트 코드(409).
it("lots POST: 이미 개시한 품목의 재개시는 409 LOT_ALLOCATION_CONFLICT 반환", async () => {
  const { id: itemId } = await mfgCmd({
    action: "item",
    code: "LOT-DUP-I",
    name: "중복로트품목",
    unit: "EA",
  });
  const { id: warehouseId } = await mfgCmd({
    action: "warehouse",
    code: "LOT-DUP-W",
    name: "중복로트창고",
  });
  await openLot({
    action: "open",
    itemId,
    reference: "LOT-DUP-REF-1",
    balances: [],
  });
  await expect(
    timeRequest(manager.client, LOTS, {
      action: "open",
      orgId: org,
      requestId: randomUUID(),
      itemId,
      reference: "LOT-DUP-REF-2",
      balances: [
        {
          warehouseId,
          quantity: "1",
          lot: { code: "DUP-LOT-001", manufacturedOn: "2026-03-01" },
        },
      ],
    }),
  ).rejects.toMatchObject({
    status: 409,
    code: "LOT_ALLOCATION_CONFLICT",
    message: "이미 로트 추적을 개시한 품목입니다.",
  });
});

// lots GET - lotId로 단일 로트 조회.
it("lots GET: lotId 쿼리로 특정 로트의 추적 정보를 반환한다", async () => {
  const { id: itemId } = await mfgCmd({
    action: "item",
    code: "LOT-TRACE-I",
    name: "추적품목",
    unit: "EA",
  });
  const { id: warehouseId } = await mfgCmd({
    action: "warehouse",
    code: "LOT-TRACE-W",
    name: "추적창고",
  });
  await mfgCmd({
    action: "movement",
    kind: "RECEIPT",
    itemId,
    targetId: warehouseId,
    quantity: "7",
  });
  await openLot({
    action: "open",
    itemId,
    reference: "TRACE-REF",
    balances: [
      {
        warehouseId,
        quantity: "7",
        lot: { code: "TRACE-LOT-001", manufacturedOn: "2026-04-01" },
      },
    ],
  });
  // 로트 ID 조회.
  const { rows: lotRows } = await db.query(
    "select id from inventory_lots where org_id=$1 and code=$2",
    [org, "TRACE-LOT-001"],
  );
  expect(lotRows).toHaveLength(1);
  const lotId = (lotRows[0] as { id: string }).id;
  const withLot = (await timeRequest(
    manager.client,
    LOTS + "?orgId=" + org + "&lotId=" + lotId,
  )) as {
    trace: { rootLotId: string } | null;
  };
  expect(withLot.trace).not.toBeNull();
  expect(withLot.trace?.rootLotId).toBe(lotId);
});

// lots/options GET - purpose별 반환.
it("lots/options GET: purpose=sales는 원천 수주와 창고가 필요하다", async () => {
  await expect(
    timeRequest(manager.client, OPTIONS + "?orgId=" + org + "&purpose=sales"),
  ).rejects.toMatchObject({ status: 422, code: "VALIDATION" });
});

it("lots/options GET: purpose=manufacturing은 itemIds를 무시한다", async () => {
  const { id: itemId } = await mfgCmd({
    action: "item",
    code: "LOT-OPT-I",
    name: "옵션품목",
    unit: "EA",
  });
  const result = (await timeRequest(
    manager.client,
    OPTIONS + "?orgId=" + org + "&purpose=manufacturing&itemIds=" + itemId,
  )) as { lots: unknown[]; balances: unknown[] };
  expect(result).toMatchObject({
    lots: expect.any(Array),
    balances: expect.any(Array),
  });
});
