import { describe, expect, it } from "vitest";
import {
  purchaseReturnCommand,
  type PurchaseReturnCommand,
} from "../../packages/contracts/purchase-return";
import { rfqCommand, rfqCreate } from "../../packages/contracts/purchasing-rfq";
import {
  compareQuotes,
  purchaseReturnPostings,
  quoteSelection,
  receiptReturnCost,
} from "../../packages/core/purchasing-rfq";

const lineA = "00000000-0000-4000-8000-00000000000a";
const lineB = "00000000-0000-4000-8000-00000000000b";
const lines = [
  { sourceLineId: lineA, quantity: 10 },
  { sourceLineId: lineB, quantity: 4 },
];
const quote = (
  id: string,
  validUntil: string,
  a: [string, number],
  b: [string, number],
) => ({
  id,
  validUntil,
  lines: [
    { sourceLineId: lineA, unitPrice: a[0], leadTimeDays: a[1] },
    { sourceLineId: lineB, unitPrice: b[0], leadTimeDays: b[1] },
  ],
});

describe("공급사 견적 비교", () => {
  const quotes = [
    quote("q1", "2026-12-31", ["100", 7], ["500", 3]),
    quote("q2", "2026-12-31", ["90", 14], ["600", 10]),
    quote("q3", "2026-12-01", ["80", 5], ["400", 5]),
  ];
  const result = compareQuotes(lines, quotes, "2026-12-11");

  it("유효기한 내 견적 중 합계 최저가와 품목별 최저 단가를 표시한다", () => {
    expect(result.quotes).toEqual([
      {
        id: "q1",
        total: "3000",
        expired: false,
        lowest: true,
        leadTimeDays: 7,
        amounts: ["1000", "2000"],
      },
      {
        id: "q2",
        total: "3300",
        expired: false,
        lowest: false,
        leadTimeDays: 14,
        amounts: ["900", "2400"],
      },
      {
        id: "q3",
        total: "2400",
        expired: true,
        lowest: false,
        leadTimeDays: 5,
        amounts: ["800", "1600"],
      },
    ]);
    // 만료 견적(q3)은 최저가 판단에서 제외한다.
    expect(result.lowestTotal).toBe("3000");
    expect(
      result.quotes.filter((row) => row.lowest).map((row) => row.id),
    ).toEqual(["q1"]);
    expect(result.lines).toEqual([
      { sourceLineId: lineA, lowestQuoteIds: ["q2"] },
      { sourceLineId: lineB, lowestQuoteIds: ["q1"] },
    ]);
  });

  it("최저가 동률은 모두 최저가로 본다", () => {
    const tied = compareQuotes(
      lines,
      [
        quote("a", "2026-12-31", ["100", 1], ["500", 1]),
        quote("b", "2026-12-31", ["150", 1], ["375", 1]),
      ],
      "2026-12-11",
    );
    expect(tied.quotes.map((row) => row.lowest)).toEqual([true, true]);
    expect(tied.lowestTotal).toBe("3000");
  });

  it("유효기한 당일은 선정할 수 있고 최저가가 아니면 사유가 필요하다", () => {
    const today = compareQuotes(
      lines,
      [
        quote("a", "2026-12-11", ["100", 1], ["500", 1]),
        quote("b", "2026-12-31", ["110", 1], ["500", 1]),
      ],
      "2026-12-11",
    );
    expect(quoteSelection(today, "a", "")).toEqual({ ok: true });
    expect(quoteSelection(today, "b", "  ")).toEqual({
      ok: false,
      code: "REASON_REQUIRED",
    });
    expect(quoteSelection(today, "b", "납기 우선")).toEqual({ ok: true });
    expect(quoteSelection(result, "q3", "단가 최저")).toEqual({
      ok: false,
      code: "EXPIRED",
    });
    expect(quoteSelection(result, "missing", "")).toEqual({
      ok: false,
      code: "NOT_FOUND",
    });
  });

  it("견적은 요청 행을 빠짐없이 한 번씩 포함해야 한다", () => {
    expect(() =>
      compareQuotes(
        lines,
        [{ id: "x", validUntil: "2026-12-31", lines: [quotes[0].lines[0]] }],
        "2026-12-11",
      ),
    ).toThrow();
  });
});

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

describe("구매 반품 원가와 전표", () => {
  it("입고 평가액을 누적 반품 수량 비례로 나눠 합계가 원 평가액과 같다", () => {
    expect(receiptReturnCost("100", 3, 0, 1)).toBe("33");
    expect(receiptReturnCost("100", 3, 1, 1)).toBe("34");
    expect(receiptReturnCost("100", 3, 2, 1)).toBe("33");
    expect(receiptReturnCost("1000", 10, 0, 3)).toBe("300");
    expect(receiptReturnCost("1000", 10, 3, 7)).toBe("700");
  });

  it("청구 후 반품은 채무 감소, 원 평가액 환원과 가격차이를 함께 기록한다", () => {
    // 10개 입고 단가 100원, 청구 단가 110원, 3개 반품
    expect(
      purchaseReturnPostings({
        quantity: 3,
        receiptCost: "300",
        inventoryRelief: "300",
        invoiceUnitPrice: "110",
        invoiceOpen: "1100",
      }),
    ).toEqual({
      stock: { clearing: "300", inventory: "300", variance: "0" },
      debitNote: {
        payable: "330",
        clearing: "300",
        variance: "30",
        applied: "330",
      },
    });
  });

  it("미청구 반품은 재고 전표만 만들고 지급 후 반품은 미결 잔액까지만 상계한다", () => {
    expect(
      purchaseReturnPostings({
        quantity: 2,
        receiptCost: "200",
        inventoryRelief: "200",
        invoiceUnitPrice: null,
        invoiceOpen: null,
      }),
    ).toEqual({
      stock: { clearing: "200", inventory: "200", variance: "0" },
      debitNote: null,
    });
    expect(
      purchaseReturnPostings({
        quantity: 3,
        receiptCost: "300",
        inventoryRelief: "290",
        invoiceUnitPrice: "90",
        invoiceOpen: "100",
      }),
    ).toEqual({
      stock: { clearing: "300", inventory: "290", variance: "10" },
      debitNote: {
        payable: "270",
        clearing: "300",
        variance: "-30",
        applied: "100",
      },
    });
  });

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
