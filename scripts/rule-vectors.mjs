// 화면과 서버가 함께 쓰는 계산 규칙의 입력과 TS 결과를 벡터로 만든다. Rust ax-rules의 tests/<rule>.rs가 읽는다.
// 사용법:
//   pnpm exec tsx scripts/rule-vectors.mjs attendance day-work national-holidays
// 규칙마다 crates/rules/tests/fixtures/<rule>.json을 쓴다. packages/core의 함수 결과를 JSON.stringify로 적는다.
// DB, 네트워크, 비밀값을 쓰지 않는다. 입력은 tests/unit의 사례와 경계 값이다.
import { writeFileSync } from "node:fs";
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

const rules = {
  attendance,
  "day-work": dayWork,
  "national-holidays": holidays,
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
