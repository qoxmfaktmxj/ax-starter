import { randomUUID } from "node:crypto";
import { and, eq, inArray, isNotNull } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  deleteKnownSalaryProfiles,
  seedKnownSalaryProfiles,
} from "./payroll-fixtures";
import { leaveQuery } from "../../packages/contracts/leave";
import { changeWork, readWork } from "../../packages/server/attendance/work";
import { resolveActorContext } from "../../packages/server/auth/context";
import { db } from "../../packages/server/db";
import {
  appUsers,
  attendancePunches as punches,
  commandResults,
  dayWorkClosures,
  dayWorkPlans,
  employees,
  organizations,
  punchCorrections,
} from "../../packages/server/db/schema";
import {
  financeJournals,
  financeLedgerEntries,
} from "../../packages/server/finance/tables";
import {
  changeLeave,
  getLeaveOverview,
} from "../../packages/server/leave/service";
import {
  leaveGrants,
  leavePolicies,
  leaveRequests,
} from "../../packages/server/leave/tables";
import {
  readPayroll,
  writePayroll,
} from "../../packages/server/payroll/service";
import {
  payrollItems,
  payrollRuns,
} from "../../packages/server/payroll/tables";

const org = randomUUID(),
  org2 = randomUUID(),
  boss = randomUUID(),
  worker = randomUUID(),
  other = randomUUID(),
  ids = [boss, worker, other];
const no = worker.slice(0, 16);
const code = worker.slice(0, 12).toUpperCase();
const minute = 60000;
const at = (day: string, clock: string) =>
  new Date(day + "T" + clock + ":00+09:00");

beforeAll(async () => {
  await db.transaction(async (tx) => {
    await tx.insert(organizations).values(
      [org, org2].map((id) => ({
        id,
        code: id.slice(0, 16),
        name: "교대 검사 조직",
      })),
    );
    for (const id of ids) {
      const orgId = id === other ? org2 : org;
      await tx.insert(employees).values({
        id,
        orgId,
        hireDate: "2020-01-01",
        employeeNo: id.slice(0, 16),
        name: "교대 검사",
        monthlySalary: "3000000.00",
      });
      await tx.insert(appUsers).values({
        id,
        orgId,
        employeeId: id,
        issuer: "overnight-shift-test",
        subject: id,
        roleCode: id === boss ? "HR_ADMIN" : "ORG_MANAGER",
        dataScope: id === boss ? "ALL" : "ORG",
      });
    }
    await seedKnownSalaryProfiles(tx, [worker]);
  });
});

afterAll(async () => {
  await db.transaction(async (tx) => {
    const runs = await tx
      .select({ id: payrollRuns.id })
      .from(payrollRuns)
      .where(eq(payrollRuns.employeeId, worker));
    for (const run of runs) {
      await tx
        .delete(financeLedgerEntries)
        .where(eq(financeLedgerEntries.journalId, run.id));
      await tx.delete(financeJournals).where(eq(financeJournals.id, run.id));
    }
    await tx.delete(payrollRuns).where(eq(payrollRuns.employeeId, worker));
    await tx.delete(payrollItems).where(eq(payrollItems.orgId, org));
    await tx.delete(leaveRequests).where(eq(leaveRequests.employeeId, worker));
    await tx.delete(leaveGrants).where(eq(leaveGrants.employeeId, worker));
    await tx.delete(leavePolicies).where(eq(leavePolicies.code, code));
    await tx.delete(punches).where(inArray(punches.employeeId, ids));
    await tx
      .delete(punchCorrections)
      .where(inArray(punchCorrections.employeeId, ids));
    await tx
      .delete(dayWorkClosures)
      .where(inArray(dayWorkClosures.employeeId, ids));
    await tx.delete(dayWorkPlans).where(inArray(dayWorkPlans.employeeId, ids));
    await tx.delete(commandResults).where(inArray(commandResults.actorId, ids));
    await tx.delete(appUsers).where(inArray(appUsers.id, ids));
    await deleteKnownSalaryProfiles(tx, [worker]);
    await tx.delete(employees).where(inArray(employees.id, ids));
    await tx
      .delete(organizations)
      .where(inArray(organizations.id, [org, org2]));
  });
});

