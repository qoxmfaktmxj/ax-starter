import { z } from "zod";
import type { WorkCalendarKind } from "./day-work";

// PUBLIC: 관공서의 공휴일에 관한 규정 제2조, SUBSTITUTE: 같은 규정 제3조 대체공휴일,
// ELECTION: 제2조 제10호의2 선거일, TEMPORARY: 제2조 제11호 임시공휴일.
// 노동절(5월 1일)은 2026-05-01부터 제2조 제6호 공휴일이므로 PUBLIC이다.
export const nationalHolidayCategories = [
  "PUBLIC",
  "SUBSTITUTE",
  "ELECTION",
  "TEMPORARY",
] as const;
export type NationalHolidayCategory =
  (typeof nationalHolidayCategories)[number];
export type NationalHoliday = {
  date: string;
  name: string;
  category: NationalHolidayCategory;
};
export type NationalHolidayYear = {
  holidays: NationalHoliday[];
  // 공식 발표 전이라 넣지 않은 날짜 등 데이터 공백을 사람이 읽을 문장으로 남긴다.
  gaps: string[];
};

// 수동 등록 표지. 데이터셋으로 만든 항목에는 데이터셋 버전을 저장한다.
export const manualCalendarSource = "MANUAL";

export const nationalHolidayStatuses = [
  "ADD",
  "EXISTS",
  "CONFLICT",
  "BLOCKED",
  "STALE",
] as const;
export type NationalHolidayStatus = (typeof nationalHolidayStatuses)[number];
export const nationalHolidayBlocks = ["CLOSED", "PAYROLL", "LEAVE"] as const;
export type NationalHolidayBlock = (typeof nationalHolidayBlocks)[number];

export type NationalHolidayPreviewRow = {
  orgId: string;
  orgName: string;
  date: string;
  name: string;
  category: NationalHolidayCategory | null;
  status: NationalHolidayStatus;
  existing?: { kind: WorkCalendarKind; name: string; source: string };
  blocks?: NationalHolidayBlock[];
};
export type NationalHolidayPreview = {
  datasetVersion: string;
  year: number;
  years: number[];
  gaps: string[];
  orgId: string | null;
  organizations: { id: string; name: string }[];
  rows: NationalHolidayPreviewRow[];
  counts: Record<NationalHolidayStatus, number>;
  version: string;
};

const year = z.coerce.number().int().min(1900).max(9998);
export const nationalHolidayQuery = z.strictObject({
  year,
  orgId: z.uuid().optional(),
});
export const nationalHolidayCommand = z.strictObject({
  requestId: z.uuid(),
  year,
  orgId: z.uuid().nullable(),
  datasetVersion: z.string().min(1).max(40),
  version: z.string().length(64),
});
export type NationalHolidayCommand = z.infer<typeof nationalHolidayCommand>;
export type NationalHolidayResult = {
  id: string;
  datasetVersion: string;
  counts: Record<NationalHolidayStatus, number>;
  markIds: string[];
};
