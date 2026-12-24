import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { z } from "zod";
import type { NonconformanceWorkspace } from "../../packages/contracts/nonconformance";
import {
  mesMasterCommand,
  mesOrderCommand,
  mesTerminalCommand,
  type MesEvent,
  type MesMasters,
  type MesOrders,
  type MesPerformance,
  type MesTerminal,
} from "../../packages/contracts/mes";
import { businessDate } from "../../packages/core/time-zone";
import { api, db, type Client } from "./harness";
import { expectCommand } from "./approval-fixtures";
import { timeRequest } from "./time-fixtures";
import { ledgerRows } from "./fixtures/finance-flow";
import {
  executeManufacturing,
  manufacturingSnapshot,
  type FactoryUser,
} from "./fixtures/manufacturing";
import { payrollUser } from "./fixtures/payroll";
import {
  clearValuation,
  openInventoryValuation,
  valuationAccounts,
} from "./fixtures/valuation";

// MES API(/api/mes/*) 검증. 인수 기준은 docs/superpowers/specs/2026-12-24-mes.md의 AC01-AC07, AC09, AC10, AC12다.
// 완제품 1개에 로트 추적 원료 2와 추적하지 않는 볼트 4가 든다. 공정은 절단과 조립이다.

const org = randomUUID();
const other = randomUUID();
const valued = randomUUID();
const orgs = [org, other, valued];
const employee = randomUUID();
const signedIn = randomUUID();
const tag = org.slice(0, 8);
const today = businessDate();
const day = today.slice(2).replaceAll("-", "");

const saved = z.strictObject({ id: z.uuid() });
const invalid = { status: 400, code: "INVALID_MES_INPUT" };
const conflict = { status: 409, code: "MES_CONFLICT" };
const stale = { status: 409, code: "VERSION_CONFLICT" };
const forbidden = { status: 403, code: "FORBIDDEN" };

type Path = "masters" | "orders" | "terminal";
let manager: FactoryUser;
let operator: FactoryUser;
let outsider: FactoryUser;
let maker: FactoryUser;

function post(client: Client, path: Path, body: object, orgId = org) {
  return timeRequest(client, "/api/mes/" + path, {
    requestId: randomUUID(),
    orgId,
    ...body,
  });
}
const master = async (body: object, client = manager.client, orgId = org) =>
  saved.parse(await post(client, "masters", body, orgId)).id;
const order = async (body: object) =>
  saved.parse(await post(manager.client, "orders", body)).id;
const make = async (body: object, client = manager.client, orgId = org) =>
  (
    await executeManufacturing(client, {
      ...body,
      orgId,
      requestId: randomUUID(),
    })
  ).id;
const masters = async () =>
  (await timeRequest(
    manager.client,
    "/api/mes/masters?orgId=" + org,
  )) as MesMasters;
const orders = async (client = manager.client, orgId = org) =>
  (await timeRequest(client, "/api/mes/orders?orgId=" + orgId)) as MesOrders;
const events = async (id: string) =>
  (await timeRequest(
    manager.client,
    "/api/mes/orders/" + id,
  )) as unknown as MesEvent[];

type Board = Awaited<ReturnType<typeof released>>;

// 배포한 작업지시를 현장 명령으로 진행한다. rowVersion은 매번 현재 값을 읽어 보낸다.
function board(id: string, client = operator.client, orgId = org) {
  const reader = orgId === org ? manager.client : client;
  const read = async () => {
    const found = (await orders(reader, orgId)).orders.find((o) => o.id === id);
    if (!found) throw new Error("배포한 작업지시가 없습니다.");
    return found;
  };
  const work = async (ordinal: number, body: object) => {
    const current = await read();
    return saved.parse(
      await post(
        client,
        "terminal",
        {
          operationId: current.operations[ordinal - 1].id,
          rowVersion: current.rowVersion,
          ...body,
        },
        orgId,
      ),
    ).id;
  };
  const manage = async (body: object) => {
    const { rowVersion } = await read();
    return post(reader, "orders", { rowVersion, ...body }, orgId);
  };
  return { id, read, work, manage };
}

let raw: string;
let bolt: string;
let product: string;
let source: string;
let target: string;
let cutting: string;
let assembly: string;
let bom: string;
let routing: string;
let saw: string;
let saw2: string;
let cut: string;
let join: string;
const reasons = {} as Record<
  "size" | "scratch" | "wait" | "broken" | "plan",
  string
>;
let serial = 0;

async function workOrder(quantity = "10", routingId: string | null = routing) {
  serial += 1;
  return make({
    action: "workOrder",
    code: "WO-" + serial,
    bomId: bom,
    routingId: routingId ?? undefined,
    sourceId: source,
    targetId: target,
    quantity,
  });
}

async function released(quantity = "10") {
  const id = await order({
    action: "release",
    orderId: await workOrder(quantity),
  });
  return board(id);
}

// 절단을 시작하고 원료를 투입한 상태
async function cuttingBoard(quantity = "10", equipmentId = saw) {
  const b = await released(quantity);
  await b.work(1, { action: "start", equipmentId });
  await b.work(1, {
    action: "feed",
    itemId: raw,
    lotCode: "R-7",
    quantity: String(Number(quantity) * 2),
  });
  return b;
}

// 거절한 명령은 버전, 기록과 재고를 바꾸지 않는다.
async function unchanged(b: Board, attempts: () => Promise<void>) {
  const state = async () => [
    await b.read(),
    await events(b.id),
    (
      await db.query(
        "select count(*)::int as n from stock_entries where org_id=$1",
        [org],
      )
    ).rows[0].n,
  ];
  const before = await state();
  await attempts();
  expect(await state()).toEqual(before);
}

