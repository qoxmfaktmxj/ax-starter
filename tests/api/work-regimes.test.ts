import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import type { WorkRegimeAssignment } from "../../packages/contracts/work-regimes";
import type { WorkDay } from "../../packages/contracts/day-work";
import { shiftDay } from "../../packages/core/day-work";
import { db, type Client } from "./harness";
import {
  account,
  assignFixed,
  assignWorkRegime,
  changeWork,
  cleanupPeople,
  closeWorkRegime,
  readWork,
  readWorkRegimes,
} from "./regime-fixtures";

const org = randomUUID(),
  otherOrg = randomUUID();
const manager = randomUUID(),
  employee = randomUUID(),
  outsider = randomUUID(),
  retired = randomUUID(),
  transferred = randomUUID();
const people: string[] = [manager, employee, outsider, retired, transferred];
const employeeNo = (id: string) => "APIWR" + people.indexOf(id);
const policyIds: string[] = [],
  reasonIds: string[] = [];
let managerContext: Client, self: Client, other: Client, hr: Client;
let managerId: string, employeeId: string, otherId: string, hrId: string;
beforeAll(async () => {
  await db.query(
    "insert into organizations(id,code,name) values ($1,'APIWR-A','근로제 검사 조직'),($2,'APIWR-B','타 조직')",
    [org, otherOrg],
  );
  for (const id of people) {
    await db.query(
      "insert into employees(id,org_id,employee_no,name,hire_date) values ($1,$2,$3,'근로제 검사 사원','2020-01-01')",
      [id, id === outsider ? otherOrg : org, employeeNo(id)],
    );
  }
  ({ client: managerContext, actorId: managerId } = await account(
    "api-wr-manager",
    "ORG_MANAGER",
    org,
    manager,
  ));
  ({ client: self, actorId: employeeId } = await account(
    "api-wr-staff",
    "PURCHASE_REQUESTER",
    org,
    employee,
  ));
  ({ client: other, actorId: otherId } = await account(
    "api-wr-other",
    "PURCHASE_REQUESTER",
    otherOrg,
    outsider,
  ));
  ({ client: hr, actorId: hrId } = await account(
    "api-wr-admin",
    "HR_ADMIN",
    org,
  ));
});
afterAll(async () => {
  await db.query("delete from leave_requests where employee_id=any($1)", [
    people,
  ]);
  await db.query("delete from leave_policies where id=any($1)", [policyIds]);
  await db.query("delete from hr_appointments where employee_id=any($1)", [
    people,
  ]);
  await db.query("delete from hr_basis where id=any($1)", [reasonIds]);
  await cleanupPeople(
    people,
    [org, otherOrg],
    [managerId, employeeId, otherId, hrId].filter(Boolean),
  );
});
function flexible(from: string, to = shiftDay(from, 1)): WorkRegimeAssignment {
  return {
    kind: "FLEXIBLE_2_WEEK",
    from,
    to,
    workRulesRef: "합성 취업규칙",
    wageProtectionRef: "합성 임금보전",
    eligibilityConfirmed: true,
    days: [
      {
        date: from,
        start: "09:00",
        end: "18:00",
        breakStart: "12:00",
        breakEnd: "13:00",
      },
    ],
  };
}

async function addWork(
  id: string,
  date: string,
  times = ["09:00", "12:00", "13:00", "18:00"],
) {
  for (const [i, kind] of ["IN", "BREAK", "RESUME", "OUT"].entries()) {
    await db.query(
      "insert into attendance_punches(actor_id,org_id,employee_id,request_id,at,kind) values ($1,$2,$3,$4,$5,$6)",
      [
        managerId,
        org,
        id,
        randomUUID(),
        date + "T" + times[i] + ":00+09:00",
        kind,
      ],
    );
  }
}

