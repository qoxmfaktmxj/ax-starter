import { describe, expect, it } from "vitest";
import {
  leaveAccrualInput,
  type LeaveAccrualInput,
  type LeaveAccrualMonth,
} from "../../packages/contracts/leave-accrual";
import {
  calculateLeaveAccrual,
  deriveLeaveAccrualWindow,
} from "../../packages/core/leave-accrual";

function assessment(input: Partial<LeaveAccrualInput> = {}): LeaveAccrualInput {
  const {
    kind = "FIRST_YEAR_MONTHLY",
    cycle = 1,
    hireDate = "2026-01-01",
  } = input;
  const window = deriveLeaveAccrualWindow(hireDate, kind, cycle);
  return {
    kind,
    cycle,
    hireDate,
    asOf: window?.validFrom ?? "2026-03-01",
    eligibility: "APPLICABLE",
    employedOnGrantDate: true,
    schedule: { kind: "FULL_TIME", standardDailyMinutes: 480 },
    months:
      window?.assessmentMonths.map((month) => ({
        ...month,
        scheduledDays: 20,
        attendedDays: 20,
        deemedDays: 0,
        confirmedAbsentDays: 0,
        unconfirmedDays: 0,
      })) ?? [],
    ...input,
  };
}

function monthWithAttendance(
  month: LeaveAccrualMonth,
  attendedDays: number,
): LeaveAccrualMonth {
  return {
    ...month,
    attendedDays,
    confirmedAbsentDays: month.scheduledDays - attendedDays,
  };
}

const codes = (input: LeaveAccrualInput) =>
  calculateLeaveAccrual(input).reasons.map((entry) => entry.code);

describe("연차 발생 경계", () => {
  it("월 개근 발생일, 첫해 공통 만료일과 마지막 11회차를 구분한다", () => {
    const input = assessment({ hireDate: "2026-03-10" });
    expect(leaveAccrualInput.safeParse(input).success).toBe(true);
    expect(
      calculateLeaveAccrual({ ...input, asOf: "2026-04-09" }),
    ).toMatchObject({ status: "FUTURE", days: null });
    expect(calculateLeaveAccrual(input)).toMatchObject({
      status: "ELIGIBLE",
      days: 1,
      minutes: 480,
      periodStart: "2026-03-10",
      periodEnd: "2026-04-09",
      validFrom: "2026-04-10",
      validThrough: "2027-03-09",
    });
    expect(calculateLeaveAccrual({ ...input, asOf: "2027-03-09" }).status).toBe(
      "ELIGIBLE",
    );
    expect(
      calculateLeaveAccrual({ ...input, asOf: "2027-03-10" }),
    ).toMatchObject({ status: "EXPIRED", days: 1 });
    expect(
      calculateLeaveAccrual(
        assessment({ hireDate: input.hireDate, cycle: 11 }),
      ),
    ).toMatchObject({
      status: "ELIGIBLE",
      validFrom: "2027-02-10",
      validThrough: "2027-03-09",
    });
    expect(leaveAccrualInput.safeParse({ ...input, cycle: 12 }).success).toBe(
      false,
    );
  });

  it("1년 종료 다음 날 근로관계 존속 여부로 15일과 첫해 월연차를 분리한다", () => {
    const input = assessment({ kind: "ANNUAL", cycle: 1 });
    expect(
      calculateLeaveAccrual({ ...input, employedOnGrantDate: false }),
    ).toMatchObject({
      status: "NO_ENTITLEMENT",
      days: 0,
      validFrom: "2027-01-01",
    });
    expect(calculateLeaveAccrual(input)).toMatchObject({
      status: "ELIGIBLE",
      days: 15,
      minutes: 7200,
      validFrom: "2027-01-01",
      validThrough: "2027-12-31",
    });
    expect(codes({ ...input, employedOnGrantDate: null })).toContain(
      "EMPLOYMENT_UNCONFIRMED",
    );
    expect(calculateLeaveAccrual(assessment({ cycle: 11 })).days).toBe(1);
    expect(
      calculateLeaveAccrual({ ...assessment(), employedOnGrantDate: false })
        .days,
    ).toBe(0);
  });

  it("정확히 80%와 1일 미달을 구분해 평가연도의 개근월을 다음 날에 부여한다", () => {
    const input = assessment({
      kind: "ANNUAL",
      cycle: 2,
      hireDate: "2024-04-15",
    });
    const attendance = [20, 20, 20, 20, 20, 20, 20, 10, 10, 10, 11, 11];
    const exact = input.months.map((month, index) =>
      monthWithAttendance(month, attendance[index]),
    );
    expect(calculateLeaveAccrual({ ...input, months: exact })).toMatchObject({
      status: "ELIGIBLE",
      scheduledDays: 240,
      attendedDays: 192,
      qualifyingMonths: 7,
      days: 15,
    });
    const less = exact.map((month, index) =>
      index === 11 ? monthWithAttendance(month, 10) : month,
    );
    expect(calculateLeaveAccrual({ ...input, months: less })).toMatchObject({
      status: "ELIGIBLE",
      attendedDays: 191,
      qualifyingMonths: 7,
      days: 7,
      minutes: 3360,
      validFrom: "2026-04-15",
    });
    expect(
      calculateLeaveAccrual({ ...input, months: less, asOf: "2026-04-14" })
        .status,
    ).toBe("FUTURE");

    const yearOne = assessment({ kind: "ANNUAL", hireDate: "2024-04-15" });
    const months = yearOne.months.map((month, index) =>
      monthWithAttendance(month, index === 11 ? 10 : attendance[index]),
    );
    const first = calculateLeaveAccrual({ ...yearOne, months });
    expect(first).toMatchObject({
      status: "REVIEW_REQUIRED",
      days: null,
      qualifyingMonths: 7,
    });
    expect(first.reasons[0].code).toBe("FIRST_YEAR_MONTHLY_RECONCILIATION");
  });

  it("근속 가산을 처음 3년에서 적용하고 25일로 제한한다", () => {
    for (const [cycle, days] of [
      [2, 15],
      [3, 16],
      [4, 16],
      [5, 17],
      [20, 24],
      [21, 25],
      [30, 25],
    ]) {
      const result = calculateLeaveAccrual(
        assessment({ kind: "ANNUAL", hireDate: "2020-01-01", cycle }),
      );
      expect(result).toMatchObject({
        status: "ELIGIBLE",
        days,
        minutes: days * 480,
      });
    }
  });
});

