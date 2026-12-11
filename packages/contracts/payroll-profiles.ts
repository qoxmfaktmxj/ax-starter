import { z } from "zod";
import { workDate } from "./day-work";

const uuid = z.uuid();
const reason = z.string().trim().min(1).max(300);
const positiveSalary = z
  .string()
  .trim()
  .regex(
    /^[1-9]\d{0,13}(?:\.0{1,2})?$/,
    "기본급은 0원보다 큰 원 단위 금액을 14자리 이내로 입력하세요.",
  );

export const payrollProfileQuery = z.object({
  employee: z.string().trim().max(80).default(""),
  employeeId: uuid.optional(),
  asOf: workDate.optional(),
  page: z.coerce.number().int().min(1).max(10000).default(1),
});
export const payrollProfileCommand = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("schedule"),
    requestId: uuid,
    employeeId: uuid,
    effectiveFrom: workDate,
    monthlySalary: positiveSalary,
    evidenceRef: z.string().trim().min(1).max(160),
    reason,
  }),
  z.strictObject({
    action: z.literal("cancel"),
    requestId: uuid,
    profileId: uuid,
    rowVersion: z.number().int().positive(),
    reason,
  }),
]);
export type PayrollProfileCommand = z.infer<typeof payrollProfileCommand>;

export type PayrollProfileEmployee = {
  id: string;
  employeeNo: string;
  name: string;
  orgName: string;
};
export type PayrollProfile = {
  id: string;
  effectiveFrom: string;
  monthlySalary: string;
  evidenceRef: string;
  reason: string;
  rowVersion: number;
  status: "ACTIVE" | "CANCELLED";
  source: "BASELINE" | "HR";
  canCancel: boolean;
  createdAt: string;
  cancelledAt: string | null;
  cancellationReason: string | null;
};
export type PayrollProfileOverview = {
  today: string;
  asOf: string;
  employees: PayrollProfileEmployee[];
  selected: PayrollProfileEmployee | null;
  activeProfile: PayrollProfile | null;
  history: PayrollProfile[];
  canWrite: boolean;
  hasNextPage: boolean;
};

export type PayrollSalarySegment = {
  profileId: string;
  rowVersion: number;
  monthlySalary: string;
  effectiveFrom: string;
  from: string;
  to: string;
};
export type PayrollSalaryBasis = {
  profileId: string;
  rowVersion: number;
  monthlySalary: string;
  effectiveFrom: string;
  segments: PayrollSalarySegment[];
};
