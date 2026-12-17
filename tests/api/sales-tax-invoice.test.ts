import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { salesTaxInvoiceCommand as command } from "../../packages/contracts/sales-tax-invoice";
import { api, db } from "./harness";
import { request, denied, missing, org } from "./approval-fixtures";
import { expectInvalid } from "./fixtures/finance";

const path = "/api/sales/tax-invoices";
it("세금계산서 수정 사유와 승인번호의 입력 오류를 계약 순서대로 반환한다", async () => {
  const portal = await api.as("sales-manager");
  const seller =
    process.env.AX_RECORD_SIDE === "rust" ? api.via("rust", portal) : portal;
  const base = { requestId: randomUUID(), orgId: org };
  const issueDate = "2026-03-05";
  const amend = { ...base, action: "amend", originalId: randomUUID() };
  const buyer = {
    registrationNo: "1234567890",
    name: "가상 거래처",
    representative: "가상 대표",
  };
  const transition = { ...base, id: randomUUID(), rowVersion: 1 };
  for (const input of [
    {
      ...base,
      action: "create",
      invoiceId: randomUUID(),
      issueDate: "0000-03-05",
      buyer: { ...buyer, registrationNo: "1234" },
    },
    { ...amend, reason: "RETURN", issueDate },
    { ...amend, reason: "PRICE_CHANGE", issueDate, supplyAmount: "0" },
    { ...amend, reason: "ERROR_CORRECTION", buyer, issueDate },
    { ...transition, action: "issue", rowVersion: 0 },
    { ...transition, action: "transmit", approvalNo: "A--B" },
    { ...transition, action: "transmit", approvalNo: "1".repeat(31) },
    { ...transition, action: "cancel", rowVersion: 1.5 },
  ]) {
    await expectInvalid(request(seller, path, input), command, input);
  }
});

it("타 조직의 발행 요청과 권한 없는 계정을 거부하고 명령 결과를 남기지 않는다", async () => {
  const requestId = randomUUID();
  const input = command.parse({
    action: "issue",
    orgId: "22222222-2222-4222-8222-222222222222",
    id: randomUUID(),
    requestId,
    rowVersion: 1,
  });
  for (const [name, error] of [
    ["sales-manager", missing],
    ["org-manager", denied],
  ] as const) {
    const portal = await api.as(name);
    const client =
      process.env.AX_RECORD_SIDE === "rust" ? api.via("rust", portal) : portal;
    await expect(request(client, path, input)).rejects.toMatchObject(error);
  }
  const saved = await db.query(
    "select operation from command_results where operation='sales.taxInvoice.issue' and idempotency_key=$1",
    [requestId],
  );
  expect(saved.rows).toEqual([]);
});
