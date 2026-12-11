import { z } from "zod";

const payableDate = z.iso.date();
const amount = z.string().regex(/^(?:0|[1-9]\d{0,13})$/);
export const withholdingInputs = z
  .strictObject({
    taxableMonthly: amount,
    familyCount: z.number().int().min(1).max(1000),
    eligibleChildren: z.number().int().min(0).max(999),
    rate: z.union([z.literal(80), z.literal(100), z.literal(120)]),
    regularResidentMain: z.literal(true),
  })
  .refine((input) => input.eligibleChildren < input.familyCount, {
    path: ["eligibleChildren"],
  });
export const withholdingQuery = z.strictObject({
  payDate: payableDate,
  inputs: withholdingInputs,
});
const itemCode = z.string().regex(/^[A-Z][A-Z0-9_]{1,23}$/);
export const withholdingApplication = z.strictObject({
  inputs: withholdingInputs,
  itemCode,
  expectedTax: amount,
  sourceSha256: z.string().regex(/^[a-f0-9]{64}$/),
  // 지방소득세 공제 항목. 지정하면 소득세의 10%를 별도 법정 공제로 반영한다.
  localTaxItemCode: itemCode.optional(),
  // 과세 프로필과 다른 가족 수, 자녀 수, 비율로 계산할 때의 사유.
  overrideReason: z.string().trim().min(1).max(200).optional(),
});
// 지급일에 효력이 있는 사원 과세 프로필로 서버가 과세 월급과 세액을 계산한다.
export const profileWithholding = z.strictObject({
  source: z.literal("profile"),
  itemCode,
  localTaxItemCode: itemCode,
});
export const payrollWithholding = z.union([
  withholdingApplication,
  profileWithholding,
]);
export type PayrollWithholding = z.infer<typeof payrollWithholding>;
export type WithholdingInputs = z.infer<typeof withholdingInputs>;
export type WithholdingApplication = z.infer<typeof withholdingApplication>;
export type WithholdingEvidence = {
  itemCode: string;
  incomeTax: string;
  rate: 80 | 100 | 120;
  effectiveFrom: string;
  sourceSha256: string;
  sourceUrl: string;
  // 아래 값은 과세 프로필 도입 이후 계산분에만 있다.
  source?: "profile" | "manual";
  taxableMonthly?: string;
  nonTaxableAmount?: string;
  taxProfileId?: string;
  taxProfileRowVersion?: number;
  overrideReason?: string;
};
export type LocalIncomeTaxEvidence = {
  itemCode: string;
  incomeTaxItemCode: string;
  incomeTax: string;
  amount: string;
  rule: string;
  sourceUrl: string;
};
export type WithholdingQuote = Omit<WithholdingEvidence, "itemCode"> & {
  payDate: string;
  basisTax: string;
  childCredit: string;
  adjustedTax: string;
};
