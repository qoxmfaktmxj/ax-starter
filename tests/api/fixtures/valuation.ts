import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { expect } from "vitest";
import { z } from "zod";
import type { InventoryValuationSnapshot } from "../../../packages/contracts/inventory-valuation";
import { api, db, expectUpstream, type Client } from "../harness";
import { timeRequest } from "../time-fixtures";
import { saved } from "./finance-flow";

export const valuationPath = "/api/manufacturing/valuation";
export const operation = "manufacturing.valuation.open";
export const valuationFields = ["reference", "openingJournalId", "balances"];
const id = z.uuid();
const option = saved.extend({ code: z.string(), name: z.string() });
const stock = { itemId: id, warehouseId: id, quantity: z.string() };
const snapshot = z.strictObject({
  organizations: z.array(saved.extend({ name: z.string() })),
  orgId: id.nullable(),
  items: z.array(option.extend({ unit: z.string() })),
  warehouses: z.array(option),
  active: z.boolean(),
  canOpen: z.boolean(),
  openedAt: z.iso.datetime().nullable(),
  openingJournalId: id.nullable(),
  reference: z.string().nullable(),
  totalAmount: z.string(),
  hasNext: z.boolean(),
  accounts: z.array(option.extend({ type: z.string(), balance: z.string() })),
  openingJournals: z.array(
    saved.extend({
      accountId: id,
      number: z.string().regex(/^JV-\d{8,}$/),
      postingDate: z.iso.date(),
      amount: z.string(),
    }),
  ),
  balances: z.array(
    z.strictObject({
      ...stock,
      amount: z.string().nullable(),
      unitCost: z.string().nullable(),
    }),
  ),
  entries: z.array(
    z.strictObject({
      ...stock,
      movementId: id,
      entryId: id,
      kind: z.string(),
      amount: z.string(),
      reference: z.string().nullable(),
      inputUnitCost: z.string().nullable(),
      createdAt: z.iso.datetime(),
      journalId: id.nullable(),
    }),
  ),
});
const direct = (c: Client) =>
  process.env.AX_RECORD_SIDE === "rust" ? api.via("rust", c) : c;
export async function readInventoryValuation(
  c: Client,
  orgId: string,
  page = 1,
) {
  return snapshot.parse(
    await timeRequest(
      direct(c),
      valuationPath + "?" + new URLSearchParams({ orgId, page: String(page) }),
    ),
  ) as InventoryValuationSnapshot;
}
export async function openInventoryValuation(
  c: Client,
  body: unknown,
  race?: string,
) {
  return saved.parse(
    await timeRequest(
      direct(c),
      valuationPath,
      body,
      race ? { "x-ax-test-race": race } : undefined,
    ),
  );
}

// 기존 소문자 키만 선점한다. 대문자 요청이 같은 잠금을 쓰는 경우에만 대기자가 보인다.
export async function openBehindInventoryLock(
  c: Client,
  body: { orgId: string },
) {
  const lock = await db.connect();
  let pending: Promise<PromiseSettledResult<{ id: string }>[]> | undefined;
  try {
    await lock.query("begin");
    const { rows } = await lock.query(
      "select pg_backend_pid() as pid, pg_advisory_xact_lock(hashtextextended($1,0))",
      ["inventory:" + body.orgId.toLowerCase()],
    );
    pending = Promise.allSettled([openInventoryValuation(c, body)]);
    await expect
      .poll(
        async () => {
          const waiting = await db.query(
            `select exists (
           select 1 from pg_stat_activity
           where $1::int=any(pg_blocking_pids(pid)) and wait_event='advisory'
         ) as blocked`,
            [rows[0].pid],
          );
          return waiting.rows[0].blocked;
        },
        { timeout: 5000 },
      )
      .toBe(true);
  } finally {
    try {
      await lock.query("rollback");
    } finally {
      lock.release();
      // 대기 확인이 실패해도 처리 중인 요청보다 시험 데이터가 먼저 삭제되지 않게 한다.
      await pending;
    }
  }
  const [opened] = await pending;
  if (opened.status === "rejected") throw opened.reason;
  return opened.value;
}

