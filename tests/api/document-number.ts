// 업무 문서 번호의 접두어와 순번 자릿수를 한 곳에서 정한다.
// 번호 형식을 바꿀 때는 이 표만 고친다.
export const documentPrefixes = {
  approvalReceipt: "AX",
  journal: "JV",
  purchaseOrder: "PO",
  purchaseReturn: "PR",
  purchaseRfq: "RFQ",
  salesOpportunity: "OPP",
  salesQuotation: "QT",
  salesOrder: "SO",
  salesDelivery: "DN",
  salesInvoice: "SI",
  salesReturn: "SR",
  subcontract: "SC",
  taxInvoice: "TI",
} as const;

export type DocumentKind = keyof typeof documentPrefixes;

export const documentNumberDigits = 8;

export function documentNumber(
  kind: DocumentKind,
  sequence: bigint | number | string,
): string {
  return (
    documentPrefixes[kind] +
    "-" +
    String(sequence).padStart(documentNumberDigits, "0")
  );
}
