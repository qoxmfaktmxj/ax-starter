import type { WorkCalendarKind } from "../contracts/day-work";
import {
  manualCalendarSource,
  type NationalHoliday,
  type NationalHolidayBlock,
  type NationalHolidayPreviewRow,
  type NationalHolidayYear,
} from "../contracts/national-holidays";
import { shiftDay } from "./day-work";

// LUNAR: 설날/추석 연휴는 일요일 또는 다른 공휴일과 겹칠 때 대체한다.
// WEEKEND: 토요일, 일요일 또는 다른 공휴일과 겹칠 때 대체한다.
// 규칙이 없는 항목(신정, 현충일, 선거일, 임시공휴일)은 대체하지 않는다.
export type DatasetHoliday = NationalHoliday & { rule?: "LUNAR" | "WEEKEND" };

type Dataset = {
  version: string;
  years: Record<number, { holidays: DatasetHoliday[]; gaps: string[] }>;
};

// 출처와 검증 기록: docs/attendance/NATIONAL_HOLIDAYS.md
// 날짜를 바꾸면 version을 올린다. 이미 반영한 항목에는 반영 당시 버전이 남는다.
export const nationalHolidayDataset: Dataset = {
  version: "KR-2026.12.11",
  years: {
    2026: {
      holidays: [
        { date: "2026-01-01", name: "1월 1일", category: "PUBLIC" },
        {
          date: "2026-02-16",
          name: "설날 연휴",
          category: "PUBLIC",
          rule: "LUNAR",
        },
        { date: "2026-02-17", name: "설날", category: "PUBLIC", rule: "LUNAR" },
        {
          date: "2026-02-18",
          name: "설날 연휴",
          category: "PUBLIC",
          rule: "LUNAR",
        },
        {
          date: "2026-03-01",
          name: "삼일절",
          category: "PUBLIC",
          rule: "WEEKEND",
        },
        {
          date: "2026-03-02",
          name: "대체공휴일(삼일절)",
          category: "SUBSTITUTE",
        },
        {
          date: "2026-05-01",
          name: "노동절",
          category: "PUBLIC",
          rule: "WEEKEND",
        },
        {
          date: "2026-05-05",
          name: "어린이날",
          category: "PUBLIC",
          rule: "WEEKEND",
        },
        {
          date: "2026-05-24",
          name: "부처님오신날",
          category: "PUBLIC",
          rule: "WEEKEND",
        },
        {
          date: "2026-05-25",
          name: "대체공휴일(부처님오신날)",
          category: "SUBSTITUTE",
        },
        {
          date: "2026-06-03",
          name: "전국동시지방선거일",
          category: "ELECTION",
        },
        { date: "2026-06-06", name: "현충일", category: "PUBLIC" },
        {
          date: "2026-07-17",
          name: "제헌절",
          category: "PUBLIC",
          rule: "WEEKEND",
        },
        {
          date: "2026-08-15",
          name: "광복절",
          category: "PUBLIC",
          rule: "WEEKEND",
        },
        {
          date: "2026-08-17",
          name: "대체공휴일(광복절)",
          category: "SUBSTITUTE",
        },
        {
          date: "2026-09-24",
          name: "추석 연휴",
          category: "PUBLIC",
          rule: "LUNAR",
        },
        { date: "2026-09-25", name: "추석", category: "PUBLIC", rule: "LUNAR" },
        {
          date: "2026-09-26",
          name: "추석 연휴",
          category: "PUBLIC",
          rule: "LUNAR",
        },
        {
          date: "2026-10-03",
          name: "개천절",
          category: "PUBLIC",
          rule: "WEEKEND",
        },
        {
          date: "2026-10-05",
          name: "대체공휴일(개천절)",
          category: "SUBSTITUTE",
        },
        {
          date: "2026-10-09",
          name: "한글날",
          category: "PUBLIC",
          rule: "WEEKEND",
        },
        {
          date: "2026-12-25",
          name: "기독탄신일",
          category: "PUBLIC",
          rule: "WEEKEND",
        },
      ],
      gaps: [],
    },
    2027: {
      holidays: [
        { date: "2027-01-01", name: "1월 1일", category: "PUBLIC" },
        {
          date: "2027-02-06",
          name: "설날 연휴",
          category: "PUBLIC",
          rule: "LUNAR",
        },
        { date: "2027-02-07", name: "설날", category: "PUBLIC", rule: "LUNAR" },
        {
          date: "2027-02-08",
          name: "설날 연휴",
          category: "PUBLIC",
          rule: "LUNAR",
        },
        {
          date: "2027-02-09",
          name: "대체공휴일(설날)",
          category: "SUBSTITUTE",
        },
        {
          date: "2027-03-01",
          name: "삼일절",
          category: "PUBLIC",
          rule: "WEEKEND",
        },
        {
          date: "2027-05-01",
          name: "노동절",
          category: "PUBLIC",
          rule: "WEEKEND",
        },
        {
          date: "2027-05-03",
          name: "대체공휴일(노동절)",
          category: "SUBSTITUTE",
        },
        {
          date: "2027-05-05",
          name: "어린이날",
          category: "PUBLIC",
          rule: "WEEKEND",
        },
        {
          date: "2027-05-13",
          name: "부처님오신날",
          category: "PUBLIC",
          rule: "WEEKEND",
        },
        { date: "2027-06-06", name: "현충일", category: "PUBLIC" },
        {
          date: "2027-07-17",
          name: "제헌절",
          category: "PUBLIC",
          rule: "WEEKEND",
        },
        {
          date: "2027-07-19",
          name: "대체공휴일(제헌절)",
          category: "SUBSTITUTE",
        },
        {
          date: "2027-08-15",
          name: "광복절",
          category: "PUBLIC",
          rule: "WEEKEND",
        },
        {
          date: "2027-08-16",
          name: "대체공휴일(광복절)",
          category: "SUBSTITUTE",
        },
        {
          date: "2027-09-14",
          name: "추석 연휴",
          category: "PUBLIC",
          rule: "LUNAR",
        },
        { date: "2027-09-15", name: "추석", category: "PUBLIC", rule: "LUNAR" },
        {
          date: "2027-09-16",
          name: "추석 연휴",
          category: "PUBLIC",
          rule: "LUNAR",
        },
        {
          date: "2027-10-03",
          name: "개천절",
          category: "PUBLIC",
          rule: "WEEKEND",
        },
        {
          date: "2027-10-04",
          name: "대체공휴일(개천절)",
          category: "SUBSTITUTE",
        },
        {
          date: "2027-10-09",
          name: "한글날",
          category: "PUBLIC",
          rule: "WEEKEND",
        },
        {
          date: "2027-10-11",
          name: "대체공휴일(한글날)",
          category: "SUBSTITUTE",
        },
        {
          date: "2027-12-25",
          name: "기독탄신일",
          category: "PUBLIC",
          rule: "WEEKEND",
        },
        {
          date: "2027-12-27",
          name: "대체공휴일(기독탄신일)",
          category: "SUBSTITUTE",
        },
      ],
      gaps: [],
    },
  },
};

