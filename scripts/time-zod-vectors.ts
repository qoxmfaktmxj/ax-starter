// 근태, 근무 달력, 공휴일 계약의 Zod 결과를 Rust 단위 시험 fixture로 채집한다.
// 사용법: pnpm exec tsx scripts/time-zod-vectors.ts
// crates/time/tests/fixtures/time-zod.json을 쓴다. DB, 네트워크, 비밀값을 쓰지 않는다. 모든 값은 가상 값이다.
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { dayQuery, punchCommand } from "../packages/contracts/attendance";
import {
  workCalendarCommand,
  workCalendarMonth,
  workCommand,
} from "../packages/contracts/day-work";
import {
  nationalHolidayCommand,
  nationalHolidayQuery,
} from "../packages/contracts/national-holidays";

const id = "11111111-1111-4111-8111-111111111111";
const id2 = "22222222-2222-4222-8222-222222222222";
const calendarQuery = z.object({
  orgId: z.uuid().optional(),
  month: workCalendarMonth.optional(),
});
const page = z.coerce.number().int().min(1).max(100000);

const mark = (extra: Record<string, unknown> = {}) => ({
  requestId: id,
  orgId: id2,
  date: "2024-02-12",
  kind: "HOLIDAY",
  name: "가상 휴무",
  ...extra,
});
const calendar: unknown[] = [
  null,
  [],
  "x",
  1,
  {},
  mark(),
  mark({ rowVersion: 1 }),
  mark({ rowVersion: 2 ** 31 }),
  mark({ rowVersion: 0 }),
  mark({ rowVersion: -1 }),
  mark({ rowVersion: 1.5 }),
  mark({ rowVersion: null }),
  mark({ rowVersion: "1" }),
  mark({ rowVersion: 1e300 }),
  mark({ rowVersion: 2 ** 53 }),
  mark({ rowVersion: undefined }),
  mark({ name: " 휴무 " }),
  mark({ name: "" }),
  mark({ name: "   " }),
  mark({ name: "가".repeat(120) }),
  mark({ name: "가".repeat(121) }),
  mark({ name: " " + "가".repeat(120) + " " }),
  mark({ name: "😀".repeat(120) }),
  mark({ name: "😀".repeat(121) }),
  mark({ name: 1 }),
  mark({ name: null }),
  mark({ kind: "WORKDAY" }),
  mark({ kind: "holiday" }),
  mark({ kind: null }),
  mark({ kind: 1 }),
  mark({ date: "2024-02-30" }),
  mark({ date: "2024-2-12" }),
  mark({ date: "1899-12-31" }),
  mark({ date: "1900-01-01" }),
  mark({ date: "9998-12-31" }),
  mark({ date: "9999-01-01" }),
  mark({ date: "0000-01-01" }),
  mark({ date: 20240212 }),
  mark({ date: null }),
  mark({ date: "" }),
  mark({ date: "2024-02-29" }),
  mark({ date: "2023-02-29" }),
  mark({ requestId: "x" }),
  mark({ requestId: id.toUpperCase() }),
  mark({ requestId: 1 }),
  mark({ orgId: "x" }),
  mark({ orgId: undefined }),
  mark({ orgId: null }),
  mark({ extra: 1 }),
  mark({ extra: 1, other: 2 }),
  mark({ 0: "x", b: 1, 1: "y" }),
  { requestId: 1, orgId: null, date: 2, kind: [], name: {}, rowVersion: {} },
  { name: "x", date: "1800-01-01", kind: "X", rowVersion: 0, extra: true },
  // Zod 4 길이 검사는 문자열 타입 오류 뒤에도 배열과 length 키가 있는 객체에 돈다.
  mark({ name: [] }),
  mark({ name: ["a"] }),
  mark({ name: Array(121).fill(1) }),
  mark({ name: { length: 0 } }),
  mark({ name: { length: 200 } }),
  mark({ name: { length: "5" } }),
  mark({ name: { length: null } }),
  mark({ name: { length: 1.5 } }),
];

