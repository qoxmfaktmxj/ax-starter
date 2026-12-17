// pnpm exec tsx scripts/leave-accrual-vectors.ts
// tests/unit/leave-accrual.test.ts의 경계값과 검토 사유, 버전 입력의 키 순서를 고정한다.
import { writeFileSync } from "node:fs";
import {
  leaveAccrualInput,
  type LeaveAccrualInput,
  type LeaveAccrualMonth,
} from "../packages/contracts/leave-accrual";
import {
  calculateLeaveAccrual,
  deriveLeaveAccrualWindow,
} from "../packages/core/leave-accrual";

const cases: LeaveAccrualInput[] = [];

function add(overrides: Partial<LeaveAccrualInput> = {}) {
  const {
    kind = "FIRST_YEAR_MONTHLY",
    cycle = 1,
    hireDate = "2026-03-10",
  } = overrides;
  const window = deriveLeaveAccrualWindow(hireDate, kind, cycle);
  const input: LeaveAccrualInput = {
    kind,
    cycle,
    hireDate,
    asOf: window?.validFrom ?? "2026-03-01",
    eligibility: "APPLICABLE",
    schedule: { kind: "FULL_TIME", standardDailyMinutes: 480 },
    employedOnGrantDate: true,
    months:
      window?.assessmentMonths.map((month) => ({
        ...month,
        scheduledDays: 20,
        attendedDays: 20,
        deemedDays: 0,
        confirmedAbsentDays: 0,
        unconfirmedDays: 0,
      })) ?? [],
    ...overrides,
  };
  cases.push(input);
  return input;
}

const monthly = add();
for (const asOf of ["2026-04-09", "2027-03-09", "2027-03-10"]) add({ asOf });
for (const cycle of [0, 11, 12]) add({ cycle });
for (const hireDate of [
  "1899-12-28",
  "2021-11-15",
  "2021-11-16",
  "2024-02-29",
  "2025-02-29",
  "9997-12-28",
  "9998-01-01",
])
  add({ hireDate });
add({ kind: "ANNUAL", hireDate: "2026-01-31" });
add({ kind: "ANNUAL", hireDate: "9897-12-28", cycle: 100 });
add({ kind: "ANNUAL", hireDate: "9898-01-01", cycle: 100 });
add({ kind: "ANNUAL", cycle: 101 });
add({ employedOnGrantDate: false });
add({ eligibility: "EXCLUDED", employedOnGrantDate: false });
add({
  eligibility: "UNKNOWN",
  employedOnGrantDate: null,
  schedule: { kind: "UNKNOWN" },
  reviewConditions: [
    "CONTINUITY_UNCERTAIN",
    "VARIABLE_HOURS",
    "CONTINUITY_UNCERTAIN",
    "NONSTANDARD_CALENDAR",
  ],
});
add({
  reviewConditions: ["SUSPENDED_WORK_OBLIGATION", "TRANSITION_RULE"],
  months: [],
});

const annual = add({ kind: "ANNUAL", hireDate: "2026-01-01" });
for (const employedOnGrantDate of [false, null])
  add({ ...annual, employedOnGrantDate });
for (const cycle of [2, 3, 4, 5, 20, 21, 30])
  add({ kind: "ANNUAL", cycle, hireDate: "2020-01-01" });
for (const cycle of [1, 2]) {
  const input = add({ kind: "ANNUAL", cycle, hireDate: "2024-04-15" });
  for (const last of [11, 10]) {
    const attendance = [20, 20, 20, 20, 20, 20, 20, 10, 10, 10, 11, last];
    const months = input.months
      .map((m, i) => ({
        ...m,
        attendedDays: attendance[i],
        confirmedAbsentDays: 20 - attendance[i],
      }))
      .reverse();
    add({ ...input, months });
    if (cycle === 2 && last === 10)
      add({ ...input, months, asOf: "2026-04-14" });
  }
}

for (const [scheduledMinutes4Weeks, referenceMinutes4Weeks] of [
  [3599, 9600],
  [3600, 9600],
  [3720, 9600],
  [9600, 9600],
  [3600, 9601],
]) {
  add({
    ...annual,
    schedule: {
      kind: "PART_TIME",
      scheduledMinutes4Weeks,
      referenceMinutes4Weeks,
    },
  });
}
add({
  schedule: {
    kind: "PART_TIME",
    scheduledMinutes4Weeks: 3599,
    referenceMinutes4Weeks: 9600,
  },
  reviewConditions: ["VARIABLE_HOURS"],
});
add({ months: [] });
for (const changes of [
  { periodEnd: "2026-04-10" },
  { attendedDays: 19 },
  { attendedDays: 19, unconfirmedDays: 1 },
  { attendedDays: 19, confirmedAbsentDays: 1 },
  { scheduledDays: 0, attendedDays: 0 },
  { unconfirmedDays: 1, deemedDays: 1 },
])
  add({ months: [{ ...monthly.months[0], ...changes }] });

const feb = add({ hireDate: "2025-02-01" });
const month = feb.months[0];
add({ ...feb, months: [{ ...month, scheduledDays: 29, attendedDays: 29 }] });
const pending = { ...month, attendedDays: 19, deemedDays: 1 };
add({ ...feb, months: [pending] });
const evidence: NonNullable<LeaveAccrualMonth["deemedEvidence"]> = [
  { kind: "WORK_INJURY", days: 1, reference: "HR-R2" },
  { kind: "PREGNANCY_SHORT_WORK", days: 1, reference: "HR-R1" },
  ...["2025-02-22", "2025-02-23", "2025-03-01"].map((startedOn) => ({
    kind: "CHILDCARE_SHORT_WORK" as const,
    days: 1,
    reference: "HR-R1",
    startedOn,
  })),
];
for (const entry of evidence)
  add({ ...feb, months: [{ ...pending, deemedEvidence: [entry] }] });

const vectors = cases.map((input) => ({
  input,
  valid: leaveAccrualInput.safeParse(input).success,
  serialized: JSON.stringify(calculateLeaveAccrual(input)),
}));
writeFileSync(
  new URL("../crates/rules/tests/fixtures/leave-accrual.json", import.meta.url),
  "[\n" + vectors.map((v) => JSON.stringify(v)).join(",\n") + "\n]\n",
);
console.log(`leave-accrual: ${vectors.length}`);
