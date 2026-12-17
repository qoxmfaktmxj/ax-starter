import { createHash, randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { z } from "zod";
import { planningCommand } from "../../packages/contracts/manufacturing-planning";
import { api, db } from "./harness";
import { timeRequest } from "./time-fixtures";
import { executeManufacturing } from "./fixtures/manufacturing";
import { payrollUser } from "./fixtures/payroll";
import type { FactoryUser } from "./fixtures/manufacturing";

// 생산계획 API(GET/POST /api/manufacturing/plans) 행동 검증.
// 직접 Factory 의존 없이 고유 UUID 조직을 만들어 병렬 실행 충돌을 피한다.

const PLANS = "/api/manufacturing/plans";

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

async function plan(body: object): Promise<{ id: string }> {
  return z.object({ id: z.uuid() }).parse(
    await timeRequest(manager.client, PLANS, {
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
  expect(occupied.rows, "생산계획 시험 키 충돌").toEqual([]);
  await db.query(
    "insert into organizations(id,code,name) values($1,$3,'생산계획 검사 조직'),($2,$4,'다른 계획 조직')",
    [org, other, "MPLA" + suffix, "MPLB" + suffix],
  );
  await db.query(
    "insert into employees(id,org_id,employee_no,name,hire_date) values($1,$2,$3,'계획 담당자','2025-01-01')",
    [employee, org, "MPLA" + suffix],
  );
  manager = await payrollUser(
    "api-mpl82-manager",
    "PRODUCTION_MANAGER",
    "ORG",
    org,
    employee,
  );
  outsider = await payrollUser(
    "api-mpl82-outsider",
    "PURCHASE_REQUESTER",
    "ORG",
    org,
  );
});

afterAll(async () => {
  await db.query("delete from manufacturing_orders where org_id=$1", [org]);
  await db.query("delete from manufacturing_plans where org_id=$1", [org]);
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

// 조회 - 오류 경로.
it("plans GET: orgId 없거나 UUID 형식 아니면 422 반환", async () => {
  await expect(timeRequest(manager.client, PLANS)).rejects.toMatchObject({
    status: 422,
    code: "VALIDATION",
  });
  await expect(
    timeRequest(manager.client, PLANS + "?orgId=bad"),
  ).rejects.toMatchObject({ status: 422, code: "VALIDATION" });
});

it("plans GET: 다른 조직이나 권한 없는 계정은 403 반환", async () => {
  await expect(
    timeRequest(manager.client, PLANS + "?orgId=" + other),
  ).rejects.toMatchObject({ status: 403, code: "FORBIDDEN" });
  await expect(
    timeRequest(outsider.client, PLANS + "?orgId=" + org),
  ).rejects.toMatchObject({ status: 403, code: "FORBIDDEN" });
});

it("plans GET: 빈 조직은 빈 목록 반환", async () => {
  const result = await timeRequest(manager.client, PLANS + "?orgId=" + org);
  expect(result).toMatchObject({ salesOrders: [], plans: [] });
});

// POST - 계약 위반 입력.
it("plans POST: 계약 위반 본문은 422 반환", async () => {
  const base = { orgId: org, requestId: randomUUID() };
  const bomId = randomUUID();
  for (const bad of [
    { ...base },
    {
      ...base,
      action: "create",
      code: "X",
      sourceId: randomUUID(),
      targetId: randomUUID(),
    },
    {
      ...base,
      action: "create",
      code: "X",
      sourceId: randomUUID(),
      targetId: randomUUID(),
      demand: { kind: "MANUAL", lines: [] },
    },
    { ...base, action: "refresh", rowVersion: 1 },
    { ...base, action: "convert", planId: randomUUID(), rowVersion: 0 },
    { ...base, action: "cancel", planId: randomUUID(), rowVersion: -1 },
    {
      ...base,
      action: "create",
      code: "A".repeat(41),
      sourceId: randomUUID(),
      targetId: randomUUID(),
      demand: { kind: "MANUAL", lines: [{ bomId, quantity: "1" }] },
    },
  ]) {
    const result = planningCommand.safeParse(bad);
    expect(result.success).toBe(false);
    await expect(timeRequest(manager.client, PLANS, bad)).rejects.toMatchObject(
      { status: 422, code: "VALIDATION" },
    );
  }
});

it("plans POST: 다른 조직이나 권한 없는 계정은 403 반환", async () => {
  const body = {
    action: "create",
    orgId: org,
    requestId: randomUUID(),
    code: "DENY",
    sourceId: randomUUID(),
    targetId: randomUUID(),
    demand: { kind: "MANUAL", lines: [{ bomId: randomUUID(), quantity: "1" }] },
  };
  await expect(timeRequest(outsider.client, PLANS, body)).rejects.toMatchObject(
    { status: 403, code: "FORBIDDEN" },
  );
  await expect(
    timeRequest(manager.client, PLANS, { ...body, orgId: other }),
  ).rejects.toMatchObject({ status: 403, code: "FORBIDDEN" });
});

// 핵심 흐름: create -> refresh -> convert -> cancel.
it("plans POST: create/refresh/convert/cancel 단일 업무 효과와 audit 기록 검증", async () => {
  const { id: material } = await mfgCmd({
    action: "item",
    code: "PL-M1",
    name: "소재",
    unit: "EA",
  });
  const { id: finished } = await mfgCmd({
    action: "item",
    code: "PL-F1",
    name: "완제품",
    unit: "EA",
  });
  const { id: srcId } = await mfgCmd({
    action: "warehouse",
    code: "PL-WS",
    name: "자재창고",
  });
  const { id: tgtId } = await mfgCmd({
    action: "warehouse",
    code: "PL-WT",
    name: "완제품창고",
  });
  const { id: bomId } = await mfgCmd({
    action: "bom",
    code: "PL-B1",
    productId: finished,
    materials: [{ itemId: material, quantity: "2" }],
  });
  await mfgCmd({
    action: "movement",
    kind: "RECEIPT",
    itemId: material,
    targetId: srcId,
    quantity: "10",
  });

  // create.
  const createReqId = randomUUID();
  const createBodyRaw = {
    action: "create" as const,
    orgId: org,
    requestId: createReqId,
    code: "API-PLAN-C1",
    sourceId: srcId,
    targetId: tgtId,
    demand: { kind: "MANUAL" as const, lines: [{ bomId, quantity: "3" }] },
  };
  const created = z
    .object({ id: z.uuid() })
    .parse(await timeRequest(manager.client, PLANS, createBodyRaw));
  const createParsed = planningCommand.parse(createBodyRaw);
  const { rows: cr } = await db.query(
    "select payload_hash,result from command_results where actor_id=$1 and operation='manufacturing.plan.create' and idempotency_key=$2",
    [manager.actorId, createReqId],
  );
  expect(cr).toEqual([
    {
      payload_hash: createHash("sha256")
        .update(JSON.stringify(createParsed))
        .digest("hex"),
      result: created,
    },
  ]);
  const { rows: ca } = await db.query(
    "select changed_fields from audit_events where actor_id=$1 and action='manufacturing.plan.create' and subject_ids=jsonb_build_array($2::text) and outcome='SUCCESS'",
    [manager.actorId, created.id],
  );
  expect(ca).toEqual([{ changed_fields: ["create"] }]);

  // 같은 코드 중복 create는 409.
  await expect(
    timeRequest(manager.client, PLANS, {
      action: "create",
      orgId: org,
      requestId: randomUUID(),
      code: "API-PLAN-C1",
      sourceId: srcId,
      targetId: tgtId,
      demand: { kind: "MANUAL", lines: [{ bomId, quantity: "1" }] },
    }),
  ).rejects.toMatchObject({ status: 409, code: "PRODUCTION_PLAN_CONFLICT" });

  // GET 목록에 계획이 나타남.
  const register = (await timeRequest(
    manager.client,
    PLANS + "?orgId=" + org,
  )) as {
    plans: {
      id: string;
      status: string;
      rowVersion: number;
      calculation: object;
    }[];
    salesOrders: unknown[];
  };
  const planRow = register.plans.find((p) => p.id === created.id);
  expect(planRow).toBeDefined();
  expect(planRow?.status).toBe("DRAFT");
  expect(planRow?.rowVersion).toBe(1);
  expect(planRow?.calculation).toMatchObject({
    products: [{ itemId: finished, demand: "3" }],
    materials: [{ itemId: material, required: "6", onHand: "10" }],
  });

  // 멱등: 같은 requestId 재전송은 같은 결과.
  expect(await timeRequest(manager.client, PLANS, createBodyRaw)).toEqual(
    created,
  );

  // refresh.
  await mfgCmd({
    action: "movement",
    kind: "RECEIPT",
    itemId: material,
    targetId: srcId,
    quantity: "2",
  });
  const refreshReqId = randomUUID();
  const refreshBodyRaw = {
    action: "refresh" as const,
    orgId: org,
    requestId: refreshReqId,
    planId: created.id,
    rowVersion: 1,
  };
  const refreshed = z
    .object({ id: z.uuid() })
    .parse(await timeRequest(manager.client, PLANS, refreshBodyRaw));
  expect(refreshed.id).toBe(created.id);
  const refreshParsed = planningCommand.parse(refreshBodyRaw);
  const { rows: rr } = await db.query(
    "select payload_hash from command_results where actor_id=$1 and operation='manufacturing.plan.refresh' and idempotency_key=$2",
    [manager.actorId, refreshReqId],
  );
  expect(rr).toEqual([
    {
      payload_hash: createHash("sha256")
        .update(JSON.stringify(refreshParsed))
        .digest("hex"),
    },
  ]);

  // 멱등: refresh 재전송.
  expect(await timeRequest(manager.client, PLANS, refreshBodyRaw)).toEqual(
    refreshed,
  );

  // rowVersion 불일치는 409.
  await expect(
    timeRequest(manager.client, PLANS, {
      action: "convert",
      orgId: org,
      requestId: randomUUID(),
      planId: created.id,
      rowVersion: 1,
    }),
  ).rejects.toMatchObject({ status: 409, code: "PRODUCTION_PLAN_CONFLICT" });

  // convert.
  const convertReqId = randomUUID();
  const convertBodyRaw = {
    action: "convert" as const,
    orgId: org,
    requestId: convertReqId,
    planId: created.id,
    rowVersion: 2,
  };
  const converted = (await timeRequest(
    manager.client,
    PLANS,
    convertBodyRaw,
  )) as {
    id: string;
    workOrderIds: string[];
  };
  expect(z.uuid().safeParse(converted.id).success).toBe(true);
  expect(converted.id).toBe(created.id);
  expect(Array.isArray(converted.workOrderIds)).toBe(true);
  expect(converted.workOrderIds.length).toBeGreaterThan(0);
  const convertParsed = planningCommand.parse(convertBodyRaw);
  const { rows: cvr } = await db.query(
    "select payload_hash from command_results where actor_id=$1 and operation='manufacturing.plan.convert' and idempotency_key=$2",
    [manager.actorId, convertReqId],
  );
  expect(cvr).toEqual([
    {
      payload_hash: createHash("sha256")
        .update(JSON.stringify(convertParsed))
        .digest("hex"),
    },
  ]);
  const { rows: cva } = await db.query(
    "select changed_fields from audit_events where actor_id=$1 and action='manufacturing.plan.convert' and subject_ids=jsonb_build_array($2::text) and outcome='SUCCESS'",
    [manager.actorId, created.id],
  );
  expect(cva).toEqual([{ changed_fields: ["convert"] }]);

  // 변환 후 refresh/convert 재시도는 409.
  await expect(
    timeRequest(manager.client, PLANS, {
      action: "refresh",
      orgId: org,
      requestId: randomUUID(),
      planId: created.id,
      rowVersion: 3,
    }),
  ).rejects.toMatchObject({ status: 409, code: "PRODUCTION_PLAN_CONFLICT" });
  await expect(
    timeRequest(manager.client, PLANS, {
      action: "convert",
      orgId: org,
      requestId: randomUUID(),
      planId: created.id,
      rowVersion: 3,
    }),
  ).rejects.toMatchObject({ status: 409, code: "PRODUCTION_PLAN_CONFLICT" });

  // cancel: 새 DRAFT 계획을 만들어 취소.
  const { id: plan2 } = await plan({
    action: "create",
    code: "API-PLAN-C2",
    sourceId: srcId,
    targetId: tgtId,
    demand: { kind: "MANUAL", lines: [{ bomId, quantity: "1" }] },
  });
  const cancelReqId = randomUUID();
  const cancelBodyRaw = {
    action: "cancel" as const,
    orgId: org,
    requestId: cancelReqId,
    planId: plan2,
    rowVersion: 1,
  };
  const cancelled = z
    .object({ id: z.uuid() })
    .parse(await timeRequest(manager.client, PLANS, cancelBodyRaw));
  expect(cancelled.id).toBe(plan2);
  const cancelParsed = planningCommand.parse(cancelBodyRaw);
  const { rows: canr } = await db.query(
    "select payload_hash from command_results where actor_id=$1 and operation='manufacturing.plan.cancel' and idempotency_key=$2",
    [manager.actorId, cancelReqId],
  );
  expect(canr).toEqual([
    {
      payload_hash: createHash("sha256")
        .update(JSON.stringify(cancelParsed))
        .digest("hex"),
    },
  ]);

  // 취소된 계획은 재취소 불가.
  await expect(
    timeRequest(manager.client, PLANS, {
      action: "cancel",
      orgId: org,
      requestId: randomUUID(),
      planId: plan2,
      rowVersion: 2,
    }),
  ).rejects.toMatchObject({ status: 409, code: "PRODUCTION_PLAN_CONFLICT" });

  // 존재하지 않는 planId는 400.
  await expect(
    timeRequest(manager.client, PLANS, {
      action: "cancel",
      orgId: org,
      requestId: randomUUID(),
      planId: randomUUID(),
      rowVersion: 1,
    }),
  ).rejects.toMatchObject({ status: 400, code: "INVALID_PRODUCTION_PLAN" });
});

// 대문자 requestId 멱등성.
it("plans POST: 대문자 requestId는 소문자와 같은 결과 반환", async () => {
  const { id: srcId } = await mfgCmd({
    action: "warehouse",
    code: "PL-UC-S",
    name: "대문자창고",
  });
  const { id: tgtId } = await mfgCmd({
    action: "warehouse",
    code: "PL-UC-T",
    name: "대문자목표창고",
  });
  const { id: itemId } = await mfgCmd({
    action: "item",
    code: "PL-UC-I",
    name: "대문자품목",
    unit: "EA",
  });
  const { id: ucMaterial } = await mfgCmd({
    action: "item",
    code: "PL-UC-M",
    name: "대문자자재",
    unit: "EA",
  });
  const { id: bomId } = await mfgCmd({
    action: "bom",
    code: "PL-UC-B",
    productId: itemId,
    materials: [{ itemId: ucMaterial, quantity: "1" }],
  });
  const reqId = randomUUID().toUpperCase();
  const body = {
    action: "create" as const,
    orgId: org,
    requestId: reqId,
    code: "API-UCASE",
    sourceId: srcId,
    targetId: tgtId,
    demand: { kind: "MANUAL" as const, lines: [{ bomId, quantity: "1" }] },
  };
  const first = z
    .object({ id: z.uuid() })
    .parse(await timeRequest(manager.client, PLANS, body));
  expect(await timeRequest(manager.client, PLANS, body)).toEqual(first);
  const { rows } = await db.query(
    "select idempotency_key from command_results where actor_id=$1 and operation='manufacturing.plan.create' and upper(idempotency_key)=$2",
    [manager.actorId, reqId],
  );
  expect(
    rows.map((r: { idempotency_key: string }) => r.idempotency_key),
  ).toEqual([reqId]);
});

// SALES demand: 수주 연계 계획.
it("plans POST: SALES demand는 수주 미납 품목 기준으로 소요를 계산하고 중복 수주는 409 반환", async () => {
  const customerId = randomUUID();
  await db.query(
    "insert into sales_customers(id,org_id,code,name,created_by) values($1,$2,'PL-CUS','계획거래처',$3)",
    [customerId, org, manager.actorId],
  );
  const { id: saleItem } = await mfgCmd({
    action: "item",
    code: "PL-SL-I",
    name: "수주품목",
    unit: "EA",
  });
  const { id: srcId } = await mfgCmd({
    action: "warehouse",
    code: "PL-SL-S",
    name: "수주자재창고",
  });
  const { id: tgtId } = await mfgCmd({
    action: "warehouse",
    code: "PL-SL-T",
    name: "수주완제창고",
  });
  const { id: saleMaterial } = await mfgCmd({
    action: "item",
    code: "PL-SL-M",
    name: "수주자재",
    unit: "EA",
  });
  const { id: saleBom } = await mfgCmd({
    action: "bom",
    code: "PL-SL-B",
    productId: saleItem,
    materials: [{ itemId: saleMaterial, quantity: "1" }],
  });
  const opportunityId = randomUUID();
  const quotationId = randomUUID();
  const orderId = randomUUID();
  const lineData = [
    {
      itemId: saleItem,
      code: "PL-SL-I",
      name: "수주품목",
      unit: "EA",
      quantity: "5",
      unitPrice: "1000",
    },
  ];
  await db.query(
    "insert into sales_documents(id,org_id,kind,customer_id,customer_name,title,total,lines,created_by) values($1,$2,'opportunity',$3,'계획거래처','수주연계','5000',$4,$5)",
    [opportunityId, org, customerId, JSON.stringify(lineData), manager.actorId],
  );
  await db.query(
    "insert into sales_documents(id,org_id,kind,source_id,customer_id,customer_name,title,total,lines,created_by) values($1,$2,'quotation',$3,$4,'계획거래처','수주연계','5000',$5,$6)",
    [
      quotationId,
      org,
      opportunityId,
      customerId,
      JSON.stringify(lineData),
      manager.actorId,
    ],
  );
  await db.query(
    "insert into sales_documents(id,org_id,kind,source_id,customer_id,customer_name,title,total,lines,created_by) values($1,$2,'order',$3,$4,'계획거래처','수주연계','5000',$5,$6)",
    [
      orderId,
      org,
      quotationId,
      customerId,
      JSON.stringify(lineData),
      manager.actorId,
    ],
  );

  const { id: salesPlanId } = z.object({ id: z.uuid() }).parse(
    await timeRequest(manager.client, PLANS, {
      action: "create",
      orgId: org,
      requestId: randomUUID(),
      code: "API-SALE-P1",
      sourceId: srcId,
      targetId: tgtId,
      demand: {
        kind: "SALES",
        orderId,
        lines: [{ bomId: saleBom, itemId: saleItem }],
      },
    }),
  );

  // 같은 수주로 중복 계획은 409.
  await expect(
    timeRequest(manager.client, PLANS, {
      action: "create",
      orgId: org,
      requestId: randomUUID(),
      code: "API-SALE-P2",
      sourceId: srcId,
      targetId: tgtId,
      demand: {
        kind: "SALES",
        orderId,
        lines: [{ bomId: saleBom, itemId: saleItem }],
      },
    }),
  ).rejects.toMatchObject({ status: 409, code: "PRODUCTION_PLAN_CONFLICT" });

  // 취소 후 재등록 가능.
  await timeRequest(manager.client, PLANS, {
    action: "cancel",
    orgId: org,
    requestId: randomUUID(),
    planId: salesPlanId,
    rowVersion: 1,
  });
  const { id: rePlanId } = z.object({ id: z.uuid() }).parse(
    await timeRequest(manager.client, PLANS, {
      action: "create",
      orgId: org,
      requestId: randomUUID(),
      code: "API-SALE-P3",
      sourceId: srcId,
      targetId: tgtId,
      demand: {
        kind: "SALES",
        orderId,
        lines: [{ bomId: saleBom, itemId: saleItem }],
      },
    }),
  );
  expect(rePlanId).not.toBe(salesPlanId);

  // 정리.
  await db.query(
    "delete from manufacturing_plans where org_id=$1 and code like 'API-SALE-%'",
    [org],
  );
  await db.query(
    "delete from sales_documents where org_id=$1 and customer_id=$2",
    [org, customerId],
  );
  await db.query("delete from sales_customers where id=$1", [customerId]);
});
