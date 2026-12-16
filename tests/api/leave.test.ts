import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import {
  leaveCommand,
  leaveQuery,
  type LeaveCommand,
} from "../../packages/contracts/leave";
import {
  changeWork,
  readWork,
  changeLeave,
  getLeaveOverview,
  timeFixture,
  timeRequest,
} from "./time-fixtures";

const code = "APILEAVE";
const {
  clients,
  staff: targetId,
  no: targetNo,
} = timeFixture(code, { manager: "HR_ADMIN", staff: "ORG_MANAGER" });
const date = "2024-02-12",
  year = 2024;
it("예약/승인/취소 잔액과 실제 마감 스냅샷을 함께 검증한다", async () => {
  const { manager, staff: applicant, outside: outsider } = clients;
  await changeWork(manager, {
    type: "assign",
    id: randomUUID(),
    employeeNo: targetNo,
    plan: {
      from: date,
      to: date,
      weekdays: [1],
      start: "09:00",
      end: "18:00",
      breakStart: "12:00",
      breakEnd: "13:00",
    },
  });
  const policy = {
    action: "createPolicy",
    requestId: randomUUID(),
    year,
    code: code.toUpperCase(),
    name: "검증 연차",
    unit: 30,
  };
  const { id: policyId } = await changeLeave(manager, policy);
  await expect(
    changeLeave(manager, {
      ...policy,
      code: " " + code.toLowerCase() + " ",
      name: " 검증 연차 ",
    }),
  ).resolves.toEqual({ id: policyId });
  await expect(
    changeLeave(manager, { ...policy, unit: 15 }),
  ).rejects.toMatchObject({ status: 409, code: "LEAVE_CONFLICT" });
  const grant: LeaveCommand = {
    action: "grant",
    requestId: randomUUID(),
    policyId,
    employeeId: targetId,
    minutes: 480,
  };
  await expect(changeLeave(outsider, grant)).rejects.toMatchObject({
    status: 403,
  });
  const granted = await changeLeave(manager, grant);
  await expect(changeLeave(manager, grant)).resolves.toEqual(granted);
  const overview = () => getLeaveOverview(applicant, year);
  const balance = async () =>
    (await overview()).balances.find((entry) => entry.policyId === policyId);
  const request = {
    action: "request" as const,
    requestId: randomUUID(),
    policyId,
    date,
    start: "11:00",
    end: "14:00",
    reason: "가상 일정",
  };
  await expect(
    changeLeave(applicant, { ...request, start: "12:00", end: "13:00" }),
  ).rejects.toMatchObject({ status: 422 });
  const partial = await changeLeave(applicant, request);
  // leave.change에는 배열과 default가 없다. 익일 여부 생략과 0은 서로 다른 해시다.
  await expect(
    changeLeave(applicant, { ...request, reason: " 가상 일정 " }),
  ).resolves.toEqual(partial);
  await expect(
    changeLeave(applicant, { ...request, startDayOffset: null }),
  ).rejects.toMatchObject({ status: 422, code: "VALIDATION" });
  await expect(
    changeLeave(applicant, { ...request, startDayOffset: 0 }),
  ).rejects.toMatchObject({ status: 409, code: "LEAVE_CONFLICT" });
  await expect(balance()).resolves.toMatchObject({
    granted: 480,
    pending: 120,
    used: 0,
    available: 360,
  });
  await expect(
    changeLeave(applicant, { ...request, requestId: randomUUID() }),
  ).rejects.toMatchObject({ status: 409 });
  const decide = {
    action: "approve" as const,
    requestId: randomUUID(),
    leaveId: partial.id,
    rowVersion: 1,
  };
  await expect(changeLeave(applicant, decide)).rejects.toMatchObject({
    status: 403,
  });
  await expect(changeLeave(outsider, decide)).rejects.toMatchObject({
    status: 403,
  });
  await changeLeave(manager, decide);
  await expect(balance()).resolves.toMatchObject({
    granted: 480,
    pending: 0,
    used: 120,
    available: 360,
  });
  await changeLeave(applicant, {
    ...decide,
    action: "cancel",
    requestId: randomUUID(),
    rowVersion: 2,
  });
  await expect(balance()).resolves.toMatchObject({
    granted: 480,
    pending: 0,
    used: 0,
    available: 480,
  });

  const full = await changeLeave(applicant, {
    ...request,
    requestId: randomUUID(),
    start: "08:30",
    end: "18:15",
  });
  const pendingWork = await readWork(manager, targetNo, date);
  expect(pendingWork.canClose).toBe(false);
  const close = {
    type: "close",
    employeeNo: targetNo,
    month: date.slice(0, 7),
    version: pendingWork.version,
  };
  const approval = { ...decide, requestId: randomUUID(), leaveId: full.id };
  const [approved, prematureClose] = await Promise.allSettled([
    changeLeave(manager, approval, { "x-ax-test-race": "leave-close" }),
    changeWork(manager, close, { "x-ax-test-race": "leave-close" }),
  ]);
  expect(approved.status).toBe("fulfilled");
  expect(prematureClose).toMatchObject({
    status: "rejected",
    reason: { status: 409, code: "WORK_CONFLICT" },
  });
  const ready = await readWork(manager, targetNo, date);
  expect(ready.month.find((day) => day.date === date)).toMatchObject({
    status: "leave",
    planned: 480,
    leaveMinutes: 480,
    workedMs: 0,
  });
  expect(ready.monthly).toEqual({
    planned: 480,
    leaveMinutes: 480,
    worked: 0,
    issues: 0,
  });
  expect(ready.canClose).toBe(true);
  await changeWork(manager, { ...close, version: ready.version });
  await expect(
    changeLeave(applicant, {
      action: "cancel",
      requestId: randomUUID(),
      leaveId: full.id,
      rowVersion: 2,
    }),
  ).rejects.toMatchObject({ status: 409 });
  await expect(balance()).resolves.toMatchObject({
    granted: 480,
    pending: 0,
    used: 480,
    available: 0,
  });
  expect((await readWork(manager, targetNo, date)).monthly).toEqual(
    ready.monthly,
  );
});

it("휴가 조회와 변경의 입력 오류는 계약에서 정한 경로와 메시지를 돌려준다", async () => {
  const query = { year: "1999", view: "unknown", employeeId: "bad" };
  const command = {
    action: "request",
    requestId: randomUUID(),
    start: "25:00",
    reason: " ",
  };
  for (const [schema, input] of [
    [leaveQuery, query],
    [leaveCommand, command],
  ] as const) {
    const error = schema.safeParse(input).error!;
    const request =
      input === query
        ? timeRequest(clients.staff, "/api/leave?" + new URLSearchParams(query))
        : changeLeave(clients.staff, command);
    await expect(request).rejects.toMatchObject({
      status: 422,
      body: {
        code: "VALIDATION",
        message: "입력값을 확인하세요",
        details: error.flatten(),
        issues: error.issues.map(({ path, message }) => ({ path, message })),
      },
    });
  }
});
