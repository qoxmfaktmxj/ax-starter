import {
  deleteKnownSalaryProfiles,
  seedKnownSalaryProfiles,
} from "./payroll-fixtures";
import { randomUUID } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { resolveActorContext } from "../../packages/server/auth/context";
import { db } from "../../packages/server/db";
import {
  appUsers,
  attendancePunches,
  commandResults,
  dayWorkClosures,
  dayWorkPlans,
  employees,
  organizations,
  punchCorrections,
} from "../../packages/server/db/schema";
import { workCalendarDays } from "../../packages/server/attendance/calendar-tables";
import {
  workRegimeAssignments,
  workRegimeSettlements,
} from "../../packages/server/attendance/regime-tables";
import {
  assignWorkRegime,
  closeWorkRegime,
  readWorkRegimes,
} from "../../packages/server/attendance/regimes";
import { changeWork, readWork } from "../../packages/server/attendance/work";
import { changeLeave } from "../../packages/server/leave/service";
import {
  leaveGrants,
  leavePolicies,
  leaveRequests,
} from "../../packages/server/leave/tables";
import {
  financeJournals,
  financeLedgerEntries,
} from "../../packages/server/finance/tables";
import {
  readPayroll,
  writePayroll,
} from "../../packages/server/payroll/service";
import { payrollRuns } from "../../packages/server/payroll/tables";

const orgId = randomUUID(),
  admin = randomUUID(),
  staff = randomUUID(),
  flexible = randomUUID();
const ids = [admin, staff, flexible];
const code = (id: string) => "WR" + id.slice(0, 10);
const employeeNo = code(staff),
  flexNo = code(flexible);
const leaveCode = code(orgId).toUpperCase();
const flexLeaveCode = code(flexible).toUpperCase();
const january = "2025-01",
  february = "2025-02",
  janDay = january + "-06",
  febDay = february + "-03";

beforeAll(async () => {
  await db.transaction(async (tx) => {
    await tx
      .insert(organizations)
      .values({ id: orgId, code: code(orgId), name: "근무제 급여 검사 조직" });
    await tx.insert(employees).values(
      ids.map((id) => ({
        id,
        orgId,
        employeeNo: code(id),
        name: "근무제 검사 사원",
        hireDate: "2022-01-01",
        monthlySalary: "3200000",
      })),
    );
    await tx.insert(appUsers).values(
      ids.map((id) => ({
        id,
        orgId,
        employeeId: id,
        issuer: "work-regime-payroll",
        subject: id,
        roleCode: id === admin ? "HR_ADMIN" : "PURCHASE_REQUESTER",
        dataScope: id === admin ? "ALL" : "SELF",
      })),
    );
    await seedKnownSalaryProfiles(tx, ids);
  });
});

afterAll(async () => {
  await db.transaction(async (tx) => {
    const runs = await tx
      .select({ id: payrollRuns.id })
      .from(payrollRuns)
      .where(inArray(payrollRuns.employeeId, ids));
    if (runs.length) {
      const journals = runs.map((run) => run.id);
      await tx
        .delete(financeLedgerEntries)
        .where(inArray(financeLedgerEntries.journalId, journals));
      await tx
        .delete(financeJournals)
        .where(inArray(financeJournals.id, journals));
    }
    await tx.delete(payrollRuns).where(inArray(payrollRuns.employeeId, ids));
    await tx
      .delete(workRegimeSettlements)
      .where(inArray(workRegimeSettlements.employeeId, ids));
    await tx
      .delete(workRegimeAssignments)
      .where(inArray(workRegimeAssignments.employeeId, ids));
    await tx
      .delete(leaveRequests)
      .where(inArray(leaveRequests.employeeId, ids));
    await tx.delete(leaveGrants).where(inArray(leaveGrants.employeeId, ids));
    await tx
      .delete(leavePolicies)
      .where(inArray(leavePolicies.code, [leaveCode, flexLeaveCode]));
    await tx
      .delete(attendancePunches)
      .where(inArray(attendancePunches.employeeId, ids));
    await tx
      .delete(punchCorrections)
      .where(inArray(punchCorrections.employeeId, ids));
    await tx
      .delete(dayWorkClosures)
      .where(inArray(dayWorkClosures.employeeId, ids));
    await tx.delete(dayWorkPlans).where(inArray(dayWorkPlans.employeeId, ids));
    await tx.delete(workCalendarDays).where(eq(workCalendarDays.orgId, orgId));
    await tx.delete(commandResults).where(inArray(commandResults.actorId, ids));
    await tx.delete(appUsers).where(inArray(appUsers.id, ids));
    await deleteKnownSalaryProfiles(tx, ids);
    await tx.delete(employees).where(inArray(employees.id, ids));
    await tx.delete(organizations).where(eq(organizations.id, orgId));
  });
});

