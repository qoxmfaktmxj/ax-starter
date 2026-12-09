import { describe, expect, it } from "vitest";
import {
  workRegimeAssignment,
  type WorkRegimeAssignment,
  type WorkRegimeEvidenceSegment,
  type WorkRegimeFact,
  type WorkRegimePlanDay,
} from "../../packages/contracts/work-regimes";
import { shiftDay } from "../../packages/core/day-work";
import {
  calculateWorkRegimeSettlement,
  canResolveWorkRegimeFacts,
  canReviewWorkRegimeFacts,
  validateWorkRegime,
  workRegimeMonthEnd,
} from "../../packages/core/work-regimes";

function day(
  date: string,
  overrides: Partial<WorkRegimePlanDay> = {},
): WorkRegimePlanDay {
  return {
    date,
    start: "09:00",
    end: "18:00",
    breakStart: "12:00",
    breakEnd: "13:00",
    ...overrides,
  };
}

function assignment(
  overrides: Partial<WorkRegimeAssignment> = {},
): WorkRegimeAssignment {
  return {
    kind: "SELECTIVE_STANDARD",
    from: "2026-01-01",
    to: "2026-01-31",
    workRulesRef: "가상 취업규칙",
    agreementRef: "가상 근로자대표 합의",
    agreementDate: "2025-12-15",
    eligibilityConfirmed: true,
    standardDayMinutes: 480,
    agreedTotalMinutes: 9600,
    days: [day("2026-01-05")],
    ...overrides,
  };
}

