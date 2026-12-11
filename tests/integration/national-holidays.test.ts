import { randomUUID } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import type { NationalHolidayPreview } from "../../packages/contracts/national-holidays";
import { nationalHolidayDataset } from "../../packages/core/national-holidays";
import { saveWorkCalendar } from "../../packages/server/attendance/calendar";
import { workCalendarDays } from "../../packages/server/attendance/calendar-tables";
import {
  applyNationalHolidays,
  previewNationalHolidays,
} from "../../packages/server/attendance/national-holidays";
import { resolveActorContext } from "../../packages/server/auth/context";
import { db } from "../../packages/server/db";
import {
  appUsers,
  auditEvents,
  commandResults,
  dayWorkClosures,
  employees,
  organizations,
  payrollRuns,
} from "../../packages/server/db/schema";
import {
  leavePolicies,
  leaveRequests,
} from "../../packages/server/leave/tables";

const orgA = randomUUID();
const orgB = randomUUID();
const admin = randomUUID();
const manager = randomUUID();
const staff = randomUUID();
const actors = [admin, manager, staff];
const policyId = randomUUID();
const version = nationalHolidayDataset.version;
const operation = "attendance.calendar.national";

beforeAll(async () => {
  await db.transaction(async (tx) => {
    await tx.insert(organizations).values(
      [orgA, orgB].map((id) => ({
        id,
        code: id.slice(0, 16),
        name: "가상 공휴일 조직 " + id.slice(0, 4),
      })),
    );
    await tx.insert(employees).values(
      actors.map((id) => ({
        id,
        orgId: id === manager ? orgB : orgA,
        name: "가상 사원",
        employeeNo: id.slice(0, 16),
        hireDate: "2020-01-01",
      })),
    );
    await tx.insert(appUsers).values(
      actors.map((id) => ({
        id,
        issuer: orgA,
        subject: id,
        employeeId: id,
        orgId: id === manager ? orgB : orgA,
        roleCode:
          id === admin
            ? "HR_ADMIN"
            : id === staff
              ? "PURCHASE_REQUESTER"
              : "ORG_MANAGER",
        dataScope: id === admin ? "ALL" : id === staff ? "SELF" : "ORG",
      })),
    );
    await tx.insert(workCalendarDays).values([
      {
        orgId: orgA,
        date: "2026-03-01",
        kind: "HOLIDAY",
        name: "가상 창립 휴무",
        savedBy: admin,
      },
      {
        orgId: orgA,
        date: "2026-10-09",
        kind: "WORKDAY",
        name: "가상 대체 근무",
        savedBy: admin,
      },
      {
        orgId: orgA,
        date: "2026-07-01",
        kind: "HOLIDAY",
        name: "가상 이전 데이터셋 휴일",
        source: "KR-2026.01.01",
        savedBy: admin,
      },
    ]);
    await tx.insert(dayWorkClosures).values({
      orgId: orgA,
      employeeId: staff,
      month: "2026-05",
      days: [],
      version: "가상 마감",
      closedBy: admin,
    });
    await tx.insert(payrollRuns).values({
      orgId: orgA,
      employeeId: staff,
      month: "2026-08",
      snapshot: {} as never,
      finalizedAt: new Date(),
    });
    await tx.insert(leavePolicies).values({
      id: policyId,
      year: 2026,
      code: policyId.slice(0, 8).toUpperCase(),
      name: "가상 휴가",
      unit: 30,
    });
    await tx.insert(leaveRequests).values({
      policyId,
      employeeId: staff,
      orgId: orgA,
      actorId: staff,
      date: "2026-12-25",
      start: "09:00",
      end: "18:00",
      minutes: 480,
      segments: [],
      reason: "가상 휴가",
    });
  });
});

