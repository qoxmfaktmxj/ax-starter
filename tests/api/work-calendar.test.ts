import { createHash, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import {
  workCalendarCommand,
  workCalendarKinds,
  workCalendarMonth,
  type WorkCalendar,
} from "../../packages/contracts/day-work";
import {
  api,
  type ApiResponse,
  type Client,
  db,
  expectUpstream,
  RawBody,
} from "./harness";

// tests/integration/work-calendar.test.ts를 HTTP로 옮긴 시험(모듈 계획 0.6절).
// 로그인은 언제나 Caddy를 거친다. AX_RECORD_SIDE=rust면 /api/attendance/calendar만 같은 쿠키로 api:8081에
// 직접 보낸다. 주간 근무(/api/attendance/work)와 휴가(/api/leave)는 Task 5.2까지 Next라 언제나 Caddy를 거친다.
// 원본의 임의 issuer 계정은 api.createUser로, 사번과 조직 코드는 next와 rust 기록이 같도록 고정 값으로 바꿨다.
const rust = process.env.AX_RECORD_SIDE === "rust";
const PATH = "/api/attendance/calendar";
const WORK = "/api/attendance/work";
const LEAVE = "/api/leave";
const CODES = ["API-WCAL-A", "API-WCAL-B"];
const POLICY = "APIWCAL";
const USERS = {
  manager: "api-wcal-manager",
  admin: "api-wcal-admin",
  staff: "api-wcal-staff",
  outside: "api-wcal-outside",
  scoped: "api-wcal-scoped",
};
const NUMBERS = {
  manager: "API-WCAL-01",
  admin: "API-WCAL-02",
  staff: "API-WCAL-03",
  outside: "API-WCAL-04",
  scoped: "API-WCAL-05",
};
const monday = "2024-02-12";
const thursday = "2024-02-15";
const saturday = "2024-02-17";
const sunday = "2024-02-18";
const month = "2024-02";
const OPERATION = "attendance.calendar.save";
const DENIED = "조직 근무 달력을 관리할 권한이 필요합니다.";
const NO_GRANT = "이 작업을 수행할 권한이 없습니다.";
const MISSING = "관리할 조직을 찾을 수 없습니다.";
const CLOSED = "이미 마감한 근태가 있는 월의 달력은 바꿀 수 없습니다.";
const ON_LEAVE = "신청 또는 승인된 휴가가 있는 날짜의 달력은 바꿀 수 없습니다.";
const STALE = "달력 항목이 변경됐습니다. 다시 조회하세요.";
const REUSED = "같은 요청 ID의 내용이 다릅니다.";

const problem = z
  .object({ code: z.string(), message: z.string(), correlationId: z.uuid() })
  .strict();
const saved = z.object({ id: z.uuid(), rowVersion: z.number().int() }).strict();
const calendar = z
  .object({
    orgId: z.uuid().nullable(),
    organizations: z.array(
      z.object({ id: z.uuid(), name: z.string() }).strict(),
    ),
    days: z.array(
      z
        .object({
          id: z.uuid(),
          date: z.iso.date(),
          kind: z.enum(workCalendarKinds),
          name: z.string(),
          rowVersion: z.number().int(),
        })
        .strict(),
    ),
    closed: z.boolean(),
  })
  .strict() satisfies z.ZodType<WorkCalendar>;
// 주간 근무 화면은 Task 5.2 계약이라 여기서는 쓰는 필드만 본다.
type WorkView = {
  week: Record<string, unknown>[];
  weekly: Record<string, number>;
  canClose: boolean;
  version: string;
  month: unknown;
};

let orgId: string;
let otherOrg: string;
const employees: Record<keyof typeof USERS, string> = {} as never;
const clients: Record<keyof typeof USERS, Client> = {} as never;
const actors: Record<keyof typeof USERS, string> = {} as never;

async function call(
  c: Client,
  method: string,
  path: string,
  body?: unknown,
  headers?: Record<string, string>,
): Promise<ApiResponse> {
  const direct = rust && path.split("?")[0] === PATH;
  const res = await (direct ? api.via("rust", c) : c).request(
    method,
    path,
    body,
    headers,
  );
  expectUpstream(res, path);
  return res;
}
const read = (c: Client, query: Record<string, string> = {}) => {
  const q = new URLSearchParams(query).toString();
  return call(c, "GET", q ? `${PATH}?${q}` : PATH);
};
const save = (c: Client, body: unknown, headers?: Record<string, string>) =>
  call(c, "POST", PATH, body, headers);

function expectProblem(
  res: ApiResponse,
  status: number,
  code: string,
  message: string,
) {
  expect(res.status, JSON.stringify(res.body)).toBe(status);
  expect(problem.parse(res.body)).toMatchObject({ code, message });
}
function expectZod(res: ApiResponse, schema: z.ZodType, input: unknown) {
  const error = schema.safeParse(input).error;
  expect(error).toBeDefined();
  expect(res.status, JSON.stringify(res.body)).toBe(422);
  expect(res.body).toEqual({
    code: "VALIDATION",
    message: "입력값을 확인하세요",
    details: error?.flatten(),
    issues: error?.issues.map(({ path, message }) => ({ path, message })),
    correlationId: expect.any(String),
  });
}
function ok(res: ApiResponse) {
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return saved.parse(res.body);
}
function view(res: ApiResponse) {
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return calendar.parse(res.body);
}
async function work(c: Client, employeeNo: string | null, date: string) {
  const q = new URLSearchParams({
    ...(employeeNo ? { employeeNo } : {}),
    date,
  });
  const res = await call(c, "GET", `${WORK}?${q}`);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body as WorkView;
}
async function changeWork(c: Client, body: unknown) {
  const res = await call(c, "POST", WORK, body);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body;
}
async function leave(c: Client, body: unknown) {
  return call(c, "POST", LEAVE, body);
}
async function audits() {
  const { rows } = await db.query(
    `select outcome, count(*)::int as n from audit_events
      where actor_id = any($1) and action = $2 group by 1`,
    [Object.values(actors), OPERATION],
  );
  return Object.fromEntries(rows.map((r) => [r.outcome, r.n])) as Record<
    string,
    number
  >;
}
function delta(before: Record<string, number>, after: Record<string, number>) {
  return Object.fromEntries(
    Object.entries(after)
      .map(([k, v]) => [k, v - (before[k] ?? 0)])
      .filter(([, v]) => v !== 0),
  );
}

// 시험 조직의 근무 계획, 마감, 휴가, 달력, 명령 결과, 시험 계정, 사원, 조직을 지운다.
async function purge() {
  const orgs = (
    await db.query(`select id from organizations where code = any($1)`, [CODES])
  ).rows.map((r) => r.id as string);
  const people = `select id from employees where org_id = any($1)`;
  const names = Object.values(USERS);
  await db.query(
    `delete from leave_statutory_allocations where request_id in (
       select id from leave_requests where employee_id in (${people}))`,
    [orgs],
  );
  await db.query(
    `delete from leave_requests where employee_id in (${people})`,
    [orgs],
  );
  await db.query(`delete from leave_grants where employee_id in (${people})`, [
    orgs,
  ]);
  await db.query(`delete from leave_policies where year = 2024 and code = $1`, [
    POLICY,
  ]);
  await db.query(`delete from day_work_closures where org_id = any($1)`, [
    orgs,
  ]);
  await db.query(`delete from day_work_plans where org_id = any($1)`, [orgs]);
  await db.query(
    `delete from attendance_punches where employee_id in (${people})`,
    [orgs],
  );
  await db.query(
    `delete from punch_corrections where employee_id in (${people})`,
    [orgs],
  );
  await db.query(`delete from work_calendar_days where org_id = any($1)`, [
    orgs,
  ]);
  await db.query(
    `delete from command_results where actor_id in (
       select id from app_users where issuer = 'local-password' and subject = any($1))`,
    [names],
  );
  await db.query(
    `delete from app_users where issuer = 'local-password' and subject = any($1)`,
    [names],
  );
  await db.query(`delete from "user" where username = any($1)`, [names]);
  await db.query(`delete from employees where org_id = any($1)`, [orgs]);
  await db.query(`delete from organizations where id = any($1)`, [orgs]);
}

beforeAll(async () => {
  await purge();
  const org = async (code: string, name: string) =>
    (
      await db.query(
        `insert into organizations (code, name) values ($1, $2) returning id`,
        [code, name],
      )
    ).rows[0].id as string;
  orgId = await org(CODES[0], "가상 달력 조직");
  otherOrg = await org(CODES[1], "가상 달력 타조직");
  const accounts: Record<keyof typeof USERS, [string, string, string]> = {
    manager: ["ORG_MANAGER", orgId, "ORG"],
    admin: ["HR_ADMIN", orgId, "ALL"],
    staff: ["PURCHASE_REQUESTER", orgId, "SELF"],
    outside: ["ORG_MANAGER", otherOrg, "ORG"],
    // attendance.team은 있으나 ALL, ORG 밖 범위.
    scoped: ["ORG_MANAGER", orgId, "SELF"],
  };
  for (const key of Object.keys(USERS) as (keyof typeof USERS)[]) {
    const [role, org, dataScope] = accounts[key];
    employees[key] = (
      await db.query(
        `insert into employees (employee_no, name, org_id, hire_date)
         values ($1, '가상 사원', $2, '2020-01-01') returning id`,
        [NUMBERS[key], org],
      )
    ).rows[0].id;
    clients[key] = await api.createUser({
      username: USERS[key],
      role,
      orgId: org,
      dataScope,
      employeeId: employees[key],
    });
    actors[key] = (
      await db.query(
        `select id from app_users where issuer = 'local-password' and subject = $1`,
        [USERS[key]],
      )
    ).rows[0].id;
  }
});

afterAll(async () => {
  await purge();
  await api.cleanup();
});

describe("원본 흐름", () => {
  it("조직 휴무와 대체 근무를 주간/마감과 분 단위 휴가에 같은 기준으로 적용한다", async () => {
    const { manager: leader, admin: owner, staff: employee } = clients;
    const foreign = clients.outside;
    const before = await audits();
    await changeWork(leader, {
      type: "assign",
      id: randomUUID(),
      employeeNo: NUMBERS.staff,
      plan: {
        from: monday,
        to: saturday,
        weekdays: [1],
        daysOff: [thursday],
        start: "09:00",
        end: "18:00",
        breakStart: "12:00",
        breakEnd: "13:00",
      },
    });
    const baseline = await work(employee, null, monday);
    expect(baseline.week[0].planned).toBe(480);
    expect(baseline.week[5].planned).toBe(0);
    const holiday = {
      orgId,
      date: monday,
      kind: "HOLIDAY",
      name: "가상 창립 휴무",
      requestId: randomUUID(),
    };
    expectProblem(
      await read(employee, { orgId, month }),
      403,
      "FORBIDDEN",
      NO_GRANT,
    );
    expectProblem(
      await read(foreign, { orgId, month }),
      404,
      "NOT_FOUND",
      MISSING,
    );
    expectProblem(await save(foreign, holiday), 404, "NOT_FOUND", MISSING);
    const original = ok(await save(leader, holiday));
    expect(original.rowVersion).toBe(1);
    expect(ok(await save(leader, holiday))).toEqual(original);
    expectProblem(
      await save(leader, { ...holiday, name: "다른 휴무" }),
      409,
      "IDEMPOTENCY_KEY_REUSED",
      REUSED,
    );
    const edit = {
      ...holiday,
      rowVersion: 1,
      name: "가상 창립 휴무일",
      requestId: randomUUID(),
    };
    const race = { "x-ax-test-race": "work-calendar-edit" };
    const edits = await Promise.all([
      save(leader, edit, race),
      save(owner, { ...edit, requestId: randomUUID() }, race),
    ]);
    expect(edits.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(ok(edits.find((r) => r.status === 200) as ApiResponse)).toEqual({
      id: original.id,
      rowVersion: 2,
    });
    expectProblem(
      edits.find((r) => r.status === 409) as ApiResponse,
      409,
      "WORK_CONFLICT",
      STALE,
    );
    for (const date of [thursday, saturday, sunday])
      ok(
        await save(leader, {
          ...holiday,
          date,
          kind: "WORKDAY",
          name: "가상 대체 근무일",
          requestId: randomUUID(),
        }),
      );
    const next = await work(leader, NUMBERS.staff, monday);
    expect(next.week[0]).toMatchObject({
      scheduled: false,
      planned: 0,
      status: "rest",
      calendar: { kind: "HOLIDAY", name: edit.name },
    });
    expect(next.week[3]).toMatchObject({
      scheduled: false,
      planned: 0,
      status: "rest",
    });
    expect(next.week[5]).toMatchObject({
      scheduled: true,
      planned: 480,
      status: "missing",
    });
    expect(next.week[6]).toMatchObject({
      scheduled: false,
      planned: 0,
      status: "unassigned",
    });
    expect((await work(employee, null, monday)).week).toEqual(next.week);
    const policy = await leave(owner, {
      action: "createPolicy",
      requestId: randomUUID(),
      year: 2024,
      code: POLICY,
      name: "가상 휴가",
      unit: 30,
    });
    expect(policy.status, JSON.stringify(policy.body)).toBe(200);
    const { id: policyId } = policy.body as { id: string };
    expect(
      (
        await leave(owner, {
          action: "grant",
          requestId: randomUUID(),
          policyId,
          employeeId: employees.staff,
          minutes: 480,
        })
      ).status,
    ).toBe(200);
    const request = {
      action: "request" as const,
      requestId: randomUUID(),
      policyId,
      date: saturday,
      start: "11:30",
      end: "13:30",
      reason: "가상 개인 휴가",
    };
    expect((await leave(employee, { ...request, date: monday })).status).toBe(
      422,
    );
    const partial = await leave(employee, request);
    expect(partial.status, JSON.stringify(partial.body)).toBe(200);
    const partialId = (partial.body as { id: string }).id;
    const stored = await db.query(
      `select minutes from leave_requests where id = $1`,
      [partialId],
    );
    expect(stored.rows[0].minutes).toBe(60);
    const reversal = {
      ...holiday,
      date: saturday,
      rowVersion: 1,
      requestId: randomUUID(),
    };
    expectProblem(await save(leader, reversal), 409, "WORK_CONFLICT", ON_LEAVE);
    expect(
      (
        await leave(employee, {
          action: "cancel",
          requestId: randomUUID(),
          leaveId: partialId,
          rowVersion: 1,
        })
      ).status,
    ).toBe(200);
    const full = await leave(employee, {
      ...request,
      requestId: randomUUID(),
      start: "09:00",
      end: "18:00",
    });
    expect(full.status, JSON.stringify(full.body)).toBe(200);
    expect(
      (
        await leave(owner, {
          action: "approve",
          requestId: randomUUID(),
          leaveId: (full.body as { id: string }).id,
          rowVersion: 1,
        })
      ).status,
    ).toBe(200);
    const ready = await work(leader, NUMBERS.staff, monday);
    expect(ready.weekly).toEqual({
      planned: 480,
      worked: 0,
      issues: 0,
      leaveMinutes: 480,
    });
    expect(ready.canClose).toBe(true);
    await changeWork(leader, {
      type: "close",
      employeeNo: NUMBERS.staff,
      month,
      version: ready.version,
    });
    expectProblem(
      await save(leader, {
        ...reversal,
        date: thursday,
        requestId: randomUUID(),
      }),
      409,
      "WORK_CONFLICT",
      CLOSED,
    );
    const closedView = view(await read(leader, { orgId, month }));
    expect(closedView).toMatchObject({
      orgId,
      organizations: [{ id: orgId, name: "가상 달력 조직" }],
      closed: true,
    });
    expect(closedView.days.map((d) => [d.date, d.kind, d.rowVersion])).toEqual([
      [monday, "HOLIDAY", 2],
      [thursday, "WORKDAY", 1],
      [saturday, "WORKDAY", 1],
      [sunday, "WORKDAY", 1],
    ]);
    const closed = await work(employee, null, monday);
    expect(closed.month).toEqual(ready.month);
    expect(closed.version).toBe(ready.version);
    // 성공 5건. 실패는 타조직 저장 404(DENIED), 재사용 409, 동시 수정 409, 휴가 409, 마감 409(FAILED)다.
    expect(delta(before, await audits())).toEqual({
      SUCCESS: 5,
      DENIED: 1,
      FAILED: 4,
    });
  });
});

describe("조회", () => {
  it("범위별 조직 목록, 요청 조직, 기본 월을 TS와 같게 고른다", async () => {
    const own = view(await read(clients.manager, { month: "2024-03" }));
    expect(own).toEqual({
      orgId,
      organizations: [{ id: orgId, name: "가상 달력 조직" }],
      days: [],
      closed: false,
    });
    // 기본 월은 DB 시각의 서울 달이다.
    const current = view(await read(clients.manager));
    expect(current.orgId).toBe(orgId);
    const everyone = view(
      await read(clients.admin, { orgId: otherOrg, month }),
    );
    expect(everyone.orgId).toBe(otherOrg);
    expect(everyone.organizations.map((o) => o.id)).toEqual(
      expect.arrayContaining([orgId, otherOrg]),
    );
    expect(everyone.days).toEqual([]);
    // 전사 관리자가 조직을 비우면 자기 조직이다.
    expect(view(await read(clients.admin, { month })).orgId).toBe(orgId);
    // 없는 조직은 404, 정의 밖 키는 무시한다.
    expectProblem(
      await read(clients.admin, { orgId: randomUUID() }),
      404,
      "NOT_FOUND",
      MISSING,
    );
    expectProblem(
      await read(clients.manager, { orgId: otherOrg }),
      404,
      "NOT_FOUND",
      MISSING,
    );
    // 요청 조직은 문자열로 비교한다. 대문자 자기 조직은 404다.
    expectProblem(
      await read(clients.manager, { orgId: orgId.toUpperCase() }),
      404,
      "NOT_FOUND",
      MISSING,
    );
    expect(
      view(await read(clients.manager, { month, page: "1" })).days,
    ).toHaveLength(4);
  });

  it("권한과 범위가 맞지 않으면 403, 조회 조건 오류는 권한 확인 뒤 Zod 422다", async () => {
    expectProblem(await read(clients.scoped), 403, "FORBIDDEN", DENIED);
    expectProblem(
      await save(clients.scoped, {
        requestId: randomUUID(),
        orgId,
        date: monday,
        kind: "HOLIDAY",
        name: "가상",
      }),
      403,
      "FORBIDDEN",
      DENIED,
    );
    expectProblem(
      await read(clients.staff, { month: "x" }),
      403,
      "FORBIDDEN",
      NO_GRANT,
    );
    // calendar.ts:31-34 query는 strictObject가 아니고 .parse라 세부 있는 422다.
    const query = z.object({
      orgId: z.uuid().optional(),
      month: workCalendarMonth.optional(),
    });
    const inputs: Record<string, string>[] = [
      { month: "2024-13" },
      { month: "2024-2" },
      { month: "" },
      { orgId: "x" },
      { orgId: "x", month: "0000-00" },
    ];
    for (const input of inputs) {
      expectZod(await read(clients.manager, input), query, input);
      expectZod(await read(clients.admin, input), query, input);
    }
    expectProblem(
      await read(api.anonymous()),
      401,
      "UNAUTHENTICATED",
      "로그인이 필요합니다",
    );
  });
});

describe("저장 요청 검사", () => {
  it("요청 출처, JSON, 인증을 본문 검사보다 먼저 확인한다", async () => {
    expectProblem(
      await save(clients.manager, null, { origin: "http://elsewhere.test" }),
      403,
      "FORBIDDEN",
      "허용되지 않은 요청 출처입니다",
    );
    expectProblem(
      await save(clients.manager, {}, { "content-type": "text/plain" }),
      422,
      "VALIDATION",
      "JSON 요청이 필요합니다",
    );
    expectProblem(
      await save(api.anonymous(), null),
      401,
      "UNAUTHENTICATED",
      "로그인이 필요합니다",
    );
  });

  it("본문 오류는 권한 확인 전 Zod 422이고 감사를 남기지 않는다", async () => {
    const base = {
      requestId: randomUUID(),
      orgId,
      date: "2024-04-01",
      kind: "HOLIDAY",
      name: "가상 휴무",
    };
    const bodies: unknown[] = [
      null,
      [],
      {},
      { ...base, requestId: "x" },
      { ...base, orgId: undefined },
      { ...base, date: "2024-02-30" },
      { ...base, date: "2024-4-01" },
      { ...base, kind: "holiday" },
      { ...base, name: "   " },
      { ...base, name: "가".repeat(121) },
      { ...base, name: 1 },
      { ...base, rowVersion: 0 },
      { ...base, rowVersion: 1.5 },
      { ...base, rowVersion: null },
      { ...base, rowVersion: "1" },
      { ...base, memo: "버림" },
      {
        requestId: 1,
        orgId: null,
        date: 2,
        kind: [],
        name: {},
        rowVersion: {},
      },
    ];
    const before = await audits();
    for (const body of bodies) {
      expectZod(await save(clients.manager, body), workCalendarCommand, body);
      expectZod(await save(clients.staff, body), workCalendarCommand, body);
    }
    expectZod(
      await save(clients.manager, new RawBody('{"requestId":')),
      workCalendarCommand,
      null,
    );
    expect(await audits()).toEqual(before);
  });

  it("권한 없는 저장은 403 DENIED 감사, 없는 조직은 404다", async () => {
    const before = await audits();
    const body = {
      requestId: randomUUID(),
      orgId,
      date: "2024-04-01",
      kind: "HOLIDAY",
      name: "가상 휴무",
    };
    expectProblem(await save(clients.staff, body), 403, "FORBIDDEN", NO_GRANT);
    expectProblem(
      await save(clients.admin, { ...body, orgId: randomUUID() }),
      404,
      "NOT_FOUND",
      MISSING,
    );
    expectProblem(
      await save(clients.manager, { ...body, orgId: otherOrg }),
      404,
      "NOT_FOUND",
      MISSING,
    );
    // 기존 항목이 없는데 rowVersion을 보내면 409다.
    expectProblem(
      await save(clients.manager, { ...body, rowVersion: 1 }),
      409,
      "WORK_CONFLICT",
      STALE,
    );
    expect(delta(before, await audits())).toEqual({ DENIED: 3, FAILED: 1 });
  });
});

// 모듈 계획 0.6절 멱등 사례. attendance.calendar.save의 해시 입력은 workCalendarCommand.parse(body)
// 전체다(calendar.ts:102, :116). (1) optional rowVersion은 생략만 되고 null은 422다. (2) 배열, (3) .default(),
// (5) 중첩 배열은 스키마에 없다. (4) name의 .trim()은 같은 해시다. 정의 밖 키는 strictObject라 422다.
// (6) Next와 Rust 동시 요청은 command-handoff.test.ts가 본다.
describe("멱등 (0.6)", () => {
  async function stored(requestId: string) {
    const { rows } = await db.query(
      `select payload_hash from command_results
        where actor_id = $1 and operation = $2 and idempotency_key = $3`,
      [actors.admin, OPERATION, requestId],
    );
    return rows.map((r) => r.payload_hash);
  }
  const digest = (body: unknown) =>
    createHash("sha256")
      .update(JSON.stringify(workCalendarCommand.parse(body)))
      .digest("hex");

  it("attendance.calendar.save: 같은 해시는 저장 결과, 다른 해시는 409", async () => {
    const before = await audits();
    const body = {
      requestId: randomUUID(),
      orgId,
      date: "2024-05-01",
      kind: "HOLIDAY",
      name: "가상 멱등 휴무",
    };
    const first = await save(clients.admin, body);
    const created = ok(first);
    expect(await stored(body.requestId)).toEqual([digest(body)]);
    const { requestId, date, kind, name } = body;
    for (const same of [
      { ...body, name: ` ${name}\t` },
      { name, kind, date, orgId, requestId },
      { ...body, rowVersion: undefined },
    ])
      expect((await save(clients.admin, same)).body).toEqual(first.body);
    for (const other of [
      { ...body, rowVersion: 1 },
      { ...body, orgId: orgId.toUpperCase() },
      { ...body, kind: "WORKDAY" },
    ])
      expectProblem(
        await save(clients.admin, other),
        409,
        "IDEMPOTENCY_KEY_REUSED",
        REUSED,
      );
    for (const invalid of [
      { ...body, rowVersion: null },
      { ...body, memo: "버림" },
    ])
      expectZod(
        await save(clients.admin, invalid),
        workCalendarCommand,
        invalid,
      );
    // 다른 계정의 같은 요청 ID는 다른 명령이다(command_results는 계정별).
    const edit = {
      ...body,
      rowVersion: created.rowVersion,
      name: "가상 멱등 휴무 수정",
    };
    expect(ok(await save(clients.manager, edit))).toEqual({
      id: created.id,
      rowVersion: 2,
    });
    expect(delta(before, await audits())).toEqual({ SUCCESS: 2, FAILED: 3 });
  });
});
