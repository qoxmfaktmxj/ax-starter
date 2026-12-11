import { z } from "zod";
import { workDate } from "./day-work";

const uuid = z.uuid();
const reason = z.string().trim().min(1).max(300);
export const withholdingRates = [80, 100, 120] as const;
export type WithholdingRate = (typeof withholdingRates)[number];
export const withholdingRate = z.union([
  z.literal(80),
  z.literal(100),
  z.literal(120),
]);

export const payrollTaxProfileQuery = z.object({
  employeeId: uuid,
  asOf: workDate.optional(),
});
export const payrollTaxProfileCommand = z.discriminatedUnion("action", [
  z
    .strictObject({
      action: z.literal("schedule"),
      requestId: uuid,
      employeeId: uuid,
      effectiveFrom: workDate,
      familyCount: z.number().int().min(1).max(1000),
      eligibleChildren: z.number().int().min(0).max(999),
      rate: withholdingRate,
      mealExempt: z.boolean(),
      reason,
    })
    .refine((input) => input.eligibleChildren < input.familyCount, {
      path: ["eligibleChildren"],
    }),
  z.strictObject({
    action: z.literal("cancel"),
    requestId: uuid,
    profileId: uuid,
    rowVersion: z.number().int().positive(),
    reason,
  }),
]);
export type PayrollTaxProfileCommand = z.infer<typeof payrollTaxProfileCommand>;

// 본인 조회와 급여 계산에 쓰는 값. 내부 변경 사유는 포함하지 않는다.
export type PayrollTaxProfileSummary = {
  effectiveFrom: string;
  familyCount: number;
  eligibleChildren: number;
  rate: WithholdingRate;
  mealExempt: boolean;
};
export type PayrollTaxProfile = PayrollTaxProfileSummary & {
  id: string;
  reason: string;
  rowVersion: number;
  status: "ACTIVE" | "CANCELLED";
  canCancel: boolean;
  createdAt: string;
  cancelledAt: string | null;
  cancellationReason: string | null;
};
export type PayrollTaxProfileOverview = {
  today: string;
  asOf: string;
  employeeId: string;
  active: PayrollTaxProfile | null;
  history: PayrollTaxProfile[];
  canWrite: boolean;
};