beforeAll(async () => {
  await db.query(
    `insert into organizations(id,code,name) values
      ($1,$4,'MES 검사 조직'),($2,$5,'MES 다른 조직'),($3,$6,'MES 평가 조직')`,
    [...orgs, "MESA" + tag, "MESB" + tag, "MESV" + tag],
  );
  await db.query(
    `insert into employees(id,org_id,employee_no,name,hire_date) values
      ($1,$2,$3,'현장 작업자','2025-01-01'),($4,$2,$5,'로그인한 작업자','2025-01-01')`,
    [employee, org, "MES" + tag, signedIn, "MEL" + tag],
  );
  const user = (name: string, role: string, scope = org, person?: string) =>
    payrollUser(`api-mes-${name}-${tag}`, role, "ORG", scope, person);
  manager = await user("manager", "PRODUCTION_MANAGER");
  operator = await user("operator", "PRODUCTION_OPERATOR", org, signedIn);
  outsider = await user("outsider", "PURCHASE_REQUESTER");
  maker = await user("maker", "PRODUCTION_MANAGER", valued);

  const item = (code: string, name: string) =>
    make({ action: "item", code, name, unit: "EA" });
  raw = await item("RAW", "원료");
  bolt = await item("BOLT", "볼트");
  product = await item("FG", "완제품");
  source = await make({ action: "warehouse", code: "S", name: "자재 창고" });
  target = await make({ action: "warehouse", code: "T", name: "제품 창고" });
  for (const itemId of [raw, bolt])
    await make({
      action: "movement",
      kind: "RECEIPT",
      itemId,
      targetId: source,
      quantity: "5000",
    });
  const track = (itemId: string, balances: object[]) =>
    timeRequest(manager.client, "/api/manufacturing/lots", {
      action: "open",
      orgId: org,
      requestId: randomUUID(),
      itemId,
      reference: "로트 추적 시작",
      balances,
    });
  const lot = (code: string, quantity: string, expiresOn?: string) => ({
    warehouseId: source,
    quantity,
    lot: { code, manufacturedOn: "2026-01-01", expiresOn },
  });
  await track(raw, [
    lot("R-7", "4850"),
    lot("R-8", "50"),
    lot("R-DUE", "50", today),
    lot("R-OLD", "50", "2026-01-31"),
  ]);
  await track(product, []);
  cutting = await make({ action: "workCenter", code: "C1", name: "절단장" });
  assembly = await make({ action: "workCenter", code: "C2", name: "조립장" });
  bom = await make({
    action: "bom",
    code: "B-FG",
    productId: product,
    materials: [
      { itemId: raw, quantity: "2" },
      { itemId: bolt, quantity: "4" },
    ],
  });
  routing = await make({
    action: "routing",
    code: "R-FG",
    bomId: bom,
    operations: [
      { workCenterId: cutting, name: "절단" },
      { workCenterId: assembly, name: "조립" },
    ],
  });
  const equipment = async (code: string, name: string) =>
    saved.parse(
      await timeRequest(manager.client, "/api/maintenance", {
        action: "equipment",
        orgId: org,
        requestId: randomUUID(),
        code,
        name,
        location: "1동",
      }),
    ).id;
  saw = await equipment("SAW-1", "절단기 1");
  saw2 = await equipment("SAW-2", "절단기 2");
});

// 현장 기록은 덧붙이기 전용이다. 시험 데이터를 지우는 동안에만 트리거를 끈다.
afterAll(async () => {
  const list = "select id from manufacturing_orders where org_id=any($1)";
  const operations = `select job_card_id from mes_operations where order_id in (${list})`;
  const entries = "select id from stock_entries where org_id=any($1)";
  const lots = "select id from inventory_lots where org_id=any($1)";
  const equipment = "select id from maintenance_equipment where org_id=any($1)";
  const tickets = "select id from maintenance_tickets where org_id=any($1)";
  const tx = await db.connect();
  try {
    await tx.query("begin");
    await tx.query(
      "alter table mes_events disable trigger mes_events_append_only",
    );
    await tx.query(
      `delete from mes_events where operation_id in (${operations}) and voids_id is not null`,
      [orgs],
    );
    await tx.query(
      `delete from mes_events where operation_id in (${operations})`,
      [orgs],
    );
    await tx.query(
      "alter table mes_events enable trigger mes_events_append_only",
    );
    for (const sql of [
      `delete from mes_operations where order_id in (${list})`,
      `delete from mes_orders where order_id in (${list})`,
      `delete from mes_equipment where equipment_id in (${equipment})`,
      "delete from mes_work_standards where routing_id in (select id from manufacturing_routings where org_id=any($1))",
      "delete from mes_lot_rules where item_id in (select id from manufacturing_items where org_id=any($1))",
      "delete from mes_processes where org_id=any($1)",
      "delete from mes_shifts where org_id=any($1)",
      "delete from mes_reasons where org_id=any($1)",
      `delete from maintenance_logs where ticket_id in (${tickets})`,
      "delete from maintenance_tickets where org_id=any($1)",
      "delete from maintenance_equipment where org_id=any($1)",
      "delete from manufacturing_nonconformances where org_id=any($1)",
      `delete from manufacturing_inspections where entry_id in (${entries})`,
      `delete from inventory_lot_links where source_lot_id in (${lots})`,
      `delete from inventory_lot_movements where lot_id in (${lots})`,
      `delete from inventory_lot_openings where lot_id in (${lots})`,
      "delete from inventory_lots where org_id=any($1)",
      "delete from inventory_lot_tracking where org_id=any($1)",
    ])
      await tx.query(sql, [orgs]);
    await tx.query("commit");
  } catch (error) {
    await tx.query("rollback");
    throw error;
  } finally {
    tx.release();
  }
  await clearValuation(valued);
  for (const sql of [
    `delete from stock_movements where entry_id in (${entries})`,
    `delete from finance_ledger_entries where journal_id in (${entries})`,
    `delete from finance_journals where id in (${entries})`,
    "delete from stock_entries where org_id=any($1)",
    `delete from manufacturing_job_cards where order_id in (${list})`,
    "delete from manufacturing_orders where org_id=any($1)",
    "delete from manufacturing_plans where org_id=any($1)",
    "delete from manufacturing_quality_standards where org_id=any($1)",
    "delete from manufacturing_routings where org_id=any($1)",
    "delete from manufacturing_work_centers where org_id=any($1)",
    "delete from manufacturing_boms where org_id=any($1)",
    "delete from manufacturing_items where org_id=any($1)",
    "delete from manufacturing_warehouses where org_id=any($1)",
    "delete from command_results where actor_id in (select id from app_users where org_id=any($1))",
    "delete from app_users where org_id=any($1)",
    "delete from employees where org_id=any($1)",
    "delete from organizations where id=any($1)",
  ])
    await db.query(sql, [orgs]);
  await db.query("delete from finance_accounts where code like '99840%'");
  await api.cleanup();
});

