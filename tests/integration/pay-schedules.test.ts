import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { expect, it } from "vitest";
import { db } from "../../packages/server/db";
import { organizations } from "../../packages/server/db/schema";
import { resolveActorContext } from "../../packages/server/auth/context";
import { paySchedules } from "../../packages/server/payroll/pay-schedule-tables";
import {
  changePaySchedule,
  readPaySchedules,
} from "../../packages/server/payroll/pay-schedule";
import { workCalendarDays } from "../../packages/server/attendance/calendar-tables";
import { shiftDay } from "../../packages/core/day-work";

it("귀속월 지급일은 적용 버전, 월말, 대체 근무일과 연속 휴일을 반영하고 예약 취소 이력을 보존한다", async () => {
  const actorId = "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
    hr = await resolveActorContext(actorId),
    staff = await resolveActorContext("55555555-5555-4555-8555-555555555555");
  const orgId = randomUUID(),
    code = "PS-" + orgId.slice(0, 8);
  await db.insert(organizations).values({ id: orgId, code, name: code });
  try {
    const read = (month: string) =>
      readPaySchedules(hr, new URLSearchParams({ month, orgId }));
    const cmd = {
      action: "create",
      requestId: randomUUID(),
      previousId: null,
      orgId,
      effectiveMonth: "2096-01",
      label: "검증 지급 기준",
      monthOffset: 1,
      day: 31,
      adjustment: "PREVIOUS",
    };
    await expect(changePaySchedule(staff, cmd)).rejects.toMatchObject({
      status: 403,
    });
    expect((await read("2095-12")).suggestion).toBeNull();
    const first = await changePaySchedule(hr, cmd);
    expect(await changePaySchedule(hr, cmd)).toEqual(first);
    expect((await read("2096-01")).suggestion).toMatchObject({
      baseDate: "2096-02-29",
      payDate: "2096-02-29",
    });
    expect((await read("2096-02")).suggestion).toMatchObject({
      baseDate: "2096-03-31",
      payDate: "2096-03-30",
    });
    await db.insert(workCalendarDays).values({
      orgId,
      date: "2096-03-31",
      kind: "WORKDAY",
      name: "대체 근무",
      savedBy: actorId,
    });
    expect((await read("2096-02")).suggestion?.payDate).toBe("2096-03-31");
    const secondInput = {
      ...cmd,
      requestId: randomUUID(),
      effectiveMonth: "2096-03",
      monthOffset: 0,
      day: null,
      adjustment: "NEXT",
      previousId: first.id,
    };
    const contenders = await Promise.allSettled([
      changePaySchedule(hr, secondInput),
      changePaySchedule(hr, { ...secondInput, requestId: randomUUID() }),
    ]);
    expect(contenders.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(contenders.find((r) => r.status === "rejected")).toMatchObject({
      reason: { status: 409 },
    });
    const second = contenders.find((r) => r.status === "fulfilled")!.value;
    await db.insert(workCalendarDays).values(
      Array.from({ length: 17 }, (_, i) => ({
        orgId,
        date: shiftDay("2096-04-30", i),
        kind: "HOLIDAY" as const,
        name: "가상 휴무",
        savedBy: actorId,
      })),
    );
    expect((await read("2096-04")).suggestion).toMatchObject({
      ruleId: second.id,
      baseDate: "2096-04-30",
      payDate: "2096-05-17",
    });
    await expect(
      changePaySchedule(hr, {
        action: "cancel",
        requestId: randomUUID(),
        orgId,
        id: first.id,
      }),
    ).rejects.toMatchObject({ status: 409 });
    await changePaySchedule(hr, {
      action: "cancel",
      requestId: randomUUID(),
      orgId,
      id: second.id,
    });
    const after = await read("2096-04");
    expect(after.suggestion?.ruleId).toBe(first.id);
    expect(after.rules.find((r) => r.id === second.id)?.cancelled).toBe(true);
  } finally {
    await db.delete(paySchedules).where(eq(paySchedules.orgId, orgId));
    await db.delete(workCalendarDays).where(eq(workCalendarDays.orgId, orgId));
    await db.delete(organizations).where(eq(organizations.id, orgId));
  }
});