async function punch(
  rows: [string, string, "IN" | "BREAK" | "RESUME" | "OUT"][],
) {
  await db.insert(punches).values(
    rows.map(([day, clock, kind]) => ({
      requestId: randomUUID(),
      employeeId: worker,
      orgId: org,
      actorId: worker,
      kind,
      at: at(day, clock),
    })),
  );
}

it("12월 31일 익일 근무를 정정/승인하고 두 달의 마감과 급여 근거로 나눠 추적한다", async () => {
  const manager = await resolveActorContext(boss),
    staff = await resolveActorContext(worker),
    outside = await resolveActorContext(other);
  const eve = "2025-12-31",
    newYear = "2026-01-01",
    second = "2026-01-02";
  const assign = {
    type: "assign",
    id: randomUUID(),
    employeeNo: no,
    plan: {
      from: eve,
      to: newYear,
      weekdays: [1, 2, 3, 4, 5, 6, 7],
      start: "22:00",
      end: "06:00",
      endDayOffset: 1,
      breakStart: "02:00",
      breakStartDayOffset: 1,
      breakEnd: "02:30",
      breakEndDayOffset: 1,
    },
  };
  await expect(changeWork(outside, assign)).rejects.toMatchObject({
    status: 404,
  });
  await changeWork(manager, assign);
  await changeWork(manager, assign);
  await expect(
    changeWork(manager, {
      type: "assign",
      id: randomUUID(),
      employeeNo: no,
      plan: {
        from: second,
        to: second,
        weekdays: [5],
        start: "05:00",
        end: "14:00",
        breakStart: null,
        breakEnd: null,
      },
    }),
  ).rejects.toMatchObject({ status: 409 });

  await punch([
    [eve, "22:00", "IN"],
    [newYear, "02:00", "BREAK"],
    [newYear, "02:30", "RESUME"],
  ]);
  const open = await readWork(manager, no, eve);
  expect(open.month.find((d) => d.date === eve)?.status).toBe("open");
  expect(open.canClose).toBe(false);
  await expect(
    changeWork(manager, {
      type: "close",
      employeeNo: no,
      month: "2025-12",
      version: open.version,
    }),
  ).rejects.toMatchObject({ status: 409 });
  // 전날 교대가 열려 있어도 1월 1일 자체의 출근 전 상태는 검토가 아니라 미출근이다.
  expect((await readWork(manager, no, newYear)).month[0]).toMatchObject({
    date: newYear,
    status: "missing",
    calendarWorkedMs: 120 * minute,
    sourceWorkDates: [eve],
  });

  await expect(
    changeWork(staff, {
      type: "request",
      id: randomUUID(),
      day: newYear,
      reason: "익일 퇴근 누락",
      entries: [{ kind: "OUT", time: "06:00" }],
    }),
  ).rejects.toMatchObject({ status: 422 });
  await expect(
    changeWork(staff, {
      type: "request",
      id: randomUUID(),
      day: "2025-12-30",
      reason: "근무표 없는 날",
      entries: [{ kind: "OUT", time: "06:00", dayOffset: 1 }],
    }),
  ).rejects.toMatchObject({ status: 422 });
  const request = {
    type: "request",
    id: randomUUID(),
    day: eve,
    reason: "익일 퇴근 누락",
    entries: [{ kind: "OUT", time: "06:00", dayOffset: 1 }],
  };
  await changeWork(staff, request);
  await changeWork(staff, request);
  await expect(
    changeWork(staff, {
      ...request,
      entries: [{ kind: "OUT", time: "06:00" }],
    }),
  ).rejects.toMatchObject({ status: 409 });
  const decide = {
    type: "decide",
    employeeNo: no,
    id: request.id,
    approve: true,
  };
  await expect(changeWork(outside, decide)).rejects.toMatchObject({
    status: 404,
  });
  await expect(
    changeWork(staff, { ...decide, employeeNo: no }),
  ).rejects.toMatchObject({ status: 403 });
  await Promise.all([changeWork(manager, decide), changeWork(manager, decide)]);
  expect(
    await db
      .select({ at: punches.at })
      .from(punches)
      .where(
        and(eq(punches.employeeId, worker), isNotNull(punches.correctionId)),
      ),
  ).toEqual([{ at: at(newYear, "06:00") }]);
  await punch([
    [newYear, "22:00", "IN"],
    [second, "02:00", "BREAK"],
    [second, "02:30", "RESUME"],
    [second, "06:00", "OUT"],
  ]);

  // 12월 31일 교대의 정정이 대기 중이면 1월로 넘어간 시간이 확정되지 않았다.
  const extraBreak = {
    type: "request",
    id: randomUUID(),
    day: eve,
    reason: "익일 휴게 추가",
    entries: [
      { kind: "BREAK", time: "04:00", dayOffset: 1 },
      { kind: "RESUME", time: "04:30", dayOffset: 1 },
    ],
  };
  await changeWork(staff, extraBreak);
  expect((await readWork(manager, no, newYear)).canClose).toBe(false);
  await changeWork(manager, {
    type: "decide",
    employeeNo: no,
    id: extraBreak.id,
    approve: false,
  });

  const december = await readWork(staff, null, eve);
  expect(december.month.find((d) => d.date === eve)).toMatchObject({
    status: "complete",
    planned: 450,
    workedMs: 450 * minute,
    nightWorkedMs: 450 * minute,
    calendarWorkedMs: 120 * minute,
    calendarNightWorkedMs: 120 * minute,
    sourceWorkDates: [eve],
  });
  expect(december.monthly).toMatchObject({
    planned: 450,
    worked: 450,
    nightWorkedMinutes: 450,
    calendarWorkedMinutes: 120,
    calendarNightWorkedMinutes: 120,
    issues: 0,
  });
  const january = await readWork(manager, no, newYear);
  expect(january.month.slice(0, 2)).toMatchObject([
    {
      date: newYear,
      workedMs: 450 * minute,
      calendarWorkedMs: 450 * minute,
      sourceWorkDates: [eve, newYear],
    },
    { date: second, workedMs: 0, calendarWorkedMs: 330 * minute },
  ]);
  expect(january.monthly).toMatchObject({
    worked: 450,
    calendarWorkedMinutes: 780,
    calendarNightWorkedMinutes: 780,
  });
  expect(january.canClose).toBe(true);

  // 1월을 먼저 마감하면 1월로 넘어간 12월 31일 교대는 더 이상 바꿀 수 없다.
  await changeWork(manager, {
    type: "close",
    employeeNo: no,
    month: "2026-01",
    version: january.version,
  });
  await expect(
    changeWork(staff, {
      type: "request",
      id: randomUUID(),
      day: eve,
      reason: "마감 후 정정",
      entries: [{ kind: "OUT", time: "07:00", dayOffset: 1 }],
    }),
  ).rejects.toMatchObject({ status: 409 });
  const closeDecember = {
    type: "close",
    employeeNo: no,
    month: "2025-12",
    version: december.version,
  };
  await changeWork(manager, closeDecember);
  await changeWork(manager, closeDecember);
  const stored = await db
    .select({ month: dayWorkClosures.month, days: dayWorkClosures.days })
    .from(dayWorkClosures)
    .where(eq(dayWorkClosures.employeeId, worker));
  expect(stored).toHaveLength(2);
  expect(
    stored
      .find((row) => row.month === "2025-12")!
      .days.find((d) => d.date === eve),
  ).toMatchObject({ workedMs: 450 * minute, calendarWorkedMs: 120 * minute });
  expect((await readWork(manager, no, newYear)).monthly).toEqual(
    january.monthly,
  );

  for (const [itemCode, name, kind] of [
    ["ALLOW", "식대", "earning"],
    ["TAX", "근로소득세", "statutoryDeduction"],
  ])
    await writePayroll(manager, {
      action: "saveItem",
      requestId: randomUUID(),
      employeeNo: no,
      code: itemCode,
      name,
      kind,
      enabled: true,
      rowVersion: null,
    });
  await writePayroll(manager, {
    action: "calculate",
    requestId: randomUUID(),
    rowVersion: null,
    employeeNo: no,
    month: "2026-01",
    payDate: "2026-01-23",
    statutoryVerification: "가상 원천징수 검증표 2026-01",
    amounts: [
      { code: "ALLOW", amount: "100000", reason: "가상 식대" },
      { code: "TAX", amount: "30000", reason: "가상 원천징수 자료" },
    ],
  });
  const payroll = await readPayroll(
    manager,
    new URLSearchParams({ mode: "manage", employeeNo: no, month: "2026-01" }),
  );
  expect(payroll).toMatchObject({
    statement: {
      attendance: {
        plannedMinutes: 450,
        workedMinutes: 450,
        nightWorkedMinutes: 450,
        calendarWorkedMinutes: 780,
        calendarNightWorkedMinutes: 780,
      },
    },
  });
});

