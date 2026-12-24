import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import type { WorkDay } from "../../packages/contracts/day-work";
import { db, type Client } from "./harness";
import {
  changeWork,
  readWork,
  changeLeave,
  getLeaveOverview,
  timeFixture,
  timeRequest,
} from "./time-fixtures";

const code = "APINIGHT";
const {
  clients,
  org,
  staff: worker,
  no,
  punch,
} = timeFixture(code, { manager: "HR_ADMIN", staff: "ORG_MANAGER" });
const minute = 60000;
beforeAll(async () => {
  await db.query(
    "update employees set monthly_salary='3000000.00' where org_id=$1",
    [org],
  );
  // 급여 기준 버전은 프로필 ID까지 해시한다. 양쪽 실행에 같은 가상 ID를 쓴다.
  await db.query(
    `insert into payroll_profiles (id,employee_id,org_id,effective_from,monthly_salary,source,evidence_ref,reason)
    select $2,id,org_id,hire_date,monthly_salary,'BASELINE','합성 급여 근거','검사에 알려진 급여 기준' from employees where id=$1`,
    [worker, "ab520000-0000-4000-8000-000000000001"],
  );
});
afterAll(async () => {
  await db.query(
    "delete from finance_ledger_entries where journal_id in (select id from payroll_runs where employee_id=$1)",
    [worker],
  );
  await db.query(
    "delete from finance_journals where id in (select id from payroll_runs where employee_id=$1)",
    [worker],
  );
  await db.query("delete from payroll_runs where employee_id=$1", [worker]);
  await db.query("delete from payroll_items where org_id=$1", [org]);
  await db.query("delete from payroll_profiles where employee_id=$1", [worker]);
});
const writePayroll = (client: Client, body: unknown) =>
  timeRequest(client, "/api/payroll", body);

it("12월 31일 익일 근무를 정정/승인하고 두 달의 마감과 급여 근거로 나눠 추적한다", async () => {
  const { manager, staff, outside } = clients;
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

  await punch("staff", [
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
    (
      await db.query(
        "select at from attendance_punches where employee_id=$1 and correction_id is not null",
        [worker],
      )
    ).rows,
  ).toEqual([{ at: new Date(newYear + "T06:00:00+09:00") }]);
  await punch("staff", [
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
  const stored = (
    await db.query<{ month: string; days: WorkDay[] }>(
      "select month, days from day_work_closures where employee_id=$1",
      [worker],
    )
  ).rows;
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
  const payroll = await timeRequest(
    manager,
    "/api/payroll?" +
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
  const { manager, staff } = clients;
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
  const entry = (await getLeaveOverview(staff, 2025)).entries.find(
    (item) => item.id === requested.id,
  );
  expect(entry).toMatchObject({
    minutes: 60,
    startDayOffset: 1,
    endDayOffset: 1,
    status: "APPROVED",
  });
  await punch("staff", [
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

it("퇴직 전 신청한 정정도 퇴직일 다음 날 0시부터 막고 당일 타각은 승인한다", async () => {
  const { manager, staff } = clients;
  const day = "2026-02-02";
  await changeWork(manager, {
    type: "assign",
    id: randomUUID(),
    employeeNo: no,
    plan: {
      from: day,
      to: day,
      weekdays: [1],
      start: "22:00",
      end: "06:00",
      endDayOffset: 1,
      breakStart: null,
      breakEnd: null,
    },
  });
  for (const dayOffset of [1, 0]) {
    const id = randomUUID();
    await changeWork(staff, {
      type: "request",
      id,
      day,
      reason: "마지막 근무 타각 누락",
      entries: [
        { kind: "IN", time: "22:00" },
        { kind: "OUT", time: dayOffset ? "00:00" : "23:59", dayOffset },
      ],
    });
    const decide = { type: "decide", employeeNo: no, id, approve: true };
    await db.query(
      "update employees set status='RETIRED', retired_on=$2 where id=$1",
      [worker, day],
    );
    try {
      if (dayOffset) {
        await expect(changeWork(manager, decide)).rejects.toMatchObject({
          status: 422,
          message: "퇴직일 이후 타각 정정을 승인할 수 없습니다.",
        });
        await changeWork(manager, { ...decide, approve: false });
      } else {
        await changeWork(manager, decide);
      }
      const punches = await db.query(
        "select at from attendance_punches where correction_id=$1 order by at",
        [id],
      );
      expect(punches.rows).toHaveLength(dayOffset ? 0 : 2);
    } finally {
      await db.query(
        "update employees set status='ACTIVE', retired_on=null where id=$1",
        [worker],
      );
    }
  }
});
