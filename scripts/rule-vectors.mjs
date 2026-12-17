// 화면과 서버가 함께 쓰는 계산 규칙의 입력과 TS 결과를 벡터로 만든다. Rust ax-rules의 tests/<rule>.rs가 읽는다.
// 사용법:
//   pnpm exec tsx scripts/rule-vectors.mjs attendance day-work national-holidays work-regimes
// 규칙마다 crates/rules/tests/fixtures/<rule>.json을 쓴다. packages/core의 함수 결과를 JSON.stringify로 적는다.
// DB, 네트워크, 비밀값을 쓰지 않는다. 입력은 tests/unit의 사례와 경계 값이다.
import { payrollTax, socialInsurance } from "./payroll-vectors.mjs";
import { writeFileSync } from "node:fs";
import { severance, severanceTax } from "./severance-vectors.mjs";
import { fileURLToPath } from "node:url";
import {
  dayBounds,
  nextPunches,
  stateAfter,
  summarizeDay,
} from "../packages/core/attendance.ts";
import {
  applyCalendarDays,
  assignShiftDates,
  compareDay,
  isOvernight,
  monthEnd,
  planClock,
  planMinutes,
  shiftDay,
  totals,
  weekStart,
  workedIntervals,
} from "../packages/core/day-work.ts";
import {
  classifyNationalHolidays,
  deriveSubstituteHolidays,
  nationalHolidayDataset,
  nationalHolidays,
} from "../packages/core/national-holidays.ts";
import {
  calculateWorkRegimeSettlement,
  canResolveWorkRegimeFacts,
  canReviewWorkRegimeFacts,
  validateWorkRegime,
  workRegimeMonthEnd,
} from "../packages/core/work-regimes.ts";
import { planFields } from "../packages/contracts/day-work.ts";

const kinds = ["IN", "BREAK", "RESUME", "OUT"];
const at = (day, clock) => new Date(`${day}T${clock}:00+09:00`).toISOString();

function attendance() {
  const start = dayBounds("2026-12-07").start;
  const shifted = (minutes) =>
    new Date(start.getTime() + minutes * 60000).toISOString();
  const event = (minutes, kind) => ({
    id: String(minutes),
    at: shifted(minutes),
    kind,
  });
  const summaries = [
    [
      1000,
      undefined,
      [
        [540, "IN"],
        [720.75, "BREAK"],
        [751.25, "RESUME"],
        [960, "OUT"],
        [970, "IN"],
        [980, "OUT"],
      ],
    ],
    [
      75,
      "IN",
      [
        [30, "BREAK"],
        [60, "RESUME"],
      ],
    ],
    [40, "BREAK", [[30, "OUT"]]],
    [
      5,
      undefined,
      [
        [1, "IN"],
        [1.6, "OUT"],
        [2, "IN"],
        [2.6, "OUT"],
      ],
    ],
    [1440, "RESUME", []],
    [1440, undefined, []],
    [1440, "OUT", [[100, "IN"]]],
    [0, "IN", []],
    [
      1440,
      undefined,
      [
        [10, "IN"],
        [10, "OUT"],
        [10, "IN"],
      ],
    ],
  ].map(([until, prior, rows]) => {
    const events = rows.map(([m, k]) => event(m, k));
    const untilAt = new Date(start.getTime() + until * 60000);
    return {
      start: start.toISOString(),
      until: untilAt.toISOString(),
      prior: prior ?? null,
      events,
      serialized: JSON.stringify(summarizeDay(start, untilAt, prior, events)),
    };
  });
  return {
    stateAfter: [...kinds, null].map((kind) => ({
      kind,
      state: stateAfter(kind ?? undefined),
    })),
    nextPunches,
    dayBounds: [
      "2026-12-07",
      "2024-02-29",
      "1900-01-01",
      "9998-12-31",
      "2026-01-01",
    ].map((day) => {
      const { start: s, end } = dayBounds(day);
      return { day, start: s.toISOString(), end: end.toISOString() };
    }),
    summaries,
  };
}