it("AC01: 기준정보 여섯 가지를 등록하고 고친다", async () => {
  const process = {
    action: "process",
    code: "CUT",
    name: "절단",
    active: true,
    setupMinutes: 10,
    cycleSeconds: "30",
    instruction: "치수를 확인한다",
  };
  cut = await master(process);
  join = await master({
    ...process,
    code: "JOIN",
    name: "조립",
    setupMinutes: 0,
    cycleSeconds: "45.5",
    instruction: "",
  });
  await expect(master(process)).rejects.toMatchObject({
    ...conflict,
    message: "이미 등록된 공정 코드입니다.",
  });
  const edit = { ...process, name: "절단 공정" };
  await master({ ...edit, edit: { id: cut, rowVersion: 1 } });
  for (const id of [cut, randomUUID()])
    await expect(
      master({ ...edit, code: "NEW", edit: { id, rowVersion: 1 } }),
    ).rejects.toMatchObject(stale);

  const shift = {
    action: "shift",
    code: "DAY",
    name: "주간",
    active: true,
    startsAt: "08:00",
    endsAt: "17:00",
    breakStartsAt: "12:00",
    breakEndsAt: "13:00",
    weekdays: [5, 1, 2, 3, 4, 1],
  };
  await master(shift);
  await master({
    ...shift,
    code: "NIGHT",
    name: "야간",
    startsAt: "22:00",
    endsAt: "06:00",
    breakStartsAt: "23:30",
    breakEndsAt: "00:30",
    weekdays: [6, 7],
  });
  for (const wrong of [
    { breakStartsAt: "07:00", breakEndsAt: "07:30" },
    { breakStartsAt: "16:30", breakEndsAt: "17:30" },
    { breakStartsAt: "13:00", breakEndsAt: "12:00" },
    { breakStartsAt: "12:00", breakEndsAt: "12:00" },
    { breakEndsAt: undefined },
  ])
    await expect(
      master({ ...shift, code: "BAD", ...wrong }),
    ).rejects.toMatchObject(invalid);

  const reason = { action: "reason", active: true };
  const defect = (code: string, name: string) =>
    master({ ...reason, kind: "DEFECT", code, name });
  const stop = (code: string, name: string, loss: string) =>
    master({ ...reason, kind: "STOP", code, name, loss });
  reasons.size = await defect("SIZE", "치수");
  reasons.scratch = await defect("SCR", "흠집");
  reasons.wait = await stop("SIZE", "자재 대기", "WAIT");
  reasons.broken = await stop("BRK", "고장", "BREAKDOWN");
  reasons.plan = await stop("PLAN", "예방 정비", "PLANNED");
  for (const wrong of [{ kind: "STOP" }, { kind: "DEFECT", loss: "WAIT" }])
    await expect(
      master({ ...reason, code: "BAD", name: "잘못", ...wrong }),
    ).rejects.toMatchObject(invalid);
  // 이미 쓴 사유의 구분은 바꿀 수 없다.
  await expect(
    master({
      ...reason,
      kind: "STOP",
      loss: "WAIT",
      code: "SCR",
      name: "흠집",
      edit: { id: reasons.scratch, rowVersion: 1 },
    }),
  ).rejects.toMatchObject(stale);

  const link = { action: "equipment", workCenterId: cutting };
  await master({ ...link, equipmentId: saw });
  await master({ ...link, equipmentId: saw2 });
  for (const wrong of [
    { equipmentId: randomUUID() },
    { equipmentId: saw, workCenterId: randomUUID() },
  ])
    await expect(master({ ...link, ...wrong })).rejects.toMatchObject(invalid);

  const rule = {
    action: "lotRule",
    itemId: product,
    prefix: "FG-",
    period: "DAY",
    digits: 3,
    shelfLifeDays: 30,
  };
  await master({ ...rule, digits: 4 });
  await expect(master(rule)).rejects.toMatchObject(stale);
  await master({ ...rule, rowVersion: 1 });

  const step = {
    processId: cut,
    setupMinutes: 10,
    cycleSeconds: "30",
    instruction: "치수를 확인한다",
    materialIds: [raw],
  };
  const joinStep = {
    ...step,
    processId: join,
    setupMinutes: 0,
    cycleSeconds: "45.5",
    instruction: "",
    materialIds: [bolt],
  };
  const standard = { action: "standard", routingId: routing };
  for (const steps of [
    [step],
    [step, { ...joinStep, materialIds: [bolt, raw] }],
    [step, { ...joinStep, materialIds: [] }],
    [step, { ...joinStep, processId: randomUUID() }],
  ])
    await expect(master({ ...standard, steps })).rejects.toMatchObject(invalid);

  const view = await masters();
  expect(view.processes).toMatchObject([
    { id: cut, name: "절단 공정", rowVersion: 2, cycleSeconds: "30" },
    { id: join, code: "JOIN", rowVersion: 1, cycleSeconds: "45.5" },
  ]);
  expect(view.shifts).toMatchObject([
    { code: "DAY", breakStartsAt: "12:00", weekdays: [1, 2, 3, 4, 5] },
    { code: "NIGHT", endsAt: "06:00", weekdays: [6, 7] },
  ]);
  expect(view.reasons.map((r) => [r.kind, r.code, r.loss])).toEqual([
    ["DEFECT", "SCR", null],
    ["DEFECT", "SIZE", null],
    ["STOP", "BRK", "BREAKDOWN"],
    ["STOP", "PLAN", "PLANNED"],
    ["STOP", "SIZE", "WAIT"],
  ]);
  expect(view.equipment).toMatchObject([
    { id: saw, workCenterId: cutting },
    { id: saw2, workCenterId: cutting },
  ]);
  expect(view.items.map((i) => [i.code, i.lotRule])).toEqual([
    ["BOLT", null],
    [
      "FG",
      {
        prefix: "FG-",
        period: "DAY",
        digits: 3,
        shelfLifeDays: 30,
        rowVersion: 2,
      },
    ],
    ["RAW", null],
  ]);
  expect(view.routings).toMatchObject([
    { id: routing, productId: product, standard: null },
  ]);
});