it("근로시간제의 잘못된 조회, 배정, 정산 입력은 권한 검사 전에 정해진 422를 돌려준다", async () => {
  await expect(readWorkRegimes(self, "", "2025-02-30")).rejects.toMatchObject({
    status: 422,
    code: "VALIDATION",
    message: "사번과 기준일을 확인하세요.",
  });
  await expect(assignWorkRegime(self, {})).rejects.toMatchObject({
    status: 422,
    code: "VALIDATION",
    message: "사원과 근로시간제 배정 입력을 확인하세요.",
  });
  await expect(closeWorkRegime(self, {})).rejects.toMatchObject({
    status: 422,
    code: "VALIDATION",
    message: "정산 대상, 버전과 조치 및 급여 검토 근거를 확인하세요.",
  });
  expect(await readWorkRegimes(self, null, "2025-01-01")).toMatchObject({
    self: true,
    canManage: false,
    review: null,
  });
});
it("다른 관리자의 겹치는 배정도 직렬화하고 실제 타각으로 기간 정산을 확정한다", async () => {
  const day = "2025-10-06";
  const input = {
    requestId: randomUUID(),
    employeeNo: employeeNo(employee),
    assignment: flexible(day, "2025-10-12"),
  };
  await expect(assignWorkRegime(self, input)).rejects.toMatchObject({
    status: 403,
  });
  await expect(
    assignWorkRegime(managerContext, {
      ...input,
      employeeNo: employeeNo(outsider),
    }),
  ).rejects.toMatchObject({ status: 404 });
  await expect(
    assignWorkRegime(managerContext, {
      ...input,
      employeeNo: employeeNo(manager),
    }),
  ).rejects.toMatchObject({ status: 403 });
  await expect(
    assignWorkRegime(managerContext, {
      ...input,
      assignment: { ...input.assignment, workRulesRef: null },
    }),
  ).rejects.toMatchObject({ status: 422 });
  await expect(
    readWorkRegimes(other, employeeNo(employee), day),
  ).rejects.toMatchObject({ status: 403 });
  const candidateFromHr = { ...input, requestId: randomUUID() };
  const race = { "x-ax-test-race": "assign" };
  const candidates = await Promise.allSettled([
    assignWorkRegime(managerContext, input, race),
    assignWorkRegime(hr, candidateFromHr, race),
  ]);
  const success = candidates.filter((result) => result.status === "fulfilled");
  expect(success).toHaveLength(1);
  expect(
    candidates.find((result) => result.status === "rejected"),
  ).toMatchObject({ reason: { status: 409 } });
  const assigned =
    candidates[0].status === "fulfilled"
      ? await assignFixed(managerContext, input, success[0].value)
      : await assignFixed(hr, candidateFromHr, success[0].value);
  const pending = (await readWorkRegimes(self, null, day)).review;
  expect(pending).toMatchObject({
    assignmentId: assigned.id,
    canClose: false,
    status: "REVIEW_REQUIRED",
  });
  await addWork(employee, day);
  const preview = (
    await readWorkRegimes(managerContext, employeeNo(employee), day)
  ).review!;
  expect(preview).toMatchObject({
    actualMinutes: 480,
    plannedMinutes: 480,
    canClose: true,
    status: "READY_FOR_REVIEW",
  });
  expect(preview.facts).toContainEqual(
    expect.objectContaining({
      date: day,
      status: "CONFIRMED",
      actualMinutes: 480,
    }),
  );
  expect(preview.facts).toHaveLength(7);
  const monthly = await readWork(managerContext, employeeNo(employee), day);
  expect(monthly.month.find((row) => row.date === day)).toMatchObject({
    planned: 480,
    workedMs: 480 * 60_000,
  });
  const inputClose = {
    requestId: randomUUID(),
    employeeNo: employeeNo(employee),
    assignmentId: assigned.id,
    version: preview.version,
  };
  await expect(closeWorkRegime(self, inputClose)).rejects.toMatchObject({
    status: 403,
  });
  await expect(
    closeWorkRegime(managerContext, {
      ...inputClose,
      version: pending!.version,
    }),
  ).rejects.toMatchObject({ status: 409 });
  expect(await closeWorkRegime(managerContext, inputClose)).toEqual({
    id: assigned.id,
  });
  expect(await closeWorkRegime(managerContext, inputClose)).toEqual({
    id: assigned.id,
  });
  const saved = (await readWorkRegimes(self, null, day)).review;
  expect(saved).toEqual({
    ...preview,
    canClose: false,
    closedAt: expect.any(String),
  });
  await expect(
    closeWorkRegime(managerContext, { ...inputClose, reviewResolution: null }),
  ).rejects.toMatchObject({ status: 422 });
  await expect(
    closeWorkRegime(managerContext, { ...inputClose, version: "0".repeat(64) }),
  ).rejects.toMatchObject({ status: 409, code: "IDEMPOTENCY_KEY_REUSED" });
  await expect(
    changeWork(self, {
      type: "request",
      id: randomUUID(),
      day,
      reason: "마감 후 점검",
      entries: [{ time: "19:00", kind: "OUT" }],
    }),
  ).rejects.toMatchObject({ status: 409 });
});