// 근무표는 저장 전 계약(planFields.parse)을 거친 키 순서로 넣는다.
const plan = (more = {}) =>
  planFields.parse({
    from: "2026-11-30",
    to: "2026-11-30",
    weekdays: [1, 2, 3, 4, 5],
    daysOff: [],
    start: "09:00",
    end: "18:00",
    breakStart: "12:00",
    breakEnd: "13:00",
    ...more,
  });
const night = (from, to, more = {}) =>
  plan({
    from,
    to,
    weekdays: [1, 2, 3, 4, 5, 6, 7],
    start: "21:00",
    end: "06:00",
    endDayOffset: 1,
    breakStart: "00:30",
    breakStartDayOffset: 1,
    breakEnd: "01:30",
    breakEndDayOffset: 1,
    ...more,
  });
const events = (rows) =>
  rows.map(([day, clock, kind, corrected]) => ({
    at: at(day, clock),
    kind,
    corrected: corrected ?? false,
  }));

function dayWork() {
  const days = [
    "2026-11-30",
    "2027-01-01",
    "2024-02-29",
    "2024-12-31",
    "2026-03-01",
    "1900-01-01",
    "9998-12-31",
    "2023-02-28",
  ];
  const plans = [
    plan(),
    plan({ breakStart: null, breakEnd: null }),
    night("2026-12-01", "2026-12-31"),
    night("2026-12-31", "2027-01-01", {
      start: "22:00",
      breakStart: "02:00",
      breakEnd: "02:30",
    }),
    plan({
      start: "23:00",
      breakStart: "23:00",
      breakStartDayOffset: 0,
      breakEnd: "00:00",
      breakEndDayOffset: 1,
      end: "07:00",
      endDayOffset: 1,
    }),
  ];
  const regime = {
    assignmentId: "11111111-1111-4111-8111-111111111111",
    kind: "FLEXIBLE",
    standardDayMinutes: 480,
  };
  const compare = [
    [
      "2026-11-30",
      plan(),
      events([
        ["2026-11-30", "09:10", "IN"],
        ["2026-11-30", "12:00", "BREAK"],
        ["2026-11-30", "13:00", "RESUME"],
        ["2026-11-30", "18:10", "OUT"],
      ]),
      null,
      "2026-12-01T00:00:00+09:00",
    ],
    [
      "2026-11-30",
      plan(),
      events([["2026-11-30", "09:00", "IN"]]),
      null,
      "2026-12-01T00:00:00+09:00",
    ],
    ["2026-11-29", null, [], "IN", "2026-12-01T00:00:00+09:00"],
    ["2026-11-30", plan(), [], null, "2026-12-01T00:00:00+09:00"],
    ["2026-11-30", null, [], null, "2026-12-01T00:00:00+09:00"],
    [
      "2026-11-30",
      plan({ daysOff: ["2026-11-30"] }),
      [],
      null,
      "2026-12-01T00:00:00+09:00",
    ],
    ["2026-11-30", plan(), [], null, "2026-11-30T17:59:00+09:00"],
    ["2026-11-30", plan(), [], null, "2026-11-29T10:00:00+09:00"],
    ["2026-11-29", plan(), [], null, "2026-11-28T10:00:00+09:00"],
    ["2026-11-29", null, [], null, "2026-11-28T10:00:00+09:00", regime],
    [
      "2026-11-29",
      null,
      events([
        ["2026-11-29", "10:00", "IN"],
        ["2026-11-29", "11:00", "OUT", true],
      ]),
      null,
      "2026-12-01T00:00:00+09:00",
    ],
    [
      "2026-11-29",
      plan(),
      events([
        ["2026-11-29", "10:00", "IN"],
        ["2026-11-29", "11:00", "OUT"],
      ]),
      null,
      "2026-12-01T00:00:00+09:00",
    ],
    [
      "2026-11-29",
      null,
      events([
        ["2026-11-29", "10:00", "IN"],
        ["2026-11-29", "11:00", "OUT"],
      ]),
      null,
      "2026-12-01T00:00:00+09:00",
      regime,
    ],
    [
      "2026-11-30",
      plan(),
      events([["2026-11-30", "10:00", "OUT"]]),
      "IN",
      "2026-12-01T00:00:00+09:00",
    ],
    [
      "2026-11-29",
      null,
      [],
      "BREAK",
      "2026-12-01T00:00:00+09:00",
      { assignmentId: regime.assignmentId, kind: "SELECTIVE" },
    ],
    [
      "2026-12-01",
      night("2026-12-01", "2026-12-02"),
      events([
        ["2026-12-01", "21:00", "IN"],
        ["2026-12-02", "00:30", "BREAK"],
        ["2026-12-02", "01:30", "RESUME"],
        ["2026-12-02", "06:00", "OUT"],
      ]),
      null,
      at("2026-12-02", "07:00"),
    ],
    [
      "2026-12-02",
      night("2026-12-01", "2026-12-02"),
      [],
      null,
      at("2026-12-02", "07:00"),
    ],
    [
      "2026-12-01",
      night("2026-12-01", "2026-12-02"),
      [],
      null,
      at("2026-12-02", "05:59"),
    ],
    [
      "2026-12-01",
      night("2026-12-01", "2026-12-02"),
      [],
      null,
      at("2026-12-02", "06:00"),
    ],
    [
      "2026-12-31",
      plans[3],
      events([["2026-12-31", "22:00", "IN"]]),
      null,
      at("2027-01-01", "03:00"),
    ],
    [
      "2026-12-31",
      plans[3],
      events([
        ["2026-12-31", "22:00", "IN"],
        ["2027-01-01", "02:00", "BREAK"],
        ["2027-01-01", "02:30", "RESUME"],
        ["2027-01-01", "06:00", "OUT"],
      ]),
      null,
      at("2027-01-01", "07:00"),
    ],
    ["2027-01-01", plans[3], [], null, at("2027-01-01", "07:00")],
    [
      "2026-11-30",
      plan(),
      events([
        ["2026-11-30", "05:00", "IN"],
        ["2026-11-30", "23:30", "OUT"],
      ]),
      null,
      "2026-12-01T00:00:00+09:00",
    ],
  ].map(([date, p, evs, prior, now, reg]) => ({
    date,
    plan: p,
    events: evs,
    prior,
    now: new Date(now).toISOString(),
    regime: reg ?? null,
    serialized: JSON.stringify(
      compareDay(
        date,
        p,
        evs,
        prior ?? undefined,
        new Date(now),
        reg ?? undefined,
      ),
    ),
  }));
  // 근무일 묶음별 달력일 재집계와 합계. keep은 유지할 근무일 번호다.
  const groups = [
    [[0], []],
    [[15, 16], []],
    [[20, 21], []],
    [[0, 3, 4], []],
    [[15, 16], [1]],
    [[22], []],
  ].map(([indexes, keep]) => {
    const list = indexes.map((i) => JSON.parse(compare[i].serialized));
    const input = JSON.parse(JSON.stringify(list));
    const kept = new Set(keep.map((i) => list[i]));
    applyCalendarDays(list, (day) => kept.has(day));
    return {
      days: input,
      keep,
      serialized: JSON.stringify(list),
      totals: JSON.stringify(totals(list)),
    };
  });
  const shiftRows = events([
    ["2026-12-01", "21:00", "IN"],
    ["2026-12-02", "06:00", "OUT"],
    ["2026-12-02", "21:00", "IN"],
  ]);
  const shifts = [
    [shiftRows, {}, []],
    [shiftRows, {}, ["2026-12-01", "2026-12-02"]],
    [
      events([
        ["2026-12-02", "01:00", "BREAK"],
        ["2026-12-02", "02:00", "RESUME"],
        ["2026-12-02", "06:00", "OUT"],
      ]),
      { kind: "IN", date: "2026-12-01" },
      ["2026-12-01"],
    ],
    [
      events([["2026-12-02", "01:00", "OUT"]]),
      { kind: "IN", date: "2026-12-01" },
      [],
    ],
    [
      events([["2026-12-03", "01:00", "OUT"]]),
      { kind: "IN", date: "2026-12-01" },
      ["2026-12-01", "2026-12-02"],
    ],
    [
      events([["2026-12-02", "01:00", "OUT"]]),
      { kind: "OUT", date: "2026-12-01" },
      ["2026-12-01"],
    ],
    [events([["2026-12-02", "01:00", "OUT"]]), { kind: "IN" }, ["2026-12-01"]],
  ].map(([rows, prior, overnights]) => ({
    events: rows,
    prior,
    overnights,
    dates: assignShiftDates(rows, prior, (d) => overnights.includes(d)),
  }));
  return {
    shiftDay: days.flatMap((day) =>
      [-1, 1, 0, 31, -366].map((delta) => ({
        day,
        delta,
        result: shiftDay(day, delta),
      })),
    ),
    weekStart: days.map((day) => ({ day, result: weekStart(day) })),
    monthEnd: [...days, "2024-02-01", "2023-02-15"].map((day) => ({
      day,
      result: monthEnd(day),
    })),
    planClock: [
      ["09:00", null],
      ["00:30", 1],
      ["23:59", 0],
      ["06:00", 1],
    ].map(([clock, offset]) => ({
      clock,
      offset,
      result: planClock(clock, offset ?? undefined),
    })),
    plans: plans.map((p) => ({
      plan: p,
      minutes: planMinutes(p),
      overnight: isOvernight(p),
    })),
    intervals: compare.map((c) => ({
      events: c.events,
      result: workedIntervals(c.events),
    })),
    compare,
    groups,
    shifts,
  };
}

