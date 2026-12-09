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
export const withholdingApplication = z.strictObject({
  inputs: withholdingInputs,
  itemCode: z.string().regex(/^[A-Z][A-Z0-9_]{1,23}$/),
  expectedTax: amount,
  sourceSha256: z.string().regex(/^[a-f0-9]{64}$/),
});
export type WithholdingInputs = z.infer<typeof withholdingInputs>;
export type WithholdingApplication = z.infer<typeof withholdingApplication>;
export type WithholdingEvidence = {
  itemCode: string;
  incomeTax: string;
  rate: 80 | 100 | 120;
  effectiveFrom: string;
  sourceSha256: string;
  sourceUrl: string;
};
export type WithholdingQuote = Omit<WithholdingEvidence, "itemCode"> & {
  payDate: string;
  basisTax: string;
  childCredit: string;
  adjustedTax: string;
};