it("기존 근무표와 월마감은 보호하고 중간 퇴직자의 기간을 실제 재직일까지 잘라 계산한다", async () => {
  const target = employeeNo(retired);
  const date = "2025-11-03";
  const assignment = flexible(date, "2025-11-09");
  const fixedDay = "2025-09-01";
  await changeWork(managerContext, {
    type: "assign",
    id: randomUUID(),
    employeeNo: target,
    plan: {
      from: fixedDay,
      to: fixedDay,
      weekdays: [1],
      start: "09:00",
      end: "18:00",
      breakStart: "12:00",
      breakEnd: "13:00",
    },
  });
  await expect(
    assignWorkRegime(hr, {
      requestId: randomUUID(),
      employeeNo: target,
      assignment: flexible(fixedDay),
    }),
  ).rejects.toMatchObject({ status: 409 });
  const { id } = await assignFixed(hr, {
    requestId: randomUUID(),
    employeeNo: target,
    assignment,
  });
  await db.query(
    "update employees set status='RETIRED', retired_on='2025-11-05' where id=$1",
    [retired],
  );
  const { start, end, breakStart, breakEnd } = assignment.days[0];
  const plan = {
    from: date,
    to: date,
    weekdays: [1],
    daysOff: [],
    start,
    end,
    breakStart,
    breakEnd,
  };
  const days = [
    {
      date,
      plan,
      scheduled: true,
      planned: 480,
      workedMs: 470 * 60_000,
      first: "2025-11-03T00:00:00.000Z",
      last: "2025-11-03T08:50:00.000Z",
      status: "complete",
      events: [],
    },
    ...["2025-11-04", "2025-11-05"].map((restDay) => ({
      date: restDay,
      plan: null,
      scheduled: false,
      planned: 0,
      workedMs: 0,
      first: null,
      last: null,
      status: "rest" as const,
      events: [],
    })),
  ];
  await db.query(
    "insert into day_work_closures(employee_id,org_id,month,closed_by,version,days) values($1,$2,'2025-11',$3,$4,$5)",
    [retired, org, hrId, "a".repeat(64), JSON.stringify(days)],
  );
  await expect(
    assignWorkRegime(hr, {
      requestId: randomUUID(),
      employeeNo: target,
      assignment: flexible("2025-11-01"),
    }),
  ).rejects.toMatchObject({ status: 409 });
  await expect(
    assignWorkRegime(hr, {
      requestId: randomUUID(),
      employeeNo: target,
      assignment: flexible("2025-11-11"),
    }),
  ).rejects.toMatchObject({ status: 422 });

  const review = (await readWorkRegimes(hr, target, date)).review!;
  expect(review).toMatchObject({
    assignmentId: id,
    effectiveTo: "2025-11-05",
    to: "2025-11-05",
    shortEmployment: true,
    actualMinutes: 470,
    canClose: true,
  });
  await closeWorkRegime(hr, {
    requestId: randomUUID(),
    employeeNo: target,
    assignmentId: id,
    version: review.version,
  });
  const [closed] = (
    await db.query(
      'select starts_on::text as "from", ends_on::text as "to",snapshot from work_regime_settlements where assignment_id=$1',
      [id],
    )
  ).rows;
  expect(closed).toMatchObject({
    from: date,
    to: "2025-11-05",
    snapshot: { actualMinutes: 470 },
  });
});

