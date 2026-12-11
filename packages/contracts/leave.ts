import { z } from "zod";

const id = z.uuid();
const requestId = id;
const clock = z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/);
const year = z.number().int().min(2000).max(2100);
export const leaveStatuses = [
  "PENDING",
  "APPROVED",
  "REJECTED",
  "CANCELLED",
] as const;
export type LeaveStatus = (typeof leaveStatuses)[number];
export type LeaveSegment = { start: number; end: number };

export const leaveCommand = z.discriminatedUnion("action", [
  z
    .object({
      action: z.literal("createPolicy"),
      requestId,
      year,
      code: z
        .string()
        .trim()
        .min(1)
        .max(20)
        .regex(/^[A-Za-z0-9_-]+$/)
        .transform((value) => value.toUpperCase()),
      name: z.string().trim().min(1).max(50),
      unit: z.number().int().min(1).max(720),
    })
    .strict(),
  z
    .object({
      action: z.literal("grant"),
      requestId,
      policyId: id,
      employeeId: id,
      minutes: z.number().int().min(1).max(525600),
    })
    .strict(),
  z
    .object({
      action: z.literal("carry"),
      requestId,
      employeeId: id,
      sourcePolicyId: id,
      targetPolicyId: id,
      minutes: z.number().int().min(1).max(525600),
      limitMinutes: z.number().int().min(1).max(525600),
      validThrough: z.iso.date(),
    })
    .strict(),
  z
    .object({
      action: z.literal("request"),
      requestId,
      policyId: id,
      date: z.iso.date(),
      start: clock,
      end: clock,
      // 익일 퇴근 근무에서 자정 이후 시각을 고를 때 1이다.
      startDayOffset: z.union([z.literal(0), z.literal(1)]).optional(),
      endDayOffset: z.union([z.literal(0), z.literal(1)]).optional(),
      reason: z.string().trim().min(1).max(300),
    })
    .strict(),
  z
    .object({
      action: z.enum(["approve", "reject", "cancel"]),
      requestId,
      leaveId: id,
      rowVersion: z.number().int().positive(),
    })
    .strict(),
]);
export type LeaveCommand = z.infer<typeof leaveCommand>;
export const leaveQuery = z.object({
  year: z.coerce.number().int().min(2000).max(2100).optional(),
  employee: z.string().trim().max(80).default(""),
  employeeId: id.optional(),
  view: z.enum(["self", "manage"]).default("self"),
});

export type LeavePolicy = {
  id: string;
  year: number;
  code: string;
  name: string;
  unit: number;
};
export type LeaveBalance = {
  policyId: string;
  granted: number;
  pending: number;
  used: number;
  available: number;
  regularAvailable: number;
  carriedIn: number;
  carriedOut: number;
  carryPending: number;
  carryUsed: number;
  carryExpired: number;
  carryValidThrough: string | null;
  statutoryAvailable?: number;
  statutoryPending?: number;
  statutoryUsed?: number;
};
export type LeaveCarryOption = {
  sourcePolicy: LeavePolicy;
  targetPolicy: LeavePolicy;
  source: LeaveBalance;
};
export type LeaveCarryRecord = {
  id: string;
  code: string;
  sourceYear: number;
  targetYear: number;
  minutes: number;
  limitMinutes: number;
  validThrough: string;
};
export type LeaveEntry = {
  id: string;
  rowVersion: number;
  employeeId: string;
  employeeName: string;
  policyId: string;
  date: string;
  start: string;
  end: string;
  startDayOffset: number;
  endDayOffset: number;
  minutes: number;
  carryMinutes: number;
  reason: string;
  status: LeaveStatus;
  canDecide: boolean;
  canCancel: boolean;
};
export type LeaveOverview = {
  year: number;
  today: string;
  canManage: boolean;
  canRequest: boolean;
  canCreatePolicy: boolean;
  policies: LeavePolicy[];
  balances: LeaveBalance[];
  carryOptions: LeaveCarryOption[];
  carryHistory: LeaveCarryRecord[];
  entries: LeaveEntry[];
  employees: { id: string; name: string; employeeNo: string }[];
};