// 아직 이관하지 않은 생산, 판매, 외주도 Caddy를 통해 실제로 호출한다.
// 발급 번호가 섞인 연계 응답은 별도 기록에 상태와 해시만 남기며 요청 헤더와 본문은 저장하지 않는다.
let logFile: string | undefined;
export async function linked(c: Client, path: string, body?: unknown) {
  const method = body === undefined ? "GET" : "POST";
  const res = await c.request(method, path, body, {}, () => true);
  const upstream = res.headers["x-ax-upstream"];
  if (!logFile) {
    const dir = join(
      process.env.AX_RECORD_ROOT ?? "output/api-record",
      process.env.AX_RECORD_SIDE ?? "next",
    );
    mkdirSync(dir, { recursive: true });
    const suite = basename(
      expect.getState().testPath ?? "inventory-valuation.test.ts",
      ".test.ts",
    );
    logFile = join(dir, suite + "-linked.jsonl");
    writeFileSync(logFile, "");
  }
  const digest = (input: unknown) =>
    createHash("sha256").update(JSON.stringify(input)).digest("hex");
  appendFileSync(
    logFile,
    JSON.stringify({
      method,
      path: path.split("?")[0],
      status: res.status,
      upstream,
      requestHash: digest([path, body]),
      responseHash: digest(res.body),
    }) + "\n",
  );
  expectUpstream(res, path);
  if (res.status !== 200) {
    const error = z
      .object({
        code: z.string(),
        message: z.string(),
        correlationId: z.uuid(),
      })
      .parse(res.body);
    throw Object.assign(new Error(error.message), error, {
      status: res.status,
      body: res.body,
    });
  }
  return res.body;
}

export async function valuationAccounts(prefix: string) {
  const keys = [
    "inventoryAccountId",
    "receivedNotBilledAccountId",
    "cogsAccountId",
    "adjustmentAccountId",
    "priceVarianceAccountId",
  ] as const;
  const types = ["ASSET", "LIABILITY", "EXPENSE", "EXPENSE", "EXPENSE"];
  const codes = keys.map((_, i) => prefix + i);
  const result = await db.query<{ code: string; id: string }>(
    `insert into finance_accounts(code,name,type)
    select code,'검사 계정 '||code,kind from unnest($1::text[],$2::text[]) t(code,kind) returning code,id`,
    [codes, types],
  );
  const mapping = {} as Record<(typeof keys)[number], string>;
  for (const [i, k] of keys.entries())
    mapping[k] = result.rows.find((r) => r.code === codes[i])!.id;
  return mapping;
}

export async function clearValuation(org: string) {
  await db.query("delete from inventory_valuation_movements where org_id=$1", [
    org,
  ]);
  await db.query("delete from inventory_valuation_openings where org_id=$1", [
    org,
  ]);
  await db.query("delete from inventory_valuation_balances where org_id=$1", [
    org,
  ]);
  await db.query("delete from inventory_valuation_settings where org_id=$1", [
    org,
  ]);
}

// DB가 발급한 UUID 순으로 정렬되는 잔액을 비교한다. 외래 키가 생기기 전에 시험 조직의 품목/창고만 순서를 정한다.
export function manufacturingWriter(org: string) {
  const ids = Array.from({ length: 6 }, () => randomUUID()).sort();
  return async (c: Client, body: Record<string, unknown>) => {
    const row = saved.parse(await linked(c, "/api/manufacturing", body));
    if (body.action !== "item" && body.action !== "warehouse") return row;
    const id = ids.shift()!;
    const sql =
      body.action === "item"
        ? "update manufacturing_items set id=$1 where id=$2 and org_id=$3 and code=$4"
        : "update manufacturing_warehouses set id=$1 where id=$2 and org_id=$3 and code=$4";
    expect((await db.query(sql, [id, row.id, org, body.code])).rowCount).toBe(
      1,
    );
    return { id };
  };
}

// 한 수불에 딸린 입출고 두 행의 정렬 키만 고정한다. 로트와 판매 반품이 참조하는 단일 수불 행은 바꾸지 않는다.
export async function orderLegs(org: string) {
  const { rows } = await db.query(
    `with legs as (
      select m.id, (case when m.quantity<0 then 'a' else 'b' end || substr(m.id::text,2))::uuid as new_id
      from stock_movements m join stock_entries e on e.id=m.entry_id where e.org_id=$1
        and e.kind in ('TRANSFER','PRODUCTION','SUBCONTRACT_SEND','SUBCONTRACT_RECEIPT')
    ), moved as (
      update stock_movements m set id=l.new_id from legs l
      where m.id=l.id and m.id<>l.new_id returning l.id as old_id,m.id
    ), changed as (
      update inventory_valuation_movements v set movement_id=m.id from moved m
      where v.org_id=$1 and v.movement_id=m.old_id returning v.movement_id
    ) select (select count(*) from moved) as moved,(select count(*) from changed) as changed`,
    [org],
  );
  expect(rows[0].changed).toBe(rows[0].moved);
}
