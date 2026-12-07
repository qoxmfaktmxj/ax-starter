import { z } from "zod";

export const punchKinds = ["IN", "BREAK", "RESUME", "OUT"] as const;
export type PunchKind = (typeof punchKinds)[number];
export type AttendanceState = "off" | "working" | "break";
export const punchCommand = z.strictObject({
  requestId: z.uuid(),
  kind: z.enum(punchKinds),
  previousId: z.uuid().nullable(),
});
export const dayQuery = z.iso.date();
export type Punch = {
  id: string;
  at: string;
  corrected?: boolean;
  kind: PunchKind;
};
export type DailyAttendance = {
  state: AttendanceState;
  workedMinutes: number;
  events: Punch[];
  carriedIn: boolean;
};
export type MyAttendance = DailyAttendance & {
  date: string;
  asOf: string;
  isToday: boolean;
  previousId: string | null;
  canPunch: boolean;
};
export type TeamAttendance = {
  date: string;
  organization: string;
  page: number;
  hasNext: boolean;
  rows: (DailyAttendance & {
    employeeNo: string;
    name: string;
    pendingDate: string | null;
  })[];
};