afterAll(async () => {
  await db.transaction(async (tx) => {
    await tx.delete(leaveRequests).where(eq(leaveRequests.policyId, policyId));
    await tx.delete(leavePolicies).where(eq(leavePolicies.id, policyId));
    await tx.delete(payrollRuns).where(eq(payrollRuns.orgId, orgA));
    await tx.delete(dayWorkClosures).where(eq(dayWorkClosures.orgId, orgA));
    await tx
      .delete(workCalendarDays)
      .where(inArray(workCalendarDays.orgId, [orgA, orgB]));
    await tx
      .delete(commandResults)
      .where(inArray(commandResults.actorId, actors));
    await tx.delete(appUsers).where(inArray(appUsers.id, actors));
    await tx.delete(employees).where(inArray(employees.id, actors));
    await tx
      .delete(organizations)
      .where(inArray(organizations.id, [orgA, orgB]));
  });
});

const statusOf = (preview: NationalHolidayPreview, date: string) =>
  preview.rows.find((row) => row.date === date && row.orgId === orgA);

it("권한과 조직 범위를 서비스에서 판정한다", async () => {
  const employee = await resolveActorContext(staff);
  const leader = await resolveActorContext(manager);
  await expect(
    previewNationalHolidays(employee, { year: "2026", orgId: orgA }),
  ).rejects.toMatchObject({ status: 403 });
  await expect(
    applyNationalHolidays(employee, {
      requestId: randomUUID(),
      year: 2026,
      orgId: orgA,
      datasetVersion: version,
      version: "0".repeat(64),
    }),
  ).rejects.toMatchObject({ status: 403 });
  await expect(
    previewNationalHolidays(leader, { year: "2026", orgId: orgA }),
  ).rejects.toMatchObject({ status: 404 });
  await expect(
    previewNationalHolidays(leader, { year: "2031" }),
  ).rejects.toMatchObject({ status: 422 });
});

