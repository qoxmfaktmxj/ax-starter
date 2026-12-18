import { createHash, randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { z } from "zod";
import {
  subcontractCommand,
  type SubcontractWorkspace,
} from "../../packages/contracts/subcontract";
import { api, db } from "./harness";
import { timeRequest } from "./time-fixtures";
import { executeManufacturing } from "./fixtures/manufacturing";
import { payrollUser } from "./fixtures/payroll";
import type { FactoryUser } from "./fixtures/manufacturing";

// 외주 발주, 자재 지급, 완제품 입고 API(GET/POST /api/subcontract) 검증.
// 고유 UUID 조직과 공급사에서 발주, 지급, 입고, 페이지를 실행한다.

const SC = "/api/subcontract";
const org = randomUUID();
const other = randomUUID();
const employee = randomUUID();
const supplier = randomUUID();
const inactive = randomUUID();
const tag = org.slice(0, 6).toUpperCase();
let manager: FactoryUser;
let outsider: FactoryUser;
let raw: string;
let product: string;
let source: string;
let target: string;
let quarantine: string;
let bom: string;
let fineBom: string;

const saved = z
  .object({ id: z.uuid(), number: z.string().regex(/^SC-\d{8}$/) })
  .strict();

async function make(body: object) {
  return executeManufacturing(manager.client, {
    ...body,
    orgId: org,
    requestId: randomUUID(),
  });
}

function send(body: object, requestId = randomUUID(), client = manager.client) {
  return timeRequest(client, SC, { orgId: org, ...body, requestId });
}

async function workspace(query = "?orgId=" + org) {
  return (await timeRequest(
    manager.client,
    SC + query,
  )) as SubcontractWorkspace;
}

async function expectCommand(
  operation: string,
  requestId: string,
  body: object,
  result: { id: string },
  changed: string[],
) {
  const parsed = subcontractCommand.parse(body);
  const { rows } = await db.query(
    "select payload_hash,result from command_results where actor_id=$1 and operation=$2 and idempotency_key=$3",
    [manager.actorId, operation, requestId],
  );
  expect(rows).toEqual([
    {
      payload_hash: createHash("sha256")
        .update(JSON.stringify(parsed))
        .digest("hex"),
      result,
    },
  ]);
  const audits = await db.query(
    "select changed_fields from audit_events where actor_id=$1 and action=$2 and outcome='SUCCESS' and subject_ids ? $3",
    [manager.actorId, operation, result.id],
  );
  expect(audits.rows).toEqual([{ changed_fields: changed }]);
}

beforeAll(async () => {
  const occupied = await db.query(
    `select 'org' from organizations where id=any($1) or code=any($3)
     union all select 'emp' from employees where id=$2
     union all select 'sup' from purchase_suppliers where id=any($4) or code=any($5)`,
    [
      [org, other],
      employee,
      ["SCA" + tag, "SCB" + tag],
      [supplier, inactive],
      ["SC82-SUP", "SC82-OFF"],
    ],
  );
  expect(occupied.rows, "외주 시험 키 충돌").toEqual([]);
  await db.query(
    "insert into organizations(id,code,name) values($1,$3,'외주 검사 조직'),($2,$4,'다른 외주 조직')",
    [org, other, "SCA" + tag, "SCB" + tag],
  );
  await db.query(
    "insert into employees(id,org_id,employee_no,name,hire_date) values($1,$2,$3,'외주 담당자','2025-01-01')",
    [employee, org, "SCA" + tag],
  );
  await db.query(
    "insert into purchase_suppliers(id,code,name,active) values($1,$3,'외주 검사 공급사',true),($2,$4,'중지 공급사',false)",
    [supplier, inactive, "SC82-SUP", "SC82-OFF"],
  );
  manager = await payrollUser(
    "api-sc82-manager",
    "PRODUCTION_MANAGER",
    "ORG",
    org,
    employee,
  );
  outsider = await payrollUser(
    "api-sc82-outsider",
    "FINANCE_MANAGER",
    "ORG",
    org,
  );
  raw = (
    await make({
      action: "item",
      code: "SC-RAW",
      name: "외주 소재",
      unit: "EA",
    })
  ).id;
  product = (
    await make({ action: "item", code: "SC-FG", name: "외주 완제", unit: "EA" })
  ).id;
  source = (
    await make({ action: "warehouse", code: "SC-S", name: "소재 창고" })
  ).id;
  target = (
    await make({ action: "warehouse", code: "SC-T", name: "완제 창고" })
  ).id;
  quarantine = (
    await make({
      action: "warehouse",
      code: "SC-Q",
      name: "격리 창고",
      quarantine: true,
    })
  ).id;
  bom = (
    await make({
      action: "bom",
      code: "SC-B",
      productId: product,
      materials: [{ itemId: raw, quantity: "2" }],
    })
  ).id;
  fineBom = (
    await make({
      action: "bom",
      code: "SC-B2",
      productId: product,
      materials: [{ itemId: raw, quantity: "0.000001" }],
    })
  ).id;
  await make({
    action: "movement",
    kind: "RECEIPT",
    itemId: raw,
    targetId: source,
    quantity: "100",
  });
});

afterAll(async () => {
  const orders = "select id from subcontract_orders where org_id=$1";
  await db.query(
    `delete from subcontract_operations where order_id in (${orders})`,
    [org],
  );
  await db.query("delete from subcontract_orders where org_id=$1", [org]);
  const entries = "select id from stock_entries where org_id=$1";
  await db.query(`delete from stock_movements where entry_id in (${entries})`, [
    org,
  ]);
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
  await db.query("delete from purchase_suppliers where id=any($1)", [
    [supplier, inactive],
  ]);
  await db.query("delete from organizations where id=any($1)", [[org, other]]);
  await api.cleanup();
});

it("외주 화면 조회: orgId 생략, 형식 오류, 다른 조직, 페이지, 권한 없는 계정", async () => {
  const view = await workspace("");
  expect(view).toMatchObject({
    orgId: org,
    organizations: [{ id: org, name: "외주 검사 조직" }],
    orders: [],
    hasNext: false,
  });
  expect(view.warehouses.map((w) => w.code)).toEqual(["SC-Q", "SC-S", "SC-T"]);
  expect(view.boms).toEqual([
    { id: bom, code: "SC-B", product: "외주 완제" },
    { id: fineBom, code: "SC-B2", product: "외주 완제" },
  ]);
  expect(view.suppliers.some((s) => s.id === supplier)).toBe(true);
  expect(view.suppliers.some((s) => s.id === inactive)).toBe(false);
  for (const query of [
    "?orgId=bad",
    "?page=0",
    "?page=10001",
    "?page=1.5",
    "?page=x",
  ])
    await expect(workspace(query)).rejects.toMatchObject({
      status: 422,
      code: "VALIDATION",
    });
  for (const query of ["?orgId=" + other, "?orgId=" + org.toUpperCase()])
    await expect(workspace(query)).rejects.toMatchObject({
      status: 404,
      code: "NOT_FOUND",
      message: "외주 발주 또는 기준정보를 찾을 수 없습니다.",
    });
  await expect(workspace("?orgId=" + org + "&page=2")).resolves.toMatchObject({
    orders: [],
    hasNext: false,
  });
  await expect(
    timeRequest(outsider.client, SC + "?orgId=" + org),
  ).rejects.toMatchObject({
    status: 403,
    code: "FORBIDDEN",
  });
});

it("외주 명령: 계약 위반 422, 다른 조직 404, 권한 없는 계정 403, 기준정보 확인", async () => {
  const order = {
    action: "order",
    quantity: "5",
    supplierId: supplier,
    bomId: bom,
    sourceId: source,
    targetId: target,
  };
  for (const bad of [
    { ...order, quantity: "0" },
    { ...order, action: "close" },
    { ...order, action: "send", rowVersion: 0 },
    { ...order, supplierId: "x" },
  ]) {
    expect(
      subcontractCommand.safeParse({
        ...bad,
        orgId: org,
        requestId: randomUUID(),
      }).success,
    ).toBe(false);
    await expect(send(bad)).rejects.toMatchObject({
      status: 422,
      code: "VALIDATION",
    });
  }
  for (const orgId of [other, org.toUpperCase()])
    await expect(send({ ...order, orgId })).rejects.toMatchObject({
      status: 404,
      code: "NOT_FOUND",
    });
  await expect(
    send(order, randomUUID(), outsider.client),
  ).rejects.toMatchObject({
    status: 403,
    code: "FORBIDDEN",
  });
  for (const bad of [
    { supplierId: inactive },
    { supplierId: randomUUID() },
    { bomId: randomUUID() },
    { targetId: randomUUID() },
    { sourceId: target.toUpperCase() },
  ])
    await expect(send({ ...order, ...bad })).rejects.toMatchObject({
      status: 404,
      message: "외주 발주 또는 기준정보를 찾을 수 없습니다.",
    });
  await expect(
    send({ ...order, bomId: fineBom, quantity: "0.5" }),
  ).rejects.toMatchObject({
    status: 422,
    code: "VALIDATION",
    message:
      "BOM 자재 수량은 소수점 여섯 자리 또는 원장 수량 범위를 초과할 수 없습니다.",
  });
});

it("발주, 지급, 입고, 버전 충돌과 수량 초과, 완료 상태", async () => {
  const order = {
    action: "order",
    quantity: " 5.0 ",
    supplierId: supplier,
    bomId: bom,
    sourceId: quarantine,
    targetId: target,
  };
  const requestId = randomUUID();
  const created = saved.parse(await send(order, requestId));
  await expectCommand(
    "subcontract.order",
    requestId,
    { ...order, orgId: org, requestId },
    created,
    ["supplierId", "bomId", "quantity", "sourceId", "custodyId", "targetId"],
  );
  await expect(send(order, requestId)).resolves.toEqual(created);
  const custody = await db.query(
    "select code,name from manufacturing_warehouses where org_id=$1 and custody_supplier_id=$2",
    [org, supplier],
  );
  expect(custody.rows).toEqual([
    { code: "SUB-" + supplier, name: "외주 검사 공급사 / 수탁" },
  ]);

  const move = { orderId: created.id, rowVersion: 1 };
  await expect(
    send({ ...move, action: "send", quantity: "1" }),
  ).rejects.toMatchObject({
    status: 400,
    code: "INVALID_MANUFACTURING_INPUT",
  });
  // 격리 창고를 원천으로 쓴 발주는 지급할 수 없으므로 일반 창고 발주로 흐름을 이어 간다.
  const main = saved.parse(
    await send({ ...order, quantity: "5", sourceId: source }),
  );
  const step = { orderId: main.id };
  await expect(
    send({ ...step, action: "receive", rowVersion: 1, quantity: "1" }),
  ).rejects.toMatchObject({
    status: 409,
    code: "VERSION_CONFLICT",
    message: "지급 자재로 입고할 수 있는 수량을 초과했습니다.",
  });
  await expect(
    send({ ...step, action: "send", rowVersion: 1, quantity: "6" }),
  ).rejects.toMatchObject({
    status: 409,
    code: "VERSION_CONFLICT",
    message: "미지급 수량을 초과할 수 없습니다.",
  });
  const sendId = randomUUID();
  const sendBody = { ...step, action: "send", rowVersion: 1, quantity: "3" };
  const sent = saved.parse(await send(sendBody, sendId));
  expect(sent.number).toBe(main.number);
  await expectCommand(
    "subcontract.send",
    sendId,
    { ...sendBody, orgId: org, requestId: sendId },
    sent,
    ["quantity", "entryId", "rowVersion"],
  );
  await expect(send(sendBody)).rejects.toMatchObject({
    status: 409,
    code: "VERSION_CONFLICT",
    message: "외주 발주 상태가 변경됐습니다. 다시 조회하세요.",
  });
  const received = saved.parse(
    await send({ ...step, action: "receive", rowVersion: 2, quantity: "2" }),
  );
  let view = await workspace();
  const row = view.orders.find((o) => o.id === main.id)!;
  expect(row).toMatchObject({
    number: main.number,
    supplier: "외주 검사 공급사",
    bom: "SC-B",
    source: "소재 창고",
    custody: "외주 검사 공급사 / 수탁",
    target: "완제 창고",
    sourceId: source,
    targetId: target,
    product: { itemId: product, label: "SC-FG / 외주 완제", unit: "EA" },
    materials: [
      {
        itemId: raw,
        label: "SC-RAW / 외주 소재",
        unit: "EA",
        perUnit: "2",
        custody: "2",
      },
    ],
    quantity: "5",
    sent: "3",
    received: "2",
    unsent: "2",
    outstanding: "3",
    receivable: "1",
    rowVersion: 3,
    status: "IN_PROGRESS",
  });
  expect(row.movements.map((m) => [m.id, m.kind, m.quantity])).toEqual([
    [received.id, "receive", "2"],
    [sent.id, "send", "3"],
  ]);
  expect(view.orders.find((o) => o.id === created.id)).toMatchObject({
    status: "OPEN",
    quantity: "5",
    sourceId: quarantine,
  });
  expect(view.warehouses.some((w) => w.name.endsWith("/ 수탁"))).toBe(false);
  const { rows } = await db.query(
    `select m.item_id,m.warehouse_id,m.quantity::text from stock_movements m
     join subcontract_operations o on o.entry_id=m.entry_id where o.id=$1 order by m.quantity`,
    [received.id],
  );
  expect(rows).toEqual([
    { item_id: raw, warehouse_id: row.custodyId, quantity: "-4.000000" },
    { item_id: product, warehouse_id: target, quantity: "2.000000" },
  ]);
  saved.parse(
    await send({ ...step, action: "send", rowVersion: 3, quantity: "2" }),
  );
  saved.parse(
    await send({ ...step, action: "receive", rowVersion: 4, quantity: "3" }),
  );
  view = await workspace();
  expect(view.orders.find((o) => o.id === main.id)).toMatchObject({
    status: "COMPLETE",
    unsent: "0",
    outstanding: "0",
    receivable: "0",
    materials: [{ custody: "0" }],
  });
});

it("외주 발주 목록은 번호 역순 30건씩 나눈다", async () => {
  for (let i = 0; i < 30; i++)
    saved.parse(
      await send({
        action: "order",
        quantity: "1",
        supplierId: supplier,
        bomId: bom,
        sourceId: source,
        targetId: target,
      }),
    );
  const first = await workspace();
  expect(first.orders).toHaveLength(30);
  expect(first.hasNext).toBe(true);
  const numbers = first.orders.map((o) => o.number);
  expect([...numbers].sort().reverse()).toEqual(numbers);
  const second = await workspace("?orgId=" + org + "&page=2");
  expect(second.orders).toHaveLength(2);
  expect(second.hasNext).toBe(false);
  expect(second.orders[0].number < numbers[29]).toBe(true);
});
