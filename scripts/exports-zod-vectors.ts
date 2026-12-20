// 출력 요청 계약(exportRequest)의 Zod 결과와 요청 해시를 Rust 단위 시험 fixture로 채집한다.
// 사용법: pnpm exec tsx scripts/exports-zod-vectors.ts
// crates/groupware/tests/fixtures/exports-zod.json을 쓴다. DB, 네트워크, 비밀값을 쓰지 않는다. 모든 값은 가상 값이다.
// 해시는 packages/server/exports/service.ts requestExport의 payloadHash와 같은 식이다.
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { exportRequest } from "../packages/contracts/exports";

const u = "a0000000-0000-4000-8000-000000000001";
const v = "a0000000-0000-4000-8000-000000000002";
const base = { requestId: u, format: "xlsx" };
const ids = Array.from(
  { length: 100 },
  (_, index) =>
    `a0000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
);
const bodies: unknown[] = [
  null,
  [],
  "x",
  {},
  base,
  { ...base, query: {} },
  { ...base, format: "pdf", selectedIds: [u, v] },
  { ...base, requestId: u.toUpperCase(), selectedIds: [v.toUpperCase()] },
  { ...base, query: {}, selectedIds: [u] },
  { ...base, query: {}, selectedIds: [u], extra: 1 },
  { ...base, query: {}, extra: 1 },
  { ...base, extra: 1, other: 2 },
  { ...base, query: null },
  { ...base, query: [] },
  { ...base, query: "x" },
  { ...base, selectedIds: null },
  { ...base, selectedIds: "x" },
  { ...base, selectedIds: [] },
  { ...base, selectedIds: ids },
  { ...base, selectedIds: [...ids, u] },
  { ...base, selectedIds: ["x", 1, u] },
  { ...base, selectedIds: ["x"], query: {} },
  { ...base, selectedIds: [1], query: {} },
  { ...base, requestId: "x", format: "csv", selectedIds: [u] },
  { requestId: 1, format: null },
  { ...base, format: "XLSX", query: {} },
  {
    ...base,
    query: {
      filters: { status: "LEAVE", name: "가상", employeeNo: "E-1", orgId: v },
      sort: [{ direction: "desc", field: "name" }],
      limit: 20,
      offset: 40,
    },
  },
  { ...base, query: { filters: { orgId: "x" } } },
  { ...base, query: { filters: { orgId: "x" } }, selectedIds: [u] },
  { ...base, query: { offset: -1, limit: 0 }, selectedIds: [u] },
  { ...base, query: { offset: 1.5 }, selectedIds: [u] },
  { ...base, query: { filters: { status: "X" } }, selectedIds: [u] },
  { ...base, query: { filters: null } },
  { ...base, query: { extra: 1 }, selectedIds: [u] },
  { ...base, query: { sort: [{}, {}, {}] } },
  { ...base, query: { sort: [{ field: "x", direction: "up" }] } },
  { ...base, query: { filters: { name: "가".repeat(81) } } },
];

function hash(data: {
  format: string;
  query?: unknown;
  selectedIds?: string[];
}) {
  return createHash("sha256")
    .update(
      JSON.stringify({
        format: data.format,
        query: data.query,
        selectedIds: data.selectedIds,
      }),
    )
    .digest("hex");
}

const out = {
  requests: bodies.map((body) => {
    const r = exportRequest.safeParse(body);
    return r.success
      ? { body, ok: r.data, sha256: hash(r.data) }
      : {
          body,
          details: r.error.flatten(),
          issues: r.error.issues.map((i) => ({
            path: i.path,
            message: i.message,
          })),
        };
  }),
};
const target = new URL(
  "../crates/groupware/tests/fixtures/exports-zod.json",
  import.meta.url,
);
mkdirSync(fileURLToPath(new URL(".", target)), { recursive: true });
writeFileSync(fileURLToPath(target), `${JSON.stringify(out, null, 2)}\n`);