function facts(
  from: string,
  to: string,
  updates: Record<string, Partial<WorkRegimeFact>> = {},
): WorkRegimeFact[] {
  const rows: WorkRegimeFact[] = [];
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

const code = (input: WorkRegimeAssignment) =>
  validateWorkRegime(input).map((item) => item.code);
const flex = {
  standardDayMinutes: undefined,
  agreedTotalMinutes: undefined,
  wageProtectionRef: "가상 임금보전 근거",
};

describe("선택/탄력근무 계획 제한", () => {
  it("윤년, 월말과 기산일을 기준으로 달력 단위기간을 검증한다", () => {
    expect(workRegimeMonthEnd("2028-01-31", 1)).toBe("2028-02-29");
    expect(workRegimeMonthEnd("2026-01-15", 1)).toBe("2026-02-14");
    expect(workRegimeMonthEnd("2026-01-01", 3)).toBe("2026-03-31");
    expect(workRegimeAssignment.parse(assignment())).toEqual(assignment());
    expect(validateWorkRegime(assignment())).toEqual([]);
    expect(code(assignment({ to: "2026-02-01" }))).toContain("PERIOD_LIMIT");
    expect(
      code(assignment({ kind: "SELECTIVE_RND", to: "2026-03-31" })),
    ).not.toContain("PERIOD_LIMIT");
    expect(
      code(assignment({ kind: "SELECTIVE_RND", to: "2026-04-01" })),
    ).toContain("PERIOD_LIMIT");
    expect(
      code(assignment({ ...flex, kind: "FLEXIBLE_2_WEEK", to: "2026-01-14" })),
    ).not.toContain("PERIOD_LIMIT");
    expect(
      code(assignment({ ...flex, kind: "FLEXIBLE_2_WEEK", to: "2026-01-15" })),
    ).toContain("PERIOD_LIMIT");
    expect(
      code(assignment({ ...flex, kind: "FLEXIBLE_3_MONTH", to: "2026-03-31" })),
    ).not.toContain("PERIOD_LIMIT");
    expect(
      code(assignment({ ...flex, kind: "FLEXIBLE_6_MONTH", to: "2026-03-31" })),
    ).toContain("PERIOD_LIMIT");
    expect(
      code(assignment({ ...flex, kind: "FLEXIBLE_6_MONTH", to: "2026-06-30" })),
    ).not.toContain("PERIOD_LIMIT");
    expect(
      code(assignment({ ...flex, kind: "FLEXIBLE_6_MONTH", to: "2026-07-01" })),
    ).toContain("PERIOD_LIMIT");
  });

  it("2주와 3개월 탄력의 주별 상한, 3개월 일별 상한과 주 평균을 다르게 적용한다", () => {
    const longDays = [
      "2026-01-05",
      "2026-01-06",
      "2026-01-07",
      "2026-01-08",
    ].map((date) => day(date, { start: "08:00", end: "22:00" }));
    const twoWeek = assignment({
      ...flex,
      kind: "FLEXIBLE_2_WEEK",
      to: "2026-01-14",
      days: longDays,
    });
    expect(code(twoWeek)).toContain("WEEKLY_PLAN_LIMIT");
    expect(code(twoWeek)).not.toContain("DAILY_PLAN_LIMIT");
    const threeMonth = assignment({
      ...twoWeek,
      kind: "FLEXIBLE_3_MONTH",
      days: [...longDays, day("2026-01-09")],
    });
    expect(code(threeMonth)).toEqual(
      expect.arrayContaining(["WEEKLY_PLAN_LIMIT", "DAILY_PLAN_LIMIT"]),
    );
    const singleWeek = assignment({
      ...twoWeek,
      from: "2026-01-05",
      to: "2026-01-11",
      days: [
        "2026-01-05",
        "2026-01-06",
        "2026-01-07",
        "2026-01-08",
        "2026-01-09",
        "2026-01-10",
      ].map((date) => day(date)),
    });
    expect(code(singleWeek)).toContain("PERIOD_PLAN_LIMIT");
    expect(code(singleWeek)).not.toContain("WEEKLY_PLAN_LIMIT");
  });

  it("장기 탄력의 사전 통보, 근무일 간 휴식, 임금보전 방식을 확인한다", () => {
    const input = assignment({
      ...flex,
      kind: "FLEXIBLE_6_MONTH",
      to: "2026-04-30",
      wageProtectionMethod: "FILED",
      days: [
        day("2026-01-05", {
          start: "13:00",
          end: "23:00",
          breakStart: "18:00",
          breakEnd: "19:00",
          notifiedOn: "2025-12-22",
        }),
        day("2026-01-06", {
          start: "09:30",
          end: "18:00",
          notifiedOn: "2025-12-23",
        }),
      ],
    });
    expect(code(input)).toEqual(
      expect.arrayContaining(["NOTICE_REQUIRED", "PLAN_REST"]),
    );
    expect(
      validateWorkRegime({
        ...input,
        days: [
          input.days[0],
          { ...input.days[1], start: "10:00", notifiedOn: "2025-12-22" },
        ],
      }),
    ).toEqual([]);
    expect(
      code({
        ...input,
        wageProtectionMethod: undefined,
        agreementDate: "2026-01-02",
      }),
    ).toEqual(
      expect.arrayContaining([
        "WAGE_PROTECTION_REQUIRED",
        "AGREEMENT_REQUIRED",
      ]),
    );
  });
});

describe("근무제 정산 검토", () => {
  it("월별 장부와 기산일별 검토 기간을 분리하고 승인 유급 부재를 실근로에 섞지 않는다", () => {
    const input = assignment({
      kind: "SELECTIVE_RND",
      from: "2026-01-20",
      to: "2026-03-19",
      days: [day("2026-01-20"), day("2026-02-20")],
    });
    const daily: Record<string, Partial<WorkRegimeFact>> = {};
    for (
      let date = input.from;
      date <= "2026-02-19";
      date = shiftDay(date, 1)
    ) {
      daily[date] = {
        actualMinutes: 400,
        first: date + "T09:00:00+09:00",
        last: date + "T15:40:00+09:00",
      };
    }
    daily["2026-02-20"] = {
      actualMinutes: 0,
      approvedAbsenceMinutes: 480,
      paidAbsenceMinutes: 240,
    };
    const result = calculateWorkRegimeSettlement(
      input,
      facts(input.from, input.to, daily),
      { asOf: "2026-03-20" },
    );
    expect(result).toMatchObject({
      status: "READY_FOR_REVIEW",
      actualMinutes: 12400,
      paidAbsenceMinutes: 240,
      approvedAbsenceMinutes: 480,
      creditedMinutes: 12640,
    });
    expect(result.periodMonths.map(({ month }) => month)).toEqual([
      "2026-01",
      "2026-02",
      "2026-03",
    ]);
    expect(result.monthlyReviews).toEqual([
      expect.objectContaining({
        from: "2026-01-20",
        to: "2026-02-19",
        referenceExcessMinutes: 1771,
        complete: true,
      }),
      expect.objectContaining({
        from: "2026-02-20",
        to: "2026-03-19",
        referenceExcessMinutes: 0,
        complete: true,
      }),
    ]);
    expect(result.referenceExcessMinutes).toBe(0);
  });

  it("탄력제 적용 단축분과 계획 초과를 표시하며 두 수치의 중복 합산을 피한다", () => {
    const dates = [
      "2026-01-05",
      "2026-01-06",
      "2026-01-07",
      "2026-01-08",
      "2026-01-09",
    ];
    const input = assignment({
      ...flex,
      kind: "FLEXIBLE_2_WEEK",
      from: "2026-01-05",
      to: "2026-01-18",
      days: dates.map((date) => day(date)),
    });
    const daily = Object.fromEntries(
      dates.map((date, index) => [
        date,
        { actualMinutes: index === 4 ? 540 : 480 },
      ]),
    );
    const result = calculateWorkRegimeSettlement(
      input,
      facts(input.from, "2026-01-11", daily),
      {
        asOf: "2026-01-12",
        effectiveTo: "2026-01-11",
      },
    );
    expect(result).toMatchObject({
      status: "READY_FOR_REVIEW",
      shortEmployment: true,
      referenceMinutes: 2400,
      referenceExcessMinutes: 60,
      plannedDayExcessMinutes: 60,
      actualMinutes: 2460,
      issues: [
        expect.objectContaining({
          code: "SHORT_EMPLOYMENT",
          severity: "NOTICE",
        }),
      ],
    });
  });

  it("마감 전 예상값과 미확정 실적, 변경 및 실측 휴식 부족을 검토로 남긴다", () => {
    const input = assignment({
      kind: "SELECTIVE_RND",
      to: "2026-02-05",
      days: [day("2026-01-05"), day("2026-01-06")],
    });
    const data = facts(input.from, input.to, {
      "2026-01-05": {
        actualMinutes: 480,
        first: "2026-01-05T12:00:00+09:00",
        last: "2026-01-05T23:00:00+09:00",
      },
      "2026-01-06": {
        actualMinutes: 480,
        first: "2026-01-06T09:00:00+09:00",
        last: "2026-01-06T18:00:00+09:00",
      },
      "2026-01-07": { status: "PENDING", actualMinutes: 200 },
    });
    expect(
      calculateWorkRegimeSettlement(input, data, { asOf: "2026-01-07" }).status,
    ).toBe("PROVISIONAL");
    const result = calculateWorkRegimeSettlement(input, data, {
      asOf: "2026-02-06",
      changedDuringPeriod: true,
    });
    expect(result.status).toBe("REVIEW_REQUIRED");
    expect(result.actualMinutes).toBe(960);
    expect(result.issues.map((row) => row.code)).toEqual(
      expect.arrayContaining([
        "PENDING_FACT",
        "MID_PERIOD_CHANGE",
        "ACTUAL_REST",
      ]),
    );
    expect(result.blockingIssueCodes).toEqual(
      expect.arrayContaining(["PENDING_FACT", "MID_PERIOD_CHANGE"]),
    );
    expect(result.reviewableIssueCodes).toEqual(["ACTUAL_REST"]);
    expect(canReviewWorkRegimeFacts(result)).toBe(false);
    expect(
      canResolveWorkRegimeFacts(result, {
        acceptedIssueCodes: ["ACTUAL_REST"],
        actionMemo: "조치 근거 HR-018",
        payrollReviewMemo: "급여 검토함 HR-019",
      }),
    ).toBe(false);
  });

  it("기록이 완전한 휴식/시간대 예외는 변경 없이 조치 증빙으로 확인할 수 있다", () => {
    const input = assignment({
      kind: "SELECTIVE_RND",
      to: "2026-02-05",
      coreWindow: { start: "11:00", end: "15:00" },
      flexWindow: { start: "08:00", end: "22:00" },
      days: [day("2026-01-05"), day("2026-01-06")],
    });
    const data = facts(input.from, input.to, {
      "2026-01-05": {
        actualMinutes: 480,
        first: "2026-01-05T12:00:00+09:00",
        last: "2026-01-05T23:00:00+09:00",
        workedSegments: [
          { start: 720, end: 960 },
          { start: 1140, end: 1380 },
        ],
      },
      "2026-01-06": {
        actualMinutes: 480,
        first: "2026-01-06T09:00:00+09:00",
        last: "2026-01-06T18:00:00+09:00",
        workedSegments: [
          { start: 540, end: 720 },
          { start: 780, end: 1080 },
        ],
      },
    });
    const result = calculateWorkRegimeSettlement(input, data, {
      asOf: "2026-02-06",
    });
    expect(result).toMatchObject({
      status: "REVIEW_REQUIRED",
      actualMinutes: 960,
      reviewableIssueCodes: ["ACTUAL_WINDOW_REVIEW", "ACTUAL_REST"],
      blockingIssueCodes: [],
    });
    const evidence = {
      acceptedIssueCodes: ["ACTUAL_REST", "ACTUAL_WINDOW_REVIEW"],
      actionMemo: "근무자 확인 및 근무표 조치 기록 HR-001",
      payrollReviewMemo: "근태 원본으로 별도 급여 검토 PAY-001",
    };
    const before = structuredClone(result);
    expect(canReviewWorkRegimeFacts(result)).toBe(true);
    expect(canResolveWorkRegimeFacts(result, evidence)).toBe(true);
    expect(
      canResolveWorkRegimeFacts(result, {
        ...evidence,
        acceptedIssueCodes: ["ACTUAL_REST"],
      }),
    ).toBe(false);
    expect(
      canResolveWorkRegimeFacts(result, {
        ...evidence,
        acceptedIssueCodes: [...evidence.acceptedIssueCodes, "PENDING_FACT"],
      }),
    ).toBe(false);
    expect(
      canResolveWorkRegimeFacts(result, { ...evidence, actionMemo: " " }),
    ).toBe(false);
    expect(result).toEqual(before);

    const incomplete = calculateWorkRegimeSettlement(
      input,
      data.filter((fact) => fact.date !== "2026-01-09"),
      { asOf: "2026-02-06" },
    );
    expect(incomplete.blockingIssueCodes).toContain("MISSING_FACT");
    expect(canResolveWorkRegimeFacts(incomplete, evidence)).toBe(false);
  });

  it("실제 변경의 기간 근거와 타각 검증을 구분한다", () => {
    const input = assignment({
      ...flex,
      kind: "FLEXIBLE_2_WEEK",
      to: "2026-01-14",
    });
    const data = facts(input.from, "2026-01-07", {
      "2026-01-05": {
        actualMinutes: 480,
        first: "2026-01-05T09:00:00+09:00",
        last: "2026-01-05T18:00:00+09:00",
      },
    });
    const options = {
      asOf: "2026-01-15",
      effectiveTo: "2026-01-07",
      changedDuringPeriod: true,
    };
    expect(
      calculateWorkRegimeSettlement(input, data, options).blockingIssueCodes,
    ).toContain("MID_PERIOD_CHANGE");
    const verified = calculateWorkRegimeSettlement(input, data, {
      ...options,
      verifiedChangeBoundary: true,
    });
    expect(verified.reviewableIssueCodes).toEqual(["MID_PERIOD_CHANGE"]);
    expect(canReviewWorkRegimeFacts(verified)).toBe(true);

    const wrongDay = data.map((fact) =>
      fact.date === "2026-01-05"
        ? { ...fact, first: "2026-01-04T09:00:00+09:00" }
        : fact,
    );
    const outside = [
      ...wrongDay,
      {
        date: "2026-01-08",
        actualMinutes: 60,
        paidAbsenceMinutes: 0,
        status: "CONFIRMED" as const,
      },
    ];
    const invalid = calculateWorkRegimeSettlement(input, outside, {
      ...options,
      verifiedChangeBoundary: true,
    });
    expect(invalid.blockingIssueCodes).toEqual(
      expect.arrayContaining(["FACT_TIME_INVALID", "FACT_OUTSIDE_PERIOD"]),
    );
    expect(canReviewWorkRegimeFacts(invalid)).toBe(false);
  });
});

describe("선택근무 의무시간대 구간 검증", () => {
  const date = "2026-01-05";
  const input = assignment({
    from: date,
    to: "2026-01-11",
    agreedTotalMinutes: 2400,
    days: [day(date)],
    coreWindow: { start: "10:00", end: "15:00" },
  });
  const standard: WorkRegimeEvidenceSegment[] = [
    { start: 540, end: 720 },
    { start: 780, end: 1080 },
  ];
  function review(
    workedSegments: WorkRegimeEvidenceSegment[] | undefined,
    approvedAbsenceSegments: WorkRegimeEvidenceSegment[] | undefined,
    overrides: Partial<WorkRegimeFact> = {},
  ) {
    return calculateWorkRegimeSettlement(
      input,
      facts(input.from, input.to, {
        [date]: {
          first: date + "T09:00:00+09:00",
          last: date + "T18:00:00+09:00",
          actualMinutes: Math.floor(
            workedSegments?.reduce(
              (sum, part) => sum + part.end - part.start,
              0,
            ) ?? 480,
          ),
          approvedAbsenceMinutes:
            approvedAbsenceSegments?.reduce(
              (sum, part) => sum + part.end - part.start,
              0,
            ) ?? 0,
          workedSegments,
          approvedAbsenceSegments,
          ...overrides,
        },
      }),
      { asOf: "2026-01-12" },
    );
  }

  it("정상 예정 점심은 인정하고 출퇴근 사이의 1분 부재는 검토로 남긴다", () => {
    expect(review(standard, []).issues).toEqual([]);
    const gap = review(
      [{ start: 540, end: 660.25 }, { start: 661.25, end: 720 }, standard[1]],
      [],
    );
    expect(gap).toMatchObject({
      status: "REVIEW_REQUIRED",
      blockingIssueCodes: [],
      issues: [
        expect.objectContaining({
          code: "ACTUAL_WINDOW_REVIEW",
          severity: "REVIEW",
          uncoveredWindows: [{ start: 660.25, end: 661.25 }],
        }),
      ],
    });
  });

  it("코어 밖의 휴가 1분은 코어 이탈을 면제하지 않고 겹친 부분만 충족한다", () => {
    const withOutsideGap = [
      { start: 540, end: 570 },
      { start: 571, end: 660 },
      { start: 661, end: 720 },
      standard[1],
    ];
    expect(review(withOutsideGap, [{ start: 570, end: 571 }]).issues).toEqual([
      expect.objectContaining({ uncoveredWindows: [{ start: 660, end: 661 }] }),
    ]);
    const twoMinuteGap = [
      { start: 540, end: 660 },
      { start: 662, end: 720 },
      standard[1],
    ];
    expect(review(twoMinuteGap, [{ start: 660, end: 661 }]).issues).toEqual([
      expect.objectContaining({ uncoveredWindows: [{ start: 661, end: 662 }] }),
    ]);
    expect(review(twoMinuteGap, [{ start: 660, end: 662 }]).issues).toEqual([]);
  });

  it("과거 승인 휴가 총분만으로 코어를 면제하지 않고 입증된 경우에만 판단한다", () => {
    const partial = [
      { start: 540, end: 660 },
      { start: 661, end: 720 },
      standard[1],
    ];
    const legacyLeave = review(partial, undefined, {
      approvedAbsenceMinutes: 1,
    });
    expect(legacyLeave.blockingIssueCodes).toEqual(["CORE_EVIDENCE_MISSING"]);
    expect(legacyLeave.reviewableIssueCodes).toEqual([]);
    expect(review(undefined, []).blockingIssueCodes).toEqual([
      "CORE_EVIDENCE_MISSING",
    ]);
    expect(
      review(standard, undefined, { approvedAbsenceMinutes: 1 })
        .blockingIssueCodes,
    ).toEqual(["CORE_EVIDENCE_MISSING"]);
    expect(
      review(partial, [], { approvedAbsenceMinutes: 1 }).blockingIssueCodes,
    ).toEqual(["CORE_EVIDENCE_MISMATCH"]);
  });
});
