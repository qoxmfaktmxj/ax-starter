import { createHash, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import {
  nationalHolidayBlocks,
  nationalHolidayCategories,
  nationalHolidayCommand,
  nationalHolidayQuery,
  nationalHolidayStatuses,
  type NationalHolidayPreview,
  type NationalHolidayResult,
} from "../../packages/contracts/national-holidays";
import { workCalendarKinds } from "../../packages/contracts/day-work";
import { nationalHolidayDataset } from "../../packages/core/national-holidays";
import {
  api,
  type ApiResponse,
  type Client,
  db,
  expectUpstream,
  RawBody,
} from "./harness";

// tests/integration/national-holidays.test.ts를 HTTP로 옮긴 시험(모듈 계획 0.6절).
// 로그인은 언제나 Caddy를 거친다. AX_RECORD_SIDE=rust면 /api/attendance/calendar 아래 경로만 같은 쿠키로
// api:8081에 직접 보낸다. 원본의 임의 issuer 계정은 api.createUser로, 조직 코드와 사번, 휴가 정책 코드는
// next와 rust 기록이 같도록 고정 값으로 바꿨다.
const rust = process.env.AX_RECORD_SIDE === "rust";
const PATH = "/api/attendance/calendar/national-holidays";
const CALENDAR = "/api/attendance/calendar";
const CODES = ["API-NHOL-A", "API-NHOL-B"];
const POLICY = "APINHOL";
const USERS = {
  admin: "api-nhol-admin",
  manager: "api-nhol-manager",
  staff: "api-nhol-staff",
};
const OPERATION = "attendance.calendar.national";
const version = nationalHolidayDataset.version;
const NO_GRANT = "이 작업을 수행할 권한이 없습니다.";
const MISSING = "관리할 조직을 찾을 수 없습니다.";
const NO_DATA = "해당 연도의 국가 공휴일 데이터가 없습니다.";
const DATASET = "국가 공휴일 데이터 버전이 바뀌었습니다. 다시 미리 보세요.";
const CHANGED = "미리 본 뒤 달력이 바뀌었습니다. 다시 미리 보세요.";
const REUSED = "같은 요청 ID의 내용이 다릅니다.";

const problem = z
  .object({ code: z.string(), message: z.string(), correlationId: z.uuid() })
  .strict();
const counts = z
  .object(
    Object.fromEntries(
      nationalHolidayStatuses.map((s) => [s, z.number().int()]),
    ) as Record<(typeof nationalHolidayStatuses)[number], z.ZodNumber>,
  )
  .strict();
const preview = z
  .object({
    datasetVersion: z.string(),
    year: z.number().int(),
    years: z.array(z.number().int()),
    gaps: z.array(z.string()),
    orgId: z.uuid().nullable(),
    organizations: z.array(
      z.object({ id: z.uuid(), name: z.string() }).strict(),
    ),
    rows: z.array(
      z
        .object({
          orgId: z.uuid(),
          orgName: z.string(),
          date: z.iso.date(),
          name: z.string(),
          category: z.enum(nationalHolidayCategories).nullable(),
          status: z.enum(nationalHolidayStatuses),
          existing: z
            .object({
              kind: z.enum(workCalendarKinds),
              name: z.string(),
              source: z.string(),
            })
            .strict()
            .optional(),
          blocks: z.array(z.enum(nationalHolidayBlocks)).optional(),
        })
        .strict(),
    ),
    counts,
    version: z.string().regex(/^[0-9a-f]{64}$/),
  })
  .strict() satisfies z.ZodType<NationalHolidayPreview>;
const result = z
  .object({
    id: z.uuid(),
    datasetVersion: z.string(),
    counts,
    markIds: z.array(z.uuid()),
  })
  .strict() satisfies z.ZodType<NationalHolidayResult>;

let orgA: string;
let orgB: string;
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
  const res = await (rust ? api.via("rust", c) : c).request(
    method,
    path,
    body,
    headers,
  );
  expectUpstream(res, path);
  return res;
}
const get = (c: Client, query: Record<string, string> = {}) => {
  const q = new URLSearchParams(query).toString();
  return call(c, "GET", q ? `${PATH}?${q}` : PATH);
};
const apply = (c: Client, body: unknown, headers?: Record<string, string>) =>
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
async function previewOf(c: Client, query: Record<string, string>) {
  const res = await get(c, query);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return preview.parse(res.body);
}
function applied(res: ApiResponse) {
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return result.parse(res.body);
}
const statusOf = (p: NationalHolidayPreview, date: string) =>
  p.rows.find((row) => row.date === date && row.orgId === orgA);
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