it("추가/이미 있음/충돌/마감을 미리 보고 한 번에 반영하며 같은 데이터셋 재반영은 아무것도 추가하지 않는다", async () => {
  const owner = await resolveActorContext(admin);
  const preview = await previewNationalHolidays(owner, {
    year: "2026",
    orgId: orgA,
  });
  expect(preview).toMatchObject({
    datasetVersion: version,
    year: 2026,
    years: [2026, 2027],
    orgId: orgA,
  });
  expect(preview.counts).toEqual({
    ADD: 13,
    EXISTS: 1,
    CONFLICT: 1,
    BLOCKED: 7,
    STALE: 1,
  });
  expect(statusOf(preview, "2026-03-01")).toMatchObject({
    status: "EXISTS",
    existing: { kind: "HOLIDAY", name: "가상 창립 휴무", source: "MANUAL" },
  });
  expect(statusOf(preview, "2026-10-09")?.status).toBe("CONFLICT");
  expect(statusOf(preview, "2026-07-01")).toMatchObject({
    status: "STALE",
    existing: { source: "KR-2026.01.01" },
  });
  expect(statusOf(preview, "2026-05-05")).toMatchObject({
    status: "BLOCKED",
    blocks: ["CLOSED"],
  });
  expect(statusOf(preview, "2026-08-17")?.blocks).toEqual(["PAYROLL"]);
  expect(statusOf(preview, "2026-12-25")?.blocks).toEqual(["LEAVE"]);

  const all = await previewNationalHolidays(owner, { year: "2026" });
  expect(all.orgId).toBeNull();
  expect(all.rows.some((row) => row.orgId === orgB)).toBe(true);

  const command = {
    requestId: randomUUID(),
    year: 2026,
    orgId: orgA,
    datasetVersion: version,
    version: preview.version,
  };
  await expect(
    applyNationalHolidays(owner, {
      ...command,
      datasetVersion: "KR-2000.01.01",
    }),
  ).rejects.toMatchObject({ status: 409 });
  await expect(
    applyNationalHolidays(owner, {
      ...command,
      requestId: randomUUID(),
      version: "0".repeat(64),
    }),
  ).rejects.toMatchObject({ status: 409 });
  const requests = [command, { ...command, requestId: randomUUID() }];
  const contenders = await Promise.allSettled(
    requests.map((input) => applyNationalHolidays(owner, input)),
  );
  expect(contenders.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  expect(contenders.find((r) => r.status === "rejected")).toMatchObject({
    reason: { status: 409 },
  });
  const winner =
    requests[contenders.findIndex((r) => r.status === "fulfilled")];
  const applied = await applyNationalHolidays(owner, winner);
  expect(applied).toEqual(
    (
      contenders.find(
        (r) => r.status === "fulfilled",
      ) as PromiseFulfilledResult<typeof applied>
    ).value,
  );
  expect(applied.counts.ADD).toBe(13);
  expect(applied.markIds).toHaveLength(13);
  expect(applied.datasetVersion).toBe(version);
  await expect(
    applyNationalHolidays(owner, { ...winner, year: 2027 }),
  ).rejects.toMatchObject({ code: "IDEMPOTENCY_KEY_REUSED" });

  const marks = await db
    .select()
    .from(workCalendarDays)
    .where(eq(workCalendarDays.orgId, orgA))
    .orderBy(workCalendarDays.date);
  expect(marks).toHaveLength(16);
  expect(marks.find((m) => m.date === "2026-02-17")).toMatchObject({
    kind: "HOLIDAY",
    name: "설날",
    source: version,
  });
  expect(marks.find((m) => m.date === "2026-03-01")).toMatchObject({
    name: "가상 창립 휴무",
    source: "MANUAL",
    rowVersion: 1,
  });
  expect(marks.find((m) => m.date === "2026-10-09")?.kind).toBe("WORKDAY");
  expect(marks.some((m) => m.date === "2026-05-05")).toBe(false);

  const again = await previewNationalHolidays(owner, {
    year: "2026",
    orgId: orgA,
  });
  expect(again.counts).toMatchObject({ ADD: 0, EXISTS: 14 });
  const repeat = await applyNationalHolidays(owner, {
    ...command,
    requestId: randomUUID(),
    version: again.version,
  });
  expect(repeat.counts.ADD).toBe(0);
  expect(repeat.markIds).toEqual([]);

  // 데이터셋 항목을 수동으로 고치면 수동 항목이 되어 이후 반영에서 덮어쓰지 않는다.
  const seollal = marks.find((m) => m.date === "2026-02-17")!;
  await saveWorkCalendar(owner, {
    requestId: randomUUID(),
    orgId: orgA,
    date: seollal.date,
    kind: "HOLIDAY",
    name: "가상 설날 휴무",
    rowVersion: seollal.rowVersion,
  });
  const edited = await previewNationalHolidays(owner, {
    year: "2026",
    orgId: orgA,
  });
  expect(statusOf(edited, "2026-02-17")?.existing).toEqual({
    kind: "HOLIDAY",
    name: "가상 설날 휴무",
    source: "MANUAL",
  });

  const audits = await db
    .select()
    .from(auditEvents)
    .where(
      and(eq(auditEvents.actorId, admin), eq(auditEvents.action, operation)),
    );
  expect(audits.filter((a) => a.outcome === "SUCCESS")).toHaveLength(2);
});

it("소속 관리자는 조직을 비우면 자기 조직 범위에만 반영한다", async () => {
  const leader = await resolveActorContext(manager);
  const preview = await previewNationalHolidays(leader, { year: "2027" });
  expect(preview.organizations.map((org) => org.id)).toEqual([orgB]);
  expect(preview.counts.ADD).toBe(24);
  const result = await applyNationalHolidays(leader, {
    requestId: randomUUID(),
    year: 2027,
    orgId: null,
    datasetVersion: version,
    version: preview.version,
  });
  expect(result.counts.ADD).toBe(24);
  const rows = await db
    .select({ orgId: workCalendarDays.orgId })
    .from(workCalendarDays)
    .where(
      and(
        inArray(workCalendarDays.orgId, [orgA, orgB]),
        eq(workCalendarDays.source, version),
      ),
    );
  expect(rows.filter((row) => row.orgId === orgB)).toHaveLength(24);
  // 2026년 반영 13건 중 설날은 수동 수정으로 MANUAL이 됐다. 2027년은 반영하지 않았다.
  expect(rows.filter((row) => row.orgId === orgA)).toHaveLength(12);
});
