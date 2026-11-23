import { z } from "zod";

const versioned = z
  .object({ requestId: z.uuid(), rowVersion: z.number().int().positive() })
  .strict();
export const submitCommand = versioned.extend({
  reviewToken: z.string().regex(/^[a-f0-9]{64}$/),
});
export const decisionCommand = z.discriminatedUnion("decision", [
  versioned.extend({ decision: z.literal("APPROVED") }),
  versioned.extend({
    decision: z.literal("REJECTED"),
    reason: z.string().trim().min(1).max(500),
  }),
]);
export const withdrawCommand = versioned;
export const boxSchema = z.enum(["mine", "pending", "processed"]);
export type ApprovalBox = z.infer<typeof boxSchema>;
export type ApprovalStatus = "PENDING" | "APPROVED" | "REJECTED" | "WITHDRAWN";
export const statusNames: Record<ApprovalStatus, string> = {
  PENDING: "결재 대기",
  APPROVED: "승인 완료",
  REJECTED: "반려",
  WITHDRAWN: "회수",
};
export type ApprovalResult = {
  id: string;
  receipt: string;
  status: ApprovalStatus;
  rowVersion: number;
};
export type ApprovalSummary = ApprovalResult & {
  kind: string;
  title: string;
  applicant: string;
  organization: string;
  submittedAt: string;
  currentStep: string | null;
};
export type ApprovalPage = { rows: ApprovalSummary[]; hasNext: boolean };
export type StepView = {
  ordinal: number;
  label: string;
  name: string;
  status: ApprovalStatus | "WAITING" | "SKIPPED";
  actedAt: string | null;
  reason: string | null;
};
export type ApprovalDetail = ApprovalSummary & {
  policyVersion: number | null;
  steps: StepView[];
  closedAt: string | null;
  allowedActions: ("decide" | "withdraw" | "copy")[];
};
