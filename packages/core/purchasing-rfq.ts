import type { RfqLine, RfqQuoteLine } from "../contracts/purchasing-rfq";

type Quote = { id: string; validUntil: string; lines: RfqQuoteLine[] };
export type QuoteComparison = {
  lowestTotal: string | null;
  quotes: {
    id: string;
    total: string;
    expired: boolean;
    lowest: boolean;
    leadTimeDays: number;
    amounts: string[];
  }[];
  lines: { sourceLineId: string; lowestQuoteIds: string[] }[];
};

// 견적은 요청 행을 빠짐없이 한 번씩 포함한다. 유효기한 당일까지 선정할 수 있다.
export function compareQuotes(
  lines: RfqLine[],
  quotes: Quote[],
  today: string,
): QuoteComparison {
  const priced = quotes.map((quote) => {
    const byLine = new Map(quote.lines.map((row) => [row.sourceLineId, row]));
    if (
      byLine.size !== quote.lines.length ||
      quote.lines.length !== lines.length ||
      lines.some((line) => !byLine.has(line.sourceLineId))
    )
      throw new Error("견적 행이 요청 행과 일치하지 않습니다.");
    const rows = lines.map((line) => byLine.get(line.sourceLineId)!);
    const amounts = rows.map(
      (row, index) => BigInt(row.unitPrice) * BigInt(lines[index].quantity),
    );
    return {
      id: quote.id,
      rows,
      total: amounts.reduce((sum, value) => sum + value, 0n),
      expired: quote.validUntil < today,
      leadTimeDays: Math.max(0, ...rows.map((row) => row.leadTimeDays)),
      amounts,
    };
  });
  const valid = priced.filter((row) => !row.expired);
  const lowest = valid.length
    ? valid.reduce(
        (min, row) => (row.total < min ? row.total : min),
        valid[0].total,
      )
    : null;
  return {
    lowestTotal: lowest === null ? null : lowest.toString(),
    quotes: priced.map((row) => ({
      id: row.id,
      total: row.total.toString(),
      expired: row.expired,
      lowest: !row.expired && row.total === lowest,
      leadTimeDays: row.leadTimeDays,
      amounts: row.amounts.map(String),
    })),
    lines: lines.map((line, index) => {
      const prices = valid.map((row) => BigInt(row.rows[index].unitPrice));
      const min = prices.length
        ? prices.reduce((a, b) => (b < a ? b : a))
        : null;
      return {
        sourceLineId: line.sourceLineId,
        lowestQuoteIds: valid
          .filter((_, n) => prices[n] === min)
          .map((row) => row.id),
      };
    }),
  };
}

export function quoteSelection(
  comparison: QuoteComparison,
  quoteId: string,
  reason: string | undefined,
):
  | { ok: true }
  | { ok: false; code: "NOT_FOUND" | "EXPIRED" | "REASON_REQUIRED" } {
  const quote = comparison.quotes.find((row) => row.id === quoteId);
  if (!quote) return { ok: false, code: "NOT_FOUND" };
  if (quote.expired) return { ok: false, code: "EXPIRED" };
  if (quote.total !== comparison.lowestTotal && !reason?.trim())
    return { ok: false, code: "REASON_REQUIRED" };
  return { ok: true };
}

// 원 입고 평가액을 누적 반품 수량 비례로 반올림하고 이미 반환한 금액을 차감한다.
export function receiptReturnCost(
  valued: string,
  received: number,
  before: number,
  quantity: number,
) {
  const amount = BigInt(valued);
  const total = BigInt(received);
  const share = (n: number) => (2n * amount * BigInt(n) + total) / (2n * total);
  return (share(before + quantity) - share(before)).toString();
}

// variance는 양수면 가격차이 대변, 음수면 차변이다.
export function purchaseReturnPostings(input: {
  quantity: number;
  receiptCost: string;
  inventoryRelief: string;
  invoiceUnitPrice: string | null;
  invoiceOpen: string | null;
}) {
  const clearing = BigInt(input.receiptCost);
  const stock = {
    clearing: input.receiptCost,
    inventory: input.inventoryRelief,
    variance: (clearing - BigInt(input.inventoryRelief)).toString(),
  };
  if (input.invoiceUnitPrice === null || input.invoiceOpen === null)
    return { stock, debitNote: null };
  const payable = BigInt(input.invoiceUnitPrice) * BigInt(input.quantity);
  const open = BigInt(input.invoiceOpen);
  return {
    stock,
    debitNote: {
      payable: payable.toString(),
      clearing: input.receiptCost,
      variance: (payable - clearing).toString(),
      applied: (payable < open ? payable : open).toString(),
    },
  };
}
