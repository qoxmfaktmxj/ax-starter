import { z } from "zod";

export const taxInvoiceStatuses = [
  "DRAFT",
  "ISSUED",
  "TRANSMITTED",
  "CANCELLED",
] as const;
export type TaxInvoiceStatus = (typeof taxInvoiceStatuses)[number];
// 부가가치세법 시행령 제70조 제1항 제1호, 제2호, 제3호, 제5호
export const taxInvoiceAmendReasons = [
  "RETURN",
  "CONTRACT_CANCEL",
  "PRICE_CHANGE",
  "ERROR_CORRECTION",
] as const;
export type TaxInvoiceAmendReason = (typeof taxInvoiceAmendReasons)[number];

const id = z.uuid();
const requestId = id;
const orgId = id;
const rowVersion = z.int().positive();
const issueDate = z.iso
  .date()
  .refine((date) => !date.startsWith("0000-"), "유효한 작성일자를 입력하세요.");
export const taxInvoiceBuyer = z.strictObject({
  registrationNo: z
    .string()
    .regex(/^\d{10}$/, "사업자등록번호는 숫자 10자리로 입력하세요."),
  name: z.string().trim().min(1).max(120),
  representative: z.string().trim().min(1).max(30),
  address: z.string().trim().max(150).default(""),
});
export type TaxInvoiceBuyer = z.infer<typeof taxInvoiceBuyer>;

const amend = z
  .object({
    action: z.literal("amend"),
    requestId,
    orgId,
    originalId: id,
    reason: z.enum(taxInvoiceAmendReasons),
    issueDate: issueDate.optional(),
    creditId: id.optional(),
    supplyAmount: z
      .string()
      .regex(
        /^-?[1-9]\d{0,15}$/,
        "변동 공급가액은 0이 아닌 원 단위 정수로 입력하세요.",
      )
      .optional(),
    buyer: taxInvoiceBuyer.optional(),
  })
  .refine(
    (input) =>
      input.reason === "ERROR_CORRECTION"
        ? !input.issueDate && Boolean(input.buyer)
        : Boolean(input.issueDate) && !input.buyer,
    "착오 정정은 정정할 공급받는자만, 그 밖의 사유는 작성일자를 입력하세요.",
  )
  .refine(
    (input) => (input.reason === "RETURN") === Boolean(input.creditId),
    "환입은 연결할 반품 크레딧을 선택하세요.",
  )
  .refine(
    (input) =>
      (input.reason === "PRICE_CHANGE") === Boolean(input.supplyAmount),
    "공급가액 변동은 증감할 금액을 입력하세요.",
  );

const transition = { requestId, orgId, id, rowVersion };
export const salesTaxInvoiceCommand = z.union([
  z.object({
    action: z.literal("create"),
    requestId,
    orgId,
    invoiceId: id,
    issueDate,
    buyer: taxInvoiceBuyer,
  }),
  amend,
  z.object({ action: z.literal("issue"), ...transition }),
  z.object({
    action: z.literal("transmit"),
    ...transition,
    approvalNo: z
      .string()
      .trim()
      .regex(
        /^(|[0-9A-Za-z]+(-[0-9A-Za-z]+){0,3})$/,
        "승인번호 형식을 확인하세요.",
      )
      .max(30)
      .default(""),
  }),
  z.object({ action: z.literal("cancel"), ...transition }),
]);
export type SalesTaxInvoiceCommand = z.infer<typeof salesTaxInvoiceCommand>;

export const salesTaxInvoiceQuery = z.object({
  orgId: id.optional(),
  page: z.coerce.number().int().min(1).max(10000).default(1),
  mismatch: z.enum(["1"]).optional(),
});

export type SalesTaxInvoice = {
  id: string;
  number: string;
  invoiceId: string;
  originalId: string | null;
  originalNumber: string | null;
  originalIssueDate: string | null;
  reason: TaxInvoiceAmendReason | null;
  creditId: string | null;
  status: TaxInvoiceStatus;
  issueDate: string;
  supplyAmount: string;
  vatAmount: string;
  totalAmount: string;
  buyer: TaxInvoiceBuyer;
  approvalNo: string;
  rowVersion: number;
};

export type TaxInvoiceReconciliationStatus = "MATCHED" | "MISSING" | "MISMATCH";

export type SalesTaxInvoiceRow = {
  invoiceId: string;
  invoiceNumber: string;
  customerName: string;
  invoiceDate: string;
  invoiceSupply: string;
  creditedSupply: string;
  expectedSupply: string;
  expectedVat: string;
  issuedSupply: string;
  issuedVat: string;
  draftCount: number;
  supplyDifference: string;
  vatDifference: string;
  status: TaxInvoiceReconciliationStatus;
};

export type SalesTaxInvoiceWorkspace = {
  orgId: string | null;
  organizations: { id: string; name: string }[];
  invoices: SalesTaxInvoiceRow[];
  taxInvoices: SalesTaxInvoice[];
  credits: {
    id: string;
    invoiceId: string;
    amount: string;
    postingDate: string;
    linkedTaxInvoiceId: string | null;
  }[];
  hasNext: boolean;
};
