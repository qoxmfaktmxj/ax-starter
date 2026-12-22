import { describe, expect, it } from "vitest";
import { salesTaxInvoiceCommand } from "../../packages/contracts/sales-tax-invoice";

describe("세금계산서 명령 계약", () => {
  const base = {
    requestId: "8f0e2b4c-1a2b-4c3d-8e4f-0a1b2c3d4e5f",
    orgId: "11111111-1111-4111-8111-111111111111",
  };
  const buyer = {
    registrationNo: "1234567890",
    name: "가상 거래처",
    representative: "가상 대표",
    address: "가상시 가상로 1",
  };
  it("사업자등록번호는 숫자 10자리만 받는다", () => {
    const create = {
      ...base,
      action: "create",
      invoiceId: base.requestId,
      issueDate: "2026-12-01",
      buyer,
    };
    expect(salesTaxInvoiceCommand.safeParse(create).success).toBe(true);
    expect(
      salesTaxInvoiceCommand.safeParse({
        ...create,
        buyer: { ...buyer, registrationNo: "123-45-67890" },
      }).success,
    ).toBe(false);
  });
  it("사유별 필수 입력을 검사한다", () => {
    const amend = {
      ...base,
      action: "amend",
      originalId: base.requestId,
    };
    const ok = (body: object) =>
      salesTaxInvoiceCommand.safeParse({ ...amend, ...body }).success;
    expect(ok({ reason: "RETURN", issueDate: "2026-12-02" })).toBe(false);
    expect(
      ok({
        reason: "RETURN",
        issueDate: "2026-12-02",
        creditId: base.requestId,
      }),
    ).toBe(true);
    expect(ok({ reason: "CONTRACT_CANCEL", issueDate: "2026-12-02" })).toBe(
      true,
    );
    expect(ok({ reason: "PRICE_CHANGE", issueDate: "2026-12-02" })).toBe(false);
    expect(
      ok({
        reason: "PRICE_CHANGE",
        issueDate: "2026-12-02",
        supplyAmount: "-30",
      }),
    ).toBe(true);
    expect(
      ok({
        reason: "PRICE_CHANGE",
        issueDate: "2026-12-02",
        supplyAmount: "0",
      }),
    ).toBe(false);
    expect(ok({ reason: "ERROR_CORRECTION" })).toBe(false);
    expect(ok({ reason: "ERROR_CORRECTION", buyer })).toBe(true);
    expect(
      ok({ reason: "ERROR_CORRECTION", buyer, issueDate: "2026-12-02" }),
    ).toBe(false);
  });
  it("승인번호는 전송 완료 기록에서만 직접 입력한다", () => {
    const transmit = {
      ...base,
      action: "transmit",
      id: base.requestId,
      rowVersion: 2,
    };
    expect(
      salesTaxInvoiceCommand.safeParse({ ...transmit, approvalNo: "" }).success,
    ).toBe(true);
    expect(
      salesTaxInvoiceCommand.safeParse({
        ...transmit,
        approvalNo: "20261201-10000000-00000001",
      }).success,
    ).toBe(true);
    expect(
      salesTaxInvoiceCommand.safeParse({ ...transmit, approvalNo: "가상" })
        .success,
    ).toBe(false);
  });
});
