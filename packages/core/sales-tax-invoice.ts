import type {
  TaxInvoiceAmendReason,
  TaxInvoiceReconciliationStatus,
} from "../contracts/sales-tax-invoice";

export type TaxInvoiceChain = { supply: bigint; vat: bigint };

// 공급가액의 10%에서 원 미만은 0 방향으로 버린다. 음수 수정분도 같은 절댓값 규칙을 쓴다.
export function taxInvoiceVat(supply: bigint) {
  const vat = (supply < 0n ? -supply : supply) / 10n;
  return supply < 0n ? -vat : vat;
}

// 청구 1장에 원 세금계산서 1장, 반품 크레딧마다 환입 수정 1장을 발행한다는 기준의 기대 부가세.
export function expectedTaxInvoiceVat(
  invoiceSupply: bigint,
  credits: bigint[],
) {
  return credits.reduce(
    (sum, credit) => sum + taxInvoiceVat(-credit),
    taxInvoiceVat(invoiceSupply),
  );
}

export function taxInvoiceChainWithin(chain: TaxInvoiceChain, cap: bigint) {
  return chain.supply >= 0n && chain.supply <= cap && chain.vat >= 0n;
}

type Planned = { supply: bigint; vat: bigint; corrected: boolean };
export function planTaxInvoiceAmendment(input: {
  reason: TaxInvoiceAmendReason;
  chain: TaxInvoiceChain;
  cap: bigint;
  creditAmount?: bigint;
  supplyAmount?: bigint;
}): { ok: true; rows: Planned[] } | { ok: false; message: string } {
  const { chain } = input;
  const fail = (message: string) => ({ ok: false as const, message });
  const single = (supply: bigint, vat = taxInvoiceVat(supply)) => {
    const after = { supply: chain.supply + supply, vat: chain.vat + vat };
    return taxInvoiceChainWithin(after, input.cap)
      ? { ok: true as const, rows: [{ supply, vat, corrected: false }] }
      : fail("수정 후 공급가액은 0원 이상, 청구 공급가액 이하여야 합니다.");
  };
  if (input.reason === "RETURN") {
    if (!input.creditAmount || input.creditAmount <= 0n)
      return fail("환입은 연결할 반품 크레딧을 선택하세요.");
    if (input.creditAmount > chain.supply)
      return fail("환입 금액이 남은 공급가액을 초과합니다.");
    return single(-input.creditAmount);
  }
  if (input.reason === "PRICE_CHANGE") {
    if (!input.supplyAmount) return fail("변동 공급가액을 입력하세요.");
    return single(input.supplyAmount);
  }
  if (chain.supply <= 0n) return fail("취소할 공급가액이 남아 있지 않습니다.");
  // 계약 해제와 착오 정정은 처음 발급한 내용대로 음(-)의 표시로 취소한다.
  if (input.reason === "CONTRACT_CANCEL")
    return single(-chain.supply, -chain.vat);
  return {
    ok: true,
    rows: [
      { supply: -chain.supply, vat: -chain.vat, corrected: false },
      { supply: chain.supply, vat: chain.vat, corrected: true },
    ],
  };
}

export function taxInvoiceReconciliation(input: {
  invoiceSupply: bigint;
  credits: bigint[];
  issued: TaxInvoiceChain;
}): {
  expectedSupply: bigint;
  expectedVat: bigint;
  supplyDifference: bigint;
  vatDifference: bigint;
  status: TaxInvoiceReconciliationStatus;
} {
  const expectedSupply = input.credits.reduce(
    (sum, credit) => sum - credit,
    input.invoiceSupply,
  );
  const expectedVat = expectedTaxInvoiceVat(input.invoiceSupply, input.credits);
  const supplyDifference = input.issued.supply - expectedSupply;
  const vatDifference = input.issued.vat - expectedVat;
  return {
    expectedSupply,
    expectedVat,
    supplyDifference,
    vatDifference,
    status:
      supplyDifference === 0n && vatDifference === 0n
        ? "MATCHED"
        : input.issued.supply === 0n && input.issued.vat === 0n
          ? "MISSING"
          : "MISMATCH",
  };
}
