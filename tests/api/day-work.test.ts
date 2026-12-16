import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { workCommand } from "../../packages/contracts/day-work";
import { db } from "./harness";
import {
  changeWork,
  readWork,
  timeFixture,
  timeRequest,
} from "./time-fixtures";

const {
  actors,
  clients,
  org,
  staff: worker,
  bossNo,
  no,
  punch,
} = timeFixture("APIDWORK", {
  manager: "ORG_MANAGER",
  staff: "PURCHASE_REQUESTER",
});
const date = "2025-09-01";
it("배정과 월경계 주간 집계, 승인 및 마감은 사원/소속 경계를 지키고 재시도에도 한 번만 반영한다", async () => {
  const { manager, staff, outside } = clients;
  const assign = {
    type: "assign",
    id: randomUUID(),
    employeeNo: no,
    plan: {
      from: date,
      to: date,
      start: "09:00",
      end: "18:00",
      weekdays: [1, 2, 3, 4, 5],
      breakStart: "12:00",
      breakEnd: "13:00",
      daysOff: [],
    },
  };
  await expect(changeWork(staff, assign)).rejects.toMatchObject({
    status: 403,
  });
  await expect(changeWork(outside, assign)).rejects.toMatchObject({
    status: 404,
  });
  await changeWork(manager, assign);
  // weekdays는 정렬하고 생략한 daysOff는 빈 배열이다. null은 허용하지 않는다.
  const { daysOff, ...plan } = assign.plan;
  expect(daysOff).toEqual([]);
  await changeWork(manager, {
    ...assign,
    plan: { ...plan, weekdays: [...plan.weekdays].reverse() },
  });
  await expect(
    changeWork(manager, { ...assign, plan: { ...plan, daysOff: null } }),
  ).rejects.toMatchObject({ status: 422 });
  await expect(
    changeWork(manager, { ...assign, plan: { ...plan, start: "08:00" } }),
  ).rejects.toMatchObject({ status: 409, code: "WORK_CONFLICT" });
  await expect(
    changeWork(manager, { ...assign, id: randomUUID() }),
  ).rejects.toMatchObject({ status: 409 });
  const initial = await readWork(staff, null, date);
  expect(initial.week[0]).toMatchObject({ status: "missing", planned: 480 });
  const close = {
    type: "close",
    employeeNo: no,
    month: "2025-09",
    version: initial.version,
  };
  await expect(changeWork(manager, close)).rejects.toMatchObject({
    status: 409,
  });
  await punch("staff", [
    [date, "09:00", "IN"],
    [date, "12:00", "BREAK"],
    [date, "13:00", "RESUME"],
  ]);
  const req = {
    type: "request",
    id: randomUUID(),
    day: date,
    reason: "퇴근 타각 누락",
    entries: [{ time: "18:00", kind: "OUT" }],
  };
  await changeWork(staff, req);
  await changeWork(staff, {
    ...req,
    reason: " 퇴근 타각 누락 ",
    entries: [{ ...req.entries[0], dayOffset: 0 }],
  });
  const decide = { type: "decide", employeeNo: no, id: req.id, approve: true };
  await expect(changeWork(outside, decide)).rejects.toMatchObject({
    status: 404,
  });
  await expect(changeWork(staff, decide)).rejects.toMatchObject({
    status: 403,
  });
  await changeWork(manager, { ...decide, approve: false });
  expect((await readWork(staff, null, date)).week[0].status).toBe("open");
  const req2 = { ...req, id: randomUUID() };
  await changeWork(staff, req2);
  await Promise.all([
    changeWork(manager, { ...decide, id: req2.id }),
    changeWork(manager, { ...decide, id: req2.id }),
  ]);
  const s = await readWork(manager, no, date);
  expect(s.weekly).toEqual({ planned: 480, worked: 480, issues: 0 });
  expect(s.canClose).toBe(true);
  expect(
    await timeRequest(staff, "/api/attendance?date=" + date),
  ).toMatchObject({ workedMinutes: 480 });
  expect(s.week[0].events.map((e) => e.corrected)).toEqual([
    false,
    false,
    false,
    true,
  ]);
  await expect(changeWork(manager, close)).rejects.toMatchObject({
    status: 409,
  });
  await changeWork(manager, { ...close, version: s.version });
  await changeWork(manager, { ...close, version: s.version });
  await expect(
    changeWork(manager, { ...assign, id: randomUUID() }),
  ).rejects.toMatchObject({ status: 409 });
  await expect(
    changeWork(staff, { ...req, id: randomUUID() }),
  ).rejects.toMatchObject({ status: 409 });
  const final = await readWork(staff, null, date);
  expect(final.closedAt).toBeTruthy();
  expect(final.monthly.worked).toBe(480);
  expect(
    (
      await db.query(
        "select month from day_work_closures where employee_id=$1",
        [worker],
      )
    ).rows,
  ).toEqual([{ month: close.month }]);
});