it("AC02: 작업표준이 있어야 배포하고, 배포한 작업은 이후 표준 변경을 따르지 않는다", async () => {
  const bare = await workOrder("10", null);
  const id = await workOrder();
  const problems = (await orders()).candidates.map((c) => [c.id, c.problem]);
  expect(problems).toEqual([
    [bare, "공정 라우팅이 없는 작업지시입니다."],
    [id, "라우팅에 작업표준을 등록하세요."],
  ]);
  for (const [orderId, message] of problems)
    await expect(order({ action: "release", orderId })).rejects.toMatchObject({
      ...conflict,
      message,
    });

  const step = {
    processId: cut,
    setupMinutes: 10,
    cycleSeconds: "30",
    instruction: "치수를 확인한다",
    materialIds: [raw],
  };
  const steps = [
    step,
    {
      processId: join,
      setupMinutes: 0,
      cycleSeconds: "45.5",
      instruction: "",
      materialIds: [bolt],
    },
  ];
  const standard = { action: "standard", routingId: routing };
  await master({ ...standard, steps });
  await order({ action: "release", orderId: id, dueOn: "2027-01-15" });
  await expect(order({ action: "release", orderId: id })).rejects.toMatchObject(
    conflict,
  );
  const b = board(id);
  const first = await b.read();
  expect(first).toMatchObject({
    state: "WAITING",
    lotCode: `FG-${day}-001`,
    dueOn: "2027-01-15",
    rowVersion: 1,
    operations: [
      {
        name: "절단",
        state: "WAITING",
        ready: true,
        input: "10",
        setupMinutes: 10,
        cycleSeconds: "30",
        instruction: "치수를 확인한다",
        materials: [{ code: "RAW", quantity: "2", tracked: true, fed: "0" }],
      },
      {
        name: "조립",
        ready: false,
        input: null,
        cycleSeconds: "45.5",
        materials: [{ code: "BOLT", quantity: "4", tracked: false }],
      },
    ],
  });

  await master({
    ...standard,
    rowVersion: 1,
    steps: [{ ...step, setupMinutes: 20, instruction: "바뀐 지시" }, steps[1]],
  });
  await expect(
    master({ ...standard, rowVersion: 1, steps }),
  ).rejects.toMatchObject(stale);
  expect((await b.read()).operations).toEqual(first.operations);

  const next = await released();
  const after = await next.read();
  expect(after.lotCode).toBe(`FG-${day}-002`);
  expect(after.operations[0]).toMatchObject({
    setupMinutes: 20,
    instruction: "바뀐 지시",
  });
  // 기록이 없는 배포는 취소할 수 있고 번호를 되돌려 쓴다.
  await next.manage({ action: "withdraw", orderId: next.id });
  expect((await orders()).candidates.map((c) => c.id)).toContain(next.id);
  expect((await (await released()).read()).lotCode).toBe(`FG-${day}-002`);
  // 기간을 바꾸면 번호의 날짜 부분이 바뀌고 일련번호를 처음부터 센다.
  const rule = {
    action: "lotRule",
    itemId: product,
    prefix: "FG-",
    digits: 3,
    shelfLifeDays: 30,
  };
  for (const [period, stem, rowVersion] of [
    ["MONTH", day.slice(0, 4), 2],
    ["YEAR", day.slice(0, 2), 3],
  ]) {
    await master({ ...rule, period, rowVersion });
    expect((await (await released()).read()).lotCode).toBe(`FG-${stem}-001`);
  }
  await master({ ...rule, period: "DAY", rowVersion: 4 });
});

it("AC03: 절단과 조립을 현장에서 실행하면 재고, 로트 계보와 작업지시가 일치한다", async () => {
  const b = await released("100");
  const { lotCode } = await b.read();
  const stock = async () => {
    const { rows } = await db.query(
      `select item_id,warehouse_id,trim_scale(sum(quantity))::text as quantity from stock_movements
       where entry_id in (select id from stock_entries where order_id=$1) group by 1,2`,
      [b.id],
    );
    return rows.map((r) => [r.item_id, r.warehouse_id, r.quantity]).sort();
  };
  const at = "MES" + tag;
  await b.work(1, { action: "start", equipmentId: saw, worker: at });
  await b.work(1, {
    action: "feed",
    itemId: raw,
    lotCode: "R-7",
    quantity: "200",
    worker: at,
  });
  await b.work(1, {
    action: "report",
    good: "98",
    scrap: "2",
    reasonId: reasons.size,
  });
  await b.work(1, { action: "complete" });
  expect((await b.read()).operations[1]).toMatchObject({
    ready: true,
    input: "98",
  });
  await b.work(2, { action: "start" });
  await b.work(2, { action: "stop", reasonId: reasons.wait, note: "볼트" });
  expect((await b.read()).operations[1]).toMatchObject({
    state: "STOPPED",
    reason: "자재 대기",
  });
  await b.work(2, { action: "resume" });
  await b.work(2, {
    action: "report",
    good: "97",
    scrap: "1",
    reasonId: reasons.scratch,
  });
  expect((await b.read()).state).toBe("RUNNING");
  await expect(
    b.manage({ action: "receive", orderId: b.id }),
  ).rejects.toMatchObject(conflict);
  await b.work(2, { action: "complete" });
  expect((await b.read()).state).toBe("READY");
  await b.manage({ action: "receive", orderId: b.id });

  expect(await b.read()).toMatchObject({
    state: "CLOSED",
    operations: [
      { state: "DONE", good: "98", scrap: "2" },
      { state: "DONE", good: "97", scrap: "1" },
    ],
  });
  expect(await stock()).toEqual(
    [
      [raw, source, "-200"],
      [bolt, source, "-392"],
      [product, target, "97"],
    ].sort(),
  );
  const { rows } = await db.query(
    `select trim_scale(o.completed)::text as completed,s.id as entry,s.kind,l.id as lot,l.manufactured_on::text as made,
       l.expires_on - l.manufactured_on as shelf,
       (select array_agg(p.code) from inventory_lot_links k join inventory_lots p on p.id=k.source_lot_id
        where k.target_lot_id=l.id) as parents
     from manufacturing_orders o join mes_orders m on m.order_id=o.id join stock_entries s on s.id=m.entry_id
     join inventory_lots l on l.item_id=m.item_id and l.code=$2 where o.id=$1`,
    [b.id, lotCode],
  );
  expect(rows).toMatchObject([
    {
      completed: "97",
      kind: "PRODUCTION",
      made: today,
      shelf: 30,
      parents: ["R-7"],
    },
  ]);
  const log = await events(b.id);
  expect(log.map((e) => e.kind)).toEqual([
    "COMPLETE",
    "REPORT",
    "RESUME",
    "STOP",
    "START",
    "COMPLETE",
    "REPORT",
    "FEED",
    "START",
  ]);
  expect(log.at(-2)).toMatchObject({
    lot: "R-7",
    quantity: "200",
    worker: "현장 작업자",
    equipment: "절단기 1",
    voided: null,
  });
  // 사번을 비우면 로그인한 계정의 사원이 남는다.
  expect(log[0].worker).toBe("로그인한 작업자");

  // 완제품 검사와 부적합 처리는 기존 업무를 그대로 쓴다.
  const standardId = await make({
    action: "qualityStandard",
    code: "QC",
    itemId: product,
    checks: [{ code: "V", name: "외관", kind: "VISUAL" }],
  });
  const inspectionId = await make({
    action: "inspection",
    entryId: rows[0].entry,
    standardId,
    readings: [{ code: "V", value: "FAIL", note: "긁힘" }],
  });
  const ncr = (await timeRequest(
    manager.client,
    "/api/manufacturing/nonconformances?orgId=" + org,
  )) as NonconformanceWorkspace;
  expect(ncr.failedInspections.map((i) => i.id)).toContain(inspectionId);
});