async function approveEvidenceLeave(
  date: string,
  segments: { start: number; end: number }[],
) {
  const policyId = randomUUID();
  await db.query(
    "insert into leave_policies (id,year,code,name,unit) values ($1,$2,$3,'시간대 검토용 승인 휴가',30)",
    [policyId, Number(date.slice(0, 4)), "APIWR-" + date],
  );
  policyIds.push(policyId);
  const id = randomUUID();
  await db.query(
    `insert into leave_requests (id,policy_id,employee_id,org_id,actor_id,leave_date,"start","end",minutes,segments,reason,status)
values ($1,$2,$3,$4,$5,$6,'09:00','18:00',$7,$8,'합성 시간대 승인 휴가','APPROVED')`,
    [
      id,
      policyId,
      employee,
      org,
      employeeId,
      date,
      segments.reduce((n, s) => n + s.end - s.start, 0),
      JSON.stringify(segments),
    ],
  );
  return id;
}
function coreWindowAssignment(
  from: string,
  nextDay?: string,
): WorkRegimeAssignment {
  return {
    kind: "SELECTIVE_STANDARD",
    from,
    to: shiftDay(from, 6),
    agreementRef: "합성 의무시간대 합의",
    agreementDate: shiftDay(from, -1),
    workRulesRef: "합성 취업규칙",
    eligibilityConfirmed: true,
    standardDayMinutes: 480,
    agreedTotalMinutes: nextDay ? 960 : 480,
    coreWindow: { start: "09:00", end: "17:00" },
    days: [...flexible(from).days, ...(nextDay ? flexible(nextDay).days : [])],
  };
}

it("의무시간대 사이의 실제 미근무를 승인 휴가가 덮은 경우에만 증빙한다", async () => {
  const from = "2025-08-04",
    next = "2025-08-05";
  const target = employeeNo(employee);
  const { id } = await assignFixed(hr, {
    requestId: randomUUID(),
    employeeNo: target,
    assignment: coreWindowAssignment(from, next),
  });
  await addWork(employee, from, ["09:00", "11:00", "14:00", "17:00"]);
  await addWork(employee, next, ["09:00", "11:00", "14:00", "17:00"]);
  await db.query(
    "update attendance_punches set at=$1 where employee_id=$2 and at=$3",
    [next + "T08:59:59.500+09:00", employee, next + "T09:00:00+09:00"],
  );
  await approveEvidenceLeave(from, [{ start: 1020, end: 1080 }]);
  const coversGap = [
    { start: 660, end: 720 },
    { start: 780, end: 840 },
  ];
  await approveEvidenceLeave(next, coversGap);
  const review = (await readWorkRegimes(hr, target, from)).review!;
  expect(review.assignmentId).toBe(id);
  expect(review.facts.find((fact) => fact.date === from)).toMatchObject({
    actualMinutes: 300,
    approvedAbsenceMinutes: 60,
    workedSegments: [
      { start: 540, end: 660 },
      { start: 840, end: 1020 },
    ],
    approvedAbsenceSegments: [{ start: 1020, end: 1080 }],
  });
  expect(
    review.facts.find((fact) => fact.date === next)?.approvedAbsenceSegments,
  ).toEqual(coversGap);
  expect(
    review.facts.find((fact) => fact.date === next)?.workedSegments?.[0].start,
  ).toBeCloseTo(540 - 1 / 120, 8);
  expect(
    review.issues.filter(({ code }) => code === "ACTUAL_WINDOW_REVIEW"),
  ).toEqual([
    expect.objectContaining({ date: from, uncoveredWindows: coversGap }),
  ]);
  expect(review).toMatchObject({ canClose: false, canCloseWithReview: true });
});

