// 부적합 명령 계약과 조회 조건의 Zod 결과를 Rust 단위 시험 fixture로 채집한다.
// 사용법: pnpm exec tsx scripts/nonconformance-zod-vectors.ts
// crates/ops/tests/fixtures/nonconformance-zod.json을 쓴다. DB, 네트워크, 비밀값을 쓰지 않는다. 모든 값은 가상 값이다.
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { nonconformanceCommand } from "../packages/contracts/nonconformance";

const u = "a0000000-0000-4000-8000-000000000001";
const v = "a0000000-0000-4000-8000-000000000002";
const base = { requestId: u, orgId: u };
const target = {
  ...base,
  nonconformanceId: v,
  rowVersion: 1,
  quantity: " 2.5 ",
  reason: " 치수 ",
};
const create = {
  ...base,
  action: "create",
  code: " NC-1 ",
  inspectionId: u,
  warehouseId: u,
  quarantineWarehouseId: v,
  quantity: "1",
  reason: "외관",
};
const lot = { code: "L-1", manufacturedOn: "2026-01-01" };
const bodies: unknown[] = [
  null,
  {},
  { action: "close" },
  { action: "create" },
  create,
  { ...create, lotId: v, extra: 1 },
  { ...create, code: "", lotId: "x", quantity: "0", reason: "" },
  { ...create, quantity: "1234567890123" },
  { ...target, action: "rework", code: "RW", components: [] },
  {
    ...target,
    action: "rework",
    code: "RW",
    components: [{ itemId: u, warehouseId: v, quantity: "1" }],
    lotAllocations: [
      { itemId: u, warehouseId: v, direction: "OUT", quantity: "1", lotId: v },
    ],
  },
  {
    ...target,
    action: "rework",
    code: "RW",
    components: Array(21).fill({ itemId: u, warehouseId: v, quantity: "1" }),
  },
  {
    ...target,
    action: "rework",
    components: [{ itemId: "x", warehouseId: v, quantity: "0" }],
    lotAllocations: [
      {
        itemId: u,
        warehouseId: v,
        direction: "IN",
        quantity: "1",
        newLot: { ...lot, expiresOn: "2025-01-01" },
      },
    ],
  },
  {
    ...target,
    action: "rework",
    code: "RW",
    components: "x",
    lotAllocations: null,
  },
  {
    ...base,
    action: "reinspect",
    dispositionId: u,
    rowVersion: 2,
    standardId: v,
    readings: [{ code: "A", value: "PASS", note: "" }],
  },
  {
    ...base,
    action: "reinspect",
    dispositionId: "x",
    rowVersion: 0,
    standardId: v,
    readings: [],
  },
  {
    ...base,
    action: "reinspect",
    dispositionId: u,
    rowVersion: 1.5,
    readings: [{ code: "", value: "", note: 1 }],
  },
  { ...target, action: "scrap" },
  { ...target, action: "scrap", lossAccountId: v },
  { ...target, action: "scrap", lossAccountId: "x", rowVersion: "1" },
  { ...target, action: "release" },
  { action: "release", quantity: "1" },
];
const queries: Record<string, string>[] = [
  {},
  { orgId: u },
  { orgId: "x" },
  { orgId: u.toUpperCase() },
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
  commands: bodies.map((body) => ({
    body,
    ...run(nonconformanceCommand, body),
  })),
  queries: queries.map((q) => ({
    query: params(q).toString(),
    ...run(z.uuid().nullable(), params(q).get("orgId")),
  })),
};
writeFileSync(
  fileURLToPath(
    new URL(
      "../crates/ops/tests/fixtures/nonconformance-zod.json",
      import.meta.url,
    ),
  ),
  `${JSON.stringify(out, null, 2)}\n`,
);