it("AC04: 순서, 설비, 수량, 로트와 마감 규칙을 어기면 거절하고 아무것도 바꾸지 않는다", async () => {
  const b = await released();
  const idle = await released();
  const start = { action: "start", equipmentId: saw };
  const refuse = (
    [ordinal, body, expected]: [number, object, object],
    on = b,
  ) => expect(on.work(ordinal, body)).rejects.toMatchObject(expected);
  await unchanged(b, async () => {
    for (const attempt of [
      [2, { action: "start" }, conflict],
      [1, { action: "start" }, invalid],
      [1, { ...start, equipmentId: randomUUID() }, invalid],
      [1, { ...start, worker: "없는 사번" }, invalid],
      [1, { action: "resume", equipmentId: saw }, conflict],
      [1, { action: "report", good: "1", scrap: "0" }, conflict],
      [1, { action: "complete" }, conflict],
      [1, { ...start, rowVersion: 9 }, stale],
      [1, { ...start, operationId: randomUUID() }, invalid],
    ] as [number, object, object][])
      await refuse(attempt);
  });
  await b.work(1, start);
  await unchanged(idle, () => refuse([1, start, conflict], idle));
  const feed = {
    action: "feed",
    itemId: raw,
    lotCode: "R-8",
    quantity: "1",
  };
  const report = { action: "report", good: "1", scrap: "0" };
  await unchanged(b, async () => {
    for (const attempt of [
      [1, start, conflict],
      [1, { action: "resume", equipmentId: saw }, conflict],
      [1, { ...report, good: "11" }, conflict],
      [1, { ...report, good: "10", scrap: "0.000001" }, invalid],
      [1, { ...report, good: "0" }, invalid],
      [1, { ...report, scrap: "1" }, invalid],
      [1, { ...report, reasonId: reasons.size }, invalid],
      [1, { ...report, scrap: "1", reasonId: reasons.wait }, invalid],
      [1, { ...feed, itemId: bolt }, invalid],
      [1, { ...feed, lotCode: "R-9" }, invalid],
      [1, { ...feed, lotCode: "R-OLD" }, invalid],
      [1, { ...feed, quantity: "51" }, conflict],
      [1, { action: "stop", reasonId: reasons.size, note: "" }, invalid],
      [
        1,
        {
          action: "stop",
          reasonId: reasons.wait,
          note: "",
          minutesAgo: 600,
        },
        invalid,
      ],
    ] as [number, object, object][])
      await refuse(attempt);
  });
  // 유효기한 당일까지는 투입할 수 있다.
  await b.work(1, { ...feed, lotCode: "R-DUE" });
  // 다른 작업이 투입하고 아직 전기하지 않은 수량은 쓸 수 없다.
  await b.work(1, { ...feed, quantity: "45" });
  await idle.work(1, { ...start, equipmentId: saw2 });
  await unchanged(idle, () =>
    expect(idle.work(1, { ...feed, quantity: "6" })).rejects.toMatchObject({
      ...conflict,
      message: "출고 창고에서 투입할 수 있는 로트 수량은 5입니다.",
    }),
  );
  await idle.work(1, { ...report, good: "4" });
  await unchanged(idle, async () => {
    await refuse([1, { action: "complete" }, conflict], idle);
    await refuse([1, { ...report, good: "7" }, conflict], idle);
    await expect(
      idle.manage({ action: "withdraw", orderId: idle.id }),
    ).rejects.toMatchObject(conflict);
  });
  await idle.work(1, { ...feed, quantity: "5" });
  await idle.work(1, { action: "complete" });
  await idle.work(2, { action: "start" });
  await idle.work(2, { ...report, good: "3" });
  await unchanged(idle, () =>
    // 두 번째 공정은 받은 수량을 모두 보고해야 끝난다.
    refuse([2, { action: "complete" }, conflict], idle),
  );
  await idle.work(2, report);
  await idle.work(2, { action: "complete" });
  await idle.manage({ action: "receive", orderId: idle.id });
  await unchanged(idle, async () => {
    await refuse([1, feed, conflict], idle);
    await refuse([2, report, conflict], idle);
    await expect(
      idle.manage({ action: "receive", orderId: idle.id }),
    ).rejects.toMatchObject(conflict);
  });
  await b.work(1, { action: "complete" });
});

it("AC05: 잘못 보고한 수량을 취소하고 다시 보고한다", async () => {
  const b = await cuttingBoard();
  await b.work(1, { action: "report", good: "9", scrap: "0" });
  await b.work(1, { action: "complete" });
  const [, wrong, feed] = await events(b.id);
  expect([wrong.kind, feed.kind]).toEqual(["REPORT", "FEED"]);
  const cancel = (eventId: string, note = "수량을 잘못 셈") =>
    b.manage({ action: "void", eventId, note });
  const [complete] = await events(b.id);
  await expect(cancel(complete.id)).rejects.toMatchObject(invalid);
  await cancel(wrong.id);
  await expect(cancel(wrong.id)).rejects.toMatchObject(conflict);
  // 완료한 공정은 정지로 돌아가고 다음 공정은 다시 기다린다.
  expect((await b.read()).operations).toMatchObject([
    { state: "STOPPED", good: "0", completedAt: null },
    { state: "WAITING", ready: false, input: null },
  ]);
  await b.work(1, { action: "report", good: "8", scrap: "0" });
  await b.work(1, { action: "complete" });
  await cancel(feed.id);
  expect((await b.read()).operations[0]).toMatchObject({
    state: "DONE",
    materials: [{ fed: "0" }],
  });
  await b.work(2, { action: "start" });
  const log = await events(b.id);
  expect(log.find((e) => e.id === wrong.id)).toMatchObject({
    good: "9",
    voided: { note: "수량을 잘못 셈" },
  });
  const latest = log.find((e) => e.kind === "REPORT" && !e.voided)!;
  await expect(cancel(latest.id)).rejects.toMatchObject(conflict);
  await b.work(2, { action: "report", good: "8", scrap: "0" });
  await b.work(2, { action: "complete" });
  // 투입 기록을 취소했으므로 다시 투입해야 입고할 수 있다.
  await expect(
    b.manage({ action: "receive", orderId: b.id }),
  ).rejects.toMatchObject({
    ...conflict,
    message: "원료 투입을 기록한 뒤 입고하세요.",
  });
  // 로트 하나로 모자라면 나눠 투입한다.
  for (const [lotCode, quantity] of [
    ["R-7", "10"],
    ["R-DUE", "6"],
  ])
    await b.work(1, { action: "feed", itemId: raw, lotCode, quantity });
  // 어제 완료한 작업을 오늘 입고해도 제조일은 완료한 날이다.
  await db.query(
    `update manufacturing_job_cards set started_at=started_at-interval '1 day',
       completed_at=completed_at-interval '1 day' where order_id=$1`,
    [b.id],
  );
  await b.manage({ action: "receive", orderId: b.id });
  const { state, lotCode } = await b.read();
  expect(state).toBe("CLOSED");
  const { rows } = await db.query(
    `select l.manufactured_on::text as made,
       (select json_agg(json_build_array(p.code,trim_scale(v.quantity)::text) order by p.code)
        from mes_orders o join stock_movements s on s.entry_id=o.entry_id
        join inventory_lot_movements v on v.movement_id=s.id join inventory_lots p on p.id=v.lot_id
        where o.order_id=$3 and p.item_id=$4) as used,
       (select count(*)::int from inventory_lot_links k where k.target_lot_id=l.id) as parents
     from inventory_lots l where l.item_id=$1 and l.code=$2`,
    [product, lotCode, b.id, raw],
  );
  expect(rows).toEqual([
    {
      made: businessDate(new Date(Date.now() - 24 * 60 * 60 * 1000)),
      used: [
        ["R-7", "-10"],
        ["R-DUE", "-6"],
      ],
      parents: 2,
    },
  ]);
});

