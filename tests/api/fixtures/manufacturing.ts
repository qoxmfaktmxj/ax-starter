import { randomUUID } from "node:crypto";
import { expect } from "vitest";
import { z } from "zod";
import {
  manufacturingCommand,
  type ManufacturingCommand,
  type ManufacturingSnapshot,
} from "../../../packages/contracts/manufacturing";
import { api, db, type Client } from "../harness";
import { expectCommand } from "../approval-fixtures";
import { timeRequest } from "../time-fixtures";
import { payrollUser } from "./payroll";
import { FinanceFlow, saved } from "./finance-flow";

export const manufacturingPath = "/api/manufacturing";
export type MakeInput = ManufacturingCommand extends infer T
  ? T extends ManufacturingCommand
    ? Omit<T, "requestId" | "orgId">
    : never
  : never;
export type FactoryUser = Awaited<ReturnType<typeof payrollUser>>;
export const manufacturedConflict = {
  status: 409,
  code: "MANUFACTURING_CONFLICT",
};
export const invalidManufacturing = {
  status: 400,
  code: "INVALID_MANUFACTURING_INPUT",
};
export const reusedManufacturing = {
  status: 409,
  code: "IDEMPOTENCY_KEY_REUSED",
  message: "같은 요청 ID의 내용이 다릅니다.",
};
export const factoryClient = (client: Client) =>
  process.env.AX_RECORD_SIDE === "rust" && !client.direct
    ? api.via("rust", client)
    : client;
export async function executeManufacturing(
  client: Client,
  body: unknown,
  race?: string,
) {
  return saved.parse(
    await timeRequest(
      factoryClient(client),
      manufacturingPath,
      body,
      race ? { "x-ax-test-race": race } : undefined,
    ),
  );
}
export async function savedManufacturing(
  actor: FactoryUser,
  body: unknown,
  result: { id: string },
) {
  const parsed = manufacturingCommand.parse(body);
  const audit = await expectCommand(
    actor.actorId,
    "manufacturing." + parsed.action,
    parsed.requestId,
    parsed,
    result,
  );
  expect(audit.changed_fields).toEqual([parsed.action]);
}

const id = z.uuid(),
  quantity = z.string().regex(/^-?\d+\.\d{6}$/);
const master = saved.extend({ code: z.string(), orgId: id });
const location = master.extend({ name: z.string() });
const leg = z.strictObject({ itemId: id, warehouseId: id, quantity });
const createdAt = z.iso.datetime();
const snapshot = z.strictObject({
  orgId: id.nullable(),
  valuationActive: z.boolean(),
  organizations: z.array(saved.extend({ name: z.string() })),
  items: z.array(location.extend({ unit: z.string() })),
  warehouses: z.array(
    location.extend({
      custodySupplierId: id.nullable(),
      quarantine: z.boolean(),
    }),
  ),
  boms: z.array(
    master.extend({
      productId: id,
      materials: z.array(z.strictObject({ itemId: id, quantity: z.string() })),
    }),
  ),
  orders: z.array(
    master.extend({
      planId: id.nullable(),
      bomId: id,
      sourceId: id,
      targetId: id,
      quantity,
      completed: quantity,
      rowVersion: z.int(),
      mes: z.enum(["RELEASED", "CLOSED"]).nullable(),
    }),
  ),
  balances: z.array(leg),
  movements: z.array(
    leg.extend({
      id,
      entryId: id,
      kind: z.string(),
      orderId: id.nullable(),
      purchaseReceiptId: id.nullable(),
      salesDeliveryId: id.nullable(),
      createdAt,
    }),
  ),
  purchaseReceipts: z.array(
    saved.extend({
      itemId: id.nullable(),
      code: z.string(),
      name: z.string(),
      unit: z.string(),
      quantity: z.int(),
      location: z.string(),
    }),
  ),
  standards: z.array(
    master.extend({
      itemId: id,
      checks: z.array(
        z.looseObject({
          code: z.string(),
          name: z.string(),
          kind: z.enum(["VISUAL", "MEASURED"]),
        }),
      ),
    }),
  ),
  productionRecords: z.array(
    saved.extend({ orderId: id, itemId: id, quantity, createdAt }),
  ),
  inspections: z.array(
    saved.extend({
      entryId: id,
      standardId: id,
      passed: z.boolean(),
      createdAt,
      findings: z.array(
        z.strictObject({
          code: z.string(),
          value: z.string(),
          note: z.string(),
          passed: z.boolean(),
        }),
      ),
    }),
  ),
  workCenters: z.array(location),
  routings: z.array(
    master.extend({
      bomId: id,
      operations: z.array(
        z.strictObject({ workCenterId: id, name: z.string() }),
      ),
    }),
  ),
  jobCards: z.array(
    saved.extend({
      orderId: id,
      routingId: id,
      workCenterId: id,
      ordinal: z.int(),
      name: z.string(),
      startedAt: createdAt.nullable(),
      completedAt: createdAt.nullable(),
    }),
  ),
  hasNext: z.boolean(),
});
export async function manufacturingSnapshot(
  c: Client,
  org?: string,
  page = 1,
): Promise<ManufacturingSnapshot> {
  const query = org
    ? "?" + new URLSearchParams({ orgId: org, page: String(page) })
    : "";
  return snapshot.parse(
    await timeRequest(factoryClient(c), manufacturingPath + query),
  ) as ManufacturingSnapshot;
}

