import { describe, expect, it } from "vitest";
import { salesTaxInvoiceCommand } from "../../packages/contracts/sales-tax-invoice";
import {
  expectedTaxInvoiceVat,
  planTaxInvoiceAmendment,
  taxInvoiceChainWithin,
  taxInvoiceReconciliation,
  taxInvoiceVat,
} from "../../packages/core/sales-tax-invoice";

const chain = (supply: bigint, vat: bigint) => ({ supply, vat });

describe("세금계산서 부가세", () => {
  it("공급가액의 10%에서 원 미만을 0 방향으로 버린다", () => {
    expect(taxInvoiceVat(200n)).toBe(20n);
    expect(taxInvoiceVat(205n)).toBe(20n);
    expect(taxInvoiceVat(209n)).toBe(20n);
    expect(taxInvoiceVat(9n)).toBe(0n);
    expect(taxInvoiceVat(0n)).toBe(0n);
    expect(taxInvoiceVat(-5n)).toBe(0n);
    expect(taxInvoiceVat(-15n)).toBe(-1n);
    expect(taxInvoiceVat(-200n)).toBe(-20n);
  });

  it("청구 부가세에서 크레딧별 부가세를 차감해 기대 부가세를 만든다", () => {
    expect(expectedTaxInvoiceVat(200n, [])).toBe(20n);
    expect(expectedTaxInvoiceVat(200n, [50n])).toBe(15n);
    expect(expectedTaxInvoiceVat(200n, [5n])).toBe(20n);
    expect(expectedTaxInvoiceVat(205n, [15n, 15n])).toBe(18n);
  });
});

describe("수정세금계산서 금액", () => {
  it("환입은 연결 크레딧 금액만큼 음수로 만들고 남은 공급가액을 넘지 않는다", () => {
    expect(
      planTaxInvoiceAmendment({
        reason: "RETURN",
        chain: chain(200n, 20n),
        cap: 200n,
        creditAmount: 50n,
      }),
    ).toEqual({
      ok: true,
      rows: [{ supply: -50n, vat: -5n, corrected: false }],
    });
    expect(
      planTaxInvoiceAmendment({
        reason: "RETURN",
        chain: chain(30n, 3n),
        cap: 200n,
        creditAmount: 50n,
      }),
    ).toMatchObject({ ok: false });
    expect(
      planTaxInvoiceAmendment({
        reason: "RETURN",
        chain: chain(200n, 20n),
        cap: 200n,
      }),
    ).toMatchObject({ ok: false });
  });

  it("계약 해제는 남은 공급가액과 부가세를 그대로 음수로 취소한다", () => {
    expect(
      planTaxInvoiceAmendment({
        reason: "CONTRACT_CANCEL",
        chain: chain(195n, 20n),
        cap: 200n,
      }),
    ).toEqual({
      ok: true,
      rows: [{ supply: -195n, vat: -20n, corrected: false }],
    });
    expect(
      planTaxInvoiceAmendment({
        reason: "CONTRACT_CANCEL",
        chain: chain(0n, 0n),
        cap: 200n,
      }),
    ).toMatchObject({ ok: false });
  });

  it("공급가액 변동은 증감 모두 허용하되 0원 이상 청구 공급가액 이하로 제한한다", () => {
    expect(
      planTaxInvoiceAmendment({
        reason: "PRICE_CHANGE",
        chain: chain(200n, 20n),
        cap: 200n,
        supplyAmount: -30n,
      }),
    ).toEqual({
      ok: true,
      rows: [{ supply: -30n, vat: -3n, corrected: false }],
    });
    expect(
      planTaxInvoiceAmendment({
        reason: "PRICE_CHANGE",
        chain: chain(170n, 17n),
        cap: 200n,
        supplyAmount: 30n,
      }),
    ).toEqual({ ok: true, rows: [{ supply: 30n, vat: 3n, corrected: false }] });
    for (const supplyAmount of [0n, 1n, -201n])
      expect(
        planTaxInvoiceAmendment({
          reason: "PRICE_CHANGE",
          chain: chain(200n, 20n),
          cap: 200n,
          supplyAmount,
        }),
      ).toMatchObject({ ok: false });
  });

  it("착오 정정은 당초분 음수와 정정분 양수 두 장을 만들어 합계를 유지한다", () => {
    expect(
      planTaxInvoiceAmendment({
        reason: "ERROR_CORRECTION",
        chain: chain(195n, 20n),
        cap: 200n,
      }),
    ).toEqual({
      ok: true,
      rows: [
        { supply: -195n, vat: -20n, corrected: false },
        { supply: 195n, vat: 20n, corrected: true },
      ],
    });
  });

  it("누적 공급가액은 0원 이상 청구 공급가액 이하만 허용한다", () => {
    expect(taxInvoiceChainWithin(chain(0n, 0n), 200n)).toBe(true);
    expect(taxInvoiceChainWithin(chain(200n, 20n), 200n)).toBe(true);
    expect(taxInvoiceChainWithin(chain(-1n, 0n), 200n)).toBe(false);
    expect(taxInvoiceChainWithin(chain(201n, 20n), 200n)).toBe(false);
    expect(taxInvoiceChainWithin(chain(100n, -1n), 200n)).toBe(false);
  });
});

describe("세금계산서 대사", () => {
  it("발행분 합계를 청구와 크레딧 기준 기대값과 비교한다", () => {
    expect(
      taxInvoiceReconciliation({
        invoiceSupply: 200n,
        credits: [50n],
        issued: chain(150n, 15n),
      }),
    ).toEqual({
      expectedSupply: 150n,
      expectedVat: 15n,
      supplyDifference: 0n,
      vatDifference: 0n,
      status: "MATCHED",
    });
    expect(
      taxInvoiceReconciliation({
        invoiceSupply: 200n,
        credits: [50n],
        issued: chain(200n, 20n),
      }),
    ).toMatchObject({
      supplyDifference: 50n,
      vatDifference: 5n,
      status: "MISMATCH",
    });
    expect(
      taxInvoiceReconciliation({
        invoiceSupply: 200n,
        credits: [],
        issued: chain(0n, 0n),
      }),
    ).toMatchObject({ status: "MISSING", supplyDifference: -200n });
  });
});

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