it("월마감에 보존한 타각과 승인 휴가 구간만 재현하고 분수만 있는 과거 마감은 차단한다", async () => {
  const target = employeeNo(employee);
  const date = "2025-09-08";
  const { id } = await assignFixed(hr, {
    requestId: randomUUID(),
    employeeNo: target,
    assignment: coreWindowAssignment(date),
  });
  await addWork(employee, date, ["09:00", "11:00", "14:00", "17:00"]);
  const approved = [
    { start: 660, end: 720 },
    { start: 780, end: 840 },
  ];
  const leaveId = await approveEvidenceLeave(date, approved);
  const month = await readWork(managerContext, target, date);
  expect(month.canClose).toBe(true);
  await changeWork(managerContext, {
    type: "close",
    employeeNo: target,
    month: "2025-09",
    version: month.version,
  });
  const [saved] = (
    await db.query<{ days: WorkDay[] }>(
      "select days from day_work_closures where employee_id=$1 and month='2025-09'",
      [employee],
    )
  ).rows;
  const replaceDays = (days: WorkDay[]) =>
    db.query(
      "update day_work_closures set days=$1 where employee_id=$2 and month='2025-09'",
      [JSON.stringify(days), employee],
    );
  expect(
    saved.days.find((row) => row.date === date)?.approvedAbsenceSegments,
  ).toEqual(approved);
  await db.query(
    "update leave_requests set segments=$1, minutes=60 where id=$2",
    [JSON.stringify([{ start: 1020, end: 1080 }]), leaveId],
  );
  await db.query(
    "update attendance_punches set at=$1 where employee_id=$2 and at=$3",
    [date + "T10:30:00+09:00", employee, date + "T11:00:00+09:00"],
  );
  const frozen = (await readWorkRegimes(hr, target, date)).review!;
  expect(frozen).toMatchObject({
    assignmentId: id,
    actualMinutes: 300,
    approvedAbsenceMinutes: 120,
    canClose: true,
  });
  expect(frozen.facts.find((fact) => fact.date === date)).toMatchObject({
    workedSegments: [
      { start: 540, end: 660 },
      { start: 840, end: 1020 },
    ],
    approvedAbsenceSegments: approved,
  });
  await db.query(
    "update leave_requests set segments=$1,minutes=120 where id=$2",
    [JSON.stringify(approved), leaveId],
  );
  await replaceDays(
    saved.days.map((row) =>
      row.date === date ? { ...row, approvedAbsenceSegments: undefined } : row,
    ),
  );
  const legacy = (await readWorkRegimes(hr, target, date)).review!;
  expect(legacy.facts.find((fact) => fact.date === date)).not.toHaveProperty(
    "approvedAbsenceSegments",
  );
  expect(legacy).toMatchObject({
    approvedAbsenceMinutes: 120,
    canClose: false,
    canCloseWithReview: false,
  });
  expect(legacy.blockingIssueCodes).toContain("CORE_EVIDENCE_MISSING");
  await expect(
    closeWorkRegime(hr, {
      requestId: randomUUID(),
      employeeNo: target,
      assignmentId: id,
      version: legacy.version,
    }),
  ).rejects.toMatchObject({ status: 409 });
  await replaceDays(
    saved.days.map((row) => (row.date === date ? { ...row, events: [] } : row)),
  );
  const missingWork = (await readWorkRegimes(hr, target, date)).review!;
  expect(
    missingWork.facts.find((fact) => fact.date === date),
  ).not.toHaveProperty("workedSegments");
  expect(missingWork.blockingIssueCodes).toContain("CORE_EVIDENCE_MISSING");
  await replaceDays(saved.days.filter((row) => row.date !== date));
  const missingDay = (await readWorkRegimes(hr, target, date)).review!;
  expect(missingDay.facts.find((fact) => fact.date === date)).toMatchObject({
    actualMinutes: 0,
    status: "PENDING",
  });
  expect(missingDay.blockingIssueCodes).toContain("PENDING_FACT");
});

