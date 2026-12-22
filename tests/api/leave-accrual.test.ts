import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { z } from "zod";
import type { WorkDay } from "../../packages/contracts/day-work";
import type { LeaveAccrualResult } from "../../packages/contracts/leave-accrual";
import {
  applyLeaveAccrualCommand,
  reviewLeaveAccrualCommand,
  type LeaveAccrualWorkspace,
} from "../../packages/contracts/leave-accrual-workspace";
import { businessDate } from "../../packages/core/time-zone";
import { shiftDay } from "../../packages/core/day-work";
import { api, type Client, db, RawBody } from "./harness";
import {
  assertLeaveKeysFree,
  expectLeaveCommand,
  leaveRequest,
  leaveUser,
} from "./leave-fixtures";

const root = "/api/leave/accrual";
const hrOrg = "54000000-0000-4000-8000-000000000001";
const foreignOrg = "54000000-0000-4000-8000-000000000002";
const managerId = "54000000-0000-4000-8000-000000000003";
const employeeId = "54000000-0000-4000-8000-000000000004";
const otherEmployeeId = "54000000-0000-4000-8000-000000000005";
const closedEmployeeId = "54000000-0000-4000-8000-000000000006";
const policyId = "54000000-0000-4000-8000-000000000007";
const policyCode = "APISTAT";
const manualId = "54000000-0000-4000-8000-000000000008";
const unusedId = "54000000-0000-4000-8000-000000000009";
const staff = [managerId, employeeId, otherEmployeeId, closedEmployeeId];
const createdStaff: string[] = [];
let createdOrgs = false;
let createdPolicy = false;
const usernames = {
  hr: "api-stat-hr",
  otherHr: "api-stat-hr2",
  manager: "api-stat-manager",
  employee: "api-stat-staff",
  outsider: "api-stat-other",
};
const employeeNo = (id: string) => policyCode + id.slice(-2);
const users = {} as Record<
  keyof typeof usernames,
  Awaited<ReturnType<typeof leaveUser>>
>;
const today = businessDate();
const grantDate = new Date(today + "T00:00:00Z");
if (grantDate.getUTCDate() < 7)
  grantDate.setUTCMonth(grantDate.getUTCMonth() - 1, 7);
else grantDate.setUTCDate(7);
const validFrom = grantDate.toISOString().slice(0, 10);
const year = Number(validFrom.slice(0, 4));
const hire = new Date(grantDate);
hire.setUTCMonth(hire.getUTCMonth() - 1);
const hireDate = hire.toISOString().slice(0, 10);
// 첫 월차: 입사일부터 한 달을 평가하고 입사 1년이 되는 날의 전날까지 쓴다.
const periodEnd = shiftDay(validFrom, -1);
const window = {
  periodStart: hireDate,
  periodEnd,
  validThrough: shiftDay(
    Number(hireDate.slice(0, 4)) + 1 + hireDate.slice(4),
    -1,
  ),
  assessmentMonths: [{ periodStart: hireDate, periodEnd }],
};

const selectionQuery = (id: string, policyId: string) =>
  new URLSearchParams({
    view: "manage",
    employeeId: id,
    policyId,
    kind: "FIRST_YEAR_MONTHLY",
    cycle: "1",
  });
const selfQuery = new URLSearchParams({ view: "self" });

beforeAll(async () => {
  await assertLeaveKeysFree({
    orgs: [hrOrg, foreignOrg],
    employees: staff,
    employeeNos: staff.map(employeeNo),
    usernames: Object.values(usernames),
    policyId,
    policyCode,
    grants: [manualId, unusedId],
  });
  await db.query(
    "insert into organizations (id,code,name) values ($1,'APISTATA','연차 검사 조직'), ($2,'APISTATB','타 조직')",
    [hrOrg, foreignOrg],
  );
  createdOrgs = true;
  for (const id of staff) {
    await db.query(
      "insert into employees (id,org_id,employee_no,name,hire_date) values ($1,$2,$3,'연차 검사 사원',$4)",
      [
        id,
        id === otherEmployeeId ? foreignOrg : hrOrg,
        employeeNo(id),
        hireDate,
      ],
    );
    createdStaff.push(id);
  }
  users.hr = await leaveUser(usernames.hr, "HR_ADMIN", hrOrg);
  users.otherHr = await leaveUser(usernames.otherHr, "HR_ADMIN", hrOrg);
  users.manager = await leaveUser(
    usernames.manager,
    "ORG_MANAGER",
    hrOrg,
    managerId,
  );
  users.employee = await leaveUser(
    usernames.employee,
    "PURCHASE_REQUESTER",
    hrOrg,
    employeeId,
  );
  users.outsider = await leaveUser(
    usernames.outsider,
    "PURCHASE_REQUESTER",
    foreignOrg,
    otherEmployeeId,
  );
  await db.query(
    "insert into leave_policies (id,code,year,name,unit) values ($1,$2,$3,'합성 법정 연차',30)",
    [policyId, policyCode, year],
  );
  createdPolicy = true;
});

