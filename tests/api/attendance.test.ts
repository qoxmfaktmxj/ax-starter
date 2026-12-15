import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import {
  punchKinds,
  type MyAttendance,
  type Punch,
  type TeamAttendance,
} from "../../packages/contracts/attendance";
import {
  api,
  type ApiResponse,
  type Client,
  db,
  expectUpstream,
  RawBody,
} from "./harness";

// tests/integration/attendance.test.ts를 HTTP로 옮긴 시험(모듈 계획 0.6절).
// 로그인은 언제나 Caddy를 거친다. AX_RECORD_SIDE=rust면 /api/attendance, /api/attendance/team만 같은 쿠키로
// api:8081에 직접 보낸다. 원본의 attendance-test issuer 계정은 api.createUser로 바꿨다.
// 타각은 command_results가 아니라 attendance_punches(employee_id, request_id) unique와 previousId 체인으로
// 멱등을 지킨다(attendance/service.ts:187-246). 같은 요청 ID 재전송은 저장한 타각을, 다른 내용은 409다.
// 원본의 BREAK/OUT 동시 타각은 이긴 쪽에 따라 뒤 응답이 달라져 api-diff로 비교할 수 없다. 같은 직전 ID로
// BREAK 두 건을 동시에 보내 하나만 성공하는지 보고, 직전 ID가 낡은 OUT의 409는 따로 본다.
// identity의 권한 버전과 비활성 검사는 요청 처리 중 계정이 바뀔 때만 나와 HTTP로 재현할 수 없다
// (요청 시작의 계정 확인이 먼저 403을 낸다).
const rust = process.env.AX_RECORD_SIDE === "rust";
const PATH = "/api/attendance";
const TEAM = "/api/attendance/team";
const CODES = ["API-ATT-A", "API-ATT-B"];
const USERS = {
  manager: "api-att-manager",
  worker: "api-att-worker",
  outsider: "api-att-outsider",
  twin: "api-att-twin",
  seller: "api-att-seller",
  unlinked: "api-att-unlinked",
  self: "api-att-self",
};
const DENIED = "근태를 사용할 권한 또는 사원 연결을 확인하세요.";
const STALE = "타각 상태가 변경되었습니다. 기록을 확인하고 다시 시도하세요.";
const BAD_DAY = "오늘 또는 이전 날짜를 선택하세요.";
const BAD_PUNCH = "타각 요청을 확인하세요.";
const BAD_PAGE = "페이지를 확인하세요.";

const problem = z
  .object({ code: z.string(), message: z.string(), correlationId: z.uuid() })
  .strict();
const punch = z
  .object({
    id: z.uuid(),
    kind: z.enum(punchKinds),
    at: z.iso.datetime(),
    corrected: z.literal(true).optional(),
  })
  .strict() satisfies z.ZodType<Punch>;
const daily = {
  workedMinutes: z.number().int(),
  state: z.enum(["off", "working", "break"]),
  events: z.array(punch),
  carriedIn: z.boolean(),
};
const mine = z
  .object({
    ...daily,
    previousId: z.uuid().nullable(),
    date: z.iso.date(),
    asOf: z.iso.datetime(),
    isToday: z.boolean(),
    canPunch: z.boolean(),
  })
  .strict() satisfies z.ZodType<MyAttendance>;
const team = z
  .object({
    date: z.iso.date(),
    organization: z.string(),
    page: z.number().int(),
    hasNext: z.boolean(),
    rows: z.array(
      z
        .object({
          ...daily,
          employeeNo: z.string(),
          name: z.string(),
          pendingDate: z.iso.date().nullable(),
        })
        .strict(),
    ),
  })
  .strict() satisfies z.ZodType<TeamAttendance>;

let orgA: string;
let orgB: string;
const employees: Record<string, string> = {};
const clients: Record<keyof typeof USERS, Client> = {} as never;
const actors: Record<keyof typeof USERS, string> = {} as never;

async function call(
  c: Client,
  method: string,
  path: string,
  body?: unknown,
  headers?: Record<string, string>,
): Promise<ApiResponse> {
  const res = await (rust ? api.via("rust", c) : c).request(
    method,
    path,
    body,
    headers,
  );
  expectUpstream(res, path);
  return res;
}
const post = (c: Client, body: unknown, headers?: Record<string, string>) =>
  call(c, "POST", PATH, body, headers);
