import { randomUUID } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import type { WorkRegimeAssignment } from "../../packages/contracts/work-regimes";
import { seoulDate } from "../../packages/core/attendance";
import { shiftDay } from "../../packages/core/day-work";
import { regimeDayPlan } from "../../packages/server/attendance/regime-plans";
import {
  assignWorkRegime,
  closeWorkRegime,
  readWorkRegimes,
} from "../../packages/server/attendance/regimes";
import { changeWork, readWork } from "../../packages/server/attendance/work";
import { resolveActorContext } from "../../packages/server/auth/context";
import { db } from "../../packages/server/db";
import {
  appUsers,
  attendancePunches,
  auditEvents,
  commandResults,
  dayWorkClosures,
  dayWorkPlans,
  employees,
  hrAppointments,
  hrBasis,
  leavePolicies,
  leaveRequests,
  organizations,
  punchCorrections,
  workRegimeAssignments,
  workRegimeSettlements,
} from "../../packages/server/db/schema";

const org = randomUUID();
const otherOrg = randomUUID();
const manager = randomUUID();
const employee = randomUUID();
const outsider = randomUUID();
const retired = randomUUID();
const transferred = randomUUID();
const actors = [manager, employee, outsider];
const people = [...actors, retired, transferred];
const hrId = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const policyIds: string[] = [];
const reasonIds: string[] = [];
const employeeNo = (id: string) => id.slice(0, 18);

beforeAll(async () => {
  await db.transaction(async (tx) => {
    await tx.insert(organizations).values(
      [org, otherOrg].map((id) => ({
        id,
        code: id.slice(0, 20),
        name: "근로제 검사 조직",
      })),
    );
    for (const id of people) {
      const orgId = id === outsider ? otherOrg : org;
      await tx.insert(employees).values({
        id,
        orgId,
        employeeNo: employeeNo(id),
        name: "근로제 검사 사원",
        hireDate: "2020-01-01",
      });
      if (actors.includes(id))
        await tx.insert(appUsers).values({
          id,
          employeeId: id,
          orgId,
          issuer: "work-regimes-test",
          subject: id,
          roleCode: id === manager ? "ORG_MANAGER" : "PURCHASE_REQUESTER",
          dataScope: id === manager ? "ORG" : "SELF",
        });
    }
  });
});