it("정정 신청의 중첩 배열 오류는 항목 번호와 필드 경로를 보존한다", async () => {
  const input = {
    type: "request",
    id: randomUUID(),
    day: date,
    reason: " ",
    entries: [
      { time: "25:00", kind: "IN" },
      { time: "12:00", kind: "bad", dayOffset: 2 },
    ],
  };
  const error = workCommand.safeParse(input).error!;
  await expect(changeWork(clients.staff, input)).rejects.toMatchObject({
    status: 422,
    body: {
      code: "VALIDATION",
      details: error.flatten(),
      issues: error.issues.map(({ path, message }) => ({ path, message })),
    },
  });
});

it("자기 정정 승인과 대기 중 마감을 막고 주 집계는 월 경계를 따라 잘리지 않는다", async () => {
  const { manager } = clients,
    employeeNo = bossNo,
    day = "2025-06-30";
  const plan = {
    from: day,
    to: day,
    start: "09:00",
    end: "18:00",
    weekdays: [1],
    breakStart: "12:00",
    breakEnd: "13:00",
    daysOff: [],
  };
  await changeWork(manager, {
    type: "assign",
    id: randomUUID(),
    employeeNo,
    plan,
  });
  await punch("manager", [
    [day, "09:00", "IN"],
    [day, "18:00", "OUT"],
  ]);
  const id = randomUUID();
  await changeWork(manager, {
    type: "request",
    id,
    day,
    reason: "누락된 휴게",
    entries: [
      { kind: "BREAK", time: "12:00" },
      { kind: "RESUME", time: "13:00" },
    ],
  });
  await expect(
    changeWork(manager, {
      type: "request",
      id,
      day,
      reason: "누락된 휴게",
      entries: [
        { kind: "RESUME", time: "13:00" },
        { kind: "BREAK", time: "12:00" },
      ],
    }),
  ).rejects.toMatchObject({ status: 409, code: "WORK_CONFLICT" });
  const awaiting = await readWork(manager, employeeNo, day);
  expect(awaiting.monthly.issues).toBe(0);
  expect(awaiting.canClose).toBe(false);
  await expect(
    changeWork(manager, {
      type: "close",
      month: "2025-06",
      employeeNo,
      version: awaiting.version,
    }),
  ).rejects.toMatchObject({ status: 409 });
  await expect(
    changeWork(manager, { type: "decide", employeeNo, id, approve: true }),
  ).rejects.toMatchObject({ status: 403 });
  const july = await readWork(manager, null, "2025-07-01");
  expect(july.week[0]).toMatchObject({
    date: day,
    planned: 480,
    workedMs: 540 * 60000,
  });
});

it("과거 월마감의 승인 휴가 합계로 시간 구간을 다시 만들지 않는다", async () => {
  const { manager } = clients;
  const archivedDate = "2025-11-03";
  const archivedMonth = "2025-11";
  const version = "a".repeat(64);
  const oldDays = [
    {
      date: archivedDate,
      plan: null,
      planned: 480,
      scheduled: true,
      workedMs: 6 * 60 * 60 * 1000,
      leaveMinutes: 120,
      first: null,
      last: null,
      status: "complete" as const,
      events: [],
    },
  ];
  await db.query(
    "insert into day_work_closures (employee_id,org_id,month,version,days,closed_by) values ($1,$2,$3,$4,$5,$6)",
    [
      worker,
      org,
      archivedMonth,
      version,
      JSON.stringify(oldDays),
      actors.manager,
    ],
  );
  const read = await readWork(manager, no, archivedDate);
  expect(read.version).toBe(version);
  expect(read.month.find((day) => day.date === archivedDate)).toEqual(
    oldDays[0],
  );
  await expect(
    changeWork(manager, {
      type: "close",
      employeeNo: no,
      month: archivedMonth,
      version,
    }),
  ).resolves.toEqual({ ok: true });
  const stored = (
    await db.query(
      "select days, version from day_work_closures where employee_id=$1 and month=$2",
      [worker, archivedMonth],
    )
  ).rows;
  expect(stored).toEqual([{ days: oldDays, version }]);
});
