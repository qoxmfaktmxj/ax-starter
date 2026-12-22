import type { AttendanceState, PunchKind } from "../contracts/attendance";

export const nextPunches: Record<AttendanceState, readonly PunchKind[]> = {
  off: ["IN"],
  working: ["BREAK", "OUT"],
  break: ["RESUME", "OUT"],
};