afterAll(async () => {
  await db.transaction(async (tx) => {
    await tx
      .delete(workRegimeSettlements)
      .where(inArray(workRegimeSettlements.employeeId, people));
    await tx
      .delete(workRegimeAssignments)
      .where(inArray(workRegimeAssignments.employeeId, people));
    await tx
      .delete(dayWorkClosures)
      .where(inArray(dayWorkClosures.employeeId, people));
    await tx
      .delete(dayWorkPlans)
      .where(inArray(dayWorkPlans.employeeId, people));
    await tx
      .delete(attendancePunches)
      .where(inArray(attendancePunches.employeeId, people));
    await tx
      .delete(punchCorrections)
      .where(inArray(punchCorrections.employeeId, people));
    await tx
      .delete(leaveRequests)
      .where(inArray(leaveRequests.employeeId, people));
    await tx.delete(leavePolicies).where(inArray(leavePolicies.id, policyIds));
    await tx
      .delete(hrAppointments)
      .where(inArray(hrAppointments.employeeId, people));
    await tx.delete(hrBasis).where(inArray(hrBasis.id, reasonIds));
    await tx
      .delete(commandResults)
      .where(inArray(commandResults.actorId, actors));
    await tx.delete(appUsers).where(inArray(appUsers.id, actors));
    await tx.delete(employees).where(inArray(employees.id, people));
    await tx
      .delete(organizations)
      .where(inArray(organizations.id, [org, otherOrg]));
  });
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
  await db.insert(attendancePunches).values(
    (["IN", "BREAK", "RESUME", "OUT"] as const).map((kind, index) => ({
      actorId: manager,
      orgId: org,
      employeeId: id,
      requestId: randomUUID(),
      at: new Date(date + "T" + times[index] + ":00+09:00"),
      kind,
    })),
  );
}

it("다른 관리자의 겹치는 배정도 직렬화하고 실제 타각으로 기간 정산을 확정한다", async () => {
  const managerContext = await resolveActorContext(manager);
  const hr = await resolveActorContext(hrId);
  const self = await resolveActorContext(employee);
  const other = await resolveActorContext(outsider);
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
  const candidates = await Promise.allSettled([
    assignWorkRegime(managerContext, input),
    assignWorkRegime(hr, candidateFromHr),
  ]);
  const success = candidates.filter((result) => result.status === "fulfilled");
  expect(success).toHaveLength(1);
  expect(
    candidates.find((result) => result.status === "rejected"),
  ).toMatchObject({ reason: { status: 409 } });
  const assigned = success[0].value;
  expect(
    await (candidates[0].status === "fulfilled"
      ? assignWorkRegime(managerContext, input)
      : assignWorkRegime(hr, candidateFromHr)),
  ).toEqual(assigned);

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
  const logged = await db
    .select()
    .from(auditEvents)
    .where(
      and(
        eq(auditEvents.action, "attendance.regime.close"),
        eq(auditEvents.correlationId, managerContext.correlationId),
        eq(auditEvents.outcome, "SUCCESS"),
      ),
    );
  expect(logged).toHaveLength(1);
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
  const hr = await resolveActorContext(hrId);
  const managerContext = await resolveActorContext(manager);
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
  const { id } = await assignWorkRegime(hr, {
    requestId: randomUUID(),
    employeeNo: target,
    assignment,
  });
  await db
    .update(employees)
    .set({ status: "RETIRED", retiredOn: "2025-11-05" })
    .where(eq(employees.id, retired));

  const plan = regimeDayPlan(date, assignment.days[0])!;
  await db.insert(dayWorkClosures).values({
    employeeId: retired,
    orgId: org,
    month: "2025-11",
    closedBy: hrId,
    version: "a".repeat(64),
    days: [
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
    ],
  });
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
  const [closed] = await db
    .select()
    .from(workRegimeSettlements)
    .where(eq(workRegimeSettlements.assignmentId, id));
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
  const [policy] = await db
    .insert(leavePolicies)
    .values({
      year: Number(date.slice(0, 4)),
      code: "EVID-" + randomUUID().slice(0, 8).toUpperCase(),
      name: "시간대 검토용 승인 휴가",
      unit: 30,
    })
    .returning({ id: leavePolicies.id });
  policyIds.push(policy.id);
  const [leave] = await db
    .insert(leaveRequests)
    .values({
      policyId: policy.id,
      employeeId: employee,
      orgId: org,
      actorId: employee,
      date,
      start: "09:00",
      end: "18:00",
      minutes: segments.reduce((sum, part) => sum + part.end - part.start, 0),
      segments,
      reason: "합성 시간대 승인 휴가",
      status: "APPROVED",
    })
    .returning({ id: leaveRequests.id });
  return leave.id;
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
  const hr = await resolveActorContext(hrId);
  const from = "2025-08-04",
    next = "2025-08-05";
  const target = employeeNo(employee);
  const { id } = await assignWorkRegime(hr, {
    requestId: randomUUID(),
    employeeNo: target,
    assignment: coreWindowAssignment(from, next),
  });
  await addWork(employee, from, ["09:00", "11:00", "14:00", "17:00"]);
  await addWork(employee, next, ["09:00", "11:00", "14:00", "17:00"]);
  await db
    .update(attendancePunches)
    .set({ at: new Date(next + "T08:59:59.500+09:00") })
    .where(
      and(
        eq(attendancePunches.employeeId, employee),
        eq(attendancePunches.at, new Date(next + "T09:00:00+09:00")),
      ),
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
  const hr = await resolveActorContext(hrId);
  const organizationManager = await resolveActorContext(manager);
  const target = employeeNo(employee);
  const date = "2025-09-08";
  const { id } = await assignWorkRegime(hr, {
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
  const month = await readWork(organizationManager, target, date);
  expect(month.canClose).toBe(true);
  await changeWork(organizationManager, {
    type: "close",
    employeeNo: target,
    month: "2025-09",
    version: month.version,
  });
  const key = and(
    eq(dayWorkClosures.employeeId, employee),
    eq(dayWorkClosures.month, "2025-09"),
  );
  const [saved] = await db
    .select({ days: dayWorkClosures.days })
    .from(dayWorkClosures)
    .where(key);
  expect(
    saved.days.find((row) => row.date === date)?.approvedAbsenceSegments,
  ).toEqual(approved);
  await db
    .update(leaveRequests)
    .set({
      segments: [{ start: 1020, end: 1080 }],
      minutes: 60,
    })
    .where(eq(leaveRequests.id, leaveId));
  await db
    .update(attendancePunches)
    .set({ at: new Date(date + "T10:30:00+09:00") })
    .where(
      and(
        eq(attendancePunches.employeeId, employee),
        eq(attendancePunches.at, new Date(date + "T11:00:00+09:00")),
      ),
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

  await db
    .update(leaveRequests)
    .set({ segments: approved, minutes: 120 })
    .where(eq(leaveRequests.id, leaveId));
  await db
    .update(dayWorkClosures)
    .set({
      days: saved.days.map((row) =>
        row.date === date
          ? { ...row, approvedAbsenceSegments: undefined }
          : row,
      ),
    })
    .where(key);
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
  await db
    .update(dayWorkClosures)
    .set({
      days: saved.days.map((row) =>
        row.date === date ? { ...row, events: [] } : row,
      ),
    })
    .where(key);
  const missingWork = (await readWorkRegimes(hr, target, date)).review!;
  expect(
    missingWork.facts.find((fact) => fact.date === date),
  ).not.toHaveProperty("workedSegments");
  expect(missingWork.blockingIssueCodes).toContain("CORE_EVIDENCE_MISSING");
  await db
    .update(dayWorkClosures)
    .set({
      days: saved.days.filter((row) => row.date !== date),
    })
    .where(key);
  const missingDay = (await readWorkRegimes(hr, target, date)).review!;
  expect(missingDay.facts.find((fact) => fact.date === date)).toMatchObject({
    actualMinutes: 0,
    status: "PENDING",
  });
  expect(missingDay.blockingIssueCodes).toContain("PENDING_FACT");
});

it("선택근무 서면합의와 승인 휴가는 유급 실근로 정산과 별개로 남는다", async () => {
  const hr = await resolveActorContext(hrId);
  const self = await resolveActorContext(employee);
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
  const { id } = await assignWorkRegime(hr, input);
  const [policy] = await db
    .insert(leavePolicies)
    .values({
      year: 2025,
      code: "WR-" + employee.slice(0, 9),
      name: "합성 휴가 기준",
      unit: 30,
    })
    .returning({ id: leavePolicies.id });
  policyIds.push(policy.id);
  await db.insert(leaveRequests).values({
    policyId: policy.id,
    employeeId: employee,
    orgId: org,
    actorId: employee,
    date: day,
    start: "09:00",
    end: "18:00",
    minutes: 480,
    segments: [
      { start: 540, end: 720 },
      { start: 780, end: 1080 },
    ],
    reason: "합성 전일 휴가",
    status: "APPROVED",
  });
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
  const hr = await resolveActorContext(hrId);
  const reviewer = await resolveActorContext(manager);
  const self = await resolveActorContext(employee);
  const foreign = await resolveActorContext(outsider);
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
  const { id } = await assignWorkRegime(hr, {
    requestId: randomUUID(),
    employeeNo: target,
    assignment,
  });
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
  const missing = (await readWorkRegimes(reviewer, target, from)).review!;
  expect(missing.canClose).toBe(false);
  expect(missing.blockingIssueCodes).toContain("PENDING_FACT");
  await expect(
    closeWorkRegime(reviewer, { ...close, version: missing.version }),
  ).rejects.toMatchObject({ status: 409 });
  await addWork(employee, nextDay, ["06:00", "08:00", "08:30", "11:00"]);
  const correctionId = randomUUID();
  await db.insert(punchCorrections).values({
    id: correctionId,
    employeeId: employee,
    orgId: org,
    day: nextDay,
    requestedBy: employee,
    reason: "정정 검토 대기 fixture",
    entries: [{ time: "10:30", kind: "OUT" }],
  });
  const pending = (await readWorkRegimes(reviewer, target, from)).review!;
  expect(pending.canClose).toBe(false);
  expect(pending.blockingIssueCodes).toContain("PENDING_FACT");
  await expect(
    closeWorkRegime(reviewer, { ...close, version: pending.version }),
  ).rejects.toMatchObject({ status: 409 });
  await db
    .update(punchCorrections)
    .set({ status: "rejected", decidedBy: manager, decidedAt: new Date() })
    .where(eq(punchCorrections.id, correctionId));

  const verified = (await readWorkRegimes(reviewer, target, from)).review!;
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
  await expect(closeWorkRegime(foreign, valid)).rejects.toMatchObject({
    status: 403,
  });
  await expect(
    closeWorkRegime(reviewer, { ...valid, reviewResolution: undefined }),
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
      closeWorkRegime(reviewer, { ...valid, reviewResolution: resolution }),
    ).rejects.toMatchObject({ status: 422 });
  }
  expect(await closeWorkRegime(reviewer, valid)).toEqual({ id });
  expect(await closeWorkRegime(reviewer, valid)).toEqual({ id });
  await expect(
    closeWorkRegime(reviewer, {
      ...valid,
      reviewResolution: { ...reviewResolution, actionMemo: "다른 처리 근거" },
    }),
  ).rejects.toMatchObject({ status: 409, code: "IDEMPOTENCY_KEY_REUSED" });
  const snapshot = (await readWorkRegimes(reviewer, target, from)).review!;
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
  const events = await db
    .select()
    .from(auditEvents)
    .where(
      and(
        eq(auditEvents.action, "attendance.regime.close"),
        eq(auditEvents.correlationId, reviewer.correlationId),
        eq(auditEvents.outcome, "SUCCESS"),
      ),
    );
  expect(events).toHaveLength(1);
  expect(events[0].changedFields).toContain("reviewResolution");
});

it("진행 중인 기간과 확인하지 못한 소속 이동은 조치 입력으로 확정할 수 없다", async () => {
  const hr = await resolveActorContext(hrId);
  const today = seoulDate(new Date());
  const target = employeeNo(transferred);
  const open = await assignWorkRegime(hr, {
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
  const past = await assignWorkRegime(hr, {
    requestId: randomUUID(),
    employeeNo: target,
    assignment: flexible(day, "2025-03-09"),
  });
  await addWork(transferred, day);
  await db
    .update(employees)
    .set({ orgId: otherOrg })
    .where(eq(employees.id, transferred));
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
  const [reason] = await db
    .insert(hrBasis)
    .values({
      kind: "REASON",
      code: "MOVE-" + transferred.slice(0, 8),
      name: "합성 인사 발령",
    })
    .returning({ id: hrBasis.id });
  reasonIds.push(reason.id);
  await db.insert(hrAppointments).values({
    id: randomUUID(),
    employeeId: transferred,
    effectiveDate: "2025-03-05",
    reasonId: reason.id,
    reason: "합성 인사 발령",
    before: {
      orgId: org,
      orgName: "이전 조직",
      grade: "검사 직급",
      position: "검사 직책",
    },
    after: {
      orgId: otherOrg,
      orgName: "새 조직",
      grade: "검사 직급",
      position: "검사 직책",
    },
    actorId: hrId,
  });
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
