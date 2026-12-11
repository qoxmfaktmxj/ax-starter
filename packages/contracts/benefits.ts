import { z } from "zod";

export const benefitStatuses = [
  "PENDING",
  "APPROVED",
  "REJECTED",
  "WITHDRAWN",
] as const;
export type BenefitStatus = (typeof benefitStatuses)[number];
export const benefitPayrollKinds = ["earning", "companyDeduction"] as const;
export type BenefitPayrollKind = (typeof benefitPayrollKinds)[number];
export const benefitPayrollLabels = {
  earning: "급여 수당",
  companyDeduction: "급여 공제",
} satisfies Record<BenefitPayrollKind, string>;
const money = z.number().int().min(1).max(1_000_000_000);
export const benefitCycles = ["ONCE", "MONTHLY", "ANNUAL"] as const;
export type BenefitCycle = (typeof benefitCycles)[number];
export const benefitCycleLabels = {
  ONCE: "기간 중 1회",
  MONTHLY: "매월 합산",
  ANNUAL: "매년 합산",
} satisfies Record<BenefitCycle, string>;

export const benefitPolicyCommand = z
  .strictObject({
    requestId: z.uuid(),
    id: z.uuid().nullable(),
    rowVersion: z.number().int().positive().nullable(),
    orgId: z.uuid().nullable(),
    code: z
      .string()
      .trim()
      .regex(/^[A-Z0-9_-]{1,24}$/),
    name: z.string().trim().min(1).max(120),
    limitAmount: money,
    cycle: z.enum(benefitCycles).optional(),
    startsOn: z.iso.date(),
    endsOn: z.iso.date(),
    active: z.boolean(),
    payrollKind: z.enum(benefitPayrollKinds).nullable().default(null),
  })
  .refine(
    (v) =>
      v.startsOn <= v.endsOn && (v.id === null) === (v.rowVersion === null),
  );

export const benefitRequestCommand = z.strictObject({
  requestId: z.uuid(),
  policyId: z.uuid(),
  policyVersion: z.number().int().positive(),
  amount: money,
  description: z.string().trim().min(1).max(500),
});

const decisionFields = {
  requestId: z.uuid(),
  rowVersion: z.number().int().positive(),
};
export const benefitWithdrawCommand = z.strictObject(decisionFields);
export const benefitDecisionCommand = z.discriminatedUnion("decision", [
  z.strictObject({
    ...decisionFields,
    decision: z.literal("APPROVED"),
    approvedAmount: money,
    payrollMonth: z
      .string()
      .regex(/^\d{4}-(0[1-9]|1[0-2])$/)
      .nullable()
      .default(null),
  }),
  z.strictObject({
    ...decisionFields,
    decision: z.literal("REJECTED"),
    reason: z.string().trim().min(1).max(500),
  }),
]);

export type BenefitPolicy = {
  id: string;
  orgId: string | null;
  code: string;
  name: string;
  limitAmount: number;
  cycle: BenefitCycle;
  startsOn: string;
  endsOn: string;
  active: boolean;
  payrollKind: BenefitPayrollKind | null;
  rowVersion: number;
};

export type BenefitRequest = {
  id: string;
  policyId: string;
  benefitName: string;
  employeeName: string;
  orgName: string;
  limitAmount: number;
  budgetPeriod: string | null;
  amount: number;
  description: string;
  status: BenefitStatus;
  approvedAmount: number | null;
  payrollKind: BenefitPayrollKind | null;
  payrollMonth: string | null;
  reason: string | null;
  rowVersion: number;
  submittedAt: string;
  withdrawnAt: string | null;
};

export type BenefitsWorkspace = {
  today: string;
  canApply: boolean;
  canManage: boolean;
  canManageGlobal: boolean;
  organizations: { id: string; name: string }[];
  policies: (BenefitPolicy & {
    availableAmount: number;
    pendingAmount: number;
    approvedTotal: number;
  })[];
  manageablePolicies: BenefitPolicy[];
  history: BenefitRequest[];
  inbox: BenefitRequest[];
  historyPageCount: number;
  inboxPageCount: number;
};