afterAll(async () => {
  if (!createdOrgs) return;
  const actorIds = Object.values(users).map((user) => user.actorId);
  await db.query(
    "delete from leave_statutory_allocations where entitlement_id in (select id from leave_statutory_entitlements where employee_id=any($1))",
    [createdStaff],
  );
  await db.query(
    "delete from leave_statutory_manual_matches where entitlement_id in (select id from leave_statutory_entitlements where employee_id=any($1))",
    [createdStaff],
  );
  await db.query(
    "delete from leave_statutory_entitlements where employee_id=any($1)",
    [createdStaff],
  );
  await db.query(
    "delete from leave_accrual_reviews where employee_id=any($1)",
    [createdStaff],
  );
  await db.query("delete from leave_requests where employee_id=any($1)", [
    createdStaff,
  ]);
  await db.query("delete from leave_grants where employee_id=any($1)", [
    createdStaff,
  ]);
  // 다음 연도 정책은 테스트 계정의 반영 명령과 같은 트랜잭션에서 생성된 경우만 지운다.
  if (createdPolicy)
    await db.query(
      `delete from leave_policies p where p.id=$1 or (p.code=$2 and exists (
        select 1 from command_results c where c.actor_id=any($3)
          and c.operation='leave.statutory.apply' and c.xmin=p.xmin
      ))`,
      [policyId, policyCode, actorIds],
    );
  await db.query("delete from day_work_closures where employee_id=any($1)", [
    createdStaff,
  ]);
  await db.query("delete from day_work_plans where employee_id=any($1)", [
    createdStaff,
  ]);
  await db.query("delete from command_results where actor_id=any($1)", [
    actorIds,
  ]);
  await api.cleanup();
  await db.query("delete from employees where id=any($1)", [createdStaff]);
  await db.query("delete from organizations where id=any($1)", [
    [hrOrg, foreignOrg],
  ]);
});

const saved = z.strictObject({ id: z.uuid() });
const version = z.string().regex(/^[a-f0-9]{64}$/);
async function readLeaveAccrual(client: Client, query: URLSearchParams) {
  const raw = await leaveRequest(client, root + "?" + query);
  z.strictObject({
    today: z.iso.date(),
    canManage: z.boolean(),
    employee: z.object({ id: z.uuid() }).nullable(),
    policies: z.array(z.object({ id: z.uuid() })),
    ledger: z.array(z.object({ id: z.uuid() })),
    preview: z
      .object({ version, requiresHrAttendance: z.boolean() })
      .nullable(),
  }).parse(raw);
  return raw as LeaveAccrualWorkspace;
}
async function reviewLeaveAccrual(client: Client, body: unknown) {
  const raw = await leaveRequest(client, root + "/review", body);
  saved
    .extend({ version, result: z.object({ status: z.string() }) })
    .parse(raw);
  return raw as { id: string; version: string; result: LeaveAccrualResult };
}
async function applyLeaveAccrual(
  client: Client,
  body: unknown,
  headers?: Record<string, string>,
) {
  return saved.parse(
    await leaveRequest(client, root + "/apply", body, headers),
  );
}
async function changeLeave(client: Client, body: unknown) {
  return saved.parse(await leaveRequest(client, "/api/leave", body));
}
async function changeWork(client: Client, body: unknown) {
  expect(await leaveRequest(client, "/api/attendance/work", body)).toEqual({
    ok: true,
  });
}

// 산정 버전에는 수동 부여 ID와 부여 시각이 포함된다. 부여 후 비교용 데이터만 고정한다.
async function grant(minutes: number, id: string, at: string) {
  const saved = await changeLeave(users.hr.client, {
    action: "grant",
    requestId: randomUUID(),
    employeeId,
    policyId,
    minutes,
  });
  const result = await db.query(
    "update leave_grants set id=$1, granted_at=$2 where id=$3 and employee_id=$4 and actor_id=$5",
    [
      id,
      validFrom + "T" + at + "+09:00",
      saved.id,
      employeeId,
      users.hr.actorId,
    ],
  );
  expect(result.rowCount).toBe(1);
  return { id };
}