export function nationalHolidays(
  year: number,
): NationalHolidayYear | undefined {
  const entry = nationalHolidayDataset.years[year];
  if (!entry) return undefined;
  return {
    holidays: entry.holidays.map(({ date, name, category }) => ({
      date,
      name,
      category,
    })),
    gaps: [...entry.gaps],
  };
}

const weekday = (date: string) => new Date(date + "T00:00:00Z").getUTCDay();

// 관공서의 공휴일에 관한 규정 제3조. 대체 사유 하나마다 사유일(설날/추석은 연휴 마지막 날)
// 다음의 첫 번째 비공휴일(토요일, 일요일, 공휴일이 아닌 날)을 하나씩 배정한다.
export function deriveSubstituteHolidays(holidays: DatasetHoliday[]) {
  const base = holidays.filter((h) => h.category !== "SUBSTITUTE");
  const lunarDates = new Set(
    base.filter((h) => h.rule === "LUNAR").map((h) => h.date),
  );
  const byDate = new Map<string, DatasetHoliday[]>();
  for (const h of base) byDate.set(h.date, [...(byDate.get(h.date) ?? []), h]);
  const triggers: string[] = [];
  for (const [date, list] of [...byDate].sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    const lunar = list.filter((h) => h.rule === "LUNAR").length;
    const weekend = list.filter((h) => h.rule === "WEEKEND").length;
    const day = weekday(date);
    const count =
      day === 0
        ? lunar + weekend
        : day === 6
          ? weekend + Math.min(lunar, list.length - 1)
          : Math.min(lunar + weekend, list.length - 1);
    let after = date;
    if (lunar)
      while (lunarDates.has(shiftDay(after, 1))) after = shiftDay(after, 1);
    for (let i = 0; i < count; i++) triggers.push(after);
  }
  const taken = new Set(base.map((h) => h.date));
  const result: string[] = [];
  for (const after of triggers.sort()) {
    let candidate = shiftDay(after, 1);
    while ([0, 6].includes(weekday(candidate)) || taken.has(candidate))
      candidate = shiftDay(candidate, 1);
    taken.add(candidate);
    result.push(candidate);
  }
  return result.sort();
}

export type CalendarMarkSource = {
  date: string;
  kind: WorkCalendarKind;
  name: string;
  source: string;
};
export type NationalHolidayRow = Omit<
  NationalHolidayPreviewRow,
  "orgId" | "orgName"
>;

// 조직 하나의 반영 결과를 날짜순으로 분류한다. 명시 항목은 언제나 우선하며
// 데이터셋에서 만든 항목이 현재 데이터셋에 없으면 STALE로만 보여 주고 바꾸지 않는다.
export function classifyNationalHolidays({
  holidays,
  marks,
  blocks,
}: {
  holidays: NationalHoliday[];
  marks: CalendarMarkSource[];
  blocks: (date: string) => NationalHolidayBlock[];
}): NationalHolidayRow[] {
  const byDate = new Map(marks.map((mark) => [mark.date, mark]));
  const dates = new Set(holidays.map((h) => h.date));
  const rows: NationalHolidayRow[] = holidays.map((h) => {
    const mark = byDate.get(h.date);
    if (mark)
      return {
        ...h,
        status: mark.kind === "HOLIDAY" ? "EXISTS" : "CONFLICT",
        existing: { kind: mark.kind, name: mark.name, source: mark.source },
      };
    const reasons = blocks(h.date);
    return reasons.length
      ? { ...h, status: "BLOCKED", blocks: reasons }
      : { ...h, status: "ADD" };
  });
  for (const mark of marks)
    if (mark.source !== manualCalendarSource && !dates.has(mark.date))
      rows.push({
        date: mark.date,
        name: mark.name,
        category: null,
        status: "STALE",
        existing: { kind: mark.kind, name: mark.name, source: mark.source },
      });
  return rows.sort((a, b) => a.date.localeCompare(b.date));
}
