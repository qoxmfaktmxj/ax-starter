import { z } from "zod";
import type { WorkRegimeDay } from "./day-work";
import {
  payrollInsuranceApplication,
  payrollInsuranceNoticeFields,
  type PayrollInsuranceEvidence,
  type PayrollInsuranceNotice,
} from "./payroll-insurance";
import {
  payrollWithholding,
  type LocalIncomeTaxEvidence,
  type WithholdingEvidence,
} from "./payroll-withholding";
import type { PayrollTaxProfileSummary } from "./payroll-tax-profiles";

export const payrollMonth = z
  .string()
  .regex(/^(?:19\d{2}|20\d{2})-(?:0[1-9]|1[0-2])$/);
export const payrollEmployeeNo = z.string().trim().min(1).max(20);
export const payrollItemKinds = [
  "earning",
  "companyDeduction",
  "statutoryDeduction",
] as const;
export type PayrollItemKind = (typeof payrollItemKinds)[number];
// 비과세 구분. MEAL은 식사를 제공받지 않는 근로자의 월 20만원 이하 식사대다.
export const payrollNonTaxableKinds = ["MEAL"] as const;
export type PayrollNonTaxableKind = (typeof payrollNonTaxableKinds)[number];
export const payrollAccountCode = z
  .string()
  .trim()
  .regex(/^[0-9]{3,12}$/);

const code = z
  .string()
  .trim()
  .regex(/^[A-Z][A-Z0-9_]{1,23}$/)
  .refine((value) => value !== "BASE" && !value.startsWith("BENEFIT_"));
const version = z.number().int().positive();
const salaryVersion = z.string().regex(/^[a-f0-9]{64}$/);
const target = {
  employeeNo: payrollEmployeeNo,
  month: payrollMonth,
  requestId: z.uuid(),
};
export const payrollCommand = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("saveInsuranceNotice"),
    ...target,
    ...payrollInsuranceNoticeFields,
  }),
  z.strictObject({
    action: z.literal("saveItem"),
    requestId: z.uuid(),
    employeeNo: payrollEmployeeNo,
    code,
    name: z.string().trim().min(1).max(60),
    kind: z.enum(payrollItemKinds),
    enabled: z.boolean(),
    rowVersion: version.nullable(),
    // 생략하면 기존 값을 유지하고 null이면 기본 계정/과세로 되돌린다.
    accountCode: payrollAccountCode.nullable().optional(),
    nonTaxable: z.enum(payrollNonTaxableKinds).nullable().optional(),
  }),
  z.strictObject({
    action: z.literal("calculate"),
    ...target,
    payDate: z.iso.date(),
    salaryBasisVersion: salaryVersion.optional(),
    salaryProration: z
      .strictObject({
        version: salaryVersion,
        amount: z.string().regex(/^[1-9]\d{0,13}$/),
        reference: z.string().trim().min(1).max(200),
      })
      .optional(),
    statutoryVerification: z.string().trim().max(200),
    withholding: payrollWithholding.optional(),
    insurance: z.array(payrollInsuranceApplication).max(4).optional(),
    rowVersion: version.nullable(),
    amounts: z
      .array(
        z.strictObject({
          code,
          amount: z.string().regex(/^[1-9]\d{0,13}$/),
          reason: z.string().trim().min(1).max(200),
        }),
      )
      .max(50),
  }),
  z.strictObject({
    action: z.literal("finalize"),
    ...target,
    rowVersion: version,
    reviewed: z.literal(true),
  }),
  z.strictObject({
    action: z.literal("finalizeBatch"),
    requestId: z.uuid(),
    orgId: z.uuid(),
    month: payrollMonth,
    rows: z
      .array(
        z.strictObject({
          employeeNo: payrollEmployeeNo,
          rowVersion: version,
          reviewed: z.literal(true),
        }),
      )
      .min(1)
      .max(20)
      .refine(
        (rows) =>
          new Set(rows.map((row) => row.employeeNo)).size === rows.length,
      ),
  }),
]);
export type PayrollCommand = z.infer<typeof payrollCommand>;
export type PayrollItem = {
  code: string;
  name: string;
  kind: PayrollItemKind;
  enabled: boolean;
  rowVersion: number;
  accountCode?: string | null;
  nonTaxable?: PayrollNonTaxableKind | null;
};
export type PayrollLine = {
  code: string;
  name: string;
  kind: PayrollItemKind;
  amount: string;
  reason: string;
  // 계산 시점의 전기 계정. 이전 확정본에는 없고 기본 계정으로 전기했다.
  accountCode?: string;
};
export type PayrollBenefit = {
  id: string;
  rowVersion: number;
  name: string;
  kind: "earning" | "companyDeduction";
  amount: string;
};
export type PayrollRegimeBasis = WorkRegimeDay & {
  from: string;
  to: string;
  plannedMinutes: number;
  workedMinutes: number;
  approvedLeaveMinutes: number;
};
export type PayrollSalarySegment = {
  profileId: string;
  rowVersion: number;
  monthlySalary: string;
  effectiveFrom: string;
  from: string;
  to: string;
};
export type PayrollSalaryBasis =
  | { status: "blocked"; reason: string }
  | {
      status: "single" | "proration";
      version: string;
      segments: PayrollSalarySegment[];
      suggestedAmount: string;
    };