function evidence(id: string, version: string, manualGrantId?: string) {
  return {
    requestId: randomUUID(),
    employeeId: id,
    policyId,
    version,
    kind: "FIRST_YEAR_MONTHLY",
    cycle: 1,
    eligibility: "APPLICABLE",
    employmentEvidence: "합성 취업/사업장 근로 기준",
    schedule: { kind: "FULL_TIME", standardDailyMinutes: 480 },
    attendance: {
      reference: "합성 출근 원장",
      months: window.assessmentMonths.map((period) => ({
        ...period,
        scheduledDays: 20,
        attendedDays: 20,
        deemedDays: 0,
        confirmedAbsentDays: 0,
        unconfirmedDays: 0,
      })),
    },
    manualDecision: manualGrantId ? "MATCHED" : "NO_OVERLAP",
    manualMatches: manualGrantId
      ? [{ grantId: manualGrantId, minutes: 60 }]
      : [],
    note: "합성 산정 및 과거 수동 권리 대사 근거",
  };
}

it("요청 출처, JSON, 인증, 입력, 권한, 조회 대상 순으로 검증한다", async () => {
  const anonymous = api.anonymous();
  for (const path of [root + "/review", root + "/apply"]) {
    await expect(
      leaveRequest(
        anonymous,
        path,
        {},
        { origin: "https://invalid.example", "content-type": "text/plain" },
      ),
    ).rejects.toMatchObject({
      status: 403,
      message: "허용되지 않은 요청 출처입니다",
    });
    await expect(
      leaveRequest(anonymous, path, {}, { "content-type": "text/plain" }),
    ).rejects.toMatchObject({ status: 422, message: "JSON 요청이 필요합니다" });
    await expect(leaveRequest(anonymous, path, {})).rejects.toMatchObject({
      status: 401,
    });
  }
  const employee = users.employee.client;
  await expect(
    leaveRequest(employee, root + "?view=manage&cycle=0"),
  ).rejects.toMatchObject({
    status: 422,
    message: "법정 연차 조회 조건을 확인하세요.",
  });
  await expect(
    leaveRequest(employee, root + "/review", new RawBody("{")),
  ).rejects.toMatchObject({
    status: 422,
    message: "출근 증빙, 연차 대상 및 수동 부여 대사 내역을 확인하세요.",
  });
  await expect(applyLeaveAccrual(employee, {})).rejects.toMatchObject({
    status: 422,
    message: "연차 검토 결과와 기준 버전을 확인하세요.",
  });
  const missing = {
    requestId: randomUUID(),
    reviewId: randomUUID(),
    version: "0".repeat(64),
  };
  await expect(applyLeaveAccrual(employee, missing)).rejects.toMatchObject({
    status: 403,
    code: "FORBIDDEN",
  });
  await expect(
    applyLeaveAccrual(users.hr.client, missing),
  ).rejects.toMatchObject({ status: 404, code: "NOT_FOUND" });
  await expect(
    readLeaveAccrual(users.hr.client, selectionQuery(randomUUID(), policyId)),
  ).rejects.toMatchObject({ status: 404, code: "NOT_FOUND" });
  await expect(leaveRequest(employee, root)).resolves.toMatchObject({
    employee: { id: employeeId },
    canManage: false,
  });
});
it("검토 근거 변동과 중복을 막고 유효기간 안의 새 권리를 기존 신청, 반려, 사용에 연결한다", async () => {
  const {
    hr: { client: hr },
    otherHr: { client: otherHr },
    manager: { client: manager },
    employee: { client: employee },
    outsider: { client: outsider },
  } = users;
  const manual = await grant(60, manualId, "09:01:00.123");
  await changeWork(manager, {
    type: "assign",
    id: randomUUID(),
    employeeNo: employeeNo(employeeId),
    plan: {
      from: validFrom,
      to: validFrom,
      weekdays: [1, 2, 3, 4, 5, 6, 7],
      start: "09:00",
      end: "18:00",
      breakStart: "12:00",
      breakEnd: "13:00",
    },
  });
  const historical = await changeLeave(employee, {
    action: "request",
    requestId: randomUUID(),
    policyId,
    date: validFrom,
    start: "09:00",
    end: "10:00",
    reason: "수동 부여로 이미 예약된 신청",
  });
  const preview = (
    await readLeaveAccrual(hr, selectionQuery(employeeId, policyId))
  ).preview!;
  expect(preview.requiresHrAttendance).toBe(true);
  expect(preview.manualGrants).toContainEqual(
    expect.objectContaining({ grantId: manual.id, unmatchedMinutes: 60 }),
  );
  const pendingInput = evidence(employeeId, preview.version, manual.id);
  await expect(
    readLeaveAccrual(manager, selectionQuery(employeeId, policyId)),
  ).rejects.toMatchObject({ status: 403 });
  await expect(reviewLeaveAccrual(manager, pendingInput)).rejects.toMatchObject(
    {
      status: 403,
    },
  );
  await expect(
    reviewLeaveAccrual(employee, pendingInput),
  ).rejects.toMatchObject({
    status: 403,
  });
  await expect(
    reviewLeaveAccrual(hr, {
      ...pendingInput,
      manualMatches: [{ grantId: manual.id, minutes: 61 }],
    }),
  ).rejects.toMatchObject({ status: 422 });
  await expect(reviewLeaveAccrual(hr, pendingInput)).rejects.toMatchObject({
    status: 409,
    code: "LEAVE_CONFLICT",
  });
  await changeLeave(manager, {
    action: "approve",
    requestId: randomUUID(),
    leaveId: historical.id,
    rowVersion: 1,
  });
  const resolved = (
    await readLeaveAccrual(hr, selectionQuery(employeeId, policyId))
  ).preview!;
  const input = evidence(employeeId, resolved.version, manual.id);
  const reviewed = await reviewLeaveAccrual(hr, input);
  expect(reviewed.result).toMatchObject({
    status: "ELIGIBLE",
    days: 1,
    minutes: 480,
  });
  expect(await reviewLeaveAccrual(hr, input)).toEqual(reviewed);
  // review에는 default가 없다. 선택 필드 생략, null, 중첩 배열과 문자열 trim을 구분한다.
  await expect(
    reviewLeaveAccrual(hr, { ...input, reviewConditions: null }),
  ).rejects.toMatchObject({ status: 422, code: "VALIDATION" });
  await expect(
    reviewLeaveAccrual(hr, { ...input, reviewConditions: [] }),
  ).rejects.toMatchObject({ status: 409, code: "IDEMPOTENCY_KEY_REUSED" });
  await expect(
    reviewLeaveAccrual(hr, {
      ...input,
      note: " " + input.note + " ",
      attendance: {
        ...input.attendance,
        reference: "  " + input.attendance.reference + " ",
      },
    }),
  ).resolves.toEqual(reviewed);
  await expectLeaveCommand(
    users.hr.actorId,
    "leave.statutory.review",
    reviewLeaveAccrualCommand.parse(input),
    reviewed,
  );
  const unchanged = (
    await readLeaveAccrual(hr, selectionQuery(employeeId, policyId))
  ).preview!;
  expect(unchanged.review).toMatchObject({
    id: reviewed.id,
    canApply: true,
    manualOffsetMinutes: 60,
    manualTransferredMinutes: 0,
    attendanceSources: [{ source: "HR" }],
  });

  const unused = await grant(30, unusedId, "09:02:00.456");
  await expect(
    applyLeaveAccrual(hr, {
      requestId: randomUUID(),
      reviewId: reviewed.id,
      version: reviewed.version,
    }),
  ).rejects.toMatchObject({ status: 409, code: "VERSION_CONFLICT" });
  const now = (await readLeaveAccrual(hr, selectionQuery(employeeId, policyId)))
    .preview!;

  const updated = {
    ...evidence(employeeId, now.version, manual.id),
    manualMatches: [
      { grantId: manual.id, minutes: 60 },
      { grantId: unused.id, minutes: 30 },
    ],
  };
  const fresh = await reviewLeaveAccrual(hr, updated);
  await expect(
    reviewLeaveAccrual(hr, {
      ...updated,
      manualMatches: [...updated.manualMatches].reverse(),
    }),
  ).rejects.toMatchObject({ status: 409, code: "IDEMPOTENCY_KEY_REUSED" });
  const apply = {
    requestId: randomUUID(),
    reviewId: fresh.id,
    version: fresh.version,
  };
  const alternate = { ...apply, requestId: randomUUID() };

  const race = { "x-ax-test-race": "statutory-apply" };
  const results = await Promise.allSettled([
    applyLeaveAccrual(hr, apply, race),
    applyLeaveAccrual(otherHr, alternate, race),
  ]);
  const winners = results.filter((row) => row.status === "fulfilled");
  expect(winners).toHaveLength(1);
  expect(results.find((row) => row.status === "rejected")).toMatchObject({
    reason: { status: 409, code: "VERSION_CONFLICT" },
  });
  const right = winners[0].value;
  const [winner, action] =
    results[0].status === "fulfilled"
      ? ([users.hr, apply] as const)
      : ([users.otherHr, alternate] as const);
  // apply에는 optional, default, transform, 배열이 없다.
  await expect(applyLeaveAccrual(winner.client, action)).resolves.toEqual(
    right,
  );
  await expect(
    applyLeaveAccrual(winner.client, { ...action, version: "0".repeat(64) }),
  ).rejects.toMatchObject({ status: 409, code: "IDEMPOTENCY_KEY_REUSED" });
  await expectLeaveCommand(
    winner.actorId,
    "leave.statutory.apply",
    applyLeaveAccrualCommand.parse(action),
    right,
  );
  expect(
    (
      await db.query(
        "select id,posted_by from leave_statutory_entitlements where employee_id=$1",
        [employeeId],
      )
    ).rows,
  ).toEqual([{ id: right.id, posted_by: winner.actorId }]);
  await expect(applyLeaveAccrual(employee, apply)).rejects.toMatchObject({
    status: 403,
  });

  const foreignView = await readLeaveAccrual(
    outsider,
    new URLSearchParams({ view: "self", employeeId }),
  );
  expect(foreignView.employee?.id).toBe(otherEmployeeId);
  expect(foreignView.ledger).toEqual([]);
  const leaveDate = window.validThrough;
  const futureYear = Number(leaveDate.slice(0, 4));

  const [destination] = (
    await db.query("select id from leave_policies where year=$1 and code=$2", [
      futureYear,
      policyCode,
    ])
  ).rows;
  const beyond = shiftDay(leaveDate, 1);
  await changeWork(manager, {
    type: "assign",
    id: randomUUID(),
    employeeNo: employeeNo(employeeId),
    plan: {
      from: shiftDay(leaveDate, -2),
      to: beyond,
      weekdays: [1, 2, 3, 4, 5, 6, 7],
      start: "09:00",
      end: "18:00",
      breakStart: "12:00",
      breakEnd: "13:00",
    },
  });
  if (beyond.slice(0, 4) === leaveDate.slice(0, 4)) {
    await expect(
      changeLeave(employee, {
        action: "request",
        requestId: randomUUID(),
        policyId: destination.id,
        date: beyond,
        start: "13:00",
        end: "18:00",
        reason: "기간 만료 확인",
      }),
    ).rejects.toMatchObject({ status: 409 });
  }

  const request = {
    action: "request" as const,
    policyId: destination.id,
    date: leaveDate,
    start: "13:00",
    end: "18:00",
    reason: "합성 유효기간 연차 신청",
  };
  const application = await changeLeave(employee, {
    ...request,
    requestId: randomUUID(),
  });
  expect((await readLeaveAccrual(employee, selfQuery)).ledger).toContainEqual(
    expect.objectContaining({
      id: right.id,
      minutes: 480,
      manualOffsetMinutes: 60,
      manualTransferredMinutes: 30,
      pending: 300,
      available: 120,
    }),
  );

  const reserveBalance = z
    .object({ balances: z.array(z.looseObject({ policyId: z.uuid() })) })
    .parse(
      await leaveRequest(employee, "/api/leave?view=self&year=" + futureYear),
    );
  expect(
    reserveBalance.balances.find(
      (balance) => balance.policyId === destination.id,
    ),
  ).toMatchObject({
    pending: 300,
    used: futureYear === year ? 60 : 0,
    statutoryPending: 300,
    regularAvailable: 0,
  });
  const extra = {
    ...request,
    date: shiftDay(leaveDate, -1),
    start: "09:00",
    end: "14:00",
  };
  if (extra.date.startsWith(String(futureYear)))
    await expect(
      changeLeave(employee, {
        ...extra,
        requestId: randomUUID(),
      }),
    ).rejects.toMatchObject({
      status: 409,
      message: "신청 가능한 휴가 잔액이 부족합니다.",
    });
  await changeLeave(manager, {
    action: "reject",
    requestId: randomUUID(),
    leaveId: application.id,
    rowVersion: 1,
  });
  expect((await readLeaveAccrual(employee, selfQuery)).ledger[0]).toMatchObject(
    { pending: 0, available: 420 },
  );
  // 같은 날짜의 원장은 임의의 신청 ID로 정렬되므로 반려와 승인 날짜를 구분한다.
  const repeated = await changeLeave(employee, {
    ...request,
    date: shiftDay(leaveDate, -2),
    requestId: randomUUID(),
  });
  await changeLeave(manager, {
    action: "approve",
    requestId: randomUUID(),
    leaveId: repeated.id,
    rowVersion: 1,
  });
  if (extra.date.startsWith(String(futureYear)))
    await expect(
      changeLeave(employee, {
        ...extra,
        requestId: randomUUID(),
      }),
    ).rejects.toMatchObject({
      status: 409,
      message: "신청 가능한 휴가 잔액이 부족합니다.",
    });

  const ledger = (await readLeaveAccrual(employee, selfQuery)).ledger[0];
  expect(ledger).toMatchObject({
    available: 120,
    expired: 0,
    used: 300,
    pending: 0,
  });
  expect(ledger.requests).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        id: application.id,
        status: "REJECTED",
        minutes: 300,
      }),
      expect.objectContaining({
        id: repeated.id,
        status: "APPROVED",
        minutes: 300,
      }),
    ]),
  );

  expect(
    (
      await db.query(
        "select policy_id,minutes,status from leave_requests where id=$1",
        [historical.id],
      )
    ).rows,
  ).toEqual([{ policy_id: policyId, minutes: 60, status: "APPROVED" }]);
  expect(
    (
      await db.query(
        "select actor_id from audit_events where action='leave.statutory.apply' and outcome='SUCCESS' and actor_id=any($1)",
        [[users.hr.actorId, users.otherHr.actorId]],
      )
    ).rows,
  ).toEqual([{ actor_id: winner.actorId }]);
});