const get = (c: Client, query = "") =>
  call(c, "GET", query ? `${PATH}?${query}` : PATH);
const getTeam = (c: Client, query = "") =>
  call(c, "GET", query ? `${TEAM}?${query}` : TEAM);

function expectProblem(
  res: ApiResponse,
  status: number,
  code: string,
  message: string,
) {
  expect(res.status, JSON.stringify(res.body)).toBe(status);
  expect(problem.parse(res.body)).toMatchObject({ code, message });
}
function punched(res: ApiResponse) {
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return punch.parse(res.body);
}
function read(res: ApiResponse) {
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return mine.parse(res.body);
}
function roster(res: ApiResponse) {
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return team.parse(res.body);
}
const actorPunches = async (actor: string) =>
  (
    await db.query(
      `select count(*)::int as n from audit_events
        where actor_id = $1 and action = 'attendance.punch' and outcome = 'SUCCESS'`,
      [actor],
    )
  ).rows[0].n as number;

// 시험 조직의 타각, 정정, 시험 계정, 사원, 조직을 지운다. 이전 실행이 남긴 흔적도 지운다.
async function purge() {
  const orgs = (
    await db.query(`select id from organizations where code = any($1)`, [CODES])
  ).rows.map((r) => r.id as string);
  const people = `select id from employees where org_id = any($1)`;
  await db.query(
    `delete from attendance_punches where employee_id in (${people}) or org_id = any($1)`,
    [orgs],
  );
  await db.query(
    `delete from punch_corrections where employee_id in (${people})`,
    [orgs],
  );
  const names = Object.values(USERS);
  await db.query(
    `delete from app_users where issuer = 'local-password' and subject = any($1)`,
    [names],
  );
  await db.query(`delete from "user" where username = any($1)`, [names]);
  await db.query(`delete from employees where org_id = any($1)`, [orgs]);
  await db.query(`delete from organizations where id = any($1)`, [orgs]);
}

