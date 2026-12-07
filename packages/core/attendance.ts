import type {
  AttendanceState,
  DailyAttendance,
  Punch,
  PunchKind,
} from "../contracts/attendance";

export function stateAfter(kind?: PunchKind): AttendanceState {
  if (kind === "IN" || kind === "RESUME") return "working";
  return kind === "BREAK" ? "break" : "off";
}
export const nextPunches: Record<AttendanceState, readonly PunchKind[]> = {
  off: ["IN"],
  working: ["BREAK", "OUT"],
  break: ["RESUME", "OUT"],
};
export function seoulDate(now: Date) {
  return new Date(now.getTime() + 9 * 3600000).toISOString().slice(0, 10);
}
export function dayBounds(day: string) {
  const start = new Date(day + "T00:00:00+09:00");
  return { start, end: new Date(start.getTime() + 86400000) };
}
// 종료 시각은 과거 날짜의 다음 자정 또는 오늘의 서버 조회 시각이다.
export function summarizeDay(
  start: Date,
  until: Date,
  prior: PunchKind | undefined,
  events: Punch[],
): DailyAttendance {
  let state = stateAfter(prior);
  const carriedIn = state !== "off";
  let cursor = start.getTime(),
    worked = 0;
  for (const event of events) {
    const at = Date.parse(event.at);
    if (state === "working") worked += at - cursor;
    cursor = at;
    state = stateAfter(event.kind);
  }
  if (state === "working") worked += until.getTime() - cursor;
  return {
    workedMinutes: Math.floor(worked / 60000),
    state,
    events,
    carriedIn,
  };
}