it("AC06: 모두 불량이면 자재만 출고하고, 평가 금액과 원장이 맞는다", async () => {
  const finance = await payrollUser(
    "api-mes-finance-" + tag,
    "FINANCE_MANAGER",
    "ALL",
    valued,
  );
  const accounts = await valuationAccounts("99840");
  await openInventoryValuation(finance.client, {
    ...accounts,
    action: "open",
    orgId: valued,
    requestId: randomUUID(),
    reference: "MES 시험 개시",
    balances: [],
  });
  const run = (body: object) => make(body, maker.client, valued);
  const setup = (body: object) => master(body, maker.client, valued);
  const material = await run({
    action: "item",
    code: "V-RAW",
    name: "원료",
    unit: "EA",
  });
  const output = await run({
    action: "item",
    code: "V-FG",
    name: "완제품",
    unit: "EA",
  });
  const stock = await run({ action: "warehouse", code: "V-S", name: "자재" });
  const done = await run({ action: "warehouse", code: "V-T", name: "제품" });
  await run({
    action: "movement",
    kind: "RECEIPT",
    itemId: material,
    targetId: stock,
    quantity: "10",
    valuation: { unitCost: "100", reference: "검사 입고" },
  });
  const center = await run({
    action: "workCenter",
    code: "V-C",
    name: "작업장",
  });
  const bomId = await run({
    action: "bom",
    code: "V-B",
    productId: output,
    materials: [{ itemId: material, quantity: "1" }],
  });
  const routingId = await run({
    action: "routing",
    code: "V-R",
    bomId,
    operations: [
      { workCenterId: center, name: "가공" },
      { workCenterId: center, name: "마무리" },
    ],
  });
  const processId = await setup({
    action: "process",
    code: "V-P",
    name: "가공",
    active: true,
    setupMinutes: 0,
    cycleSeconds: "10",
    instruction: "",
  });
  const reasonId = await setup({
    action: "reason",
    kind: "DEFECT",
    code: "V-D",
    name: "불량",
    active: true,
  });
  const step = {
    processId,
    setupMinutes: 0,
    cycleSeconds: "10",
    instruction: "",
  };
  await setup({
    action: "standard",
    routingId,
    steps: [
      { ...step, materialIds: [material] },
      { ...step, materialIds: [] },
    ],
  });
  const release = async (code: string) => {
    const orderId = await run({
      action: "workOrder",
      code,
      bomId,
      routingId,
      sourceId: stock,
      targetId: done,
      quantity: "4",
    });
    await post(maker.client, "orders", { action: "release", orderId }, valued);
    return board(orderId, maker.client, valued);
  };
  const entry = async (id: string) =>
    (
      await db.query(
        `select s.id,s.kind,o.completed::int as completed from mes_orders m
         join manufacturing_orders o on o.id=m.order_id left join stock_entries s on s.id=m.entry_id where m.order_id=$1`,
        [id],
      )
    ).rows[0];

  // 절단에서 모두 불량이면 다음 공정은 시작할 수 없고 바로 마감한다.
  const scrapped = await release("V-1");
  // 채번 규칙이 없으면 작업지시 코드가 로트 번호다.
  expect((await scrapped.read()).lotCode).toBe("V-1");
  await scrapped.work(1, { action: "start" });
  await scrapped.work(1, {
    action: "report",
    good: "0",
    scrap: "4",
    reasonId,
  });
  await scrapped.work(1, { action: "complete" });
  await expect(scrapped.work(2, { action: "start" })).rejects.toMatchObject(
    conflict,
  );
  await scrapped.manage({ action: "receive", orderId: scrapped.id });
  const issued = await entry(scrapped.id);
  expect(issued).toMatchObject({ kind: "ISSUE", completed: 0 });
  expect(await ledgerRows(issued.id)).toEqual(
    expect.arrayContaining([
      {
        accountId: accounts.adjustmentAccountId,
        debit: "400",
        credit: "0",
      },
      { accountId: accounts.inventoryAccountId, debit: "0", credit: "400" },
    ]),
  );

  // 일부 불량이면 불량에 쓴 자재까지 양품 원가가 된다.
  const partial = await release("V-2");
  await partial.work(1, { action: "start" });
  await partial.work(1, { action: "report", good: "3", scrap: "1", reasonId });
  await partial.work(1, { action: "complete" });
  await partial.work(2, { action: "start" });
  await partial.work(2, { action: "report", good: "3", scrap: "0" });
  await partial.work(2, { action: "complete" });
  await partial.manage({ action: "receive", orderId: partial.id });
  expect(await entry(partial.id)).toMatchObject({
    kind: "PRODUCTION",
    completed: 3,
  });
  const { rows } = await db.query(
    `select item_id,trim_scale(quantity)::text as quantity,trim_scale(amount::numeric)::text as amount
     from inventory_valuation_balances where org_id=$1 and quantity>0`,
    [valued],
  );
  expect(rows.sort((a, b) => a.quantity - b.quantity)).toEqual([
    { item_id: material, quantity: "2", amount: "200" },
    { item_id: output, quantity: "3", amount: "400" },
  ]);

  // 처리한 수량이 없으면 전표 없이 마감한다.
  const empty = await release("V-3");
  await empty.work(1, { action: "start" });
  await empty.work(1, { action: "complete" });
  await empty.manage({ action: "receive", orderId: empty.id });
  expect(await entry(empty.id)).toEqual({ id: null, kind: null, completed: 0 });
});

