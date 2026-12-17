// 판매, 세금계산서 계약의 Zod 결과를 Rust 단위 시험 fixture로 채집한다.
// 사용법: pnpm exec tsx scripts/sales-zod-vectors.ts
// crates/sales/tests/fixtures/sales-zod.json을 쓴다. DB, 네트워크, 비밀값을 쓰지 않는다. 모든 값은 가상 값이다.
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { salesCommand, salesQuery } from "../packages/contracts/sales";
import {
  salesTaxInvoiceCommand,
  salesTaxInvoiceQuery,
} from "../packages/contracts/sales-tax-invoice";
const u = "a0000000-0000-4000-8000-000000000001";
const v = "a0000000-0000-4000-8000-000000000002";
const sales = [
  null,
  [],
  "x",
  {},
  { action: "nope" },
  { action: "customer" },
  { action: "customer", requestId: "bad", orgId: u, code: " ab c ", name: "" },
  {
    action: "customer",
    requestId: u,
    orgId: u,
    code: "a".repeat(30),
    name: "x".repeat(121),
  },
  {
    action: "customer",
    requestId: u,
    orgId: u,
    code: "  ",
    name: "n",
    extra: 1,
  },
  {
    action: "opportunity",
    requestId: u,
    orgId: u,
    customerId: 1,
    ownerId: null,
    title: " ",
  },
  {
    action: "opportunity.update",
    requestId: u,
    orgId: u,
    sourceId: u,
    ownerId: u,
    rowVersion: 0,
    stage: "OPEN",
  },
  {
    action: "opportunity.update",
    requestId: u,
    orgId: u,
    sourceId: u,
    ownerId: u,
    rowVersion: 1,
    stage: "LOST",
  },
  {
    action: "opportunity.update",
    requestId: u,
    orgId: u,
    sourceId: u,
    ownerId: u,
    rowVersion: 1,
    stage: "OPEN",
    lossReason: "x",
  },
  {
    action: "opportunity.update",
    requestId: u,
    orgId: u,
    sourceId: u,
    ownerId: u,
    rowVersion: 1.5,
    stage: "X",
  },
  { action: "quotation", requestId: u, orgId: u, sourceId: u, lines: [] },
  {
    action: "quotation",
    requestId: u,
    orgId: u,
    sourceId: u,
    lines: [
      { itemId: u, quantity: "0", unitPrice: "01" },
      { itemId: u, quantity: "1", unitPrice: "1" },
    ],
  },
  {
    action: "quotation",
    requestId: u,
    orgId: u,
    sourceId: u,
    lines: [
      { itemId: u, quantity: "1", unitPrice: "1" },
      { itemId: u, quantity: "2", unitPrice: "1" },
    ],
  },
  { action: "quotation", requestId: u, orgId: u, sourceId: u, lines: "x" },
  { action: "order", requestId: u, orgId: u },
  { action: "delivery", requestId: u, orgId: u, sourceId: u },
  {
    action: "delivery",
    requestId: u,
    orgId: u,
    sourceId: u,
    warehouseId: u,
    lines: [{ itemId: u, quantity: "1", x: 1 }],
  },
  {
    action: "delivery",
    requestId: u,
    orgId: u,
    sourceId: u,
    warehouseId: u,
    lines: [
      { itemId: u, quantity: "1" },
      { itemId: u, quantity: "2" },
    ],
  },
  {
    action: "delivery",
    requestId: u,
    orgId: u,
    sourceId: u,
    warehouseId: u,
    lotAllocations: [
      { itemId: u, warehouseId: u, direction: "OUT", quantity: "-1" },
    ],
  },
  { action: "invoice", requestId: u, orgId: u, sourceId: u, lines: [] },
  {
    action: "return",
    requestId: u,
    orgId: u,
    sourceId: u,
    warehouseId: u,
    reason: " ",
    lines: [],
  },
  {
    action: "return",
    requestId: u,
    orgId: u,
    sourceId: u,
    warehouseId: u,
    reason: "r",
    lines: [
      { itemId: u, quantity: "1", invoiceId: null },
      { itemId: u, quantity: "1", invoiceId: null },
    ],
  },
  {
    action: "return",
    requestId: u,
    orgId: u,
    sourceId: u,
    warehouseId: u,
    reason: "r",
    lines: [{ itemId: u, quantity: "1" }],
  },
  {
    action: "return",
    requestId: u,
    orgId: u,
    sourceId: u,
    warehouseId: u,
    reason: "r",
    lines: [{ itemId: u, quantity: "1", invoiceId: null }],
    lotAllocations: [
      { itemId: u, warehouseId: u, direction: "OUT", quantity: "0", lotId: v },
    ],
  },
];
const buyer = { registrationNo: "1234567890", name: "n", representative: "r" };
const tax = [
  null,
  {},
  { action: "nope" },
  { action: "create" },
  {
    action: "create",
    requestId: u,
    orgId: u,
    invoiceId: u,
    issueDate: "0000-01-01",
    buyer: { ...buyer, registrationNo: "12" },
  },
  {
    action: "create",
    requestId: u,
    orgId: u,
    invoiceId: u,
    issueDate: "2026-02-30",
    buyer: { ...buyer, x: 1 },
  },
  { action: "amend", requestId: u, orgId: u, originalId: u, reason: "RETURN" },
  {
    action: "amend",
    requestId: u,
    orgId: u,
    originalId: u,
    reason: "ERROR_CORRECTION",
    issueDate: "2026-01-01",
  },
  {
    action: "amend",
    requestId: u,
    orgId: u,
    originalId: u,
    reason: "PRICE_CHANGE",
    issueDate: "2026-01-01",
    supplyAmount: "0",
  },
  { action: "amend", requestId: u, orgId: u, originalId: u, reason: "BAD" },
  { action: "issue", requestId: u, orgId: u, id: u, rowVersion: 0 },
  {
    action: "transmit",
    requestId: u,
    orgId: u,
    id: u,
    rowVersion: 1,
    approvalNo: "a--b",
  },
  {
    action: "transmit",
    requestId: u,
    orgId: u,
    id: u,
    rowVersion: 1,
    approvalNo: "a".repeat(31),
  },
  { action: "cancel", requestId: u, orgId: u, id: "x", rowVersion: "1" },
];
const queries: Record<string, Record<string, string>[]> = {
  sales: [
    {},
    { page: "0" },
    { page: "10001" },
    { page: "abc" },
    { page: "1.5" },
    { orgId: "x" },
    { opportunity: "BAD" },
    { page: "" },
  ],
  tax: [
    { mismatch: "0" },
    { page: "-1", mismatch: "1" },
    { orgId: u.toUpperCase(), page: " 2 " },
  ],
  returns: [{}, { orgId: u }, { orgId: "x", deliveryId: v }],
};
// apps/web/app/api/sales/returns/route.ts의 조회 조건과 같다.
const returnQuery = z.object({ orgId: z.uuid(), deliveryId: z.uuid() });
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
  sales: sales.map((body) => ({ body, ...run(salesCommand, body) })),
  tax: tax.map((body) => ({ body, ...run(salesTaxInvoiceCommand, body) })),
  salesQuery: queries.sales.map((q) => ({
    query: query(q),
    ...run(salesQuery, q),
  })),
  taxQuery: queries.tax.map((q) => ({
    query: query(q),
    ...run(salesTaxInvoiceQuery, q),
  })),
  returnQuery: queries.returns.map((q) => ({
    query: query(q),
    ...run(returnQuery, q),
  })),
};
writeFileSync(
  fileURLToPath(
    new URL("../crates/sales/tests/fixtures/sales-zod.json", import.meta.url),
  ),
  `${JSON.stringify(out, null, 2)}\n`,
);