const req = () => ({ requestId: randomUUID() });

it("선택근로 휴가에 표준일을 적용하고 월 급여와 기간 정산을 양쪽 순서로 확정한다", async () => {
  const manager = await resolveActorContext(admin);
  const self = await resolveActorContext(staff);
  const { id: assignmentId } = await assignWorkRegime(manager, {
    ...req(),
    employeeNo,
    assignment: {
      kind: "SELECTIVE_RND",
      from: january + "-01",
      to: february + "-28",
      workRulesRef: "가상 취업규칙",
      agreementRef: "가상 서면합의",
      agreementDate: "2024-12-20",
      eligibilityConfirmed: true,
      standardDayMinutes: 480,
      agreedTotalMinutes: 1020,
      days: [
        {
          date: janDay,
          start: "08:00",
          end: "18:00",
          breakStart: "12:00",
          breakEnd: "13:00",
        },
        {
          date: febDay,
          start: "09:00",
          end: "18:00",
          breakStart: "12:00",
          breakEnd: "13:00",
        },
      ],
    },
  });
  expect(assignmentId).toBeTruthy();
  await expect(
    changeWork(manager, {
      type: "assign",
      id: randomUUID(),
      employeeNo,
      plan: {
        from: janDay,
        to: janDay,
        weekdays: [1],
        daysOff: [],
        start: "09:00",
        end: "18:00",
        breakStart: "12:00",
        breakEnd: "13:00",
      },
    }),
  ).rejects.toMatchObject({ status: 409 });
  const { id: policyId } = await changeLeave(manager, {
    ...req(),
    action: "createPolicy",
    year: 2025,
    code: leaveCode,
    name: "가상 휴가",
    unit: 30,
  });
  await changeLeave(manager, {
    ...req(),
    action: "grant",
    policyId,
    employeeId: staff,
    minutes: 1000,
  });
  const { id: full } = await changeLeave(self, {
    ...req(),
    action: "request",
    policyId,
    date: janDay,
    start: "08:00",
    end: "18:00",
    reason: "전일 휴가",
  });
  const { id: partial } = await changeLeave(self, {
    ...req(),
    action: "request",
    policyId,
    date: febDay,
    start: "09:00",
    end: "11:00",
    reason: "분 단위 휴가",
  });
  const requests = await db
    .select()
    .from(leaveRequests)
    .where(inArray(leaveRequests.id, [full, partial]))
    .orderBy(leaveRequests.date);
  expect(requests.map(({ minutes }) => minutes)).toEqual([480, 120]);
  for (const leaveId of [full, partial])
    await changeLeave(manager, {
      ...req(),
      action: "approve",
      leaveId,
      rowVersion: 1,
    });

  const cash = await readWork(manager, employeeNo, janDay);
  expect(cash.month.find((day) => day.date === janDay)).toMatchObject({
    planned: 540,
    leaveMinutes: 540,
    approvedAbsenceSegments: [
      { start: 480, end: 720 },
      { start: 780, end: 1080 },
    ],
    status: "leave",
    regime: { assignmentId, standardDayMinutes: 480 },
  });
  expect(cash.month.find((day) => day.date === january + "-07")).toMatchObject({
    scheduled: false,
    status: "rest",
    regime: { assignmentId },
  });
  await changeWork(manager, {
    type: "close",
    employeeNo,
    month: january,
    version: cash.version,
  });
  const pay = {
    ...req(),
    action: "calculate",
    employeeNo,
    month: january,
    rowVersion: null,
    payDate: january + "-25",
    statutoryVerification: "가상 확인",
    amounts: [],
  };
  const { id: runId } = await writePayroll(manager, pay);
  await writePayroll(manager, {
    ...req(),
    action: "finalize",
    employeeNo,
    month: january,
    rowVersion: 1,
    reviewed: true,
  });
  expect(
    await db
      .select()
      .from(workRegimeSettlements)
      .where(eq(workRegimeSettlements.assignmentId, assignmentId)),
  ).toEqual([]);

  const fix = randomUUID();
  await changeWork(self, {
    type: "request",
    id: fix,
    day: febDay,
    reason: "가상 타각 정정",
    entries: [
      { kind: "IN", time: "11:00" },
      { kind: "BREAK", time: "12:00" },
      { kind: "RESUME", time: "13:00" },
      { kind: "OUT", time: "18:00" },
    ],
  });
  await changeWork(manager, {
    type: "decide",
    id: fix,
    employeeNo,
    approve: true,
  });
  const { review } = await readWorkRegimes(manager, employeeNo, febDay);
  expect(review).toMatchObject({
    canClose: true,
    actualMinutes: 360,
    paidAbsenceMinutes: 0,
  });
  await closeWorkRegime(manager, {
    ...req(),
    employeeNo,
    assignmentId,
    version: review!.version,
  });
  await expect(
    changeLeave(self, {
      ...req(),
      action: "cancel",
      leaveId: partial,
      rowVersion: 2,
    }),
  ).rejects.toMatchObject({ status: 409 });
  await expect(
    changeWork(self, {
      type: "request",
      id: randomUUID(),
      day: febDay,
      reason: "확정 후 재요청",
      entries: [{ kind: "IN", time: "09:00" }],
    }),
  ).rejects.toMatchObject({ status: 409 });

  const feb = await readWork(manager, employeeNo, febDay);
  expect(feb.canClose).toBe(true);
  expect(feb.monthly).toMatchObject({
    planned: 480,
    worked: 360,
    leaveMinutes: 120,
  });
  await changeWork(manager, {
    type: "close",
    employeeNo,
    month: february,
    version: feb.version,
  });
  const [closedFebruary] = await db
    .select()
    .from(dayWorkClosures)
    .where(
      and(
        eq(dayWorkClosures.employeeId, staff),
        eq(dayWorkClosures.month, february),
      ),
    );
  expect(closedFebruary.days.find((day) => day.date === febDay)).toMatchObject({
    approvedAbsenceSegments: [{ start: 540, end: 660 }],
    events: [
      { kind: "IN", at: new Date(febDay + "T11:00:00+09:00").toISOString() },
      { kind: "BREAK", at: new Date(febDay + "T12:00:00+09:00").toISOString() },
      {
        kind: "RESUME",
        at: new Date(febDay + "T13:00:00+09:00").toISOString(),
      },
      { kind: "OUT", at: new Date(febDay + "T18:00:00+09:00").toISOString() },
    ],
  });
  expect(
    closedFebruary.days.find((day) => day.date === february + "-04")
      ?.approvedAbsenceSegments,
  ).toEqual([]);
  await writePayroll(manager, {
    ...pay,
    ...req(),
    month: february,
    payDate: february + "-25",
  });
  expect(
    await readPayroll(
      manager,
      new URLSearchParams({ mode: "manage", employeeNo, month: february }),
    ),
  ).toMatchObject({
    workRegimes: [
      {
        assignmentId,
        plannedMinutes: 480,
        workedMinutes: 360,
        approvedLeaveMinutes: 120,
      },
    ],
    statement: { net: "3200000" },
  });
  const [finalized] = await db
    .select()
    .from(payrollRuns)
    .where(eq(payrollRuns.id, runId));
  expect(finalized.snapshot).toMatchObject({
    net: "3200000",
    workRegimes: [
      {
        assignmentId,
        from: january + "-01",
        to: january + "-31",
        plannedMinutes: 540,
        workedMinutes: 0,
        approvedLeaveMinutes: 540,
      },
    ],
  });
  expect((await readWork(manager, employeeNo, janDay)).version).toBe(
    cash.version,
  );
});

