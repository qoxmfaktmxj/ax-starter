import { createHash, randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { z } from "zod";
import {
  nonconformanceCommand,
  type NonconformanceWorkspace,
} from "../../packages/contracts/nonconformance";
import { businessDate } from "../../packages/core/time-zone";
import { api, db } from "./harness";
import { timeRequest } from "./time-fixtures";
import { executeManufacturing } from "./fixtures/manufacturing";
import { payrollUser } from "./fixtures/payroll";
import type { FactoryUser } from "./fixtures/manufacturing";
import { ledgerRows } from "./fixtures/finance-flow";
import {
  clearValuation,
  openInventoryValuation,
  valuationAccounts,
} from "./fixtures/valuation";

// 부적합 격리와 처리 API(GET/POST /api/manufacturing/nonconformances) 검증.
// 고유 UUID 조직에서 생산, 부적합 검사, 격리, 재작업, 재검사, 폐기, 특채를 실행한다.

const NC = "/api/manufacturing/nonconformances";
const org = randomUUID();
const other = randomUUID();
const valued = randomUUID();
const orgs = [org, valued];
const employee = randomUUID();
let manager: FactoryUser;
let outsider: FactoryUser;
let raw: string;
let source: string;
let target: string;
let quarantine: string;

const saved = z.object({ id: z.uuid(), entryId: z.uuid() }).strict();

async function make(body: object) {
  return executeManufacturing(manager.client, {
    ...body,
    orgId: org,
    requestId: randomUUID(),
  });
}

function send(body: object, requestId = randomUUID()) {
  return timeRequest(manager.client, NC, { ...body, orgId: org, requestId });
}

async function workspace() {
  return (await timeRequest(
    manager.client,
    NC + "?orgId=" + org,
  )) as NonconformanceWorkspace;
}

// 완제품 5개를 생산하고 외관 검사를 부적합으로 확정한다. lot을 주면 완제품 LOT을 추적한다.
async function failedProduction(tag: string, lot?: string) {
  const product = await make({
    action: "item",
    code: "NC-P-" + tag,
    name: "부적합 완제 " + tag,
    unit: "EA",
  });
  if (lot)
    await timeRequest(manager.client, "/api/manufacturing/lots", {
      action: "open",
      orgId: org,
      requestId: randomUUID(),
      itemId: product.id,
      reference: "부적합 시험 개시",
      balances: [],
    });
  const bom = await make({
    action: "bom",
    code: "NC-B-" + tag,
    productId: product.id,
    materials: [{ itemId: raw, quantity: "1" }],
  });
  const order = await make({
    action: "workOrder",
    code: "NC-WO-" + tag,
    bomId: bom.id,
    sourceId: source,
    targetId: target,
    quantity: "5",
  });
  const production = await make({
    action: "production",
    orderId: order.id,
    quantity: "5",
    rowVersion: 1,
    ...(lot && {
      lotAllocations: [
        {
          itemId: product.id,
          warehouseId: target,
          direction: "IN",
          quantity: "5",
          newLot: { code: lot, manufacturedOn: "2026-01-02" },
        },
      ],
    }),
  });
  const standard = await make({
    action: "qualityStandard",
    code: "NC-QC-" + tag,
    itemId: product.id,
    checks: [{ code: "V", name: "외관", kind: "VISUAL" }],
  });
  const inspection = await make({
    action: "inspection",
    entryId: production.id,
    standardId: standard.id,
    readings: [{ code: "V", value: "FAIL", note: "도장 불량" }],
  });
  return {
    product: product.id,
    inspection: inspection.id,
    standard: standard.id,
  };
}

async function expectCommand(
  operation: string,
  requestId: string,
  body: object,
  result: unknown,
) {
  const parsed = nonconformanceCommand.parse(body);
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
    [manager.actorId, operation, (result as { id: string }).id],
  );
  expect(audits.rows).toEqual([{ changed_fields: ["quantity", "status"] }]);
}

