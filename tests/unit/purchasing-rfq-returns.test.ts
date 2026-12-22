import { describe, expect, it } from "vitest";
import {
  purchaseReturnCommand,
  type PurchaseReturnCommand,
} from "../../packages/contracts/purchase-return";
import { rfqCommand, rfqCreate } from "../../packages/contracts/purchasing-rfq";

describe("견적 요청 계약", () => {
  const id = "00000000-0000-4000-8000-000000000001";
  const other = "00000000-0000-4000-8000-000000000002";
  it("공급사는 서로 다른 2곳 이상이어야 한다", () => {
    expect(
      rfqCreate.safeParse({ requestId: id, approvalId: id, supplierIds: [id] })
        .success,
    ).toBe(false);
    expect(
      rfqCreate.safeParse({
        requestId: id,
        approvalId: id,
        supplierIds: [id, id],
      }).success,
    ).toBe(false);
    expect(
      rfqCreate.safeParse({
        requestId: id,
        approvalId: id,
        supplierIds: [id, other],
      }).success,
    ).toBe(true);
  });
  it("견적 단가는 1원 이상 정수, 납기는 0~365일이다", () => {
    const base = {
      action: "quote",
      requestId: id,
      rowVersion: 1,
      supplierId: id,
      validUntil: "2026-12-31",
    };
    const line = { sourceLineId: id, unitPrice: "100", leadTimeDays: 7 };
    expect(rfqCommand.safeParse({ ...base, lines: [line] }).success).toBe(true);
    for (const bad of [
      { ...line, unitPrice: "0" },
      { ...line, unitPrice: "10.5" },
      { ...line, leadTimeDays: 366 },
      { ...line, leadTimeDays: -1 },
    ])
      expect(rfqCommand.safeParse({ ...base, lines: [bad] }).success).toBe(
        false,
      );
  });
});

describe("구매 반품 계약", () => {
  it("반품 수량은 양의 정수이고 로트 배부는 중복 없이 입력한다", () => {
    const id = "00000000-0000-4000-8000-000000000001";
    const lot = "00000000-0000-4000-8000-000000000003";
    const base: PurchaseReturnCommand = {
      requestId: id,
      receiptId: id,
      quantity: 2,
      reason: "불량",
    };
    expect(purchaseReturnCommand.safeParse(base).success).toBe(true);
    expect(
      purchaseReturnCommand.safeParse({ ...base, quantity: 0 }).success,
    ).toBe(false);
    expect(
      purchaseReturnCommand.safeParse({ ...base, quantity: 1.5 }).success,
    ).toBe(false);
    expect(
      purchaseReturnCommand.safeParse({
        ...base,
        lotAllocations: [
          { lotId: lot, quantity: "1" },
          { lotId: lot, quantity: "1" },
        ],
      }).success,
    ).toBe(false);
  });
});
