import { describe, expect, it } from "vitest";
import {
  classifyNationalHolidays,
  deriveSubstituteHolidays,
  nationalHolidayDataset,
  nationalHolidays,
  type DatasetHoliday,
} from "../../packages/core/national-holidays";

const dates = (year: number, category?: string) =>
  (nationalHolidays(year)?.holidays ?? [])
    .filter((h) => !category || h.category === category)
    .map((h) => h.date);

describe("대체공휴일 규칙", () => {
  it("2025 공식 사례(삼일절 토요일, 어린이날/부처님오신날 겹침, 추석 일요일)를 재현한다", () => {
    const base: DatasetHoliday[] = [
      { date: "2025-01-01", name: "신정", category: "PUBLIC" },
      {
        date: "2025-01-28",
        name: "설날 연휴",
        category: "PUBLIC",
        rule: "LUNAR",
      },
      { date: "2025-01-29", name: "설날", category: "PUBLIC", rule: "LUNAR" },
      {
        date: "2025-01-30",
        name: "설날 연휴",
        category: "PUBLIC",
        rule: "LUNAR",
      },
      {
        date: "2025-03-01",
        name: "삼일절",
        category: "PUBLIC",
        rule: "WEEKEND",
      },
      {
        date: "2025-05-05",
        name: "어린이날",
        category: "PUBLIC",
        rule: "WEEKEND",
      },
      {
        date: "2025-05-05",
        name: "부처님오신날",
        category: "PUBLIC",
        rule: "WEEKEND",
      },
      { date: "2025-06-06", name: "현충일", category: "PUBLIC" },
      {
        date: "2025-08-15",
        name: "광복절",
        category: "PUBLIC",
        rule: "WEEKEND",
      },
      {
        date: "2025-10-03",
        name: "개천절",
        category: "PUBLIC",
        rule: "WEEKEND",
      },
      {
        date: "2025-10-05",
        name: "추석 연휴",
        category: "PUBLIC",
        rule: "LUNAR",
      },
      { date: "2025-10-06", name: "추석", category: "PUBLIC", rule: "LUNAR" },
      {
        date: "2025-10-07",
        name: "추석 연휴",
        category: "PUBLIC",
        rule: "LUNAR",
      },
      {
        date: "2025-10-09",
        name: "한글날",
        category: "PUBLIC",
        rule: "WEEKEND",
      },
      {
        date: "2025-12-25",
        name: "성탄절",
        category: "PUBLIC",
        rule: "WEEKEND",
      },
    ];
    expect(deriveSubstituteHolidays(base)).toEqual([
      "2025-03-03",
      "2025-05-06",
      "2025-10-08",
    ]);
  });

  it("설날/추석은 토요일과 겹쳐도 대체하지 않고 일요일이면 연휴 다음 평일로 대체한다", () => {
    const lunar = (date: string): DatasetHoliday => ({
      date,
      name: "설날",
      category: "PUBLIC",
      rule: "LUNAR",
    });
    expect(
      deriveSubstituteHolidays(
        ["2026-09-24", "2026-09-25", "2026-09-26"].map(lunar),
      ),
    ).toEqual([]);
    expect(
      deriveSubstituteHolidays(
        ["2027-02-06", "2027-02-07", "2027-02-08"].map(lunar),
      ),
    ).toEqual(["2027-02-09"]);
  });

  it("신정, 현충일, 선거일은 주말과 겹쳐도 대체하지 않는다", () => {
    expect(
      deriveSubstituteHolidays([
        { date: "2022-01-01", name: "신정", category: "PUBLIC" },
        { date: "2027-06-06", name: "현충일", category: "PUBLIC" },
        { date: "2026-06-06", name: "현충일", category: "PUBLIC" },
      ]),
    ).toEqual([]);
  });
});