it("익일 휴게와 겹친 승인 휴가는 한 번만 인정하고 휴가 이후 실근로와 야간 시간을 나눈다", async () => {
  const manager = await resolveActorContext(boss),
    staff = await resolveActorContext(worker);
  const date = "2025-11-10",
    next = "2025-11-11";
  await changeWork(manager, {
    type: "assign",
    id: randomUUID(),
    employeeNo: no,
    plan: {
      from: date,
      to: date,
      weekdays: [1],
      start: "21:00",
      end: "06:00",
      endDayOffset: 1,
      breakStart: "01:00",
      breakStartDayOffset: 1,
      breakEnd: "02:00",
      breakEndDayOffset: 1,
    },
  });
  const { id: policyId } = await changeLeave(manager, {
    action: "createPolicy",
    requestId: randomUUID(),
    year: 2025,
    code,
    name: "교대 검증 휴가",
    unit: 30,
  });
  await changeLeave(manager, {
    action: "grant",
    requestId: randomUUID(),
    policyId,
    employeeId: worker,
    minutes: 480,
  });
  const leave = {
    action: "request" as const,
    requestId: randomUUID(),
    policyId,
    date,
    start: "00:30",
    startDayOffset: 1 as const,
    end: "02:30",
    endDayOffset: 1 as const,
    reason: "가상 일정",
  };
  await expect(
    changeLeave(staff, { ...leave, requestId: randomUUID(), date: next }),
  ).rejects.toMatchObject({ status: 422 });
  const requested = await changeLeave(staff, leave);
  await changeLeave(manager, {
    action: "approve",
    requestId: randomUUID(),
    leaveId: requested.id,
    rowVersion: 1,
  });
  const entry = (
    await getLeaveOverview(staff, leaveQuery.parse({ year: 2025 }))
  ).entries.find((item) => item.id === requested.id);
  expect(entry).toMatchObject({
    minutes: 60,
    startDayOffset: 1,
    endDayOffset: 1,
    status: "APPROVED",
  });
  await punch([
    [date, "21:00", "IN"],
    [next, "00:30", "BREAK"],
    [next, "02:30", "RESUME"],
    [next, "06:00", "OUT"],
  ]);
  const sheet = await readWork(manager, no, date);
  expect(sheet.month.find((d) => d.date === date)).toMatchObject({
    status: "complete",
    planned: 480,
    leaveMinutes: 60,
    workedMs: 420 * minute,
    nightWorkedMs: 360 * minute,
  });
  expect(sheet.monthly).toMatchObject({
    planned: 480,
    leaveMinutes: 60,
    worked: 420,
    nightWorkedMinutes: 360,
    calendarWorkedMinutes: 420,
    issues: 0,
  });
  await changeWork(manager, {
    type: "close",
    employeeNo: no,
    month: "2025-11",
    version: sheet.version,
  });
  await expect(
    changeLeave(staff, {
      action: "cancel",
      requestId: randomUUID(),
      leaveId: requested.id,
      rowVersion: 2,
    }),
  ).rejects.toMatchObject({ status: 409 });
});
