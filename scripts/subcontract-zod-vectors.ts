// 외주 명령 계약과 조회 조건의 Zod 결과를 Rust 단위 시험 fixture로 채집한다.
// 사용법: pnpm exec tsx scripts/subcontract-zod-vectors.ts
// crates/ops/tests/fixtures/subcontract-zod.json을 쓴다. DB, 네트워크, 비밀값을 쓰지 않는다. 모든 값은 가상 값이다.
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import {
  subcontractCommand,
  subcontractQuery,
} from "../packages/contracts/subcontract";

const u = "a0000000-0000-4000-8000-000000000001";
const v = "a0000000-0000-4000-8000-000000000002";
const base = { orgId: u, requestId: v, quantity: " 2.50 " };
const order = {
  ...base,
  action: "order",
  supplierId: u,
  bomId: v,
  sourceId: u,
  targetId: v,
};
const move = { ...base, action: "send", orderId: u, rowVersion: 1 };
const lot = {
  itemId: u,
  warehouseId: v,
  direction: "IN",
  quantity: "1",
  newLot: { code: "L-1", manufacturedOn: "2026-01-01" },
};
const bodies: unknown[] = [
  null,
  [],
  {},
  { action: "close" },
  { action: "order" },
  { action: "send" },
  order,
  { ...order, orgId: u.toUpperCase(), extra: 1 },
  { ...order, quantity: "0", supplierId: "x", targetId: 1 },
  { ...order, quantity: "1234567890123" },
  { ...order, quantity: "1.1234567" },
  move,
  { ...move, action: "receive", lotAllocations: [] },
  {
    ...move,
    lotAllocations: [
      lot,
      { ...lot, direction: "OUT", newLot: undefined, lotId: v },
    ],
  },
  { ...move, rowVersion: 0 },
  { ...move, rowVersion: 1.5, orderId: "x" },
  { ...move, rowVersion: "1", lotAllocations: null },
  { ...move, lotAllocations: Array(301).fill(lot) },
  { ...move, lotAllocations: [{ ...lot, direction: "UP", quantity: "-1" }] },
  { action: "receive", quantity: 1 },
];
const queries: Record<string, string>[] = [
  {},
  { orgId: u },
  { orgId: "x" },
  { orgId: "" },
  { page: "2" },
  { page: "" },
  { page: "0" },
  { page: "10001" },
  { page: "1.5" },
  { page: "abc" },
  { page: " 3 " },
  { page: "0x10" },
  { page: "1e3" },
  { orgId: u.toUpperCase(), page: "2", extra: "1" },
];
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
const params = (q: Record<string, string>) => new URLSearchParams(q);
const out = {
  commands: bodies.map((body) => ({ body, ...run(subcontractCommand, body) })),
  queries: queries.map((q) => ({
    query: params(q).toString(),
    ...run(subcontractQuery, Object.fromEntries(params(q))),
  })),
};
writeFileSync(
  fileURLToPath(
    new URL(
      "../crates/ops/tests/fixtures/subcontract-zod.json",
      import.meta.url,
    ),
  ),
  `${JSON.stringify(out, null, 2)}\n`,
);