describe("연차 산정 증빙", () => {
  it("타각 미확인과 확인된 결근을 구별하고 분할 합계 불일치와 기간 누락을 보류한다", () => {
    const input = assessment();
    const [month] = input.months;
    const pending = { ...month, attendedDays: 19, unconfirmedDays: 1 };
    expect(
      calculateLeaveAccrual({ ...input, months: [pending] }),
    ).toMatchObject({
      status: "REVIEW_REQUIRED",
      days: null,
      confirmedAbsentDays: 0,
      unconfirmedDays: 1,
    });
    expect(codes({ ...input, months: [pending] })).toContain(
      "ATTENDANCE_UNCONFIRMED",
    );
    expect(
      calculateLeaveAccrual({
        ...input,
        months: [monthWithAttendance(month, 19)],
      }),
    ).toMatchObject({
      status: "NO_ENTITLEMENT",
      days: 0,
      confirmedAbsentDays: 1,
    });
    expect(
      codes({ ...input, months: [{ ...month, attendedDays: 19 }] }),
    ).toContain("ATTENDANCE_PARTITION");
    expect(codes({ ...input, months: [] })).toContain("ASSESSMENT_MONTHS");
    expect(
      codes({
        ...input,
        months: [{ ...month, scheduledDays: 0, attendedDays: 0 }],
      }),
    ).toContain("NO_SCHEDULED_DAYS");
  });

  it("법정 간주 출근 일수를 증빙과 대사하고 단축 시작일 경과규정을 적용한다", () => {
    const input = assessment({ hireDate: "2025-02-01" });
    const [month] = input.months;
    const pending = { ...month, attendedDays: 19, deemedDays: 1 };
    expect(codes({ ...input, months: [pending] })).toContain("DEEMED_EVIDENCE");
    const withReduction = (startedOn: string) => ({
      ...input,
      months: [
        {
          ...pending,
          deemedEvidence: [
            {
              kind: "CHILDCARE_SHORT_WORK" as const,
              days: 1,
              reference: "HR-R1",
              startedOn,
            },
          ],
        },
      ],
    });
    expect(codes(withReduction("2025-02-22"))).toContain(
      "REDUCTION_TRANSITION",
    );
    expect(calculateLeaveAccrual(withReduction("2025-02-23"))).toMatchObject({
      status: "ELIGIBLE",
      deemedDays: 1,
      days: 1,
    });
    expect(
      calculateLeaveAccrual({
        ...input,
        months: [
          {
            ...pending,
            deemedEvidence: [
              { kind: "WORK_INJURY", days: 1, reference: "HR-R2" },
            ],
          },
        ],
      }),
    ).toMatchObject({ status: "ELIGIBLE", deemedDays: 1, days: 1 });
  });

  it("안정된 단시간의 주 15시간 경계와 비례 시간 올림을 확인한다", () => {
    const input = assessment({ kind: "ANNUAL" });
    const apply = (scheduledMinutes4Weeks: number) =>
      calculateLeaveAccrual({
        ...input,
        schedule: {
          kind: "PART_TIME",
          scheduledMinutes4Weeks,
          referenceMinutes4Weeks: 9600,
        },
      });
    expect(apply(3599)).toMatchObject({ status: "NO_ENTITLEMENT", minutes: 0 });
    expect(apply(3600)).toMatchObject({ status: "ELIGIBLE", minutes: 2700 });
    expect(apply(3720)).toMatchObject({ status: "ELIGIBLE", minutes: 2820 });
    expect(codes({ ...input, schedule: { kind: "UNKNOWN" } })).toContain(
      "SCHEDULE_UNCONFIRMED",
    );
    expect(codes({ ...input, reviewConditions: ["VARIABLE_HOURS"] })).toContain(
      "VARIABLE_HOURS",
    );
  });

  it("월말/윤일, 고용승계와 법 적용 미확인은 추정하지 않는다", () => {
    expect(
      deriveLeaveAccrualWindow("2024-02-29", "FIRST_YEAR_MONTHLY", 1),
    ).toBeNull();
    expect(deriveLeaveAccrualWindow("2026-01-31", "ANNUAL", 1)).toBeNull();
    expect(codes(assessment({ hireDate: "2026-01-31" }))).toContain(
      "CALENDAR_BOUNDARY",
    );
    expect(
      codes(
        assessment({
          eligibility: "UNKNOWN",
          reviewConditions: ["CONTINUITY_UNCERTAIN"],
        }),
      ),
    ).toEqual(
      expect.arrayContaining([
        "APPLICABILITY_UNCONFIRMED",
        "CONTINUITY_UNCERTAIN",
      ]),
    );
  });
});