function holidays() {
  const synthetic = [
    [
      ["2025-01-01", "신정", "PUBLIC"],
      ["2025-01-28", "설날 연휴", "PUBLIC", "LUNAR"],
      ["2025-01-29", "설날", "PUBLIC", "LUNAR"],
      ["2025-01-30", "설날 연휴", "PUBLIC", "LUNAR"],
      ["2025-03-01", "삼일절", "PUBLIC", "WEEKEND"],
      ["2025-05-05", "어린이날", "PUBLIC", "WEEKEND"],
      ["2025-05-05", "부처님오신날", "PUBLIC", "WEEKEND"],
      ["2025-06-06", "현충일", "PUBLIC"],
      ["2025-08-15", "광복절", "PUBLIC", "WEEKEND"],
      ["2025-10-03", "개천절", "PUBLIC", "WEEKEND"],
      ["2025-10-05", "추석 연휴", "PUBLIC", "LUNAR"],
      ["2025-10-06", "추석", "PUBLIC", "LUNAR"],
      ["2025-10-07", "추석 연휴", "PUBLIC", "LUNAR"],
      ["2025-10-09", "한글날", "PUBLIC", "WEEKEND"],
      ["2025-12-25", "성탄절", "PUBLIC", "WEEKEND"],
    ],
    [
      ["2026-09-24", "설날", "PUBLIC", "LUNAR"],
      ["2026-09-25", "설날", "PUBLIC", "LUNAR"],
      ["2026-09-26", "설날", "PUBLIC", "LUNAR"],
    ],
    [
      ["2027-02-06", "설날", "PUBLIC", "LUNAR"],
      ["2027-02-07", "설날", "PUBLIC", "LUNAR"],
      ["2027-02-08", "설날", "PUBLIC", "LUNAR"],
    ],
    [
      ["2022-01-01", "신정", "PUBLIC"],
      ["2027-06-06", "현충일", "PUBLIC"],
      ["2026-06-06", "현충일", "PUBLIC"],
    ],
    [
      ["2026-02-14", "가상", "PUBLIC", "WEEKEND"],
      ["2026-02-14", "가상2", "PUBLIC", "LUNAR"],
      ["2026-02-15", "가상3", "PUBLIC", "LUNAR"],
      ["2026-02-16", "가상4", "PUBLIC"],
    ],
    [
      ["2026-05-02", "가상", "PUBLIC", "LUNAR"],
      ["2026-05-02", "가상2", "PUBLIC", "LUNAR"],
      ["2026-05-04", "가상3", "SUBSTITUTE", "WEEKEND"],
    ],
  ].map((rows) =>
    rows.map(([date, name, category, rule]) => ({
      date,
      name,
      category,
      ...(rule ? { rule } : {}),
    })),
  );
  const derive = [
    ...synthetic,
    ...Object.values(nationalHolidayDataset.years).map((y) => y.holidays),
  ].map((list) => ({ holidays: list, result: deriveSubstituteHolidays(list) }));
  const sample = [
    { date: "2026-03-01", name: "삼일절", category: "PUBLIC" },
    { date: "2026-03-02", name: "대체공휴일", category: "SUBSTITUTE" },
    { date: "2026-05-05", name: "어린이날", category: "PUBLIC" },
    { date: "2026-06-03", name: "선거일", category: "ELECTION" },
    { date: "2026-10-09", name: "한글날", category: "PUBLIC" },
  ];
  const marks = [
    { date: "2026-03-01", kind: "HOLIDAY", name: "창립", source: "MANUAL" },
    {
      date: "2026-03-02",
      kind: "WORKDAY",
      name: "대체 근무",
      source: "MANUAL",
    },
    { date: "2026-06-03", kind: "WORKDAY", name: "근무", source: "MANUAL" },
    {
      date: "2026-07-01",
      kind: "HOLIDAY",
      name: "삭제된 날",
      source: "KR-2026.01.01",
    },
    {
      date: "2026-01-01",
      kind: "HOLIDAY",
      name: "옛 신정",
      source: "KR-2026.01.01",
    },
    {
      date: "2026-10-09",
      kind: "HOLIDAY",
      name: "한글날",
      source: "KR-2026.01.01",
    },
  ];
  const blocked = {
    "2026-05-05": ["CLOSED", "PAYROLL"],
    "2026-06-03": ["LEAVE"],
    "2026-10-09": ["CLOSED", "PAYROLL", "LEAVE"],
  };
  const classify = [
    [sample, marks, blocked],
    [sample, [], {}],
    [sample, [], blocked],
    [[], marks, blocked],
    [nationalHolidays(2026).holidays, marks, blocked],
  ].map(([list, m, b]) => ({
    holidays: list,
    marks: m,
    blocks: b,
    serialized: JSON.stringify(
      classifyNationalHolidays({
        holidays: list,
        marks: m,
        blocks: (date) => b[date] ?? [],
      }),
    ),
  }));
  return {
    dataset: nationalHolidayDataset,
    years: [2024, 2025, 2026, 2027, 2028].map((year) => ({
      year,
      serialized: JSON.stringify(nationalHolidays(year) ?? null),
    })),
    derive,
    classify,
  };
}

