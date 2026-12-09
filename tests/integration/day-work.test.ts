import { randomUUID } from "node:crypto";
import { expect, it, beforeAll, afterAll } from "vitest";
import { and, inArray, eq } from "drizzle-orm";
import { db } from "../../packages/server/db";
import {
  organizations,
  employees,
  appUsers,
  attendancePunches as punches,
  punchCorrections,
  dayWorkClosures,
  dayWorkPlans,
} from "../../packages/server/db/schema";
import { resolveActorContext } from "../../packages/server/auth/context";
import { readWork, changeWork } from "../../packages/server/attendance/work";
import { readAttendance } from "../../packages/server/attendance/service";
const boss = randomUUID(),
  worker = randomUUID(),
  other = randomUUID(),
  org = randomUUID(),
  org2 = randomUUID(),
  ids = [boss, worker, other];
const date = "2025-09-01",
  no = worker.slice(0, 16);
beforeAll(async () => {
  await db.transaction(async (tx) => {
    await tx.insert(organizations).values(
      [org, org2].map((id) => ({
        id,
        code: id.slice(0, 16),
        name: "정산 조직",
      })),
    );
    for (const id of ids) {
      const orgId = id === other ? org2 : org;
      await tx.insert(employees).values({
        id,
        orgId,
        hireDate: "2020-01-01",
        employeeNo: id.slice(0, 16),
        name: "근무표 검사",
      });
      await tx.insert(appUsers).values({
        id,
        orgId,
        employeeId: id,
        issuer: "fixed-schedule-test",
        subject: id,
        roleCode: id === worker ? "PURCHASE_REQUESTER" : "ORG_MANAGER",
        dataScope: id === worker ? "SELF" : "ORG",
      });
    }
  });
});
afterAll(async () => {
  await db.transaction(async (tx) => {
    await tx.delete(punches).where(inArray(punches.employeeId, ids));
    await tx
      .delete(punchCorrections)
      .where(inArray(punchCorrections.employeeId, ids));
    await tx
      .delete(dayWorkClosures)
      .where(inArray(dayWorkClosures.employeeId, ids));
    await tx.delete(dayWorkPlans).where(inArray(dayWorkPlans.employeeId, ids));
    await tx.delete(appUsers).where(inArray(appUsers.id, ids));
    await tx.delete(employees).where(inArray(employees.id, ids));
    await tx
      .delete(organizations)
      .where(inArray(organizations.id, [org, org2]));
  });
});
it("배정과 월경계 주간 집계, 승인 및 마감은 사원/소속 경계를 지키고 재시도에도 한 번만 반영한다", async () => {
  const manager = await resolveActorContext(boss),
    staff = await resolveActorContext(worker),
    outside = await resolveActorContext(other);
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
  await changeWork(manager, assign);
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
  await db.insert(punches).values(
    [
      { kind: "IN" as const, time: "09:00" },
      { kind: "BREAK" as const, time: "12:00" },
      { kind: "RESUME" as const, time: "13:00" },
    ].map(({ kind, time }) => ({
      requestId: randomUUID(),
      employeeId: worker,
      orgId: org,
      actorId: worker,
      kind,
      at: new Date(date + "T" + time + ":00+09:00"),
    })),
  );
  const req = {
    type: "request",
    id: randomUUID(),
    day: date,
    reason: "퇴근 타각 누락",
    entries: [{ time: "18:00", kind: "OUT" }],
  };
  await changeWork(staff, req);
  await changeWork(staff, req);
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
  expect((await readAttendance(staff, date)).workedMinutes).toBe(480);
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
    await db
      .select()
      .from(dayWorkClosures)
      .where(eq(dayWorkClosures.employeeId, worker)),
  ).toHaveLength(1);
});

it("자기 정정 승인과 대기 중 마감을 막고 주 집계는 월 경계를 따라 잘리지 않는다", async () => {
  const manager = await resolveActorContext(boss),
    employeeNo = boss.slice(0, 16),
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
  await db.insert(punches).values(
    [
      { kind: "IN" as const, t: "09:00" },
      { kind: "OUT" as const, t: "18:00" },
    ].map((e) => ({
      requestId: randomUUID(),
      employeeId: boss,
      orgId: org,
      actorId: boss,
      kind: e.kind,
      at: new Date(day + "T" + e.t + ":00+09:00"),
    })),
  );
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
  const manager = await resolveActorContext(boss);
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
  await db.insert(dayWorkClosures).values({
    employeeId: worker,
    orgId: org,
    month: archivedMonth,
    version,
    days: oldDays,
    closedBy: boss,
  });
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
  const stored = await db
    .select({ days: dayWorkClosures.days, version: dayWorkClosures.version })
    .from(dayWorkClosures)
    .where(
      and(
        eq(dayWorkClosures.employeeId, worker),
        eq(dayWorkClosures.month, archivedMonth),
      ),
    );
  expect(stored).toEqual([{ days: oldDays, version }]);
});