it("마감 근태는 서버에서 읽고 HR 입력이 이미 확정된 소정근로일을 덮어쓸 수 없다", async () => {
  const hr = users.hr.client;
  const daysByMonth = new Map<string, WorkDay[]>();
  for (
    let date = window.periodStart;
    date <= window.periodEnd;
    date = shiftDay(date, 1)
  ) {
    const weekday = new Date(date + "T00:00:00Z").getUTCDay();
    const scheduled = weekday > 0 && weekday < 6;
    const month = date.slice(0, 7);
    const days = daysByMonth.get(month) ?? [];
    days.push({
      date,
      plan: null,
      scheduled,
      planned: scheduled ? 480 : 0,
      workedMs: scheduled ? 480 * 60_000 : 0,
      first: null,
      last: null,
      status: scheduled ? "complete" : "rest",
      events: [],
    });
    daysByMonth.set(month, days);
  }
  for (const [month, days] of daysByMonth) {
    await db.query(
      "insert into day_work_closures (org_id,employee_id,month,days,version,closed_by) values ($1,$2,$3,$4,$5,$6)",
      [
        hrOrg,
        closedEmployeeId,
        month,
        JSON.stringify(days),
        month.replace("-", "").padStart(64, "0"),
        users.hr.actorId,
      ],
    );
  }
  const source = (
    await readLeaveAccrual(hr, selectionQuery(closedEmployeeId, policyId))
  ).preview!;
  expect(source.requiresHrAttendance).toBe(false);
  expect(source.months[0]).toMatchObject({
    scheduledDays: expect.any(Number),
    unconfirmedDays: 0,
  });
  const review = evidence(closedEmployeeId, source.version);
  await expect(
    reviewLeaveAccrual(hr, {
      ...review,
      attendance: {
        reference: "다른 합계",
        months: [
          {
            ...source.months[0],
            scheduledDays: source.months[0].scheduledDays - 1,
            attendedDays: source.months[0].attendedDays - 1,
          },
        ],
      },
    }),
  ).rejects.toMatchObject({ status: 422 });
  const result = await reviewLeaveAccrual(hr, {
    ...review,
    attendance: undefined,
  });
  expect(result.result).toMatchObject({
    status: "ELIGIBLE",
    scheduledDays: source.months[0].scheduledDays,
  });
  const saved = (
    await readLeaveAccrual(hr, selectionQuery(closedEmployeeId, policyId))
  ).preview!.review!;
  expect(saved.attendanceSources).toEqual([
    expect.objectContaining({
      source: "MONTH_CLOSURE",
      closureVersions: expect.any(Array),
    }),
  ]);
});