it("선택근무 서면합의와 승인 휴가는 유급 실근로 정산과 별개로 남는다", async () => {
  const day = "2025-12-01";
  const input = {
    requestId: randomUUID(),
    employeeNo: employeeNo(employee),
    assignment: {
      kind: "SELECTIVE_STANDARD",
      from: day,
      to: "2025-12-07",
      agreementRef: "합성 선택근무 서면합의",
      agreementDate: "2025-11-01",
      workRulesRef: "합성 선택근무 취업규칙",
      eligibilityConfirmed: true,
      standardDayMinutes: 480,
      agreedTotalMinutes: 480,
      days: flexible(day).days,
    },
  };
  await expect(
    assignWorkRegime(hr, {
      ...input,
      assignment: { ...input.assignment, agreementDate: "2025-12-02" },
    }),
  ).rejects.toMatchObject({ status: 422 });
  const { id } = await assignFixed(hr, input);
  await approveEvidenceLeave(day, [
    { start: 540, end: 720 },
    { start: 780, end: 1080 },
  ]);
  const preview = (await readWorkRegimes(hr, input.employeeNo, day)).review!;
  expect(preview).toMatchObject({
    assignmentId: id,
    actualMinutes: 0,
    approvedAbsenceMinutes: 480,
    paidAbsenceMinutes: 0,
    canClose: true,
  });
  await closeWorkRegime(hr, {
    requestId: randomUUID(),
    employeeNo: input.employeeNo,
    assignmentId: id,
    version: preview.version,
  });
  expect((await readWorkRegimes(self, null, day)).review).toMatchObject({
    approvedAbsenceMinutes: 480,
    closedAt: expect.any(String),
  });
});