export class Factory {
  readonly org = "a" + randomUUID().slice(1);
  readonly other = randomUUID();
  readonly employee = randomUUID();
  readonly reviewer = randomUUID();
  readonly users: FactoryUser[] = [];
  flow!: FinanceFlow;
  private owns = false;
  constructor(readonly tag: "MFG82" | "MFH82") {}
  async setup() {
    const orderNo = this.tag === "MFG82" ? 82000001 : 82000002;
    const occupied = await db.query(
      `select 'org' from organizations where id=any($1) or code=any($2)
      union all select 'employee' from employees where employee_no=any($2)
      union all select 'purchase_order' from purchase_orders where number=$3`,
      [[this.org, this.other], [this.tag + "A", this.tag + "B"], orderNo],
    );
    expect(occupied.rows, "생산 시험 키 충돌").toEqual([]);
    await db.query(
      "insert into organizations(id,code,name) values($1,$2,'생산 검사 조직'),($3,$4,'다른 생산 조직')",
      [this.org, this.tag + "A", this.other, this.tag + "B"],
    );
    this.owns = true;
    await db.query(
      `insert into employees(id,org_id,employee_no,name,hire_date)
     values ($1,$2,$3,'구매 신청자','2025-01-01'),($4,$2,$5,'구매 결재자','2025-01-01')`,
      [this.employee, this.org, this.tag + "A", this.reviewer, this.tag + "B"],
    );
    const user = await this.login(
      "manager",
      "PRODUCTION_MANAGER",
      this.employee,
    );
    this.flow = new FinanceFlow(this.org, user.actorId, []);
    await this.flow.purchase(
      this.employee,
      orderNo,
      this.tag === "MFG82" ? 5 : 100,
    );
    return user;
  }
  async login(key: string, role: string, employee?: string) {
    const user = await payrollUser(
      "api-" + this.tag.toLowerCase() + "-" + key,
      role,
      role === "PLATFORM_ADMIN" ? "ALL" : "ORG",
      this.org,
      employee,
    );
    this.users.push(user);
    return user;
  }
  async clear() {
    if (!this.owns) return;
    const org = [this.org];
    const lots = "select id from inventory_lots where org_id=$1";
    await db.query(
      `delete from inventory_lot_links where source_lot_id in (${lots})`,
      org,
    );
    await db.query(
      `delete from inventory_lot_movements where lot_id in (${lots})`,
      org,
    );
    await db.query(
      `delete from inventory_lot_openings where lot_id in (${lots})`,
      org,
    );
    await db.query("delete from inventory_lots where org_id=$1", org);
    await db.query("delete from inventory_lot_tracking where org_id=$1", org);
    await db.query(
      "delete from manufacturing_inspections where entry_id in(select id from stock_entries where org_id=$1)",
      org,
    );
    if (this.flow) {
      await db.query("delete from approval_steps where request_id=$1", [
        this.flow.approval,
      ]);
      await this.flow.clear();
    }
    await db.query(
      "delete from manufacturing_job_cards where order_id in (select id from manufacturing_orders where org_id=$1)",
      org,
    );
    await db.query("delete from manufacturing_orders where org_id=$1", org);
    await db.query("delete from manufacturing_routings where org_id=$1", org);
    await db.query(
      "delete from manufacturing_work_centers where org_id=$1",
      org,
    );
    await db.query("delete from manufacturing_boms where org_id=$1", org);
    await db.query(
      "delete from manufacturing_quality_standards where org_id=$1",
      org,
    );
    await db.query("delete from manufacturing_items where org_id=$1", org);
    await db.query("delete from manufacturing_warehouses where org_id=$1", org);
    const ids = this.users.map((user) => user.actorId);
    await db.query("delete from command_results where actor_id=any($1)", [ids]);
    // 공통 api.cleanup이 로그인 계정을 정리하기 전에 조직 및 사원 외래 키를 해제한다.
    await db.query("delete from app_users where id=any($1) and org_id=$2", [
      ids,
      this.org,
    ]);
    await db.query("delete from employees where id=any($1) and org_id=$2", [
      [this.employee, this.reviewer],
      this.org,
    ]);
    await db.query("delete from organizations where id=any($1)", [
      [this.org, this.other],
    ]);
  }
}

// 실제 응답, 재전송과 감사 대조를 마친 시험 품목과 창고만 참조 행이 생기기 전에 정렬한다.
export function orderedMaster(org: string) {
  const ids = Array.from({ length: 16 }, () => randomUUID()).sort();
  return async (
    action: "item" | "warehouse",
    created: string,
    code: string,
  ) => {
    const id = ids.shift()!;
    const sql =
      action === "item"
        ? "update manufacturing_items set id=$1 where org_id=$2 and id=$3 and code=$4"
        : "update manufacturing_warehouses set id=$1 where org_id=$2 and id=$3 and code=$4";
    expect((await db.query(sql, [id, org, created, code])).rowCount).toBe(1);
    return { id };
  };
}

// 동일 수불의 복수 행을 재현 가능하게 정렬한다. 해당 조직의 원본과 로트 연결을 한 문장에서 갱신한다.
export async function orderMovements(org: string) {
  await db.query(
    `with legs as (
     select m.id,(case when m.quantity<0 then 'a' else 'b' end || substr(m.id::text,2))::uuid as stable
      from stock_movements m join stock_entries e on e.id=m.entry_id
      where e.org_id=$1 and e.kind in ('PRODUCTION','TRANSFER')
    ), moved as (
     update stock_movements m set id=l.stable from legs l where m.id=l.id and l.id<>l.stable returning l.id as old_id,m.id
    ) update inventory_lot_movements x set movement_id=m.id from moved m where x.movement_id=m.old_id`,
    [org],
  );
}
