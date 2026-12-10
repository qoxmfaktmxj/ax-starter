import { z } from "zod";

export const payrollInsuranceKinds = [
  "pension",
  "health",
  "longTermCare",
  "employment",
] as const;
export const payrollInsuranceKind = z.enum(payrollInsuranceKinds);
const sourceMonth = z.string().regex(/^(?:19\d{2}|20\d{2})-(?:0[1-9]|1[0-2])$/);
const normalAmount = z.string().regex(/^(?:0|[1-9]\d{0,13})$/);
const adjustmentAmount = z.string().regex(/^-?[1-9]\d{0,13}$/);
const reference = z.string().trim().min(1).max(160);
const insuranceAdjustment = z.strictObject({
  sourceMonth,
  amount: adjustmentAmount,
  reference,
});
export const payrollInsuranceNoticeFields = {
  kind: payrollInsuranceKind,
  rowVersion: z.number().int().positive().nullable(),
  basisAmount: normalAmount.nullable(),
  reference,
  ordinaryAmount: normalAmount,
  adjustments: z
    .array(insuranceAdjustment)
    .max(24)
    .refine(
      (rows) =>
        new Set(
          rows.map((row) => JSON.stringify([row.sourceMonth, row.reference])),
        ).size === rows.length,
    ),
  confirmed: z.literal(true),
};
export const payrollInsuranceApplication = z.strictObject({
  noticeId: z.uuid(),
  itemCode: z.string().regex(/^[A-Z][A-Z0-9_]{1,23}$/),
});
export type PayrollInsuranceKind = z.infer<typeof payrollInsuranceKind>;
export type PayrollInsuranceAdjustment = z.infer<typeof insuranceAdjustment>;
export type PayrollInsuranceApplication = z.infer<
  typeof payrollInsuranceApplication
>;
export type PayrollInsuranceNotice = {
  id: string;
  kind: PayrollInsuranceKind;
  rowVersion: number;
  month: string;
  basisAmount: string | null;
  reference: string;
  ordinaryAmount: string;
  adjustments: PayrollInsuranceAdjustment[];
  totalAmount: string;
};
export type PayrollInsuranceEvidence = {
  itemCode: string;
  notice: PayrollInsuranceNotice;
};