it("AC07: 작업자는 단말만 쓰고, 다른 조직과 권한 없는 계정은 거절한다", async () => {
  const terminal = "/api/mes/terminal";
  const view = (await timeRequest(
    operator.client,
    `${terminal}?workCenterId=${cutting}`,
  )) as unknown as MesTerminal;
  expect(view).toMatchObject({
    orgId: org,
    organizations: [{ id: org }],
    workCenterId: cutting,
    workCenters: [{ code: "C1" }, { code: "C2" }],
    equipment: [{ id: saw }, { id: saw2 }],
  });
  expect(view.operations.every((o) => o.workCenterId === cutting)).toBe(true);
  expect(JSON.stringify(view)).not.toContain("현장 작업자");
  await expect(
    timeRequest(operator.client, `${terminal}?workCenterId=${randomUUID()}`),
  ).rejects.toMatchObject(invalid);

  const b = await released();
  const release = { action: "release", orderId: await workOrder() };
  for (const path of ["masters", "orders", "performance", "orders/" + b.id])
    await expect(
      timeRequest(operator.client, "/api/mes/" + path),
    ).rejects.toMatchObject(forbidden);
  await expect(post(operator.client, "orders", release)).rejects.toMatchObject(
    forbidden,
  );
  await expect(
    post(operator.client, "masters", {
      action: "reason",
      kind: "DEFECT",
      code: "X",
      name: "X",
      active: true,
    }),
  ).rejects.toMatchObject(forbidden);
  for (const path of ["masters", "orders", "performance", "terminal"])
    await expect(
      timeRequest(outsider.client, "/api/mes/" + path),
    ).rejects.toMatchObject(forbidden);

  const { operations } = await b.read();
  const start = { operationId: operations[0].id, rowVersion: 1 };
  for (const client of [manager.client, operator.client])
    await expect(
      timeRequest(client, `${terminal}?orgId=${other}`),
    ).rejects.toMatchObject(forbidden);
  await expect(
    post(operator.client, "terminal", { ...start, action: "start" }, other),
  ).rejects.toMatchObject(forbidden);
  // 다른 조직의 작업은 조직을 바꾸지 않고 식별자만 보내도 찾지 못한다.
  await expect(
    post(maker.client, "terminal", { ...start, action: "start" }, valued),
  ).rejects.toMatchObject(invalid);
  await expect(
    timeRequest(maker.client, "/api/mes/orders/" + b.id),
  ).rejects.toMatchObject({ status: 404 });
  for (const path of ["masters", "orders", "performance", "terminal"])
    expect(
      (await api.anonymous().request("GET", "/api/mes/" + path)).status,
    ).toBe(401);
});

it("AC09: 고장으로 정지하면 설비보전에 한 번만 접수한다", async () => {
  const b = await cuttingBoard();
  const current = await b.read();
  const stop = {
    action: "stop",
    orgId: org,
    requestId: randomUUID(),
    operationId: current.operations[0].id,
    rowVersion: current.rowVersion,
    reasonId: reasons.broken,
    note: "날이 부러짐",
  };
  const results = [];
  for (let i = 0; i < 2; i++)
    results.push(
      saved.parse(
        await timeRequest(operator.client, "/api/mes/terminal", stop),
      ),
    );
  expect(results[1]).toEqual(results[0]);
  await expectCommand(
    operator.actorId,
    "mes.stop",
    stop.requestId,
    // 서버는 보낸 필드만 정해진 순서로 해시한다.
    {
      orgId: org,
      requestId: stop.requestId,
      operationId: stop.operationId,
      rowVersion: stop.rowVersion,
      action: "stop",
      reasonId: stop.reasonId,
      note: stop.note,
    },
    results[0],
  );
  await expect(
    timeRequest(operator.client, "/api/mes/terminal", {
      ...stop,
      note: "다른 내용",
    }),
  ).rejects.toMatchObject({ status: 409, code: "IDEMPOTENCY_KEY_REUSED" });
  // 고장 난 설비 대신 다른 설비로 옮겨 재개한다. 고장이 아닌 정지는 접수하지 않는다.
  await b.work(1, { action: "resume", equipmentId: saw2 });
  await b.work(1, { action: "stop", reasonId: reasons.wait, note: "" });
  await b.work(1, { action: "resume", equipmentId: saw2 });
  const tickets = await db.query(
    `select t.source,t.requester,t.title,t.description,t.status,
       (select array_agg(event) from maintenance_logs where ticket_id=t.id) as logs
     from maintenance_tickets t where t.org_id=$1`,
    [org],
  );
  expect(tickets.rows).toEqual([
    {
      source: "INTERNAL",
      requester: "작업 현장",
      title: "고장",
      description: "날이 부러짐",
      status: "OPEN",
      logs: ["request"],
    },
  ]);
  const performance = (await timeRequest(
    manager.client,
    "/api/mes/performance?days=7",
  )) as MesPerformance;
  expect(performance.equipment).toMatchObject([
    { id: saw, state: "IDLE" },
    { id: saw2, state: "RUNNING", operation: "절단" },
  ]);
  expect(performance.stops.map((s) => s.name)).toContain("고장");
  for (const days of ["0", "32", "1.5", "x"])
    await expect(
      timeRequest(manager.client, "/api/mes/performance?days=" + days),
    ).rejects.toMatchObject({ status: 422 });
  // 가동 중인 설비는 작업장을 옮길 수 없다.
  await expect(
    master({ action: "equipment", equipmentId: saw2, workCenterId: assembly }),
  ).rejects.toMatchObject(conflict);
  await b.work(1, { action: "report", good: "10", scrap: "0" });
  await b.work(1, { action: "complete" });
});

it("AC10: 같은 작업이나 같은 설비를 동시에 시작하면 하나만 성공한다", async () => {
  const race = async (boards: Board[]) => {
    const bodies = [];
    for (const b of boards) {
      const { operations, rowVersion } = await b.read();
      bodies.push({
        action: "start",
        operationId: operations[0].id,
        rowVersion,
        equipmentId: saw,
      });
    }
    const results = await Promise.allSettled(
      bodies.map((body, i) =>
        post([operator, manager][i % 2].client, "terminal", body),
      ),
    );
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(results.find((r) => r.status === "rejected")).toMatchObject({
      reason: { status: 409 },
    });
    for (const b of boards) {
      const [first] = (await b.read()).operations;
      if (first.state === "RUNNING") await b.work(1, { action: "complete" });
    }
  };
  const same = await released();
  await race([same, same]);
  await race([await released(), await released()]);
});