const calendarQueries: Record<string, string>[] = [
  {},
  { month: "2024-02" },
  { month: "2024-13" },
  { month: "2024-00" },
  { month: "2024-2" },
  { month: "" },
  { month: "1899-12" },
  { month: "1900-01" },
  { month: "9998-12" },
  { month: "9999-01" },
  { month: "0000-01" },
  { month: "x" },
  { month: "2024-02-01" },
  { orgId: id },
  { orgId: "x" },
  { orgId: "" },
  { orgId: id.toUpperCase() },
  { orgId: "x", month: "0000-00" },
  { orgId: id, month: "2024-02", page: "1" },
  { month: "１２３４-02" },
];

const holidayQueries: Record<string, string>[] = [
  {},
  { year: "2026" },
  { year: "" },
  { year: " " },
  { year: "abc" },
  { year: "1899" },
  { year: "1900" },
  { year: "9998" },
  { year: "9999" },
  { year: "2026.5" },
  { year: "2026.0" },
  { year: " 2026 " },
  { year: "0x7EA" },
  { year: "2.026e3" },
  { year: "Infinity" },
  { year: "-Infinity" },
  { year: "1e400" },
  { year: "+2026" },
  { year: "-2026" },
  { year: "0b11111101010" },
  { year: "2026", orgId: id },
  { year: "2026", orgId: "x" },
  { year: "2026", page: "1" },
  { orgId: id },
  { year: "2026", orgId: "" },
  { year: "9007199254740993" },
  { page: "1", year: "x" },
  { year: "١٢" },
];

const apply = (extra: Record<string, unknown> = {}) => ({
  requestId: id,
  year: 2026,
  orgId: id2,
  datasetVersion: "KR-2026.12.11",
  version: "0".repeat(64),
  ...extra,
});
const holidayCommands: unknown[] = [
  null,
  [],
  {},
  "x",
  apply(),
  apply({ orgId: null }),
  apply({ orgId: undefined }),
  apply({ orgId: "x" }),
  apply({ year: "2026" }),
  apply({ year: " 2026\n" }),
  apply({ year: "x" }),
  apply({ year: 1899 }),
  apply({ year: 9999 }),
  apply({ year: 2026.5 }),
  apply({ year: null }),
  apply({ year: true }),
  apply({ year: false }),
  apply({ year: [] }),
  apply({ year: [2026] }),
  apply({ year: ["2026"] }),
  apply({ year: [[2026]] }),
  apply({ year: [2026, 2027] }),
  apply({ year: {} }),
  apply({ year: undefined }),
  apply({ year: "" }),
  apply({ year: -0 }),
  apply({ year: [null] }),
  apply({ year: [true] }),
  apply({ year: [{}] }),
  apply({ year: [[]] }),
  apply({ datasetVersion: "" }),
  apply({ datasetVersion: "K".repeat(40) }),
  apply({ datasetVersion: "K".repeat(41) }),
  apply({ datasetVersion: " " }),
  apply({ datasetVersion: "😀".repeat(40) }),
  apply({ datasetVersion: 1 }),
  apply({ version: "0".repeat(63) }),
  apply({ version: "0".repeat(65) }),
  apply({ version: "😀".repeat(64) }),
  apply({ version: "" }),
  apply({ version: 1 }),
  apply({ version: null }),
  apply({ requestId: "x" }),
  apply({ memo: 1 }),
  apply({ requestId: id.toUpperCase(), orgId: id2.toUpperCase() }),
  { requestId: 1, year: "x", orgId: 1, datasetVersion: [], version: {} },
  apply({ version: [] }),
  apply({ version: Array(64).fill(0) }),
  apply({ version: Array(70).fill(0) }),
  apply({ version: { length: 3 } }),
  apply({ version: { length: 64 } }),
  apply({ version: { length: 70 } }),
  apply({ datasetVersion: ["x"] }),
  apply({ datasetVersion: Array(41).fill(0) }),
  apply({ datasetVersion: { length: 50 } }),
];

const punch = (extra: Record<string, unknown> = {}) => ({
  requestId: id,
  kind: "IN",
  previousId: null,
  ...extra,
});
const punches: unknown[] = [
  null,
  [],
  {},
  punch(),
  punch({ previousId: id2 }),
  punch({ previousId: undefined }),
  punch({ previousId: "x" }),
  punch({ kind: "in" }),
  punch({ kind: "BREAK" }),
  punch({ kind: "RESUME" }),
  punch({ kind: "OUT" }),
  punch({ requestId: id.toUpperCase() }),
  punch({ requestId: "x" }),
  punch({ extra: 1 }),
];