it("탄력 사전 계획 우선 및 명시적 휴무를 월 근태에 보존한다", async () => {
  const manager = await resolveActorContext(admin);
  const self = await resolveActorContext(flexible);
  const { id } = await assignWorkRegime(manager, {
    ...req(),
    employeeNo: flexNo,
    assignment: {
      kind: "FLEXIBLE_2_WEEK",
      from: january + "-13",
      to: january + "-26",
      workRulesRef: "가상 취업규칙",
      wageProtectionRef: "가상 임금보전",
      eligibilityConfirmed: true,
      days: [
        {
          date: january + "-13",
          start: "08:00",
          end: "17:00",
          breakStart: "12:00",
          breakEnd: "13:00",
        },
      ],
    },
  });
  await db.insert(workCalendarDays).values([
    {
      orgId,
      date: january + "-13",
      kind: "HOLIDAY",
      name: "합성 조직 휴일",
      savedBy: admin,
    },
    {
      orgId,
      date: january + "-14",
      kind: "WORKDAY",
      name: "합성 조직 근무일",
      savedBy: admin,
    },
  ]);
  const work = await readWork(manager, flexNo, january + "-13");
  expect(work.month.find((day) => day.date === january + "-13")).toMatchObject({
    scheduled: true,
    planned: 480,
    regime: { assignmentId: id },
  });
  expect(work.month.find((day) => day.date === january + "-14")).toMatchObject({
    scheduled: false,
    planned: 0,
    status: "rest",
    regime: { assignmentId: id },
  });
  const policy = await changeLeave(manager, {
    ...req(),
    action: "createPolicy",
    year: 2025,
    code: flexLeaveCode,
    name: "가상 탄력 휴가",
    unit: 30,
  });
  await changeLeave(manager, {
    ...req(),
    action: "grant",
    policyId: policy.id,
    employeeId: flexible,
    minutes: 1000,
  });
  await expect(
    changeLeave(self, {
      ...req(),
      action: "request",
      policyId: policy.id,
      date: january + "-14",
      start: "08:00",
      end: "10:00",
      reason: "명시 휴무 검사",
    }),
  ).rejects.toMatchObject({ status: 422 });

  const correction = randomUUID();
  await changeWork(self, {
    id: correction,
    type: "request",
    day: january + "-13",
    reason: "합성 근무타각",
    entries: [
      { kind: "IN", time: "08:00" },
      { kind: "BREAK", time: "12:00" },
      { kind: "RESUME", time: "13:00" },
      { kind: "OUT", time: "17:00" },
    ],
  });
  await changeWork(manager, {
    type: "decide",
    id: correction,
    employeeNo: flexNo,
    approve: true,
  });
  const date = january + "-13";
  const monthly = await readWork(manager, flexNo, date);
  const cycle = (await readWorkRegimes(manager, flexNo, date)).review;
  expect(cycle?.canClose).toBe(true);
  const [monthClose, regimeClose] = await Promise.allSettled([
    changeWork(manager, {
      type: "close",
      employeeNo: flexNo,
      month: january,
      version: monthly.version,
    }),
    closeWorkRegime(manager, {
      ...req(),
      employeeNo: flexNo,
      assignmentId: id,
      version: cycle!.version,
    }),
  ]);
  expect(monthClose.status).toBe("fulfilled");
  if (regimeClose.status === "rejected") {
    expect(regimeClose.reason).toMatchObject({ status: 409 });
    const latest = (await readWorkRegimes(manager, flexNo, date)).review;
    await closeWorkRegime(manager, {
      ...req(),
      employeeNo: flexNo,
      assignmentId: id,
      version: latest!.version,
    });
  }
  expect(
    (await readWorkRegimes(manager, flexNo, date)).review?.closedAt,
  ).toBeTruthy();
  expect((await readWork(manager, flexNo, date)).closedAt).toBeTruthy();
});