// tests/unit/work-regimes.test.ts의 계획 제한, 검토 기간, 의무시간대와 증빙 구간.
function workRegimes() {
  const monday = "2026-01-05";
  const tuesday = "2026-01-06";
  const day = (date, overrides) => ({
    date,
    start: "09:00",
    end: "18:00",
    breakStart: "12:00",
    breakEnd: "13:00",
    ...overrides,
  });
  const base = {
    kind: "SELECTIVE_STANDARD",
    from: "2026-01-01",
    to: "2026-01-31",
    workRulesRef: "가상 취업규칙",
    agreementRef: "가상 근로자대표 합의",
    agreementDate: "2025-12-15",
    eligibilityConfirmed: true,
    standardDayMinutes: 480,
    agreedTotalMinutes: 9600,
    days: [day(monday)],
  };
  const flexible = {
    ...base,
    kind: "FLEXIBLE_2_WEEK",
    to: "2026-01-14",
    standardDayMinutes: undefined,
    agreedTotalMinutes: undefined,
    wageProtectionRef: "가상 임금보전 근거",
  };
  const longDays = Array.from({ length: 4 }, (_, i) =>
    day(shiftDay(monday, i), { start: "08:00", end: "22:00" }),
  );
  const week = Array.from({ length: 6 }, (_, i) => day(shiftDay(monday, i)));
  const sixMonths = {
    ...flexible,
    kind: "FLEXIBLE_6_MONTH",
    to: "2026-04-30",
    wageProtectionMethod: "FILED",
    days: [
      day(monday, {
        start: "13:00",
        end: "23:00",
        breakStart: "18:00",
        breakEnd: "19:00",
        notifiedOn: "2025-12-22",
      }),
      day(tuesday, { start: "09:30", notifiedOn: "2025-12-23" }),
    ],
  };
  const validate = [
    base,
    { ...base, to: "2026-02-01" },
    ...["2026-03-31", "2026-04-01"].map((to) => ({
      ...base,
      kind: "SELECTIVE_RND",
      to,
    })),
    flexible,
    { ...flexible, to: "2026-01-15" },
    { ...flexible, kind: "FLEXIBLE_3_MONTH", to: "2026-03-31" },
    ...["2026-03-31", "2026-06-30", "2026-07-01"].map((to) => ({
      ...flexible,
      kind: "FLEXIBLE_6_MONTH",
      to,
    })),
    { ...flexible, days: longDays },
    { ...flexible, kind: "FLEXIBLE_3_MONTH", days: [...longDays, week[4]] },
    { ...flexible, from: monday, to: "2026-01-11", days: week },
    sixMonths,
    {
      ...sixMonths,
      days: [
        sixMonths.days[0],
        day(tuesday, { start: "10:00", notifiedOn: "2025-12-22" }),
      ],
    },
    {
      ...sixMonths,
      wageProtectionMethod: undefined,
      agreementDate: "2026-01-02",
    },
    {
      ...base,
      eligibilityConfirmed: false,
      workRulesRef: null,
      agreementRef: null,
      standardDayMinutes: null,
    },
    { ...base, kind: "FLEXIBLE_2_WEEK" },
    { ...base, agreedTotalMinutes: 10629 },
    {
      ...base,
      coreWindow: { start: "08:00", end: "17:00" },
      flexWindow: { start: "09:00", end: "17:00" },
    },
    {
      ...base,
      days: [day(tuesday, { breakEnd: null }), day(tuesday), day("2026-02-01")],
    },
    { ...base, days: [day(monday, { breakStart: null, breakEnd: null })] },
  ].map((assignment) => ({
    assignment,
    serialized: JSON.stringify(validateWorkRegime(assignment)),
  }));

  const settle = [];
  function check(assignment, facts, options, resolutions = []) {
    const result = calculateWorkRegimeSettlement(assignment, facts, options);
    settle.push({
      assignment,
      facts,
      options,
      serialized: JSON.stringify(result),
      reviewable: canReviewWorkRegimeFacts(result),
      resolutions: resolutions.map((input) => ({
        input,
        output: canResolveWorkRegimeFacts(result, input),
      })),
    });
  }
  function daily({ from, to }, updates = {}) {
    const rows = [];
    for (let date = from; date <= to; date = shiftDay(date, 1))
      rows.push({
        date,
        actualMinutes: 0,
        paidAbsenceMinutes: 0,
        status: "CONFIRMED",
        ...updates[date],
      });
    return rows;
  }
  const worked = (date, first, last, actualMinutes = 480) => ({
    actualMinutes,
    first: date + "T" + first + ":00+09:00",
    last: date + "T" + last + ":00+09:00",
  });
  // 달력 월 경계와 합의 기산일을 기준으로 하는 검토 기간이 다르다.
  const research = {
    ...base,
    kind: "SELECTIVE_RND",
    from: "2026-01-20",
    to: "2026-03-19",
    days: [day("2026-01-20"), day("2026-02-20")],
  };
  const updates = {};
  for (let date = research.from; date <= "2026-02-19"; date = shiftDay(date, 1))
    updates[date] = worked(date, "09:00", "15:40", 400);
  updates["2026-02-20"] = {
    approvedAbsenceMinutes: 480,
    paidAbsenceMinutes: 240,
  };
  check(research, daily(research, updates), { asOf: "2026-03-20" });
  const shortened = {
    ...flexible,
    from: monday,
    to: "2026-01-18",
    days: week.slice(0, 5),
  };
  const firstWeek = daily(
    { from: monday, to: "2026-01-11" },
    Object.fromEntries(
      shortened.days.map(({ date }, i) => [
        date,
        { actualMinutes: i === 4 ? 540 : 480 },
      ]),
    ),
  );
  check(shortened, firstWeek, {
    asOf: "2026-01-12",
    effectiveTo: "2026-01-11",
  });

  const rest = {
    ...base,
    kind: "SELECTIVE_RND",
    to: "2026-02-05",
    days: week.slice(0, 2),
  };
  const late = worked(monday, "12:00", "23:00");
  const normal = worked(tuesday, "09:00", "18:00");
  const pending = daily(rest, {
    [monday]: late,
    [tuesday]: normal,
    "2026-01-07": { status: "PENDING", actualMinutes: 200 },
  });
  const evidence = (acceptedIssueCodes) => ({
    acceptedIssueCodes,
    actionMemo: "가상 조치 기록",
    payrollReviewMemo: "가상 급여 검토",
  });
  const restOnly = evidence(["ACTUAL_REST"]);
  check(rest, pending, { asOf: "2026-01-07" });
  check(rest, pending, { asOf: "2026-02-06", changedDuringPeriod: true }, [
    restOnly,
  ]);

  const segment = (start, end) => ({ start, end });
  const standard = [segment(540, 720), segment(780, 1080)];
  const window = {
    ...rest,
    coreWindow: { start: "11:00", end: "15:00" },
    flexWindow: { start: "08:00", end: "22:00" },
  };
  const complete = daily(window, {
    [monday]: {
      ...late,
      workedSegments: [segment(720, 960), segment(1140, 1380)],
    },
    [tuesday]: { ...normal, workedSegments: standard },
  });
  const both = evidence(["ACTUAL_REST", "ACTUAL_WINDOW_REVIEW"]);
  check(window, complete, { asOf: "2026-02-06" }, [
    both,
    restOnly,
    evidence([...both.acceptedIssueCodes, "PENDING_FACT"]),
    { ...both, actionMemo: " " },
    { ...both, payrollReviewMemo: " " },
    evidence([...both.acceptedIssueCodes, "ACTUAL_REST"]),
  ]);
  check(
    window,
    complete.filter((f) => f.date !== "2026-01-09"),
    { asOf: "2026-02-06" },
    [both],
  );

  const beforeChange = daily(
    { from: flexible.from, to: "2026-01-07" },
    {
      [monday]: worked(monday, "09:00", "18:00"),
    },
  );
  const change = {
    asOf: "2026-01-15",
    effectiveTo: "2026-01-07",
    changedDuringPeriod: true,
  };
  const verified = { ...change, verifiedChangeBoundary: true };
  check(flexible, beforeChange, change);
  check(flexible, beforeChange, verified, [evidence(["MID_PERIOD_CHANGE"])]);
  check(
    flexible,
    [
      ...beforeChange.map((f) =>
        f.date === monday ? { ...f, first: "2026-01-04T09:00:00+09:00" } : f,
      ),
      {
        date: "2026-01-08",
        actualMinutes: 60,
        paidAbsenceMinutes: 0,
        status: "CONFIRMED",
      },
    ],
    verified,
  );

  const core = {
    ...base,
    from: monday,
    to: "2026-01-11",
    agreedTotalMinutes: 2400,
    coreWindow: { start: "10:00", end: "15:00" },
  };
  const end = { asOf: "2026-01-12" };
  const sum = (parts) => parts.reduce((n, p) => n + p.end - p.start, 0);
  const review = (workedSegments, approvedAbsenceSegments, overrides) =>
    check(
      core,
      daily(core, {
        [monday]: {
          ...worked(
            monday,
            "09:00",
            "18:00",
            workedSegments ? Math.floor(sum(workedSegments)) : 480,
          ),
          approvedAbsenceMinutes: sum(approvedAbsenceSegments ?? []),
          workedSegments,
          approvedAbsenceSegments,
          ...overrides,
        },
      }),
      end,
    );
  review(standard, []);
  review([segment(540, 660.25), segment(661.25, 720), standard[1]], []);
  review([segment(540 - 1 / 120, 720), standard[1]], [], {
    first: "2026-01-04T23:59:59.500Z",
  });
  review(
    [segment(540, 570), segment(571, 660), segment(661, 720), standard[1]],
    [segment(570, 571)],
  );
  const gap = (minutes) => [
    segment(540, 660),
    segment(660 + minutes, 720),
    standard[1],
  ];
  review(gap(2), [segment(660, 661)]);
  review(gap(2), [segment(660, 662)]);
  review(gap(1), undefined, { approvedAbsenceMinutes: 1 });
  review(undefined, []);
  review(standard, undefined, { approvedAbsenceMinutes: 1 });
  review(gap(1), [], { approvedAbsenceMinutes: 1 });

  // 실제 기간의 시작과 종료가 뒤집힌 경우, 중복 실적, 초과근무와 타각 누락.
  check(core, [], { ...end, effectiveFrom: "2026-01-12" });
  check(shortened, [...firstWeek, firstWeek[0]], {
    ...end,
    effectiveTo: "2026-01-11",
  });
  check(
    { ...flexible, from: monday, to: "2026-01-11" },
    daily(core, { [monday]: { actualMinutes: 1201 } }),
    end,
  );
  check(
    { ...core, flexWindow: window.flexWindow },
    daily(core, {
      [monday]: { actualMinutes: 1080, paidAbsenceMinutes: 481 },
      [tuesday]: { actualMinutes: 1020 },
      "2026-01-07": { actualMinutes: 1021 },
    }),
    end,
  );
  check(
    rest,
    daily({ from: monday, to: tuesday }, { [monday]: { actualMinutes: 480 } }),
    {
      asOf: "2026-02-06",
      effectiveFrom: monday,
      effectiveTo: tuesday,
    },
  );
  return {
    validate,
    settle,
    monthEnd: [
      ["2028-01-31", 1],
      ["2026-01-15", 1],
      ["2026-01-01", 3],
      ["2026-01-29", 1],
      ["2028-02-29", 12],
      ["2026-12-31", 6],
    ].map(([from, months]) => ({
      from,
      months,
      output: workRegimeMonthEnd(from, months),
    })),
  };
}

const rules = {
  severance,
  "severance-tax": severanceTax,
  "payroll-tax": payrollTax,
  "social-insurance": socialInsurance,
  attendance,
  "day-work": dayWork,
  "national-holidays": holidays,
  "work-regimes": workRegimes,
};
const names = process.argv.slice(2);
if (!names.length || names.some((name) => !rules[name])) {
  console.error(
    `사용법: pnpm exec tsx scripts/rule-vectors.mjs <${Object.keys(rules).join("|")}>...`,
  );
  process.exit(2);
}
for (const name of names) {
  const out = fileURLToPath(
    new URL(`../crates/rules/tests/fixtures/${name}.json`, import.meta.url),
  );
  writeFileSync(
    out,
    `${JSON.stringify({ source: `scripts/rule-vectors.mjs ${name}`, ...rules[name]() }, null, 1)}\n`,
  );
  console.log(`${name}: ${out}`);
}