const plan = {
  from: "2026-01-01",
  to: "2026-01-31",
  weekdays: [3, 1],
  start: "09:00",
  end: "18:00",
  breakStart: null,
  breakEnd: null,
};
const assign = (patch: Record<string, unknown>) => ({
  type: "assign",
  id,
  employeeNo: "T1",
  plan: { ...plan, ...patch },
});
const request = (entries: unknown) => ({
  type: "request",
  id,
  day: plan.from,
  reason: " 정정 ",
  entries,
});
const work = [
  null,
  {},
  { type: "assign", plan: null },
  assign({}),
  assign({
    start: "21:00",
    end: "06:00",
    endDayOffset: 1,
    breakStart: "00:00",
    breakEnd: "00:30",
    breakStartDayOffset: 1,
    breakEndDayOffset: 1,
  }),
  assign({ weekdays: [0, 0, 9], daysOff: ["2026-02-30"] }),
  assign({ weekdays: [0, 1.5, "3"], breakStartDayOffset: null, invalid: true }),
  assign({ weekdays: [], start: "25:00" }),
  assign({ weekdays: [0, 0, 0, 0, 0, 0, 0, 0] }),
  assign({ weekdays: "not-an-array", daysOff: null }),
  assign({ daysOff: ["2026-01-10", false] }),
  assign({ breakStartDayOffset: 0 }),
  assign({ breakStart: "09:00", breakEnd: "18:00" }),
  assign({ end: "10:00", endDayOffset: 1 }),
  assign({ start: "", end: "xx" }),
  assign({ start: "09😀00" }),
  request([]),
  request([null, { time: "24:00", kind: "wrong", dayOffset: 2 }]),
  request([{ time: "19:00", kind: "OUT", dayOffset: 0 }]),
  { type: "decide", id, employeeNo: "T1", approve: false },
  { type: "decide", id: "", employeeNo: [], approve: 1 },
  { type: "close", employeeNo: "T1", month: "2026-00", version: [] },
];
const days: unknown[] = [
  "2026-12-15",
  "2026-02-30",
  "x",
  "",
  "2026-1-01",
  "0000-01-01",
  "9999-12-31",
  "2024-02-29",
];
const pages: unknown[] = [
  1,
  "1",
  "0",
  "abc",
  "1.5",
  "100000",
  "100001",
  "",
  "-1",
  "Infinity",
  " 0x3",
  " 2 ",
  "1e3",
  "+5",
];

type Schema = {
  safeParse: (input: unknown) => {
    success: boolean;
    data?: unknown;
    error?: { issues: { path: PropertyKey[]; message: string }[] };
  };
};
function run(schema: Schema, input: unknown) {
  const result = schema.safeParse(input);
  if (result.success)
    return {
      input,
      output: result.data,
      serialized: JSON.stringify(result.data),
    };
  return {
    input,
    issues: result.error!.issues.map(({ path, message }) => ({
      path,
      message,
    })),
  };
}

writeFileSync(
  fileURLToPath(
    new URL("../crates/time/tests/fixtures/time-zod.json", import.meta.url),
  ),
  `${JSON.stringify(
    {
      source: "scripts/time-zod-vectors.ts (Node, zod safeParse)",
      calendar: calendar.map((input) => run(workCalendarCommand, input)),
      calendarQuery: calendarQueries.map((input) => run(calendarQuery, input)),
      holidayQuery: holidayQueries.map((input) =>
        run(nationalHolidayQuery, input),
      ),
      holidayCommand: holidayCommands.map((input) =>
        run(nationalHolidayCommand, input),
      ),
      punch: punches.map((input) => run(punchCommand, input)),
      work: work.map((input) => run(workCommand, input)),
      day: days.map((input) => run(dayQuery, input)),
      page: pages.map((input) => run(page, input)),
    },
    null,
    1,
  )}\n`,
);
