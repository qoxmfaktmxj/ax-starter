import { z } from "zod";
import { punchKinds, type PunchKind } from "./attendance";
import type { WorkRegimeAssignment } from "./work-regimes";
import type { LeaveSegment } from "./leave";
const day = z.iso.date().refine((d) => d >= "1900-01-01" && d <= "9998-12-31");
const time = z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/);
export const planFields = z
  .strictObject({
    from: day,
    to: day,
    weekdays: z.array(z.number().int().min(1).max(7)).min(1).max(7),
    daysOff: z.array(day).max(370).default([]),
    start: time,
    end: time,
    breakStart: time.nullable(),
    breakEnd: time.nullable(),
  })
  .refine(
    (p) =>
      p.from <= p.to &&
      p.daysOff.every((d) => p.from <= d && d <= p.to) &&
      p.start < p.end &&
      new Set(p.weekdays).size === p.weekdays.length &&
      ((p.breakStart === null && p.breakEnd === null) ||
        (p.breakStart !== null &&
          p.breakEnd !== null &&
          p.start <= p.breakStart &&
          p.breakStart < p.breakEnd &&
          p.breakEnd <= p.end &&
          !(p.start === p.breakStart && p.end === p.breakEnd))),
  );
export type Plan = z.infer<typeof planFields>;
export const workDate = day;
export const workCalendarKinds = ["HOLIDAY", "WORKDAY"] as const;
export type WorkCalendarKind = (typeof workCalendarKinds)[number];
export const workCalendarMonth = z
  .string()
  .regex(/^\d{4}-(0[1-9]|1[0-2])$/)
  .refine((month) => day.safeParse(month + "-01").success);
export const workCalendarCommand = z.strictObject({
  requestId: z.uuid(),
  orgId: z.uuid(),
  date: day,
  kind: z.enum(workCalendarKinds),
  name: z.string().trim().min(1).max(120),
  rowVersion: z.number().int().min(1).optional(),
});
export type WorkCalendarMark = { kind: WorkCalendarKind; name: string };
export type WorkCalendarDay = WorkCalendarMark & {
  id: string;
  date: string;
  rowVersion: number;
};
export type WorkCalendar = {
  orgId: string | null;
  organizations: { id: string; name: string }[];
  days: WorkCalendarDay[];
  closed: boolean;
};
export const workCommand = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("assign"),
    id: z.uuid(),
    employeeNo: z.string().min(1).max(20),
    plan: planFields,
  }),
  z.strictObject({
    type: z.literal("request"),
    id: z.uuid(),
    day,
    reason: z.string().trim().min(1).max(500),
    entries: z
      .array(z.strictObject({ time, kind: z.enum(punchKinds) }))
      .min(1)
      .max(12),
  }),
  z.strictObject({
    type: z.literal("decide"),
    employeeNo: z.string().min(1).max(20),
    id: z.uuid(),
    approve: z.boolean(),
  }),
  z.strictObject({
    type: z.literal("close"),
    employeeNo: z.string().min(1).max(20),
    month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/),
    version: z.string().length(64),
  }),
]);
export type WorkCommand = z.infer<typeof workCommand>;
export type ExtraPunch = { time: string; kind: PunchKind };
export type DayStatus =
  | "unassigned"
  | "rest"
  | "planned"
  | "missing"
  | "leave"
  | "open"
  | "unscheduled"
  | "review"
  | "complete";
export type WorkDay = {
  date: string;
  plan: Plan | null;
  calendar?: WorkCalendarMark;
  regime?: WorkRegimeDay;
  scheduled: boolean;
  planned: number;
  leaveMinutes?: number;
  approvedAbsenceSegments?: LeaveSegment[];
  workedMs: number;
  first: string | null;
  last: string | null;
  status: DayStatus;
  events: { at: string; kind: PunchKind; corrected: boolean }[];
};
export type WorkRegimeDay = {
  assignmentId: string;
  kind: WorkRegimeAssignment["kind"];
  standardDayMinutes?: number;
};
export type WorkTotals = {
  planned: number;
  worked: number;
  issues: number;
  leaveMinutes?: number;
};
export type Correction = {
  id: string;
  day: string;
  reason: string;
  entries: ExtraPunch[];
  status: "pending" | "approved" | "rejected";
};
export type WorkSheet = {
  employeeNo: string;
  name: string;
  date: string;
  today: string;
  week: WorkDay[];
  weekly: WorkTotals;
  month: WorkDay[];
  monthly: WorkTotals;
  plans: Plan[];
  corrections: Correction[];
  closedAt: string | null;
  version: string;
  canClose: boolean;
  self: boolean;
};
