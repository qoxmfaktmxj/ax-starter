import { z } from "zod";

export const financeAccountTypes = [
  "ASSET",
  "LIABILITY",
  "EQUITY",
  "INCOME",
  "EXPENSE",
] as const;
export type FinanceAccountType = (typeof financeAccountTypes)[number];
export const financeMoney = z
  .string()
  .regex(
    /^(0|[1-9]\d{0,15})$/,
    "금액은 16자리 이하의 원 단위 정수로 입력하세요.",
  );
const financeDate = z.iso
  .date()
  .refine((date) => !date.startsWith("0000-"), "유효한 연도를 입력하세요.");
const identifiers = {
  id: z.uuid(),
  rowVersion: z.int().positive(),
  requestId: z.uuid(),
};
const revision = z.union([
  z.object({ id: identifiers.id, rowVersion: identifiers.rowVersion }),
  z.object({
    id: z.undefined().optional(),
    rowVersion: z.undefined().optional(),
  }),
]);
export const financeAccountSave = z
  .object({
    requestId: identifiers.requestId,
    code: z
      .string()
      .trim()
      .regex(/^[0-9]{3,12}$/, "계정코드는 숫자 3~12자리로 입력하세요."),
    name: z.string().trim().min(1).max(100),
    type: z.enum(financeAccountTypes),
    active: z.boolean(),
    isBank: z.boolean().optional(),
  })
  .and(revision);
export const financeLine = z.object({
  accountId: z.uuid(),
  debit: financeMoney,
  credit: financeMoney,
});
export type FinanceLine = z.infer<typeof financeLine>;
export const financeJournalSave = z
  .object({
    requestId: identifiers.requestId,
    postingDate: financeDate,
    description: z.string().trim().min(1).max(200),
    lines: z.array(financeLine).min(2).max(100),
  })
  .and(revision);
export const financeJournalPost = z.object(identifiers);
export const financeReportFilter = z
  .object({
    from: financeDate,
    to: financeDate,
    accountId: z.uuid().optional(),
    page: z.coerce.number().int().min(1).max(10000).default(1),
  })
  .refine(
    ({ from, to }) => from <= to,
    "조회 시작일은 종료일보다 늦을 수 없습니다.",
  );
export type FinanceAccount = Omit<
  z.infer<typeof financeAccountSave>,
  "requestId" | "id" | "rowVersion" | "isBank"
> & {
  id: string;
  rowVersion: number;
  isBank: boolean;
  inventoryControlled?: boolean;
};
export type FinanceJournal = Omit<
  z.infer<typeof financeJournalSave>,
  "requestId" | "id" | "rowVersion"
> & {
  id: string;
  number: string;
  rowVersion: number;
  status: "DRAFT" | "POSTED";
};
export type FinanceLedgerLine = FinanceLine & {
  id: string;
  accountCode: string;
  accountName: string;
  number: string;
  postingDate: string;
  description: string;
};
export type FinanceTrialAmounts = {
  openingDebit: string;
  openingCredit: string;
  debit: string;
  credit: string;
  closingDebit: string;
  closingCredit: string;
};
export type FinanceTrialRow = FinanceTrialAmounts & {
  id: string;
  code: string;
  name: string;
  type: FinanceAccountType;
};
export type FinanceStatementGroup = {
  accounts: { id: string; code: string; name: string; balance: string }[];
  total: string;
};
export type FinanceStatements = {
  groups: Record<FinanceAccountType, FinanceStatementGroup>;
  priorEarnings: string;
  periodEarnings: string;
  totalEquity: string;
  liabilitiesAndEquity: string;
  difference: string;
};
export type FinanceReports = {
  ledger: FinanceLedgerLine[];
  trial: FinanceTrialRow[];
  totals: FinanceTrialAmounts;
  statements: FinanceStatements;
  hasNext: boolean;
};
export type FinanceWorkspace = {
  accounts: FinanceAccount[];
  journals: FinanceJournal[];
  hasNext: boolean;
};

export const financePurchaseInvoice = z.object({
  requestId: z.uuid(),
  receiptId: z.uuid(),
  accountId: z.uuid().optional(),
  reference: z.string().trim().min(1).max(100),
  postingDate: financeDate,
  unitPrice: financeMoney,
});
export const financeSettle = financeJournalPost.extend({
  postingDate: financeDate,
  amount: financeMoney,
  description: z.string().trim().min(1).max(200),
});
export type FinanceOpenItem = {
  id: string;
  side: "AR" | "AP";
  reference: string;
  partyName: string;
  postingDate: string;
  number: string;
  amount: string;
  paid: string;
  credited: string;
  balance: string;
  rowVersion: number;
};
export type FinanceOpenItems = { rows: FinanceOpenItem[]; hasNext: boolean };