it("AC12: 배포한 작업지시는 기존 작업카드와 생산 실적으로 처리할 수 없다", async () => {
  const cards = async (orderId: string) =>
    (
      await db.query(
        "select id from manufacturing_job_cards where order_id=$1 order by ordinal",
        [orderId],
      )
    ).rows.map((r) => r.id as string);
  const b = await released("4");
  const manufactured = { status: 409, code: "MANUFACTURING_CONFLICT" };
  const refused = async (ordinal: number) => {
    const cardId = (await cards(b.id))[ordinal - 1];
    await expect(
      make({ action: "jobCard", cardId, transition: "START" }),
    ).rejects.toMatchObject(manufactured);
    await expect(
      make({
        action: "production",
        orderId: b.id,
        quantity: "1",
        rowVersion: 1,
        lotAllocations: [],
      }),
    ).rejects.toMatchObject(manufactured);
  };
  await refused(1);

  // 배포가 예약한 로트 번호는 다른 입고가 먼저 쓸 수 없다.
  const { lotCode } = await b.read();
  const receipt = (code: string) =>
    make({
      action: "movement",
      kind: "RECEIPT",
      itemId: product,
      targetId: target,
      quantity: "1",
      lotAllocations: [
        {
          itemId: product,
          warehouseId: target,
          direction: "IN",
          quantity: "1",
          newLot: { code, manufacturedOn: today },
        },
      ],
    });
  await expect(receipt(lotCode)).rejects.toMatchObject({ status: 409 });
  await receipt("RETURN-1");

  const states = async () => {
    const { orders } = await manufacturingSnapshot(manager.client, org);
    return Object.fromEntries(orders.map((o) => [o.id, o.mes]));
  };
  expect((await states())[b.id]).toBe("RELEASED");

  // 배포하지 않은 작업지시는 이전과 같다. 시작한 뒤에는 배포할 수 없다.
  const plain = await workOrder("1");
  const [first] = await cards(plain);
  await make({ action: "jobCard", cardId: first, transition: "START" });
  await expect(
    order({ action: "release", orderId: plain }),
  ).rejects.toMatchObject(conflict);

  // 마감한 작업지시의 부족 수량은 입고 예정과 자재 소요에 들어가지 않는다.
  const need = async () => {
    serial += 1;
    const id = saved.parse(
      await timeRequest(manager.client, "/api/manufacturing/plans", {
        action: "create",
        orgId: org,
        requestId: randomUUID(),
        code: "PL-" + serial,
        sourceId: source,
        targetId: target,
        demand: { kind: "MANUAL", lines: [{ bomId: bom, quantity: "9000" }] },
      }),
    ).id;
    const { rows } = await db.query(
      "select calculation from manufacturing_plans where id=$1",
      [id],
    );
    const { products, materials } = rows[0].calculation;
    return [
      Number(products[0].incoming),
      Number(
        materials.find((m: { itemId: string }) => m.itemId === bolt).committed,
      ),
    ];
  };
  const before = await need();
  await b.work(1, { action: "start", equipmentId: saw });
  await b.work(1, { action: "complete" });
  expect(await need()).toEqual(before);
  await b.manage({ action: "receive", orderId: b.id });
  expect(await need()).toEqual([before[0] - 4, before[1] - 16]);
  // 조립 카드는 시작한 적이 없고 앞 공정은 끝났다. 마감한 뒤에도 기존 업무로는 열리지 않는다.
  await refused(2);
  expect(await states()).toMatchObject({ [b.id]: "CLOSED", [plain]: null });
});

it("형식이 잘못된 본문은 계약과 서버가 똑같이 422로 거절한다", async () => {
  const id = randomUUID();
  const base = { orgId: org, requestId: randomUUID() };
  const process = {
    action: "process",
    code: "X",
    name: "X",
    active: true,
    setupMinutes: 0,
    cycleSeconds: "1",
    instruction: "",
  };
  const shift = {
    action: "shift",
    code: "X",
    name: "X",
    active: true,
    startsAt: "08:00",
    endsAt: "17:00",
    weekdays: [1],
  };
  const rule = {
    action: "lotRule",
    itemId: id,
    prefix: "A",
    period: "DAY",
    digits: 3,
  };
  const step = {
    processId: id,
    setupMinutes: 0,
    cycleSeconds: "1",
    instruction: "",
    materialIds: [],
  };
  const work = { operationId: id, rowVersion: 1 };
  const report = { ...work, action: "report", good: "1", scrap: "0" };
  const cases: [Path, z.ZodType, object[]][] = [
    [
      "masters",
      mesMasterCommand,
      [
        { action: "delete" },
        { ...process, code: " " },
        { ...process, active: undefined },
        { ...process, cycleSeconds: "0" },
        { ...process, setupMinutes: 1441 },
        { ...process, setupMinutes: 1.5 },
        { ...process, instruction: "가".repeat(1001) },
        { ...process, edit: { id } },
        { ...shift, startsAt: "24:00" },
        { ...shift, startsAt: "8:00" },
        { ...shift, breakStartsAt: null },
        { ...shift, weekdays: [] },
        { ...shift, weekdays: [0] },
        { action: "reason", code: "X", name: "X", active: true, kind: "ETC" },
        { action: "equipment", equipmentId: "saw" },
        { ...rule, digits: 7 },
        { ...rule, period: "WEEK" },
        { ...rule, shelfLifeDays: 0 },
        { ...rule, rowVersion: 0 },
        { action: "standard", routingId: id, steps: [] },
        {
          action: "standard",
          routingId: id,
          steps: [{ ...step, materialIds: ["x"] }],
        },
      ],
    ],
    [
      "orders",
      mesOrderCommand,
      [
        { action: "release" },
        { action: "release", orderId: id, dueOn: "2026-02-30" },
        { action: "withdraw", orderId: id },
        { action: "void", eventId: id, rowVersion: 1, note: " " },
        { action: "receive", orderId: id, rowVersion: "1" },
      ],
    ],
    [
      "terminal",
      mesTerminalCommand,
      [
        { ...work, action: "pause" },
        { ...work, action: "start", equipmentId: "" },
        { ...work, action: "start", worker: "1".repeat(21) },
        { ...work, action: "feed", itemId: id, lotCode: "", quantity: "1" },
        { ...work, action: "feed", itemId: id, lotCode: "A", quantity: "0" },
        { ...report, good: "-1" },
        { ...report, scrap: "1.1234567" },
        { ...report, good: 1 },
        { ...work, action: "stop", reasonId: id },
        { ...work, action: "stop", reasonId: id, note: "", minutesAgo: 20161 },
        { action: "complete", operationId: id },
      ],
    ],
  ];
  for (const [path, contract, bodies] of cases)
    for (const body of bodies) {
      const wrong = { ...base, ...body };
      expect(contract.safeParse(wrong).success, JSON.stringify(body)).toBe(
        false,
      );
      await expect(
        timeRequest(manager.client, "/api/mes/" + path, wrong),
        JSON.stringify(body),
      ).rejects.toMatchObject({ status: 422, code: "VALIDATION" });
    }
});
