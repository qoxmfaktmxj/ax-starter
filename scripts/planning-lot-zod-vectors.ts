// 생산계획과 LOT 계약, 조회 조건의 Zod 결과를 Rust 단위 시험 fixture로 채집한다.
// 사용법: pnpm exec tsx scripts/planning-lot-zod-vectors.ts
// crates/ops/tests/fixtures/planning-lot-zod.json을 쓴다. DB, 네트워크, 비밀값을 쓰지 않는다. 모든 값은 가상 값이다.
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { inventoryLotCommand } from "../packages/contracts/inventory-lot";
import { planningCommand } from "../packages/contracts/manufacturing-planning";

const u = "a0000000-0000-4000-8000-000000000001";
const v = "a0000000-0000-4000-8000-000000000002";
const base = { requestId: u, orgId: u };
const create = {
  ...base,
  action: "create",
  code: " P-1 ",
  sourceId: u,
  targetId: v,
};
const manual = { kind: "MANUAL", lines: [{ bomId: u, quantity: "1" }] };
const plans: unknown[] = [
  null,
  {},
  { action: "nope" },
  { action: "create" },
  { ...create, demand: manual },
  {
    ...create,
    demand: { ...manual, subassemblies: [{ itemId: u, bomId: v }] },
  },
  { ...create, code: "", demand: { kind: "X" } },
  { ...create, demand: "x" },
  { ...create, demand: { kind: "MANUAL", lines: [] } },
  {
    ...create,
    demand: { kind: "MANUAL", lines: [{ bomId: "x", quantity: "0" }] },
  },
  {
    ...create,
    demand: {
      kind: "MANUAL",
      lines: [{ bomId: u, quantity: "1234567890123" }],
    },
  },
  {
    ...create,
    demand: {
      kind: "MANUAL",
      lines: [{ bomId: u, quantity: " 1.5 ", routingId: v, extra: 1 }],
    },
  },
  { ...create, demand: { kind: "SALES", lines: [{ bomId: u, itemId: v }] } },
  { ...create, demand: { kind: "SALES", orderId: u, lines: [{ bomId: u }] } },
  {
    ...create,
    demand: {
      kind: "SALES",
      orderId: u,
      subassemblies: "x",
      lines: [{ bomId: u, itemId: v }],
    },
  },
  {
    ...create,
    demand: {
      kind: "MANUAL",
      subassemblies: Array(101).fill({ itemId: u, bomId: v }),
      lines: [{ bomId: u, quantity: "1" }],
    },
  },
  {
    ...create,
    demand: {
      kind: "MANUAL",
      lines: Array(31).fill({ bomId: u, quantity: "1" }),
    },
  },
  { ...base, action: "refresh", planId: u, rowVersion: 1 },
  { ...base, action: "convert", planId: "x", rowVersion: 0 },
  { ...base, action: "cancel", rowVersion: 1.5 },
  { action: "refresh", planId: u, rowVersion: "1" },
];
const lot = { code: "L-1", manufacturedOn: "2026-01-01" };
const open = {
  action: "open",
  orgId: u,
  requestId: u,
  itemId: v,
  reference: " 개시 ",
};
const lots: unknown[] = [
  null,
  {},
  { ...open, balances: [] },
  { ...open, action: "x", balances: [] },
  { ...open, reference: "", balances: "x" },
  { ...open, balances: [{ warehouseId: u, quantity: "1", lot }] },
  {
    ...open,
    balances: [
      {
        warehouseId: u,
        quantity: "1",
        lot: { ...lot, expiresOn: "2026-02-01" },
      },
    ],
  },
  {
    ...open,
    balances: [
      {
        warehouseId: u,
        quantity: "1",
        lot: { ...lot, expiresOn: "2025-12-31" },
      },
    ],
  },
  {
    ...open,
    balances: [
      {
        warehouseId: "x",
        quantity: "0",
        lot: { code: "", manufacturedOn: "0000-01-01" },
      },
    ],
  },
  {
    ...open,
    balances: [{ warehouseId: u, quantity: "1234567890123456789", lot: "x" }],
  },
  { ...open, balances: [{ warehouseId: u, quantity: "1" }] },
];
const queries: Record<string, string>[] = [
  {},
  { orgId: u },
  { orgId: "x" },
  { purpose: "nope", orgId: u },
  { purpose: "sales", orgId: u, sourceId: u, warehouseId: v },
  { purpose: "sales", orgId: u, sourceId: u, warehouseId: v, itemIds: "" },
  {
    purpose: "sales",
    orgId: u,
    sourceId: u,
    warehouseId: v,
    itemIds: `${u},x`,
  },
  {
    purpose: "sales",
    orgId: u,
    sourceId: u,
    warehouseId: v,
    itemIds: Array(21).fill(u).join(","),
  },
  { purpose: "sales", orgId: u },
  { purpose: "subcontractSend", orgId: u, orderId: v },
  { purpose: "subcontractReceive", orgId: u },
  { purpose: "manufacturing", orgId: u.toUpperCase() },
];
// apps/web/app/api/manufacturing/lots/options/route.ts의 조회 조건과 같다.
const optionsQuery = z.discriminatedUnion("purpose", [
  z.object({ purpose: z.literal("manufacturing"), orgId: z.uuid() }),
  z.object({
    purpose: z.literal("sales"),
    orgId: z.uuid(),
    sourceId: z.uuid(),
    warehouseId: z.uuid(),
    itemIds: z
      .string()
      .transform((value) => value.split(","))
      .pipe(z.array(z.uuid()).min(1).max(20))
      .optional(),
  }),
  z.object({
    purpose: z.enum(["subcontractSend", "subcontractReceive"]),
    orgId: z.uuid(),
    orderId: z.uuid(),
  }),
]);
function run(schema: z.ZodType, input: unknown) {
  const r = schema.safeParse(input);
  return r.success
    ? { ok: r.data }
    : {
        details: r.error.flatten(),
        issues: r.error.issues.map((i) => ({
          path: i.path,
          message: i.message,
        })),
      };
}
const query = (q: Record<string, string>) => new URLSearchParams(q).toString();
const out = {
  plans: plans.map((body) => ({ body, ...run(planningCommand, body) })),
  lots: lots.map((body) => ({ body, ...run(inventoryLotCommand, body) })),
  options: queries.map((q) => ({
    query: query(q),
    ...run(optionsQuery, { purpose: "manufacturing", ...q }),
  })),
};
writeFileSync(
  fileURLToPath(
    new URL(
      "../crates/ops/tests/fixtures/planning-lot-zod.json",
      import.meta.url,
    ),
  ),
  `${JSON.stringify(out, null, 2)}\n`,
);