const positiveFinanceMoney = financeMoney.refine(
  (value) => value !== "0",
  "0원보다 큰 금액을 입력하세요.",
);
export const financeIssueCredit = z.object({
  requestId: z.uuid(),
  returnLineId: z.uuid(),
  quantity: z.string().regex(/^[1-9]\d{0,5}$/),
  postingDate: financeDate,
  description: z.string().trim().min(1).max(200),
});
export const financeAllocateCredit = financeJournalPost.extend({
  invoiceId: z.uuid(),
  invoiceRowVersion: z.int().positive(),
  amount: positiveFinanceMoney,
  postingDate: financeDate,
});
export const financeRefundCredit = financeJournalPost.extend({
  bankAccountId: z.uuid(),
  amount: positiveFinanceMoney,
  postingDate: financeDate,
  description: z.string().trim().min(1).max(200),
});
export type FinanceCreditSource = {
  id: string;
  returnNumber: string;
  invoiceId: string;
  invoiceNumber: string;
  customer: string;
  itemCode: string;
  itemName: string;
  remainingQuantity: string;
  unitPrice: string;
  earliestDate: string;
};
export type FinanceCreditRow = {
  id: string;
  returnNumber: string;
  invoiceId: string;
  invoiceNumber: string;
  customer: string;
  customerId: string;
  number: string;
  postingDate: string;
  quantity: string;
  amount: string;
  allocated: string;
  refunded: string;
  balance: string;
  rowVersion: number;
};
export type FinanceCreditWorkspace = {
  sources: FinanceCreditSource[];
  credits: FinanceCreditRow[];
  invoices: (FinanceOpenItem & { customerId: string })[];
  banks: { id: string; code: string; name: string }[];
  receivableTotal: string;
  creditTotal: string;
  netReceivable: string;
  ledgerReceivable: string;
  reconciliationDifference: string;
};
export type FinanceReceipt = {
  id: string;
  orderNumber: string;
  supplier: string;
  itemName: string;
  quantity: number;
  receivedDate: string;
  valuationStatus: "LEGACY" | "WAITING" | "VALUED";
  valuationAmount: string | null;
  valuationDate: string | null;
};
export type FinanceReceipts = { rows: FinanceReceipt[]; hasNext: boolean };
export type FinanceSettlement = {
  id: string;
  number: string;
  postingDate: string;
  description: string;
  amount: string;
};

export const financeMonth = z
  .string()
  .regex(
    /^(?!0000)\d{4}-(0[1-9]|1[0-2])$/,
    "회계기간을 YYYY-MM 형식으로 선택하세요.",
  );
export const financeReviewPeriod = z.object({
  month: financeMonth,
  requestId: z.uuid(),
});
export const financeClosePeriod = financeReviewPeriod.extend({
  rowVersion: z.int().positive(),
});
export type FinancePeriodEvidence = {
  journalCount: number;
  ledgerCount: number;
  debit: string;
  credit: string;
  accounts: { code: string; debit: string; credit: string }[];
};
export type FinancePeriod = {
  month: string;
  status: "OPEN" | "REVIEWED" | "CLOSED";
  draftCount: number;
  current: FinancePeriodEvidence;
  reviewed: FinancePeriodEvidence | null;
  reviewedBy: string | null;
  reviewedAt: string | null;
  closedBy: string | null;
  closedAt: string | null;
  rowVersion: number | null;
  canClose: boolean;
};

export const financeBankDirections = ["DEPOSIT", "WITHDRAWAL"] as const;
export type FinanceBankDirection = (typeof financeBankDirections)[number];
export const financeBankSave = z.object({
  accountId: z.uuid(),
  requestId: z.uuid(),
  transactionDate: financeDate,
  reference: z.string().trim().min(1).max(100),
  direction: z.enum(financeBankDirections),
  amount: financeMoney.refine(
    (value) => value !== "0",
    "거래 금액은 0원보다 커야 합니다.",
  ),
});
export const financeBankMatch = financeJournalPost.extend({
  ledgerId: z.uuid(),
});
export const financeBankFilter = z
  .object({
    accountId: z.uuid(),
    from: financeDate,
    to: financeDate,
    page: z.coerce.number().int().min(1).max(10000).default(1),
  })
  .refine(
    ({ from, to }) => from <= to,
    "조회 시작일은 종료일보다 늦을 수 없습니다.",
  );
export type FinanceBankTransaction = {
  id: string;
  accountId: string;
  transactionDate: string;
  reference: string;
  direction: FinanceBankDirection;
  amount: string;
  ledgerId: string | null;
  journalNumber: string | null;
  postingDate: string | null;
  matchedAt: string | null;
  rowVersion: number;
};
export type FinanceBankSummary = {
  deposit: string;
  withdrawal: string;
  net: string;
  count: number;
};
export type FinanceBankWorkspace = {
  rows: FinanceBankTransaction[];
  hasNext: boolean;
  bankUnmatched: FinanceBankSummary;
  ledgerUnmatched: FinanceBankSummary;
  ledgerBalance: string;
  difference: string;
};
export type FinanceBankCandidate = {
  id: string;
  number: string;
  postingDate: string;
  description: string;
  ordinal: number;
  debit: string;
  credit: string;
};
export type FinanceBankCandidates = {
  rows: FinanceBankCandidate[];
  hasNext: boolean;
};
