import { z } from "zod";
import type { LeavePolicy, LeaveStatus } from "./leave";
import {
  leaveAccrualMonth,
  leaveAccrualReviewConditions,
  leaveAccrualSchedule,
  type LeaveAccrualInput,
  type LeaveAccrualResult,
} from "./leave-accrual";

const version = z.string().regex(/^[a-f0-9]{64}$/);
const kind = z.enum(["FIRST_YEAR_MONTHLY", "ANNUAL"]);
const cycle = z.number().int().min(1).max(100);
const selection = { employeeId: z.uuid(), policyId: z.uuid(), kind, cycle };
const sourceRef = z.string().trim().min(1).max(500);
const amount = z.number().int().min(0).max(525600);
const eligibility = z.enum(["APPLICABLE", "EXCLUDED", "UNKNOWN"]);

export const leaveAccrualWorkspaceQuery = z.object({
  view: z.enum(["self", "manage"]).default("self"),
  employeeId: z.uuid().optional(),
  policyId: z.uuid().optional(),
  kind: kind.optional(),
  cycle: z.coerce.number().int().min(1).max(100).optional(),
});
export const reviewLeaveAccrualCommand = z
  .strictObject({
    requestId: z.uuid(),
    ...selection,
    version,
    eligibility,
    employmentEvidence: sourceRef,
    schedule: leaveAccrualSchedule,
    attendance: z
      .strictObject({
        reference: sourceRef,
        months: z.array(leaveAccrualMonth).max(12),
      })
      .optional(),
    reviewConditions: z
      .array(z.enum(leaveAccrualReviewConditions))
      .max(5)
      .optional(),
    manualDecision: z.enum(["NO_OVERLAP", "MATCHED"]),
    manualMatches: z
      .array(z.strictObject({ grantId: z.uuid(), minutes: amount.positive() }))
      .max(100),
    note: sourceRef,
  })
  .refine(
    (value) =>
      (value.manualDecision === "MATCHED") === value.manualMatches.length > 0 &&
      new Set(value.manualMatches.map((item) => item.grantId)).size ===
        value.manualMatches.length,
  );
export const applyLeaveAccrualCommand = z.strictObject({
  requestId: z.uuid(),
  reviewId: z.uuid(),
  version,
});

export type LeaveAccrualReviewCommand = z.output<
  typeof reviewLeaveAccrualCommand
>;
export type LeaveAccrualReviewSnapshot = {
  kind: LeaveAccrualReviewCommand["kind"];
  cycle: number;
  evidence: LeaveAccrualReviewCommand;
  input: LeaveAccrualInput;
  result: LeaveAccrualResult;
  manualOffsetMinutes: number;
  manualTransfers: {
    grantId: string;
    minutes: number;
    transferredMinutes: number;
  }[];
  attendanceSources: {
    periodStart: string;
    periodEnd: string;
    source: "MONTH_CLOSURE" | "HR" | "UNCONFIRMED";
    closureVersions?: string[];
  }[];
};
export type LeaveAccrualManualGrant = {
  grantId: string;
  policyId: string;
  policyYear: number;
  policyCode: string;
  minutes: number;
  unmatchedMinutes: number;
  legacyAvailable: number;
  legacyPending: number;
  grantedAt: string;
};
export type LeaveAccrualLedgerEntry = {
  id: string;
  kind: LeaveAccrualReviewCommand["kind"];
  policyCode: string;
  periodStart: string;
  periodEnd: string;
  validFrom: string;
  validThrough: string;
  days: number | null;
  minutes: number;
  manualOffsetMinutes: number;
  manualTransferredMinutes: number;
  pending: number;
  used: number;
  available: number;
  expired: number;
  postedAt: string;
  ruleVersion: string;
  requests: {
    id: string;
    date: string;
    minutes: number;
    status: LeaveStatus;
  }[];
};
export type LeaveAccrualWorkspace = {
  today: string;
  canManage: boolean;
  employee: {
    id: string;
    employeeNo: string;
    name: string;
    orgName: string;
    hireDate: string;
    retiredOn: string | null;
  } | null;
  policies: LeavePolicy[];
  ledger: LeaveAccrualLedgerEntry[];
  preview: {
    version: string;
    result: LeaveAccrualResult;
    months: LeaveAccrualInput["months"];
    requiresHrAttendance: boolean;
    manualGrants: LeaveAccrualManualGrant[];
    existingEntitlementId: string | null;
    review: null | {
      id: string;
      version: string;
      result: LeaveAccrualResult;
      manualOffsetMinutes: number;
      manualTransferredMinutes: number;
      canApply: boolean;
      attendanceSources: LeaveAccrualReviewSnapshot["attendanceSources"];
      note: string;
    };
  } | null;
};
