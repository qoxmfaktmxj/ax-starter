import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { db } from "./harness";
import { changeLeave, timeFixture } from "./time-fixtures";

// 고정 시계로만 확인할 수 있는 만료 전후의 잔액은 Rust 정산 시험에서 다룬다.
const code = "APICARRY";
const {
  clients,
  actors,
  staff: employeeId,
} = timeFixture(code, { manager: "HR_ADMIN", staff: "ORG_MANAGER" });
it("전사 관리자만 전년도 휴가를 한 번 이월하고, 같은 요청을 다시 보내도 감사와 이월은 한 건이다", async () => {
  const { manager, staff } = clients;
  const year: number = (
    await db.query(
      "select extract(year from clock_timestamp() at time zone 'Asia/Seoul')::int as year",
    )
  ).rows[0].year;
  const create = (year: number) =>
    changeLeave(manager, {
      action: "createPolicy",
      requestId: randomUUID(),
      year,
      code,
      name: "가상 이월 연차",
      unit: 30,
    });
  const source = await create(year - 1),
    target = await create(year);
  await changeLeave(manager, {
    action: "grant",
    requestId: randomUUID(),
    employeeId,
    policyId: source.id,
    minutes: 480,
  });
  const carry = {
    action: "carry",
    requestId: randomUUID(),
    employeeId,
    sourcePolicyId: source.id,
    targetPolicyId: target.id,
    minutes: 240,
    limitMinutes: 300,
    validThrough: year + "-12-31",
  };
  await expect(changeLeave(staff, carry)).rejects.toMatchObject({
    status: 403,
    code: "FORBIDDEN",
  });
  await expect(
    changeLeave(manager, { ...carry, minutes: 301 }),
  ).rejects.toMatchObject({
    status: 422,
    message: "이월할 시간이 입력한 한도를 초과합니다.",
  });
  await expect(
    changeLeave(manager, { ...carry, minutes: 481, limitMinutes: 500 }),
  ).rejects.toMatchObject({ status: 409, code: "LEAVE_CONFLICT" });
  await expect(
    changeLeave(manager, { ...carry, validThrough: year - 1 + "-12-31" }),
  ).rejects.toMatchObject({
    status: 422,
    message: "이월 유효기한은 오늘부터 대상 연도 말일까지입니다.",
  });
  await expect(
    changeLeave(manager, { ...carry, targetPolicyId: source.id }),
  ).rejects.toMatchObject({
    status: 422,
    message: "같은 코드의 전년도 기준과 현재 연도 기준을 선택하세요.",
  });
  const race = { "x-ax-test-race": "carry" };
  const commands = [carry, { ...carry, requestId: randomUUID() }];
  const results = await Promise.allSettled(
    commands.map((c) => changeLeave(manager, c, race)),
  );
  const winner = results.findIndex((r) => r.status === "fulfilled");
  expect(winner).toBeGreaterThanOrEqual(0);
  expect(results[1 - winner]).toMatchObject({
    status: "rejected",
    reason: { status: 409, code: "LEAVE_CONFLICT" },
  });
  const replay = await changeLeave(manager, commands[winner]);
  expect(results[winner]).toEqual({ status: "fulfilled", value: replay });
  await expect(
    changeLeave(manager, { ...commands[winner], minutes: 120 }),
  ).rejects.toMatchObject({ status: 409, code: "LEAVE_CONFLICT" });
  expect(
    (
      await db.query(
        "select id, minutes, limit_minutes, actor_id from leave_carryovers where employee_id=$1",
        [employeeId],
      )
    ).rows,
  ).toEqual([
    {
      id: replay.id,
      minutes: 240,
      limit_minutes: 300,
      actor_id: actors.manager,
    },
  ]);
  const audits = await db.query(
    "select actor_id,outcome,subject_ids from audit_events where actor_id=any($1) and action='leave.carry'",
    [[actors.staff, actors.manager]],
  );
  expect(audits.rows.filter((r) => r.outcome === "SUCCESS")).toEqual([
    {
      actor_id: actors.manager,
      outcome: "SUCCESS",
      subject_ids: [employeeId, source.id, target.id, replay.id],
    },
  ]);
  expect(audits.rows.filter((r) => r.outcome === "DENIED")).toMatchObject([
    { actor_id: actors.staff },
  ]);
});