describe("국가 공휴일 데이터셋", () => {
  it("버전과 연도별 목록을 제공하고 없는 연도는 비워 둔다", () => {
    expect(nationalHolidayDataset.version).toMatch(/^KR-\d{4}\.\d{2}\.\d{2}$/);
    expect(Object.keys(nationalHolidayDataset.years)).toEqual(["2026", "2027"]);
    expect(nationalHolidays(2025)).toBeUndefined();
  });

  for (const year of [2026, 2027]) {
    it(
      year + "년 대체공휴일은 기본 공휴일에서 규칙으로 계산한 날짜와 같다",
      () => {
        const entries = nationalHolidayDataset.years[year].holidays;
        expect(dates(year, "SUBSTITUTE")).toEqual(
          deriveSubstituteHolidays(entries),
        );
      },
    );
    it(year + "년 항목은 해당 연도 안에서 날짜순이고 금지 문자가 없다", () => {
      const list = nationalHolidays(year)!.holidays;
      expect(list.every((h) => h.date.startsWith(year + "-"))).toBe(true);
      expect(list.map((h) => h.date)).toEqual(
        [...list.map((h) => h.date)].sort(),
      );
      expect(new Set(list.map((h) => h.date)).size).toBe(list.length);
      const text = JSON.stringify(nationalHolidayDataset);
      expect(/[\u00b7\u2013\u2014]/.test(text)).toBe(false);
    });
  }

  it("2026년 대체공휴일과 선거일, 노동절/제헌절 공휴일을 구분한다", () => {
    expect(dates(2026, "SUBSTITUTE")).toEqual([
      "2026-03-02",
      "2026-05-25",
      "2026-08-17",
      "2026-10-05",
    ]);
    expect(dates(2026, "ELECTION")).toEqual(["2026-06-03"]);
    expect(dates(2026, "PUBLIC")).toEqual(
      expect.arrayContaining(["2026-05-01", "2026-07-17"]),
    );
    expect(dates(2026)).toHaveLength(22);
    expect(dates(2026)).toContain("2026-02-17");
    expect(dates(2026)).toContain("2026-09-25");
    expect(dates(2026)).not.toContain("2026-09-28");
  });

  it("2027년 설날 일요일과 노동절/제헌절/광복절/개천절/한글날/기독탄신일 주말을 대체한다", () => {
    expect(dates(2027, "SUBSTITUTE")).toEqual([
      "2027-02-09",
      "2027-05-03",
      "2027-07-19",
      "2027-08-16",
      "2027-10-04",
      "2027-10-11",
      "2027-12-27",
    ]);
    // 2027년 월력요항: 일요일 52일 + 그 밖의 공휴일 24일 = 76일
    expect(dates(2027)).toHaveLength(24);
    expect(dates(2027, "ELECTION")).toEqual([]);
  });
});

describe("반영 미리보기 분류", () => {
  const holidays = [
    { date: "2026-03-01", name: "삼일절", category: "PUBLIC" as const },
    { date: "2026-03-02", name: "대체공휴일", category: "SUBSTITUTE" as const },
    { date: "2026-05-05", name: "어린이날", category: "PUBLIC" as const },
    { date: "2026-06-03", name: "선거일", category: "ELECTION" as const },
    { date: "2026-10-09", name: "한글날", category: "PUBLIC" as const },
  ];
  it("추가, 이미 있음, 충돌, 마감, 이전 버전 항목을 구분하고 명시 항목을 우선한다", () => {
    const rows = classifyNationalHolidays({
      holidays,
      marks: [
        { date: "2026-03-01", kind: "HOLIDAY", name: "창립", source: "MANUAL" },
        {
          date: "2026-03-02",
          kind: "WORKDAY",
          name: "대체 근무",
          source: "MANUAL",
        },
        {
          date: "2026-06-03",
          kind: "WORKDAY",
          name: "근무",
          source: "MANUAL",
        },
        {
          date: "2026-07-01",
          kind: "HOLIDAY",
          name: "삭제된 날",
          source: "KR-2026.01.01",
        },
      ],
      blocks: (date) => (date === "2026-05-05" ? ["CLOSED", "PAYROLL"] : []),
    });
    expect(rows.map((r) => [r.date, r.status])).toEqual([
      ["2026-03-01", "EXISTS"],
      ["2026-03-02", "CONFLICT"],
      ["2026-05-05", "BLOCKED"],
      ["2026-06-03", "CONFLICT"],
      ["2026-07-01", "STALE"],
      ["2026-10-09", "ADD"],
    ]);
    expect(rows[0].existing).toEqual({
      kind: "HOLIDAY",
      name: "창립",
      source: "MANUAL",
    });
    expect(rows[2].blocks).toEqual(["CLOSED", "PAYROLL"]);
    expect(rows[4]).toMatchObject({ category: null, name: "삭제된 날" });
  });
});