it("확인한 휴식과 합의 시간대 이슈는 근거를 남겨 확정하고 누락, 미결 정정과 권한 위임은 차단한다", async () => {
  const from = "2025-06-02";
  const nextDay = "2025-06-03";
  const assignment: WorkRegimeAssignment = {
    from,
    to: "2025-07-31",
    kind: "SELECTIVE_RND",
    agreementRef: "합성 연구개발 선택근무 합의",
    agreementDate: "2025-06-01",
    workRulesRef: "합성 근무 기준",
    eligibilityConfirmed: true,
    standardDayMinutes: 480,
    agreedTotalMinutes: 960,
    flexWindow: { start: "08:00", end: "20:00" },
    days: [...flexible(from).days, ...flexible(nextDay).days],
  };
  const target = employeeNo(employee);
  // 두 명령에 default는 없다. 중첩 일정의 순서와 null은 해시에 남고 증빙의 공백은 제거된다.
  const assign = { requestId: randomUUID(), employeeNo: target, assignment };
  const initial = await assignWorkRegime(hr, assign);
  await expect(
    assignWorkRegime(hr, {
      ...assign,
      assignment: {
        ...assignment,
        agreementRef: " 합성 연구개발 선택근무 합의 ",
      },
    }),
  ).resolves.toEqual(initial);
  for (const changed of [
    { ...assignment, coreWindow: null },
    { ...assignment, days: [...assignment.days].reverse() },
  ]) {
    await expect(
      assignWorkRegime(hr, { ...assign, assignment: changed }),
    ).rejects.toMatchObject({ status: 409, code: "IDEMPOTENCY_KEY_REUSED" });
  }
  const { id } = await assignFixed(hr, assign, initial);
  const reviewResolution = {
    acceptedIssueCodes: ["ACTUAL_REST", "ACTUAL_WINDOW_REVIEW"],
    actionMemo: "확인한 타각을 보존하고 다음 근무표를 조정",
    payrollReviewMemo: "초과 실근로의 지급 근거를 급여 담당자에게 전달",
  };
  const close = {
    requestId: randomUUID(),
    employeeNo: target,
    assignmentId: id,
    reviewResolution,
  };
  await addWork(employee, from, ["11:00", "16:00", "17:00", "22:00"]);
  const missing = (await readWorkRegimes(managerContext, target, from)).review!;
  expect(missing.canClose).toBe(false);
  expect(missing.blockingIssueCodes).toContain("PENDING_FACT");
  await expect(
    closeWorkRegime(managerContext, { ...close, version: missing.version }),
  ).rejects.toMatchObject({ status: 409 });
  await addWork(employee, nextDay, ["06:00", "08:00", "08:30", "11:00"]);
  const correctionId = randomUUID();
  await db.query(
    "insert into punch_corrections (id,employee_id,org_id,day,requested_by,reason,entries) values ($1,$2,$3,$4,$5,'정정 검토 대기',$6)",
    [
      correctionId,
      employee,
      org,
      nextDay,
      employeeId,
      JSON.stringify([{ time: "10:30", kind: "OUT" }]),
    ],
  );
  const pending = (await readWorkRegimes(managerContext, target, from)).review!;
  expect(pending.canClose).toBe(false);
  expect(pending.blockingIssueCodes).toContain("PENDING_FACT");
  await expect(
    closeWorkRegime(managerContext, { ...close, version: pending.version }),
  ).rejects.toMatchObject({ status: 409 });
  await db.query(
    "update punch_corrections set status='rejected',decided_by=$1,decided_at=now() where id=$2",
    [managerId, correctionId],
  );
  const verified = (await readWorkRegimes(managerContext, target, from))
    .review!;
  expect(verified).toMatchObject({
    status: "REVIEW_REQUIRED",
    canClose: false,
    canCloseWithReview: true,
    actualMinutes: 870,
    blockingIssueCodes: [],
  });
  expect(new Set(verified.reviewableIssueCodes)).toEqual(
    new Set(reviewResolution.acceptedIssueCodes),
  );
  expect(verified.issues).toContainEqual(
    expect.objectContaining({ code: "ACTUAL_REST", date: nextDay }),
  );
  const valid = { ...close, version: verified.version };
  await expect(closeWorkRegime(self, valid)).rejects.toMatchObject({
    status: 403,
  });
  await expect(closeWorkRegime(other, valid)).rejects.toMatchObject({
    status: 403,
  });
  await expect(
    closeWorkRegime(managerContext, { ...valid, reviewResolution: undefined }),
  ).rejects.toMatchObject({ status: 422 });
  for (const resolution of [
    { ...reviewResolution, payrollReviewMemo: "   " },
    { ...reviewResolution, actionMemo: "   " },
    { ...reviewResolution, acceptedIssueCodes: ["ACTUAL_REST"] },
    {
      ...reviewResolution,
      acceptedIssueCodes: [
        ...reviewResolution.acceptedIssueCodes,
        "MISSING_FACT",
      ],
    },
  ]) {
    await expect(
      closeWorkRegime(managerContext, {
        ...valid,
        reviewResolution: resolution,
      }),
    ).rejects.toMatchObject({ status: 422 });
  }
  expect(await closeWorkRegime(managerContext, valid)).toEqual({ id });
  expect(await closeWorkRegime(managerContext, valid)).toEqual({ id });
  await expect(
    closeWorkRegime(managerContext, {
      ...valid,
      reviewResolution: {
        ...reviewResolution,
        actionMemo: " " + reviewResolution.actionMemo + " ",
        acceptedIssueCodes: reviewResolution.acceptedIssueCodes.map(
          (c) => " " + c + " ",
        ),
      },
    }),
  ).resolves.toEqual({ id });
  await expect(
    closeWorkRegime(managerContext, {
      ...valid,
      reviewResolution: {
        ...reviewResolution,
        acceptedIssueCodes: [...reviewResolution.acceptedIssueCodes].reverse(),
      },
    }),
  ).rejects.toMatchObject({ status: 409, code: "IDEMPOTENCY_KEY_REUSED" });
  await expect(
    closeWorkRegime(managerContext, {
      ...valid,
      reviewResolution: { ...reviewResolution, actionMemo: "다른 처리 근거" },
    }),
  ).rejects.toMatchObject({ status: 409, code: "IDEMPOTENCY_KEY_REUSED" });
  const snapshot = (await readWorkRegimes(managerContext, target, from))
    .review!;
  expect(snapshot).toEqual({
    ...verified,
    closedAt: expect.any(String),
    canClose: false,
    canCloseWithReview: false,
    reviewResolution,
  });
  const employeeView = (await readWorkRegimes(self, null, from)).review!;
  expect(employeeView).not.toHaveProperty("reviewResolution");
  expect(employeeView.issues).toEqual(snapshot.issues);
});