async function insertEmployee(orgId: string, employeeNo: string, name: string) {
  const { rows } = await db.query(
    `insert into employees (employee_no, name, org_id, hire_date)
     values ($1, $2, $3, '2021-01-01') returning id`,
    [employeeNo, name, orgId],
  );
  return rows[0].id as string;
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
  orgA = await org(CODES[0], "가상 근태 조직");
  orgB = await org(CODES[1], "가상 근태 타조직");
  employees.manager = await insertEmployee(orgA, "API-ATT-01", "가상 관리자");
  employees.worker = await insertEmployee(orgA, "API-ATT-02", "가상 근무자");
  employees.mover = await insertEmployee(orgA, "API-ATT-03", "가상 전입자");
  employees.seller = await insertEmployee(orgA, "API-ATT-04", "가상 영업");
  employees.outsider = await insertEmployee(orgB, "API-ATT-90", "가상 타조직");
  // 쪽 나누기(25건)를 보려고 같은 조직에 사원 24명을 더 둔다.
  await db.query(
    `insert into employees (employee_no, name, org_id, hire_date)
     select 'API-ATT-Z' || lpad(n::text, 2, '0'), '가상 채움 ' || n, $1, '2021-01-01'
     from generate_series(1, 24) as n`,
    [orgA],
  );
  const accounts: Record<
    keyof typeof USERS,
    [string, string, string, string | undefined]
  > = {
    manager: ["ORG_MANAGER", orgA, "ORG", employees.manager],
    worker: ["PURCHASE_REQUESTER", orgA, "SELF", employees.worker],
    outsider: ["PURCHASE_REQUESTER", orgB, "SELF", employees.outsider],
    // 같은 사원에 연결한 두 번째 계정. 타각 재전송은 계정까지 같아야 한다.
    twin: ["PURCHASE_REQUESTER", orgA, "SELF", employees.worker],
    // attendance.self가 없는 역할.
    seller: ["SALES_MANAGER", orgA, "ORG", employees.seller],
    // 사원 연결이 없는 계정.
    unlinked: ["PURCHASE_REQUESTER", orgA, "SELF", undefined],
    // attendance.team은 있으나 ALL, ORG 밖 범위.
    self: ["ORG_MANAGER", orgA, "SELF", employees.mover],
  };
  for (const key of Object.keys(USERS) as (keyof typeof USERS)[]) {
    const [role, orgId, dataScope, employeeId] = accounts[key];
    clients[key] = await api.createUser({
      username: USERS[key],
      role,
      orgId,
      dataScope,
      employeeId,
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
  it("동시 출근, 재전송과 감사, 퇴근 선행조건, 휴게, 타인/타조직 조회 경계를 지킨다", async () => {
    const { worker, manager, outsider } = clients;
    expectProblem(
      await post(worker, {
        requestId: randomUUID(),
        kind: "OUT",
        previousId: null,
      }),
      409,
      "CONFLICT",
      STALE,
    );
    const cmd = { requestId: randomUUID(), kind: "IN", previousId: null };
    const race = { "x-ax-test-race": "attendance-in" };
    const [first, second] = await Promise.all([
      post(worker, cmd, race),
      post(worker, cmd, race),
    ]);
    const a = punched(first);
    expect(second.body).toEqual(first.body);
    expect(a).toMatchObject({ id: cmd.requestId, kind: "IN" });
    expectProblem(
      await post(worker, { ...cmd, requestId: randomUUID() }),
      409,
      "CONFLICT",
      STALE,
    );
    expectProblem(
      await post(worker, { ...cmd, employeeId: employees.outsider }),
      422,
      "VALIDATION",
      BAD_PUNCH,
    );
    const breaks = await Promise.all(
      [randomUUID(), randomUUID()].map((requestId) =>
        post(
          worker,
          { requestId, kind: "BREAK", previousId: a.id },
          { "x-ax-test-race": "attendance-break" },
        ),
      ),
    );
    expect(breaks.map((r) => r.status).sort()).toEqual([200, 409]);
    expectProblem(
      breaks.find((r) => r.status === 409) as ApiResponse,
      409,
      "CONFLICT",
      STALE,
    );
    expectProblem(
      await post(worker, {
        requestId: randomUUID(),
        kind: "OUT",
        previousId: a.id,
      }),
      409,
      "CONFLICT",
      STALE,
    );
    const today = read(await get(worker));
    expect(today.events).toHaveLength(2);
    expect(today).toMatchObject({
      state: "break",
      isToday: true,
      canPunch: true,
      carriedIn: false,
      previousId: today.events[1].id,
    });
    expect(await actorPunches(actors.worker)).toBe(2);
    expectProblem(await getTeam(worker), 403, "FORBIDDEN", DENIED);
    const rows = roster(await getTeam(manager));
    expect(rows.rows.map((r) => r.employeeNo).slice(0, 4)).toEqual([
      "API-ATT-01",
      "API-ATT-02",
      "API-ATT-03",
      "API-ATT-04",
    ]);
    expect(
      rows.rows.find((r) => r.employeeNo === "API-ATT-02")?.events,
    ).toHaveLength(2);
    expect(read(await get(outsider)).events).toEqual([]);
    expectProblem(
      await get(worker, "date=9999-01-01"),
      422,
      "VALIDATION",
      BAD_DAY,
    );
  });

  it("서울 자정을 넘긴 기록을 조회일과 교차하는 구간만 합산한다", async () => {
    const id = randomUUID();
    const end = randomUUID();
    await db.query(
      `insert into attendance_punches (request_id, employee_id, actor_id, org_id, kind, previous_id, at)
       values ($1, $3, $4, $5, 'IN', null, '2025-05-01T23:45:10+09:00'),
              ($2, $3, $4, $5, 'OUT', $1, '2025-05-02T00:30:15+09:00')`,
      [id, end, employees.outsider, actors.outsider, orgB],
    );
    expect(read(await get(clients.outsider, "date=2025-05-01"))).toMatchObject({
      isToday: false,
      canPunch: false,
      workedMinutes: 14,
      state: "working",
      carriedIn: false,
      previousId: id,
    });
    expect(read(await get(clients.outsider, "date=2025-05-02"))).toMatchObject({
      isToday: false,
      canPunch: false,
      workedMinutes: 30,
      state: "off",
      carriedIn: true,
      events: [{ id: end, kind: "OUT" }],
      previousId: end,
    });
    // 기록 이전 날짜는 직전 타각이 없다.
    expect(read(await get(clients.outsider, "date=2025-04-30"))).toMatchObject({
      workedMinutes: 0,
      state: "off",
      carriedIn: false,
      events: [],
      previousId: null,
    });
  });
});

describe("타각 멱등과 체인", () => {
  it("같은 요청 ID는 저장한 타각, 다른 종류, 직전 ID, 계정은 409다", async () => {
    const { outsider, twin, worker } = clients;
    const last = read(await get(outsider));
    const cmd = {
      requestId: randomUUID(),
      kind: "IN",
      previousId: last.previousId,
    };
    const stored = punched(await post(outsider, cmd));
    const before = await actorPunches(actors.outsider);
    // 대문자 요청 ID도 SQL uuid 비교로 같은 행을 찾고, 응답 id는 DB의 소문자다.
    expect(
      punched(
        await post(outsider, {
          ...cmd,
          requestId: cmd.requestId.toUpperCase(),
        }),
      ),
    ).toEqual(stored);
    expect((await post(outsider, cmd)).body).toEqual(stored);
    for (const changed of [
      { ...cmd, kind: "OUT" },
      { ...cmd, previousId: randomUUID() },
      { ...cmd, previousId: null },
    ])
      expectProblem(await post(outsider, changed), 409, "CONFLICT", STALE);
    expect(await actorPunches(actors.outsider)).toBe(before);
    // 직전 ID는 DB 값(소문자)과 문자열로 비교한다. 대문자는 409다.
    expectProblem(
      await post(outsider, {
        requestId: randomUUID(),
        kind: "OUT",
        previousId: stored.id.toUpperCase(),
      }),
      409,
      "CONFLICT",
      STALE,
    );
    const out = punched(
      await post(outsider, {
        requestId: randomUUID(),
        kind: "OUT",
        previousId: stored.id,
      }),
    );
    expect(out.kind).toBe("OUT");
    // 같은 사원의 다른 계정이 보낸 같은 요청 ID는 409다.
    const mine = read(await get(worker));
    const own = {
      requestId: randomUUID(),
      kind: "RESUME",
      previousId: mine.previousId,
    };
    punched(await post(worker, own));
    expectProblem(await post(twin, own), 409, "CONFLICT", STALE);
    // 휴게 뒤 복귀, 퇴근, 출근 체인.
    const resumed = read(await get(twin));
    expect(resumed).toMatchObject({
      state: "working",
      previousId: own.requestId,
    });
    for (const kind of ["IN", "RESUME"]) {
      expectProblem(
        await post(twin, {
          requestId: randomUUID(),
          kind,
          previousId: own.requestId,
        }),
        409,
        "CONFLICT",
        STALE,
      );
    }
    const off = punched(
      await post(twin, {
        requestId: randomUUID(),
        kind: "OUT",
        previousId: own.requestId,
      }),
    );
    expect(read(await get(worker))).toMatchObject({
      state: "off",
      previousId: off.id,
    });
  });

  it("퇴직 사원은 새 타각이 403이고 이미 저장한 요청은 그대로 돌려준다", async () => {
    const { outsider } = clients;
    const last = read(await get(outsider));
    const cmd = {
      requestId: randomUUID(),
      kind: "IN",
      previousId: last.previousId,
    };
    const stored = punched(await post(outsider, cmd));
    await db.query(`update employees set status = 'RETIRED' where id = $1`, [
      employees.outsider,
    ]);
    try {
      expect((await post(outsider, cmd)).body).toEqual(stored);
      expectProblem(
        await post(outsider, {
          requestId: randomUUID(),
          kind: "OUT",
          previousId: stored.id,
        }),
        403,
        "FORBIDDEN",
        DENIED,
      );
      expect(read(await get(outsider))).toMatchObject({
        isToday: true,
        canPunch: false,
        state: "working",
      });
    } finally {
      await db.query(`update employees set status = 'ACTIVE' where id = $1`, [
        employees.outsider,
      ]);
    }
  });
});

describe("권한과 사원 연결", () => {
  it("권한, 사원 연결, 사원 조직, 삭제 사원, 팀 범위가 맞지 않으면 403이다", async () => {
    const body = { requestId: randomUUID(), kind: "IN", previousId: null };
    for (const c of [clients.seller, clients.unlinked]) {
      expectProblem(await get(c), 403, "FORBIDDEN", DENIED);
      expectProblem(await post(c, body), 403, "FORBIDDEN", DENIED);
      expectProblem(await getTeam(c), 403, "FORBIDDEN", DENIED);
    }
    expectProblem(await getTeam(clients.self), 403, "FORBIDDEN", DENIED);
    expect(read(await get(clients.self)).events).toEqual([]);
    // 계정 조직과 사원 조직이 다르면 403이다.
    await db.query(`update app_users set org_id = $1 where id = $2`, [
      orgB,
      actors.self,
    ]);
    try {
      expectProblem(await get(clients.self), 403, "FORBIDDEN", DENIED);
    } finally {
      await db.query(`update app_users set org_id = $1 where id = $2`, [
        orgA,
        actors.self,
      ]);
    }
    // 삭제한 사원은 403이다.
    await db.query(`update employees set deleted_at = now() where id = $1`, [
      employees.mover,
    ]);
    try {
      expectProblem(await get(clients.self), 403, "FORBIDDEN", DENIED);
      expectProblem(await post(clients.self, body), 403, "FORBIDDEN", DENIED);
    } finally {
      await db.query(`update employees set deleted_at = null where id = $1`, [
        employees.mover,
      ]);
    }
    expectProblem(
      await get(api.anonymous()),
      401,
      "UNAUTHENTICATED",
      "로그인이 필요합니다",
    );
    expectProblem(
      await getTeam(api.anonymous()),
      401,
      "UNAUTHENTICATED",
      "로그인이 필요합니다",
    );
  });
});

describe("요청 검사", () => {
  it("요청 출처, JSON, 인증을 본문 검사보다 먼저 확인한다", async () => {
    expectProblem(
      await post(clients.worker, null, { origin: "http://elsewhere.test" }),
      403,
      "FORBIDDEN",
      "허용되지 않은 요청 출처입니다",
    );
    expectProblem(
      await post(clients.worker, {}, { "content-type": "text/plain" }),
      422,
      "VALIDATION",
      "JSON 요청이 필요합니다",
    );
    expectProblem(
      await post(api.anonymous(), null),
      401,
      "UNAUTHENTICATED",
      "로그인이 필요합니다",
    );
  });

  it("타각 본문 오류는 권한 확인 전 세부 없는 422다", async () => {
    const id = randomUUID();
    const bodies: unknown[] = [
      null,
      [],
      "IN",
      {},
      { requestId: id, kind: "IN" },
      { requestId: id, kind: "in", previousId: null },
      { requestId: "x", kind: "IN", previousId: null },
      { requestId: id, kind: "IN", previousId: "x" },
      { requestId: id, kind: "IN", previousId: null, extra: 1 },
      { requestId: 1, kind: null, previousId: 2 },
    ];
    for (const body of bodies)
      for (const c of [clients.worker, clients.seller]) {
        const res = await post(c, body);
        expectProblem(res, 422, "VALIDATION", BAD_PUNCH);
        expect(res.body).not.toHaveProperty("issues");
      }
    expectProblem(
      await post(clients.worker, new RawBody('{"requestId":')),
      422,
      "VALIDATION",
      BAD_PUNCH,
    );
  });

  it("날짜와 쪽 번호 오류는 422다", async () => {
    for (const query of [
      "date=2026-02-30",
      "date=x",
      "date=",
      "date=9998-12-31",
      "date=2026-1-01",
    ])
      expectProblem(
        await get(clients.worker, query),
        422,
        "VALIDATION",
        BAD_DAY,
      );
    for (const query of [
      "page=0",
      "page=abc",
      "page=1.5",
      "page=100001",
      "page=",
      "page=-1",
      "page=Infinity",
    ])
      expectProblem(
        await getTeam(clients.manager, query),
        422,
        "VALIDATION",
        BAD_PAGE,
      );
    // 쪽 번호가 먼저, 날짜가 나중이다(쪽 번호는 트랜잭션 전에 검사한다).
    expectProblem(
      await getTeam(clients.manager, "page=0&date=x"),
      422,
      "VALIDATION",
      BAD_PAGE,
    );
    expectProblem(
      await getTeam(clients.worker, "page=0"),
      422,
      "VALIDATION",
      BAD_PAGE,
    );
    expectProblem(
      await getTeam(clients.manager, "date=x"),
      422,
      "VALIDATION",
      BAD_DAY,
    );
    // 같은 이름이 여럿이면 첫 값을 쓴다.
    expect(read(await get(clients.worker, "date=2025-01-01&date=x")).date).toBe(
      "2025-01-01",
    );
  });
});

describe("팀 근태", () => {
  it("쪽 번호, 정정 대기일, 전 소속 기록의 구간 끊기를 보여 준다", async () => {
    const day = "2025-06-02";
    const ids = Array.from({ length: 5 }, () => randomUUID());
    // 전 소속(orgB) 출근 09:00, 퇴근 10:00, 현 소속 출근 11:00, 휴게 12:00. 전날 전 소속 출근은 이어받지 않는다.
    await db.query(
      `insert into attendance_punches (request_id, employee_id, actor_id, org_id, kind, previous_id, at)
       values ($1, $6, $7, $9, 'IN', null, '2025-06-01T20:00:00+09:00'),
              ($2, $6, $7, $9, 'OUT', $1, '2025-06-02T09:00:00+09:00'),
              ($3, $6, $7, $9, 'IN', $2, '2025-06-02T09:30:00+09:00'),
              ($4, $6, $7, $8, 'OUT', $3, '2025-06-02T11:00:00+09:00'),
              ($5, $6, $7, $8, 'IN', $4, '2025-06-02T11:15:00+09:00')`,
      [...ids, employees.mover, actors.self, orgA, orgB],
    );
    await db.query(
      `insert into punch_corrections (id, employee_id, org_id, day, reason, entries, requested_by)
       values ($1, $2, $3, '2025-06-03', '가상 정정', '[]', $4),
              ($5, $2, $3, '2025-06-02', '가상 정정', '[]', $4)`,
      [randomUUID(), employees.mover, orgA, actors.self, randomUUID()],
    );
    const first = roster(await getTeam(clients.manager, `date=${day}`));
    expect(first).toMatchObject({
      date: day,
      organization: "가상 근태 조직",
      page: 1,
      hasNext: true,
    });
    expect(first.rows).toHaveLength(25);
    const mover = first.rows.find((r) => r.employeeNo === "API-ATT-03");
    expect(mover).toMatchObject({
      name: "가상 전입자",
      pendingDate: "2025-06-02",
      carriedIn: false,
      state: "working",
      // 현 소속 11:15 출근부터 자정까지. 전 소속 09:30~11:00 구간은 넣지 않는다.
      workedMinutes: 765,
    });
    expect(mover?.events.map((e) => e.id)).toEqual([ids[3], ids[4]]);
    const second = roster(await getTeam(clients.manager, `date=${day}&page=2`));
    expect(second).toMatchObject({ page: 2, hasNext: false });
    expect(second.rows.map((r) => r.employeeNo)).toEqual([
      "API-ATT-Z22",
      "API-ATT-Z23",
      "API-ATT-Z24",
    ]);
    expect(
      roster(await getTeam(clients.manager, `page=+0x3&date=${day}`)),
    ).toMatchObject({ page: 3, hasNext: false, rows: [] });
    // 본인 조회는 소속과 상관없이 모든 기록을 합산한다.
    const own = read(await get(clients.self, `date=${day}`));
    expect(own).toMatchObject({
      carriedIn: true,
      state: "working",
      previousId: ids[4],
    });
    expect(own.events.map((e) => e.id)).toEqual(ids.slice(1));
  });
});