beforeAll(async () => {
  const occupied = await db.query(
    `select 'org' from organizations where id=any($1) or code in ('NCA82A','NCA82B')
     union all select 'emp' from employees where id=$2`,
    [[...orgs, other], employee],
  );
  expect(occupied.rows, "부적합 시험 키 충돌").toEqual([]);
  await db.query(
    "insert into organizations(id,code,name) values($1,'NCA82A','부적합 검사 조직'),($2,'NCA82B','다른 부적합 조직')",
    [org, other],
  );
  await db.query(
    "insert into employees(id,org_id,employee_no,name,hire_date) values($1,$2,'NCA82A','부적합 담당자','2025-01-01')",
    [employee, org],
  );
  manager = await payrollUser(
    "api-nc82-manager",
    "PRODUCTION_MANAGER",
    "ORG",
    org,
    employee,
  );
  outsider = await payrollUser(
    "api-nc82-outsider",
    "PURCHASE_REQUESTER",
    "ORG",
    org,
  );
  raw = (
    await make({
      action: "item",
      code: "NC-RAW",
      name: "부적합 소재",
      unit: "EA",
    })
  ).id;
  source = (
    await make({ action: "warehouse", code: "NC-S", name: "소재 창고" })
  ).id;
  target = (
    await make({ action: "warehouse", code: "NC-T", name: "완제 창고" })
  ).id;
  quarantine = (
    await make({
      action: "warehouse",
      code: "NC-Q",
      name: "격리 창고",
      quarantine: true,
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
  const entries = "select id from stock_entries where org_id=any($1)";
  await db.query(
    "delete from manufacturing_dispositions where org_id=any($1)",
    [orgs],
  );
  await db.query(
    "delete from manufacturing_nonconformances where org_id=any($1)",
    [orgs],
  );
  await db.query(
    `delete from manufacturing_inspections where entry_id in (${entries})`,
    [orgs],
  );
  const lots = "select id from inventory_lots where org_id=any($1)";
  await db.query(
    `delete from inventory_lot_links where source_lot_id in (${lots})`,
    [orgs],
  );
  await db.query(
    `delete from inventory_lot_movements where lot_id in (${lots})`,
    [orgs],
  );
  await db.query(
    `delete from inventory_lot_openings where lot_id in (${lots})`,
    [orgs],
  );
  await db.query("delete from inventory_lots where org_id=any($1)", [orgs]);
  await db.query("delete from inventory_lot_tracking where org_id=any($1)", [
    orgs,
  ]);
  await clearValuation(valued);
  await db.query(`delete from stock_movements where entry_id in (${entries})`, [
    orgs,
  ]);
  await db.query(
    `delete from finance_ledger_entries where journal_id in (${entries})`,
    [orgs],
  );
  await db.query(`delete from finance_journals where id in (${entries})`, [
    orgs,
  ]);
  await db.query("delete from finance_accounts where code like '99820%'");
  await db.query("delete from stock_entries where org_id=any($1)", [orgs]);
  await db.query(
    "delete from manufacturing_job_cards where order_id in (select id from manufacturing_orders where org_id=any($1))",
    [orgs],
  );
  await db.query("delete from manufacturing_orders where org_id=any($1)", [
    orgs,
  ]);
  await db.query(
    "delete from manufacturing_quality_standards where org_id=any($1)",
    [orgs],
  );
  await db.query("delete from manufacturing_boms where org_id=any($1)", [orgs]);
  await db.query("delete from manufacturing_items where org_id=any($1)", [
    orgs,
  ]);
  await db.query("delete from manufacturing_warehouses where org_id=any($1)", [
    orgs,
  ]);
  await db.query(
    "delete from command_results where actor_id in (select id from app_users where org_id=any($1))",
    [orgs],
  );
  await db.query("delete from app_users where org_id=any($1)", [orgs]);
  await db.query("delete from employees where id=$1", [employee]);
  await db.query("delete from organizations where id=any($1)", [
    [...orgs, other],
  ]);
  await api.cleanup();
});

it("부적합 화면 조회: orgId 생략, 형식 오류, 다른 조직, 권한 없는 계정", async () => {
  await expect(timeRequest(manager.client, NC)).resolves.toMatchObject({
    orgId: org,
    valuationActive: false,
    lossAccounts: [],
  });
  await expect(
    timeRequest(manager.client, NC + "?orgId=bad"),
  ).rejects.toMatchObject({ status: 422, code: "VALIDATION" });
  await expect(
    timeRequest(manager.client, NC + "?orgId=" + other),
  ).rejects.toMatchObject({ status: 403, code: "FORBIDDEN" });
  await expect(
    timeRequest(manager.client, NC + "?orgId=" + org.toUpperCase()),
  ).rejects.toMatchObject({ status: 403, code: "FORBIDDEN" });
  await expect(
    timeRequest(outsider.client, NC + "?orgId=" + org),
  ).rejects.toMatchObject({ status: 403, code: "FORBIDDEN" });
});

it("부적합 명령: 계약 위반 422, 다른 조직과 대문자 조직 403", async () => {
  const base = {
    action: "create",
    code: "NC-DENY",
    inspectionId: randomUUID(),
    warehouseId: randomUUID(),
    quarantineWarehouseId: randomUUID(),
    quantity: "1",
    reason: "거부",
  };
  for (const bad of [
    { ...base, quantity: "0" },
    { ...base, action: "close" },
    { ...base, action: "release", nonconformanceId: "x" },
    { ...base, action: "reinspect", readings: [] },
  ]) {
    expect(
      nonconformanceCommand.safeParse({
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
  await expect(
    timeRequest(manager.client, NC, {
      ...base,
      orgId: other,
      requestId: randomUUID(),
    }),
  ).rejects.toMatchObject({ status: 403, code: "FORBIDDEN" });
  await expect(
    timeRequest(manager.client, NC, {
      ...base,
      orgId: org.toUpperCase(),
      requestId: randomUUID(),
    }),
  ).rejects.toMatchObject({ status: 403, code: "FORBIDDEN" });
  await expect(
    timeRequest(outsider.client, NC, {
      ...base,
      orgId: org,
      requestId: randomUUID(),
    }),
  ).rejects.toMatchObject({ status: 403, code: "FORBIDDEN" });
});

it("격리, 특채, 재작업, 재검사 불합격과 재격리 흐름", async () => {
  const f = await failedProduction("A");
  const create = {
    action: "create",
    code: "NC-A",
    inspectionId: f.inspection,
    warehouseId: target,
    quarantineWarehouseId: quarantine,
    quantity: " 3 ",
    reason: " 도장 불량 3개 ",
  };
  await expect(send({ ...create, quantity: "6" })).rejects.toMatchObject({
    status: 409,
    code: "NONCONFORMANCE_CONFLICT",
    message: "검사한 생산 수량보다 많이 격리할 수 없습니다.",
  });
  await expect(send({ ...create, lotId: randomUUID() })).rejects.toMatchObject({
    status: 400,
    code: "INVALID_NONCONFORMANCE",
    message: "로트를 추적하지 않는 품목입니다.",
  });
  await expect(
    send({ ...create, quarantineWarehouseId: source }),
  ).rejects.toMatchObject({
    status: 400,
    code: "INVALID_NONCONFORMANCE",
    message: "이 조직의 격리 창고를 선택하세요.",
  });
  await expect(
    send({ ...create, inspectionId: randomUUID() }),
  ).rejects.toMatchObject({
    status: 400,
    message: "이 조직의 부적합 판정 생산 검사를 선택하세요.",
  });
  const requestId = randomUUID();
  const body = { ...create, orgId: org, requestId };
  const held = saved.parse(await send(create, requestId));
  await expectCommand(
    "manufacturing.nonconformance.create",
    requestId,
    body,
    held,
  );
  await expect(send(create, requestId)).resolves.toEqual(held);
  await expect(send({ ...create, quantity: "1" })).rejects.toMatchObject({
    status: 409,
    message: "이미 등록된 부적합 코드입니다.",
  });

  let view = await workspace();
  expect(
    view.failedInspections.find((row) => row.id === f.inspection),
  ).toMatchObject({
    quantity: "5.000000",
    remaining: "2",
    lots: [],
  });
  expect(view.nonconformances.find((row) => row.id === held.id)).toMatchObject({
    code: "NC-A",
    quantity: "3.000000",
    open: "3",
    status: "OPEN",
    reason: "도장 불량 3개",
    rowVersion: 1,
    parentDispositionId: null,
    dispositions: [],
  });

  const disposition = { nonconformanceId: held.id, reason: "고객 승인 특채" };
  const release = saved.parse(
    await send({
      ...disposition,
      action: "release",
      rowVersion: 1,
      quantity: "1",
    }),
  );
  await expect(
    send({ ...disposition, action: "release", rowVersion: 1, quantity: "1" }),
  ).rejects.toMatchObject({
    status: 409,
    message: "부적합이 갱신되었습니다. 다시 조회하세요.",
  });
  await expect(
    send({
      ...disposition,
      action: "scrap",
      rowVersion: 2,
      quantity: "1",
      lossAccountId: randomUUID(),
    }),
  ).rejects.toMatchObject({
    status: 400,
    message: "재고평가 개시 전에는 손실 계정을 선택하지 않습니다.",
  });
  await expect(
    send({ ...disposition, action: "scrap", rowVersion: 2, quantity: "5" }),
  ).rejects.toMatchObject({
    status: 409,
    message: "남은 격리 수량을 초과해 처리할 수 없습니다.",
  });
  const rework = {
    ...disposition,
    action: "rework",
    rowVersion: 2,
    quantity: "2",
    reason: "재도장",
    code: "RW-A",
    components: [] as object[],
  };
  for (const ids of [
    [f.product],
    [f.product.toUpperCase()],
    [raw, raw.toUpperCase()],
  ]) {
    await expect(
      send({
        ...rework,
        components: ids.map((itemId) => ({
          itemId,
          warehouseId: source,
          quantity: "1",
        })),
      }),
    ).rejects.toMatchObject({
      status: 400,
      message: "추가 자재는 재작업 품목과 다른 품목을 한 번씩 입력하세요.",
    });
  }
  await expect(
    send({
      ...rework,
      components: [
        { itemId: randomUUID(), warehouseId: source, quantity: "1" },
      ],
    }),
  ).rejects.toMatchObject({
    status: 400,
    message: "이 조직에 등록된 추가 자재를 선택하세요.",
  });
  const reworked = saved.parse(
    await send({
      ...rework,
      components: [{ itemId: raw, warehouseId: source, quantity: "1" }],
    }),
  );
  view = await workspace();
  const record = view.nonconformances.find((row) => row.id === held.id)!;
  expect(record).toMatchObject({
    open: "0",
    status: "IN_REWORK",
    rowVersion: 3,
  });
  expect(
    record.dispositions.map((d) => [d.kind, d.status, d.code, d.quantity]),
  ).toEqual([
    ["RELEASE", "DONE", null, "1.000000"],
    ["REWORK", "REWORKED", "RW-A", "2.000000"],
  ]);
  expect(record.dispositions[0]).toMatchObject({
    id: release.id,
    entryId: release.entryId,
    amount: null,
  });
  expect(record.dispositions[1]).toMatchObject({
    id: reworked.id,
    components: [{ itemId: raw, warehouseId: source, quantity: "1" }],
    outputLotId: null,
  });

  const reinspect = {
    action: "reinspect",
    dispositionId: reworked.id,
    rowVersion: 1,
    standardId: f.standard,
    readings: [{ code: "V", value: "FAIL", note: "재도장 얼룩" }],
  };
  const failed = z
    .object({
      id: z.uuid(),
      inspectionId: z.uuid(),
      entryId: z.null(),
      nonconformanceId: z.uuid(),
    })
    .strict()
    .parse(await send(reinspect));
  expect(failed.id).toBe(reworked.id);
  await expect(send(reinspect)).rejects.toMatchObject({
    status: 409,
    message: "재작업 지시가 갱신되었습니다. 다시 조회하세요.",
  });
  await expect(send({ ...reinspect, rowVersion: 2 })).rejects.toMatchObject({
    status: 409,
    message: "이미 재검사를 확정한 재작업 지시입니다.",
  });
  view = await workspace();
  expect(
    view.nonconformances.find((row) => row.id === failed.nonconformanceId),
  ).toMatchObject({
    code: "NC-A-RW-A",
    inspectionId: failed.inspectionId,
    parentDispositionId: reworked.id,
    quantity: "2.000000",
    reason: "재도장 얼룩",
    status: "OPEN",
  });
  expect(view.nonconformances.find((row) => row.id === held.id)).toMatchObject({
    status: "CLOSED",
  });
  saved.parse(
    await send({
      action: "scrap",
      nonconformanceId: failed.nonconformanceId,
      rowVersion: 1,
      quantity: "2",
      reason: "재불량 폐기",
    }),
  );
  view = await workspace();
  expect(
    view.nonconformances.find((row) => row.id === failed.nonconformanceId),
  ).toMatchObject({
    open: "0",
    status: "CLOSED",
  });
});

it("LOT 추적 품목은 생산 LOT을 격리하고 재작업 LOT을 만들어 재검사 합격 시 복귀한다", async () => {
  const lotCode = "NC-LOT-B";
  const f = await failedProduction("B", lotCode);
  const view = await workspace();
  const lot = view.lots.find((row) => row.code === lotCode)!;
  expect(lot).toMatchObject({ itemId: f.product });
  expect(
    view.failedInspections.find((row) => row.id === f.inspection)?.lots,
  ).toEqual([{ lotId: lot.id, quantity: "5.000000", remaining: "5" }]);
  const create = {
    action: "create",
    code: "NC-B",
    inspectionId: f.inspection,
    warehouseId: target,
    quarantineWarehouseId: quarantine,
    quantity: "2",
    reason: "LOT 불량",
  };
  await expect(send(create)).rejects.toMatchObject({
    status: 400,
    message: "검사한 생산 실적의 완제품 로트를 선택하세요.",
  });
  await expect(
    send({ ...create, lotId: lot.id.toUpperCase() }),
  ).rejects.toMatchObject({
    status: 400,
    message: "검사한 생산 실적의 완제품 로트를 선택하세요.",
  });
  const held = saved.parse(await send({ ...create, lotId: lot.id }));
  for (const itemId of [f.product, f.product.toUpperCase()]) {
    await expect(
      send({
        action: "rework",
        nonconformanceId: held.id,
        rowVersion: 1,
        quantity: "2",
        reason: "LOT 재작업",
        code: "RW-B",
        components: [],
        lotAllocations: [
          {
            itemId,
            warehouseId: quarantine,
            direction: "OUT",
            quantity: "1",
            lotId: lot.id,
          },
        ],
      }),
    ).rejects.toMatchObject({
      status: 400,
      message: "재작업 품목의 로트는 부적합 로트로 배부됩니다.",
    });
  }
  const reworked = saved.parse(
    await send({
      action: "rework",
      nonconformanceId: held.id,
      rowVersion: 1,
      quantity: "2",
      reason: "LOT 재작업",
      code: "RW-B",
      components: [],
    }),
  );
  const after = await workspace();
  const output = after.lots.find((row) => row.code === lotCode + "-RW-B")!;
  expect(output).toMatchObject({ itemId: f.product });
  expect(
    after.nonconformances.find((row) => row.id === held.id)?.dispositions[0],
  ).toMatchObject({ id: reworked.id, outputLotId: output.id });
  const passed = z
    .object({
      id: z.uuid(),
      inspectionId: z.uuid(),
      entryId: z.uuid(),
      nonconformanceId: z.null(),
    })
    .strict()
    .parse(
      await send({
        action: "reinspect",
        dispositionId: reworked.id,
        rowVersion: 1,
        standardId: f.standard,
        readings: [{ code: "V", value: "PASS", note: "" }],
      }),
    );
  const { rows } = await db.query(
    `select s.warehouse_id,l.lot_id,l.quantity::text from stock_movements s
     join inventory_lot_movements l on l.movement_id=s.id where s.entry_id=$1 order by s.quantity`,
    [passed.entryId],
  );
  expect(rows).toEqual([
    { warehouse_id: quarantine, lot_id: output.id, quantity: "-2.000000" },
    { warehouse_id: target, lot_id: output.id, quantity: "2.000000" },
  ]);
  const final = await workspace();
  expect(final.nonconformances.find((row) => row.id === held.id)).toMatchObject(
    {
      status: "CLOSED",
      dispositions: [
        {
          status: "PASSED",
          inspectionId: passed.inspectionId,
          releaseEntryId: passed.entryId,
        },
      ],
    },
  );
});

// docs/manufacturing/NONCONFORMANCE.md의 수치 예다.
it("평가 조직은 격리, 폐기, 재작업, 재검사 금액을 재고와 전표에 한 번씩 반영한다", async () => {
  await db.query(
    "insert into organizations(id,code,name) values($1,'NCA82V','부적합 평가 조직')",
    [valued],
  );
  const { client } = await payrollUser(
    "api-nc82-maker",
    "PRODUCTION_MANAGER",
    "ORG",
    valued,
  );
  const finance = await payrollUser(
    "api-nc82-finance",
    "FINANCE_MANAGER",
    "ALL",
    valued,
  );
  const request = (body: object) => ({
    ...body,
    orgId: valued,
    requestId: randomUUID(),
  });
  const run = (body: object) => executeManufacturing(client, request(body));
  const nc = (body: object) => timeRequest(client, NC, request(body));
  const accounts = await valuationAccounts("99820");
  const loss = (
    await db.query(
      "insert into finance_accounts(code,name,type) values('998205','부적합 손실','EXPENSE') returning id",
    )
  ).rows[0].id as string;
  await openInventoryValuation(
    finance.client,
    request({
      ...accounts,
      action: "open",
      reference: "부적합 시험 개시",
      balances: [],
    }),
  );
  const item = async (code: string) =>
    (await run({ action: "item", code, name: code, unit: "EA" })).id;
  const warehouse = async (code: string, isolated?: boolean) =>
    (await run({ action: "warehouse", code, name: code, quarantine: isolated }))
      .id;
  const material = await item("NV-RAW");
  const patch = await item("NV-PATCH");
  const product = await item("NV-FG");
  const stock = await warehouse("NV-S");
  const finished = await warehouse("NV-T");
  const hold = await warehouse("NV-Q", true);
  await timeRequest(
    client,
    "/api/manufacturing/lots",
    request({
      action: "open",
      itemId: product,
      reference: "완제품 로트 개시",
      balances: [],
    }),
  );
  for (const [itemId, quantity, unitCost] of [
    [material, "10", "100"],
    [patch, "5", "30"],
  ])
    await run({
      action: "movement",
      kind: "RECEIPT",
      itemId,
      targetId: stock,
      quantity,
      valuation: { unitCost, reference: "검사 입고" },
    });
  const bom = await run({
    action: "bom",
    code: "NV-BOM",
    productId: product,
    materials: [{ itemId: material, quantity: "1" }],
  });
  const order = await run({
    action: "workOrder",
    code: "NV-WO",
    bomId: bom.id,
    sourceId: stock,
    targetId: finished,
    quantity: "10",
  });
  const production = await run({
    action: "production",
    orderId: order.id,
    quantity: "10",
    rowVersion: 1,
    lotAllocations: [
      {
        itemId: product,
        warehouseId: finished,
        direction: "IN",
        quantity: "10",
        newLot: { code: "L1", manufacturedOn: "2026-01-01" },
      },
    ],
  });
  const standard = await run({
    action: "qualityStandard",
    code: "NV-QC",
    itemId: product,
    checks: [{ code: "V", name: "외관", kind: "VISUAL" }],
  });
  const inspection = await run({
    action: "inspection",
    entryId: production.id,
    standardId: standard.id,
    readings: [{ code: "V", value: "FAIL", note: "표면 긁힘" }],
  });
  const view = async () =>
    (await timeRequest(
      client,
      NC + "?orgId=" + valued,
    )) as NonconformanceWorkspace;
  const value = async (itemId: string, warehouseId: string) => {
    const { rows } = await db.query(
      "select quantity::text,amount::text from inventory_valuation_balances where item_id=$1 and warehouse_id=$2",
      [itemId, warehouseId],
    );
    return rows.map((row) => [row.quantity, row.amount]);
  };
  const opened = await view();
  expect(opened.valuationActive).toBe(true);
  expect(opened.lossAccounts.map((row) => row.id)).toContain(loss);
  const create = {
    action: "create",
    code: "NV-1",
    inspectionId: inspection.id,
    lotId: opened.lots.find((row) => row.code === "L1")!.id,
    warehouseId: finished,
    quarantineWarehouseId: hold,
    quantity: "3",
    reason: "표면 긁힘 3개",
  };
  const held = saved.parse(await nc(create));
  expect(await value(product, finished)).toEqual([["7.000000", "700"]]);
  expect(await value(product, hold)).toEqual([["3.000000", "300"]]);
  expect(await ledgerRows(held.entryId)).toEqual([]);

  const scrap = {
    action: "scrap",
    nonconformanceId: held.id,
    rowVersion: 1,
    quantity: "1",
    reason: "복구 불가",
  };
  await expect(nc(scrap)).rejects.toMatchObject({
    status: 400,
    message: "폐기 손실을 기록할 비용 계정을 선택하세요.",
  });
  const scrapped = saved.parse(await nc({ ...scrap, lossAccountId: loss }));
  expect(await ledgerRows(scrapped.entryId)).toEqual([
    { accountId: loss, debit: "100", credit: "0" },
    { accountId: accounts.inventoryAccountId, debit: "0", credit: "100" },
  ]);

  const reworked = saved.parse(
    await nc({
      action: "rework",
      nonconformanceId: held.id,
      rowVersion: 2,
      code: "RW-1",
      quantity: "2",
      reason: "표면 재연마",
      components: [{ itemId: patch, warehouseId: stock, quantity: "2" }],
    }),
  );
  expect(await value(product, hold)).toEqual([["2.000000", "260"]]);
  expect(await value(patch, stock)).toEqual([["3.000000", "90"]]);
  expect((await view()).lots.map((row) => row.code)).toContain("L1-RW-1");

  await nc({
    action: "reinspect",
    dispositionId: reworked.id,
    rowVersion: 1,
    standardId: standard.id,
    readings: [{ code: "V", value: "PASS", note: "" }],
  });
  expect(await value(product, finished)).toEqual([["9.000000", "960"]]);
  expect(await value(product, hold)).toEqual([["0.000000", "0"]]);
  const { rows } = await db.query(
    "select sum(debit-credit)::text as balance from finance_ledger_entries where account_id=$1",
    [accounts.inventoryAccountId],
  );
  expect(rows[0].balance).toBe("1050");

  const period = await db.query(
    "insert into finance_periods(month,evidence,reviewed_by,closed_by,closed_at) values($1,$2,$3,$4,now()) returning id",
    [
      businessDate().slice(0, 7),
      {
        journalCount: 0,
        ledgerCount: 0,
        debit: "0",
        credit: "0",
        accounts: [],
      },
      finance.actorId,
      manager.actorId,
    ],
  );
  try {
    await expect(
      nc({ ...create, code: "NV-CLOSED", quantity: "1" }),
    ).rejects.toMatchObject({ status: 409, code: "PERIOD_CLOSED" });
  } finally {
    await db.query("delete from finance_periods where id=$1", [
      period.rows[0].id,
    ]);
  }
});