it("진행 중인 기간과 확인하지 못한 소속 이동은 조치 입력으로 확정할 수 없다", async () => {
  const { today } = await readWorkRegimes(
    hr,
    employeeNo(transferred),
    "2025-01-01",
  );
  const target = employeeNo(transferred);
  const open = await assignFixed(hr, {
    requestId: randomUUID(),
    employeeNo: target,
    assignment: flexible(today, shiftDay(today, 6)),
  });
  const openReview = (await readWorkRegimes(hr, target, today)).review!;
  const reviewResolution = {
    acceptedIssueCodes: ["MID_PERIOD_CHANGE"],
    actionMemo: "소속 이동 확인",
    payrollReviewMemo: "급여 검토",
  };
  expect(openReview).toMatchObject({ status: "PROVISIONAL", canClose: false });
  await expect(
    closeWorkRegime(hr, {
      requestId: randomUUID(),
      employeeNo: target,
      assignmentId: open.id,
      version: openReview.version,
      reviewResolution,
    }),
  ).rejects.toMatchObject({ status: 409 });

  const day = "2025-03-03";
  const past = await assignFixed(hr, {
    requestId: randomUUID(),
    employeeNo: target,
    assignment: flexible(day, "2025-03-09"),
  });
  await addWork(transferred, day);
  await db.query("update employees set org_id=$1 where id=$2", [
    otherOrg,
    transferred,
  ]);
  const unknown = (await readWorkRegimes(hr, target, day)).review!;
  expect(unknown).toMatchObject({ actualMinutes: 480, canClose: false });
  expect(unknown.blockingIssueCodes).toContain("MID_PERIOD_CHANGE");
  await expect(
    closeWorkRegime(hr, {
      requestId: randomUUID(),
      employeeNo: target,
      assignmentId: past.id,
      version: unknown.version,
      reviewResolution,
    }),
  ).rejects.toMatchObject({ status: 409 });
  const reasonId = randomUUID();
  await db.query(
    "insert into hr_basis (id,kind,code,name) values ($1,'REASON','APIWR-MOVE','합성 인사 발령')",
    [reasonId],
  );
  reasonIds.push(reasonId);
  const movement = (orgId: string, orgName: string) => ({
    orgId,
    orgName,
    grade: "검사 직급",
    position: "검사 직책",
  });
  await db.query(
    `insert into hr_appointments (id,employee_id,effective_date,reason_id,reason,before_assignment,after_assignment,actor_id)
values ($1,$2,'2025-03-05',$3,'합성 인사 발령',$4,$5,$6)`,
    [
      randomUUID(),
      transferred,
      reasonId,
      movement(org, "이전 조직"),
      movement(otherOrg, "새 조직"),
      hrId,
    ],
  );
  const confirmed = (await readWorkRegimes(hr, target, day)).review!;
  expect(confirmed).toMatchObject({
    to: "2025-03-04",
    actualMinutes: 480,
    canClose: false,
    canCloseWithReview: true,
    blockingIssueCodes: [],
    reviewableIssueCodes: ["MID_PERIOD_CHANGE"],
  });
  await expect(
    closeWorkRegime(hr, {
      requestId: randomUUID(),
      employeeNo: target,
      assignmentId: past.id,
      version: confirmed.version,
      reviewResolution,
    }),
  ).resolves.toEqual({ id: past.id });
});