export type PayrollSalaryBasisEvidence = {
  version: string;
  segments: PayrollSalarySegment[];
  baseAmount: string;
  method: "single" | "reviewed-proration";
  reference?: string;
};
export type PayrollSnapshot = {
  employeeNo: string;
  employeeName: string;
  payDate: string;
  salaryBasisEvidence?: PayrollSalaryBasisEvidence;
  statutoryVerification: string;
  withholdingEvidence?: WithholdingEvidence;
  localIncomeTaxEvidence?: LocalIncomeTaxEvidence;
  insuranceEvidence?: PayrollInsuranceEvidence[];
  workRegimes?: PayrollRegimeBasis[];
  benefits: PayrollBenefit[];
  attendance: {
    version: string;
    closedAt: string;
    plannedMinutes: number;
    workedMinutes: number;
    // 수당 산식과 별개인 근거값. 이전 확정본에는 없다.
    nightWorkedMinutes?: number;
    calendarWorkedMinutes?: number;
    calendarNightWorkedMinutes?: number;
  };
  amounts: PayrollLine[];
  gross: string;
  deductions: string;
  net: string;
};
export type PayrollStatement = Omit<
  PayrollSnapshot,
  | "statutoryVerification"
  | "benefits"
  | "withholdingEvidence"
  | "localIncomeTaxEvidence"
  | "insuranceEvidence"
  | "workRegimes"
  | "salaryBasisEvidence"
> & {
  month: string;
  status: "calculated" | "finalized";
  rowVersion: number;
};
export type PayrollView =
  | {
      mode: "manage";
      employeeNo: string;
      employeeName: string;
      monthlySalary: string | null;
      salaryBasis?: PayrollSalaryBasis;
      salaryBasisEvidence?: PayrollSalaryBasisEvidence;
      suggestedPayDate?: {
        payDate: string;
        ruleId: string;
        label: string;
      } | null;
      attendanceClosed: boolean;
      afterRetirementMonth: boolean;
      statutoryVerification: string | null;
      withholdingEvidence?: WithholdingEvidence;
      localIncomeTaxEvidence?: LocalIncomeTaxEvidence;
      // 확정 전에는 기준 지급일(계산 지급일, 추천 지급일, 귀속월 말일 순)의 과세 프로필.
      taxProfile?: PayrollTaxProfileSummary | null;
      insuranceEvidence?: PayrollInsuranceEvidence[];
      insuranceNotices?: PayrollInsuranceNotice[];
      workRegimes?: PayrollRegimeBasis[];
      benefits: PayrollBenefit[];
      items: PayrollItem[];
      statement: PayrollStatement | null;
    }
  | {
      mode: "self";
      statement: PayrollStatement | null;
      // 오늘 효력이 있는 본인 과세 프로필 요약. 내부 변경 사유는 없다.
      taxProfile?: PayrollTaxProfileSummary | null;
    };

export type PayrollRegisterRow = {
  employeeNo: string;
  employeeName: string;
  attendanceClosed: boolean;
  status: "blocked" | "uncalculated" | "stale" | "ready" | "finalized";
  issue: string | null;
  statement: PayrollStatement | null;
  statutoryVerification: string | null;
  salaryBasis?: PayrollSalaryBasis;
  salaryBasisEvidence?: PayrollSalaryBasisEvidence;
  withholdingEvidence?: WithholdingEvidence;
  insuranceEvidence?: PayrollInsuranceEvidence[];
  workRegimes?: PayrollRegimeBasis[];
};

export type PayrollRegister = {
  organizations: { id: string; name: string }[];
  rows: PayrollRegisterRow[];
  month: string;
  orgId: string | null;
  page: number;
  hasNext: boolean;
  financeClosed: boolean;
};

export const payrollPayoutFilter = z.object({
  orgId: z.uuid(),
  month: payrollMonth,
  page: z.coerce.number().int().min(1).max(1000).default(1),
});
export const payrollPayoutDownload = z.object({
  orgId: z.uuid(),
  month: payrollMonth,
  version: z.string().regex(/^[a-f0-9]{64}$/),
});
export const payrollPayoutWorkbookType =
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
export type PayrollPayoutRow = {
  employeeNo: string;
  employeeName: string;
  payDate: string;
  gross: string;
  deductions: string;
  net: string;
  journalNo: string | null;
  postingDate: string | null;
  ledgerPayable: string | null;
  reconciliation: "matched" | "unposted" | "mismatch";
};
export type PayrollPayout = {
  organization: { id: string; code: string; name: string };
  month: string;
  version: string;
  totals: {
    count: number;
    gross: string;
    deductions: string;
    net: string;
    ledgerPayable: string;
    unmatched: number;
  };
  rows: PayrollPayoutRow[];
  page: number;
  hasNext: boolean;
  mayDownload: boolean;
};