// 시험 조직의 달력, 마감, 급여, 휴가, 명령 결과, 시험 계정, 사원, 조직을 지운다.
async function purge() {
  const orgs = (
    await db.query(`select id from organizations where code = any($1)`, [CODES])
  ).rows.map((r) => r.id as string);
  const names = Object.values(USERS);
  await db.query(
    `delete from leave_requests where org_id = any($1) or policy_id in (
       select id from leave_policies where year = 2026 and code = $2)`,
    [orgs, POLICY],
  );
  await db.query(`delete from leave_policies where year = 2026 and code = $1`, [
    POLICY,
  ]);
  await db.query(`delete from payroll_runs where org_id = any($1)`, [orgs]);
  await db.query(`delete from day_work_closures where org_id = any($1)`, [
    orgs,
  ]);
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
  orgA = await org(CODES[0], "가상 공휴일 조직 A");
  orgB = await org(CODES[1], "가상 공휴일 조직 B");
  const accounts: Record<keyof typeof USERS, [string, string, string, string]> =
    {
      admin: ["HR_ADMIN", orgA, "ALL", "API-NHOL-01"],
      manager: ["ORG_MANAGER", orgB, "ORG", "API-NHOL-02"],
      staff: ["PURCHASE_REQUESTER", orgA, "SELF", "API-NHOL-03"],
    };
  for (const key of Object.keys(USERS) as (keyof typeof USERS)[]) {
    const [role, orgId, dataScope, employeeNo] = accounts[key];
    employees[key] = (
      await db.query(
        `insert into employees (employee_no, name, org_id, hire_date)
         values ($1, '가상 사원', $2, '2020-01-01') returning id`,
        [employeeNo, orgId],
      )
    ).rows[0].id;
    clients[key] = await api.createUser({
      username: USERS[key],
      role,
      orgId,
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
  await db.query(
    `insert into work_calendar_days (org_id, date, kind, name, source, saved_by)
     values ($1, '2026-03-01', 'HOLIDAY', '가상 창립 휴무', 'MANUAL', $2),
            ($1, '2026-10-09', 'WORKDAY', '가상 대체 근무', 'MANUAL', $2),
            ($1, '2026-07-01', 'HOLIDAY', '가상 이전 데이터셋 휴일', 'KR-2026.01.01', $2)`,
    [orgA, actors.admin],
  );
  await db.query(
    `insert into day_work_closures (org_id, employee_id, month, days, version, closed_by)
     values ($1, $2, '2026-05', '[]', '가상 마감', $3)`,
    [orgA, employees.staff, actors.admin],
  );
  await db.query(
    `insert into payroll_runs (org_id, employee_id, month, snapshot, finalized_at)
     values ($1, $2, '2026-08', '{}', now())`,
    [orgA, employees.staff],
  );
  const policyId = (
    await db.query(
      `insert into leave_policies (year, code, name, unit)
       values (2026, $1, '가상 휴가', 30) returning id`,
      [POLICY],
    )
  ).rows[0].id;
  await db.query(
    `insert into leave_requests (policy_id, employee_id, org_id, actor_id, leave_date, start, "end", minutes, segments, reason)
     values ($1, $2, $3, $4, '2026-12-25', '09:00', '18:00', 480, '[]', '가상 휴가')`,
    [policyId, employees.staff, orgA, actors.staff],
  );
});

afterAll(async () => {
  await purge();
  await api.cleanup();
});

describe("원본 흐름", () => {
  it("권한과 조직 범위를 서비스에서 판정한다", async () => {
    const before = await audits();
    expectProblem(
      await get(clients.staff, { year: "2026", orgId: orgA }),
      403,
      "FORBIDDEN",
      NO_GRANT,
    );
    expectProblem(
      await apply(clients.staff, {
        requestId: randomUUID(),
        year: 2026,
        orgId: orgA,
        datasetVersion: version,
        version: "0".repeat(64),
      }),
      403,
      "FORBIDDEN",
      NO_GRANT,
    );
    expectProblem(
      await get(clients.manager, { year: "2026", orgId: orgA }),
      404,
      "NOT_FOUND",
      MISSING,
    );
    expectProblem(
      await get(clients.manager, { year: "2031" }),
      422,
      "VALIDATION",
      NO_DATA,
    );
    expectProblem(
      await apply(clients.manager, {
        requestId: randomUUID(),
        year: 2031,
        orgId: null,
        datasetVersion: version,
        version: "0".repeat(64),
      }),
      422,
      "VALIDATION",
      NO_DATA,
    );
    expectProblem(
      await apply(clients.manager, {
        requestId: randomUUID(),
        year: 2026,
        orgId: orgA,
        datasetVersion: version,
        version: "0".repeat(64),
      }),
      404,
      "NOT_FOUND",
      MISSING,
    );
    expect(delta(before, await audits())).toEqual({ DENIED: 2, FAILED: 1 });
  });

  it("추가/이미 있음/충돌/마감을 미리 보고 한 번에 반영하며 같은 데이터셋 재반영은 아무것도 추가하지 않는다", async () => {
    const owner = clients.admin;
    const before = await audits();
    const first = await previewOf(owner, { year: "2026", orgId: orgA });
    expect(first).toMatchObject({
      datasetVersion: version,
      year: 2026,
      years: [2026, 2027],
      orgId: orgA,
    });
    expect(first.counts).toEqual({
      ADD: 13,
      EXISTS: 1,
      CONFLICT: 1,
      BLOCKED: 7,
      STALE: 1,
    });
    expect(statusOf(first, "2026-03-01")).toMatchObject({
      status: "EXISTS",
      existing: { kind: "HOLIDAY", name: "가상 창립 휴무", source: "MANUAL" },
    });
    expect(statusOf(first, "2026-10-09")?.status).toBe("CONFLICT");
    expect(statusOf(first, "2026-07-01")).toMatchObject({
      status: "STALE",
      existing: { source: "KR-2026.01.01" },
    });
    expect(statusOf(first, "2026-05-05")).toMatchObject({
      status: "BLOCKED",
      blocks: ["CLOSED"],
    });
    expect(statusOf(first, "2026-08-17")?.blocks).toEqual(["PAYROLL"]);
    expect(statusOf(first, "2026-12-25")?.blocks).toEqual(["LEAVE"]);
    // 같은 이름이 여러 번 오면 마지막 값을 쓴다.
    const last = await call(
      owner,
      "GET",
      `${PATH}?year=2027&orgId=${orgA}&year=2026`,
    );
    expect(preview.parse(last.body).version).toBe(first.version);

    const all = await previewOf(owner, { year: "2026" });
    expect(all.orgId).toBeNull();
    expect(all.rows.some((row) => row.orgId === orgB)).toBe(true);

    const command = {
      requestId: randomUUID(),
      year: 2026,
      orgId: orgA,
      datasetVersion: version,
      version: first.version,
    };
    expectProblem(
      await apply(owner, { ...command, datasetVersion: "KR-2000.01.01" }),
      409,
      "WORK_CONFLICT",
      DATASET,
    );
    expectProblem(
      await apply(owner, {
        ...command,
        requestId: randomUUID(),
        version: "0".repeat(64),
      }),
      409,
      "WORK_CONFLICT",
      CHANGED,
    );
    const requests = [command, { ...command, requestId: randomUUID() }];
    const race = { "x-ax-test-race": "national-holidays-apply" };
    const contenders = await Promise.all(
      requests.map((input) => apply(owner, input, race)),
    );
    expect(contenders.map((r) => r.status).sort()).toEqual([200, 409]);
    expectProblem(
      contenders.find((r) => r.status === 409) as ApiResponse,
      409,
      "WORK_CONFLICT",
      CHANGED,
    );
    const won = contenders.findIndex((r) => r.status === 200);
    const winner = requests[won];
    const done = applied(await apply(owner, winner));
    expect(done).toEqual(applied(contenders[won]));
    expect(done.id).toBe(winner.requestId);
    expect(done.counts.ADD).toBe(13);
    expect(done.markIds).toHaveLength(13);
    expect(done.datasetVersion).toBe(version);
    expectProblem(
      await apply(owner, { ...winner, year: 2027 }),
      409,
      "IDEMPOTENCY_KEY_REUSED",
      REUSED,
    );

    const { rows: marks } = await db.query(
      `select id, date::text as date, kind, name, source, row_version
         from work_calendar_days where org_id = $1 order by date`,
      [orgA],
    );
    expect(marks).toHaveLength(16);
    expect(marks.find((m) => m.date === "2026-02-17")).toMatchObject({
      kind: "HOLIDAY",
      name: "설날",
      source: version,
    });
    expect(marks.find((m) => m.date === "2026-03-01")).toMatchObject({
      name: "가상 창립 휴무",
      source: "MANUAL",
      row_version: 1,
    });
    expect(marks.find((m) => m.date === "2026-10-09")?.kind).toBe("WORKDAY");
    expect(marks.some((m) => m.date === "2026-05-05")).toBe(false);

    const again = await previewOf(owner, { year: "2026", orgId: orgA });
    expect(again.counts).toMatchObject({ ADD: 0, EXISTS: 14 });
    const repeat = applied(
      await apply(owner, {
        ...command,
        requestId: randomUUID(),
        version: again.version,
      }),
    );
    expect(repeat.counts.ADD).toBe(0);
    expect(repeat.markIds).toEqual([]);

    // 데이터셋 항목을 수동으로 고치면 수동 항목이 되어 이후 반영에서 덮어쓰지 않는다.
    const seollal = marks.find((m) => m.date === "2026-02-17");
    const edit = await call(owner, "POST", CALENDAR, {
      requestId: randomUUID(),
      orgId: orgA,
      date: "2026-02-17",
      kind: "HOLIDAY",
      name: "가상 설날 휴무",
      rowVersion: seollal.row_version,
    });
    expect(edit.status, JSON.stringify(edit.body)).toBe(200);
    const edited = await previewOf(owner, { year: "2026", orgId: orgA });
    expect(statusOf(edited, "2026-02-17")?.existing).toEqual({
      kind: "HOLIDAY",
      name: "가상 설날 휴무",
      source: "MANUAL",
    });
    // 성공 2건. 실패는 데이터셋 409, 미리 보기 409 두 번, 재사용 409다.
    expect(delta(before, await audits())).toEqual({ SUCCESS: 2, FAILED: 4 });
  });

  it("소속 관리자는 조직을 비우면 자기 조직 범위에만 반영한다", async () => {
    const leader = clients.manager;
    const own = await previewOf(leader, { year: "2027" });
    expect(own.organizations.map((org) => org.id)).toEqual([orgB]);
    expect(own.orgId).toBeNull();
    expect(own.counts.ADD).toBe(24);
    const done = applied(
      await apply(leader, {
        requestId: randomUUID(),
        year: 2027,
        orgId: null,
        datasetVersion: version,
        version: own.version,
      }),
    );
    expect(done.counts.ADD).toBe(24);
    const { rows } = await db.query(
      `select org_id from work_calendar_days
        where org_id = any($1) and source = $2`,
      [[orgA, orgB], version],
    );
    expect(rows.filter((row) => row.org_id === orgB)).toHaveLength(24);
    // 2026년 반영 13건 중 설날은 수동 수정으로 MANUAL이 됐다. 2027년은 반영하지 않았다.
    expect(rows.filter((row) => row.org_id === orgA)).toHaveLength(12);
  });
});

describe("요청 검사", () => {
  it("요청 출처, JSON, 인증을 본문 검사보다 먼저 확인한다", async () => {
    expectProblem(
      await apply(clients.admin, null, { origin: "http://elsewhere.test" }),
      403,
      "FORBIDDEN",
      "허용되지 않은 요청 출처입니다",
    );
    expectProblem(
      await apply(clients.admin, {}, { "content-type": "text/plain" }),
      422,
      "VALIDATION",
      "JSON 요청이 필요합니다",
    );
    for (const res of [
      await apply(api.anonymous(), null),
      await get(api.anonymous(), { year: "2026" }),
    ])
      expectProblem(res, 401, "UNAUTHENTICATED", "로그인이 필요합니다");
  });

  it("조회 조건 오류는 권한 확인 전 Zod 422다", async () => {
    const queries: Record<string, string>[] = [
      {},
      { year: "" },
      { year: "abc" },
      { year: "1899" },
      { year: "9999" },
      { year: "2026.5" },
      { year: "2026", orgId: "x" },
      { year: "2026", page: "1" },
    ];
    for (const query of queries) {
      expectZod(await get(clients.admin, query), nationalHolidayQuery, query);
      expectZod(await get(clients.staff, query), nationalHolidayQuery, query);
    }
    // 숫자 문자열 변환은 Number()와 같다.
    for (const year of [" 2026 ", "0x7EA", "2026.0", "2.026e3"])
      expect((await previewOf(clients.admin, { year, orgId: orgA })).year).toBe(
        2026,
      );
  });

  it("본문 오류는 권한 확인 전 Zod 422이고 감사를 남기지 않는다", async () => {
    const base = {
      requestId: randomUUID(),
      year: 2026,
      orgId: orgA,
      datasetVersion: version,
      version: "0".repeat(64),
    };
    const bodies: unknown[] = [
      null,
      [],
      {},
      { ...base, requestId: "x" },
      { ...base, year: "x" },
      { ...base, year: 1899 },
      { ...base, year: null },
      { ...base, year: true },
      { ...base, year: [] },
      { ...base, year: [2026, 2027] },
      { ...base, year: {} },
      { ...base, orgId: undefined },
      { ...base, orgId: "x" },
      { ...base, datasetVersion: "" },
      { ...base, datasetVersion: "K".repeat(41) },
      { ...base, version: "0".repeat(63) },
      { ...base, version: "0".repeat(65) },
      { ...base, version: 1 },
      { ...base, memo: "버림" },
    ];
    const before = await audits();
    for (const body of bodies) {
      expectZod(await apply(clients.admin, body), nationalHolidayCommand, body);
      expectZod(await apply(clients.staff, body), nationalHolidayCommand, body);
    }
    expectZod(
      await apply(clients.admin, new RawBody('{"year":')),
      nationalHolidayCommand,
      null,
    );
    expect(await audits()).toEqual(before);
  });
});

// 모듈 계획 0.6절 멱등 사례. attendance.calendar.national의 해시 입력은 nationalHolidayCommand.parse(body)
// 전체다(national-holidays.ts:195, :207). (1) nullable orgId는 생략이 422이고 null은 다른 해시다.
// (2) 배열, (3) .default(), (5) 중첩 배열은 스키마에 없다. (4) year의 z.coerce.number()는 숫자 문자열과 숫자가
// 같은 해시다. 정의 밖 키는 strictObject라 422다. (6) Next와 Rust 동시 요청은 command-handoff.test.ts가 본다.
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
      .update(JSON.stringify(nationalHolidayCommand.parse(body)))
      .digest("hex");

  it("attendance.calendar.national: 같은 해시는 저장 결과, 다른 해시는 409", async () => {
    const before = await audits();
    const seen = await previewOf(clients.admin, { year: "2027", orgId: orgA });
    expect(seen.counts.ADD).toBe(24);
    const body = {
      requestId: randomUUID(),
      year: 2027,
      orgId: orgA,
      datasetVersion: version,
      version: seen.version,
    };
    const first = await apply(clients.admin, body);
    expect(applied(first).markIds).toHaveLength(24);
    expect(await stored(body.requestId)).toEqual([digest(body)]);
    const { requestId, year, orgId, datasetVersion } = body;
    for (const same of [
      { ...body, year: "2027" },
      { ...body, year: " 2027\n" },
      { version: body.version, datasetVersion, orgId, year, requestId },
    ])
      expect((await apply(clients.admin, same)).body).toEqual(first.body);
    for (const other of [
      { ...body, orgId: null },
      { ...body, version: "f".repeat(64) },
    ])
      expectProblem(
        await apply(clients.admin, other),
        409,
        "IDEMPOTENCY_KEY_REUSED",
        REUSED,
      );
    for (const invalid of [
      { ...body, orgId: undefined },
      { ...body, memo: "버림" },
    ])
      expectZod(
        await apply(clients.admin, invalid),
        nationalHolidayCommand,
        invalid,
      );
    // 조직은 명령 조회 전에 문자열로 고른다. 대문자 조직 id는 404다.
    expectProblem(
      await apply(clients.admin, { ...body, orgId: orgA.toUpperCase() }),
      404,
      "NOT_FOUND",
      MISSING,
    );
    // 대문자 요청 ID는 다른 키다. 결과 id는 받은 문자열 그대로다.
    const upper = {
      ...body,
      requestId: randomUUID().toUpperCase(),
      version: (await previewOf(clients.admin, { year: "2027", orgId: orgA }))
        .version,
    };
    const shouted = applied(await apply(clients.admin, upper));
    expect(shouted).toMatchObject({ id: upper.requestId, markIds: [] });
    expect(delta(before, await audits())).toEqual({
      SUCCESS: 2,
      FAILED: 2,
      DENIED: 1,
    });
  });
});
