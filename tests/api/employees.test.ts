import { createHash, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import {
  batchSaveRequest,
  employeeQuery,
  employeeStatuses,
} from "../../packages/contracts/employees";
import {
  api,
  type ApiResponse,
  type Client,
  db,
  expectUpstream,
  RawBody,
} from "./harness";

// 사원 상세, 목록 조회, 일괄 저장(GET /api/employees/[id], POST /api/employees/query, POST /api/employees/batch).
// tests/integration/employees.test.ts를 HTTP로 옮겼다(원본은 Task 10.4까지 둔다). 원본의 fixture 계정(ADMIN_ID,
// MANAGER_ID)은 같은 역할의 시드 계정(읽기)과 api.createUser 계정(쓰기)으로 바꿨다. 쓰기 계정은 시험 전용 조직
// API-EMP에 두어 시드 사원을 바꾸지 않는다. 원본의 "감사 행은 추가만 된다"는 Service 호출이 없는 DB 시험이라
// 옮기지 않았다. 로그인은 언제나 Caddy를 거친다. AX_RECORD_SIDE=rust면 사원 경로만 같은 쿠키로 api:8081에 보낸다.
// 기록 비교(api:diff)를 위해 사번, 이름, 행 키는 실행마다 같은 값을 쓰고 끝나면 지운다.
const rust = process.env.AX_RECORD_SIDE === "rust";
const ORG_CODE = "API-EMP";
const OTHER_CODE = "API-EMP-B";
const CAP_CODE = "API-EMP-CAP";
const OTHER_ORG_EMPLOYEE = "00000000-0000-4000-8000-000000000013";
const SEED_E001 = "00000000-0000-4000-8000-000000000001";
const SEED_E003 = "00000000-0000-4000-8000-000000000003";
const NO_PREFIX = "ZT-";
const USERS = {
  admin: "api-emp-admin",
  manager: "api-emp-manager",
  self: "api-emp-self",
  noScope: "api-emp-noscope",
  reader: "api-emp-reader",
};
const CHANGED = "권한이 변경되었습니다";
const REUSED = "같은 요청 ID에 다른 내용이 있습니다";

const problem = z
  .object({ code: z.string(), message: z.string(), correlationId: z.uuid() })
  .strict();
// EmployeeRow(packages/contracts/employees.ts). email, monthlySalary는 필드 권한이 없으면 키가 없고
// retiredOn은 값이 있을 때만 있다.
const employeeRow = z
  .object({
    id: z.uuid(),
    employeeNo: z.string(),
    name: z.string(),
    orgId: z.uuid(),
    orgName: z.string(),
    position: z.string(),
    hireDate: z.iso.date(),
    status: z.enum(employeeStatuses),
    retiredOn: z.iso.date().optional(),
    email: z.string().optional(),
    monthlySalary: z.string().nullable().optional(),
    rowVersion: z.number().int(),
  })
  .strict();
const page = z
  .object({
    rows: z.array(employeeRow),
    cappedCount: z.number().int(),
    countCapped: z.boolean(),
  })
  .strict();
const saved = z
  .object({
    ok: z.literal(true),
    idMap: z.array(
      z.object({ clientRowId: z.string(), rowId: z.uuid() }).strict(),
    ),
    versions: z.array(
      z.object({ rowId: z.uuid(), rowVersion: z.number().int() }).strict(),
    ),
  })
  .strict();
const rejected = z
  .object({
    ok: z.literal(false),
    rowErrors: z.array(
      z
        .object({
          rowKey: z.string(),
          field: z.string().optional(),
          message: z.string(),
        })
        .strict(),
    ),
    conflicts: z.array(
      z.object({ rowId: z.uuid(), currentVersion: z.number().int() }).strict(),
    ),
  })
  .strict();

let org: string;
let otherOrg: string;
let selfEmployee: string;
let retired: string;
let admin: Client;
let manager: Client;
let buyer: Client;
const clients: Record<keyof typeof USERS, Client> = {} as never;
const ids: Record<keyof typeof USERS | "hrAdmin" | "orgManager", string> =
  {} as never;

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
const detail = (c: Client, id: string) =>
  call(c, "GET", `/api/employees/${id}`);
const query = (c: Client, body: unknown, headers?: Record<string, string>) =>
  call(c, "POST", "/api/employees/query", body, headers);
const batch = (c: Client, body: unknown, headers?: Record<string, string>) =>
  call(c, "POST", "/api/employees/batch", body, headers);

function expectProblem(
  res: ApiResponse,
  status: number,
  code: string,
  message: string,
) {
  expect(res.status, JSON.stringify(res.body)).toBe(status);
  expect(problem.parse(res.body)).toMatchObject({ code, message });
}

// TS errorResponse가 ZodError로 만드는 422 본문(http.ts:75-88).
function expectZod(
  res: ApiResponse,
  schema: typeof batchSaveRequest | typeof employeeQuery,
  input: unknown,
) {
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

let serial = 0;
// 실행마다 같은 사번(ZT-0001부터)과 이름을 쓴다.
function values(overrides: Record<string, unknown> = {}) {
  serial += 1;
  const no = String(serial).padStart(4, "0");
  return {
    employeeNo: `${NO_PREFIX}${no}`,
    name: `일괄 검사 ${no}`,
    orgId: org,
    position: "검사",
    hireDate: "2024-01-31",
    status: "ACTIVE",
    email: "",
    monthlySalary: "1234567.89",
    ...overrides,
  };
}
function insert(clientRowId: string, overrides: Record<string, unknown> = {}) {
  return { kind: "insert", clientRowId, values: values(overrides) };
}

// 쓰기 계정으로 사원 한 명을 넣고 id와 사번을 돌려준다.
async function insertEmployee(overrides: Record<string, unknown> = {}) {
  const change = insert("seed-row", overrides);
  const body = ok(
    await batch(clients.admin, { requestId: randomUUID(), changes: [change] }),
  );
  return {
    rowId: body.idMap[0]!.rowId,
    employeeNo: change.values.employeeNo as string,
  };
}

async function row(id: string) {
  const { rows } = await db.query(
    `select employee_no, name, org_id, position, hire_date::text as hire_date, status, email,
            monthly_salary::text as monthly_salary, row_version, deleted_at is not null as deleted
       from employees where id = $1`,
    [id],
  );
  return rows[0];
}

// actor의 employee.* 감사 건수("action outcome" -> 건수).
async function audits(actorId: string) {
  const { rows } = await db.query(
    `select action || ' ' || outcome as key, count(*)::int as n from audit_events
      where actor_id = $1 and action like 'employee.%' group by 1`,
    [actorId],
  );
  return Object.fromEntries(rows.map((r) => [r.key, r.n])) as Record<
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
async function lastAudit(actorId: string, action: string) {
  const { rows } = await db.query(
    `select outcome, subject_ids, changed_fields, source from audit_events
      where actor_id = $1 and action = $2 order by occurred_at desc, id desc limit 1`,
    [actorId, action],
  );
  return rows[0];
}

async function actorOf(subject: string) {
  const { rows } = await db.query(
    `select id from app_users where issuer = 'local-password' and subject = $1`,
    [subject],
  );
  return rows[0].id as string;
}

async function storedResult(actorId: string, requestId: string) {
  const { rows } = await db.query(
    `select payload_hash, http_status, result from command_results
      where actor_id = $1 and operation = 'employee.batch' and idempotency_key = $2`,
    [actorId, requestId],
  );
  return rows;
}

const sha256 = (value: unknown) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");

const loginNames = Object.values(USERS);
async function purge() {
  const orgs = (
    await db.query(`select id from organizations where code = any($1)`, [
      [ORG_CODE, OTHER_CODE, CAP_CODE],
    ])
  ).rows.map((r) => r.id as string);
  // payroll_profiles.created_by는 시험 계정을, 시험 계정은 사원과 조직을 가리키므로
  // 급여 기준, 계정, 사원, 조직 순서로 지운다.
  const targets = `select id from employees where org_id = any($1) or employee_no like $2`;
  await db.query(
    `delete from payroll_profiles where employee_id in (${targets})`,
    [orgs, `${NO_PREFIX}%`],
  );
  await db.query(
    `delete from command_results where actor_id in (
       select id from app_users where issuer = 'local-password' and subject = any($1))`,
    [loginNames],
  );
  await db.query(
    `delete from app_users where issuer = 'local-password' and subject = any($1)`,
    [loginNames],
  );
  await db.query(`delete from "user" where username = any($1)`, [loginNames]);
  await db.query(
    `delete from employees where org_id = any($1) or employee_no like $2`,
    [orgs, `${NO_PREFIX}%`],
  );
  await db.query(`delete from organizations where id = any($1)`, [orgs]);
}

async function orgRow(code: string, name: string) {
  const { rows } = await db.query(
    `insert into organizations (code, name) values ($1, $2) returning id`,
    [code, name],
  );
  return rows[0].id as string;
}

beforeAll(async () => {
  await purge();
  org = await orgRow(ORG_CODE, "사원 검사 조직");
  otherOrg = await orgRow(OTHER_CODE, "사원 검사 다른 조직");
  // 목록의 마지막 정렬 키가 id라 시험이 직접 넣는 사원은 id를 고정한다(기록 비교).
  const inserted = await db.query(
    `insert into employees (id, employee_no, name, org_id, hire_date, status, retired_on)
     values ('00000000-0000-4000-9000-000000000001', 'ZT-SELF', '본인 검사', $1, '2024-01-01', 'ACTIVE', null),
            ('00000000-0000-4000-9000-000000000002', 'ZT-RETIRED', '퇴직 검사', $1, '2020-01-01', 'RETIRED', '2024-06-30')
     returning id, employee_no`,
    [org],
  );
  for (const r of inserted.rows)
    if (r.employee_no === "ZT-SELF") selfEmployee = r.id;
    else retired = r.id;
  clients.admin = await api.createUser({
    username: USERS.admin,
    role: "HR_ADMIN",
    orgId: org,
    dataScope: "ALL",
  });
  clients.manager = await api.createUser({
    username: USERS.manager,
    role: "ORG_MANAGER",
    orgId: org,
    dataScope: "ORG",
  });
  clients.self = await api.createUser({
    username: USERS.self,
    role: "ORG_MANAGER",
    orgId: org,
    dataScope: "SELF",
    employeeId: selfEmployee,
  });
  clients.noScope = await api.createUser({
    username: USERS.noScope,
    role: "ORG_MANAGER",
    orgId: org,
    dataScope: "SELF",
  });
  clients.reader = await api.createUser({
    username: USERS.reader,
    role: "HR_ADMIN",
    orgId: org,
    dataScope: "ALL",
  });
  for (const key of Object.keys(USERS) as (keyof typeof USERS)[])
    ids[key] = await actorOf(USERS[key]);
  admin = await api.as("hr-admin");
  manager = await api.as("org-manager");
  buyer = await api.as("purchase-user");
  ids.hrAdmin = await actorOf("hr-admin");
  ids.orgManager = await actorOf("org-manager");
});

afterAll(async () => {
  await purge();
  await api.cleanup();
});

describe("목록 조회", () => {
  const seedQuery = {
    filters: { employeeNo: "E" },
    offset: 0,
    limit: 100,
    sort: [],
  };

  it("관리자는 시드 사원 24명을 급여와 함께, 조직 관리자는 12명을 급여 없이 본다", async () => {
    const adminBefore = await audits(ids.hrAdmin);
    const managerBefore = await audits(ids.orgManager);
    const all = await query(admin, seedQuery);
    expect(all.status).toBe(200);
    const allRows = page.parse(all.body).rows;
    const seeded = allRows.filter((r) => /^E\d{3}$/.test(r.employeeNo));
    expect(seeded).toHaveLength(24);
    expect(seeded.every((r) => "monthlySalary" in r && "email" in r)).toBe(
      true,
    );
    const mine = await query(manager, seedQuery);
    expect(mine.status).toBe(200);
    const mineRows = page.parse(mine.body).rows;
    expect(mineRows.filter((r) => /^E\d{3}$/.test(r.employeeNo))).toHaveLength(
      12,
    );
    expect(mineRows.every((r) => !Object.hasOwn(r, "monthlySalary"))).toBe(
      true,
    );
    expect(mineRows.every((r) => Object.hasOwn(r, "email"))).toBe(true);
    // 급여를 읽을 수 있는 조회만 employee.sensitive_read를 남긴다(대상 없음).
    expect(delta(adminBefore, await audits(ids.hrAdmin))).toEqual({
      "employee.sensitive_read SUCCESS": 1,
    });
    expect(await lastAudit(ids.hrAdmin, "employee.sensitive_read")).toEqual({
      outcome: "SUCCESS",
      subject_ids: [],
      changed_fields: [],
      source: "web",
    });
    expect(delta(managerBefore, await audits(ids.orgManager))).toEqual({});
  });

  it("기본값, 정렬, 조건, 페이지를 적용하고 id로 순서를 고정한다", async () => {
    const defaults = await query(admin, {});
    expect(defaults.status).toBe(200);
    const first = page.parse(defaults.body);
    expect(first.rows.length).toBeLessThanOrEqual(50);
    const sorted = page.parse(
      (
        await query(admin, {
          filters: { employeeNo: "E0", status: "ACTIVE" },
          sort: [{ field: "employeeNo", direction: "desc" }],
          limit: 5,
        })
      ).body,
    );
    expect(sorted.rows.map((r) => r.employeeNo)).toEqual([
      "E024",
      "E023",
      "E022",
      "E021",
      "E020",
    ]);
    // 휴직(9, 18번)은 상태 조건으로 빠진다.
    expect(sorted.cappedCount).toBe(22);
    const two = page.parse(
      (
        await query(admin, {
          filters: { orgId: "11111111-1111-4111-8111-111111111111" },
          sort: [
            { field: "status", direction: "desc" },
            { field: "hireDate", direction: "asc" },
          ],
          offset: 2,
          limit: 3,
        })
      ).body,
    );
    // 휴직 E009가 먼저, 재직은 입사일 순(E012 01-15, E001 01-31, E002 03-15, ...)이다.
    expect(two.rows.map((r) => r.employeeNo)).toEqual(["E001", "E002", "E003"]);
    expect(two.cappedCount).toBe(12);
    // 같은 이름(김가람)은 id 순서다.
    const names = page.parse(
      (
        await query(admin, {
          filters: { name: "김가람" },
          sort: [{ field: "name", direction: "asc" }],
        })
      ).body,
    );
    expect(names.rows.map((r) => r.employeeNo)).toEqual(["E002", "E014"]);
    // %, _, \는 글자로 찾는다. 빈 문자열 조건은 조건이 없는 것과 같다.
    const literal = page.parse(
      (await query(admin, { filters: { name: "가상사원0_" } })).body,
    );
    expect(literal.rows).toEqual([]);
    const percent = page.parse(
      (await query(admin, { filters: { employeeNo: "%" } })).body,
    );
    expect(percent.cappedCount).toBe(0);
    const empty = page.parse(
      (
        await query(admin, {
          filters: { employeeNo: "", name: "" },
          limit: 1,
        })
      ).body,
    );
    expect(empty.cappedCount).toBe(first.cappedCount);
    const retiredRows = page.parse(
      (
        await query(admin, {
          filters: { orgId: org, status: "RETIRED" },
        })
      ).body,
    );
    expect(retiredRows.rows).toEqual([
      {
        id: retired,
        employeeNo: "ZT-RETIRED",
        name: "퇴직 검사",
        orgId: org,
        orgName: "사원 검사 조직",
        position: "",
        hireDate: "2020-01-01",
        status: "RETIRED",
        retiredOn: "2024-06-30",
        email: "",
        monthlySalary: null,
        rowVersion: 1,
      },
    ]);
  });

  it("건수는 10001에서 멈추고 그 이상이면 countCapped다", async () => {
    const capOrg = await orgRow(CAP_CODE, "건수 상한 검사 조직");
    await db.query(
      `insert into employees (id, employee_no, name, org_id, hire_date)
       select ('00000000-0000-4000-a000-' || lpad(i::text, 12, '0'))::uuid,
              'ZT-C' || lpad(i::text, 5, '0'), '건수 검사', $1, '2024-01-01'
         from generate_series(1, 10001) as i`,
      [capOrg],
    );
    try {
      const capped = page.parse(
        (
          await query(admin, {
            filters: { orgId: capOrg },
            sort: [{ field: "employeeNo", direction: "asc" }],
            offset: 10000,
            limit: 100,
          })
        ).body,
      );
      expect(capped).toMatchObject({ cappedCount: 10001, countCapped: true });
      expect(capped.rows.map((r) => r.employeeNo)).toEqual(["ZT-C10001"]);
      await db.query(`delete from employees where employee_no = 'ZT-C10001'`);
      const exact = page.parse(
        (await query(admin, { filters: { orgId: capOrg }, limit: 1 })).body,
      );
      expect(exact).toMatchObject({ cappedCount: 10000, countCapped: false });
    } finally {
      await db.query(`delete from employees where org_id = $1`, [capOrg]);
      await db.query(`delete from organizations where id = $1`, [capOrg]);
    }
  });

  it("SELF는 본인 한 명만, 사원이 없는 SELF는 403이다", async () => {
    const self = page.parse(
      (await query(clients.self, { filters: {}, limit: 100 })).body,
    );
    expect(self.rows.map((r) => r.id)).toEqual([selfEmployee]);
    expect(self.cappedCount).toBe(1);
    expectProblem(
      await query(clients.noScope, {}),
      403,
      "FORBIDDEN",
      "접근 범위가 없습니다",
    );
  });

  it("요청 출처, JSON, 인증, 권한, 본문 순서로 거절한다", async () => {
    expectProblem(
      await query(admin, {}, { origin: "http://elsewhere.test" }),
      403,
      "FORBIDDEN",
      "허용되지 않은 요청 출처입니다",
    );
    expectProblem(
      await query(admin, {}, { "content-type": "text/plain" }),
      422,
      "VALIDATION",
      "JSON 요청이 필요합니다",
    );
    expectProblem(
      await query(api.anonymous(), {}),
      401,
      "UNAUTHENTICATED",
      "로그인이 필요합니다",
    );
    // 본문 검사가 권한 판정보다 먼저다(route.ts:16).
    expectZod(await query(buyer, null), employeeQuery, null);
    expectProblem(
      await query(buyer, {}),
      403,
      "FORBIDDEN",
      "조회 권한이 없습니다",
    );
    const bodies: unknown[] = [
      null,
      [],
      "x",
      { filters: null },
      { filters: [] },
      {
        filters: {
          employeeNo: "x".repeat(21),
          name: 1,
          orgId: "x",
          status: "Z",
          extra: 1,
        },
        offset: -1,
        limit: 101,
        sort: [{ field: "x", direction: "up", e: 1 }, {}, {}],
        z: 1,
      },
      { offset: 10001, limit: 0, sort: null },
      { offset: 1.5, limit: "1" },
      { sort: [null, { field: "name" }] },
      { sort: [{ field: "name", direction: "asc", x: 1 }] },
      { filters: { name: "가".repeat(81) } },
      { offset: 1e20, limit: -1e20 },
    ];
    for (const body of bodies)
      expectZod(await query(admin, body), employeeQuery, body);
    // 깨진 JSON은 request.json()이 던져 500이다.
    expectProblem(
      await query(admin, new RawBody('{"filters":')),
      500,
      "INTERNAL",
      "요청을 처리하지 못했습니다",
    );
  });
});

describe("상세", () => {
  it("관리자는 급여와 연락처를 보고 조회마다 대상 감사를 남긴다", async () => {
    const before = await audits(ids.hrAdmin);
    const res = await detail(admin, SEED_E001);
    expect(res.status).toBe(200);
    const body = employeeRow.parse(res.body);
    expect(body).toMatchObject({
      id: SEED_E001,
      employeeNo: "E001",
      orgId: "11111111-1111-4111-8111-111111111111",
      hireDate: "2024-01-31",
      status: "ACTIVE",
      email: "employee1@example.invalid",
    });
    expect(Object.hasOwn(body, "retiredOn")).toBe(false);
    expect(Object.hasOwn(body, "monthlySalary")).toBe(true);
    expect(delta(before, await audits(ids.hrAdmin))).toEqual({
      "employee.sensitive_read SUCCESS": 1,
    });
    expect(await lastAudit(ids.hrAdmin, "employee.sensitive_read")).toEqual({
      outcome: "SUCCESS",
      subject_ids: [SEED_E001],
      changed_fields: [],
      source: "web",
    });
    // 대문자 id도 같은 사원이다.
    const upper = await detail(admin, SEED_E001.toUpperCase());
    expect(upper.status).toBe(200);
    expect(employeeRow.parse(upper.body).id).toBe(SEED_E001);
    const old = employeeRow.parse((await detail(admin, retired)).body);
    expect(old).toMatchObject({ status: "RETIRED", retiredOn: "2024-06-30" });
  });

  it("조직 관리자는 범위 밖 사원이 404이고 급여 키가 없다", async () => {
    const before = await audits(ids.orgManager);
    const own = await detail(manager, SEED_E003);
    expect(own.status).toBe(200);
    const body = employeeRow.parse(own.body);
    expect(Object.hasOwn(body, "monthlySalary")).toBe(false);
    expect(body.email).toBe("employee3@example.invalid");
    expectProblem(
      await detail(manager, OTHER_ORG_EMPLOYEE),
      404,
      "NOT_FOUND",
      "사원을 찾을 수 없습니다",
    );
    expect(delta(before, await audits(ids.orgManager))).toEqual({});
    expectProblem(
      await detail(clients.self, SEED_E003),
      404,
      "NOT_FOUND",
      "사원을 찾을 수 없습니다",
    );
    expect(
      employeeRow.parse((await detail(clients.self, selfEmployee)).body).id,
    ).toBe(selfEmployee);
  });

  it("인증, 권한, 범위 뒤 UUID가 아닌 id는 500이다", async () => {
    expectProblem(
      await detail(api.anonymous(), SEED_E001),
      401,
      "UNAUTHENTICATED",
      "로그인이 필요합니다",
    );
    expectProblem(
      await detail(buyer, "not-a-uuid"),
      403,
      "FORBIDDEN",
      "조회 권한이 없습니다",
    );
    expectProblem(
      await detail(clients.noScope, "not-a-uuid"),
      403,
      "FORBIDDEN",
      "접근 범위가 없습니다",
    );
    expectProblem(
      await detail(admin, "not-a-uuid"),
      500,
      "INTERNAL",
      "요청을 처리하지 못했습니다",
    );
    expectProblem(
      await detail(admin, randomUUID()),
      404,
      "NOT_FOUND",
      "사원을 찾을 수 없습니다",
    );
  });
});

describe("일괄 저장", () => {
  it("등록, 수정, 삭제를 한 트랜잭션에 반영하고 등록 기본급과 감사를 남긴다", async () => {
    const before = await audits(ids.admin);
    const base = await insertEmployee();
    const removed = await insertEmployee({ monthlySalary: null });
    const future = values({ hireDate: "2099-03-01", email: "a.b@ex.co" });
    const requestId = randomUUID();
    const body = {
      requestId,
      changes: [
        {
          kind: "update",
          rowId: base.rowId,
          rowVersion: 1,
          values: { name: " 고친 이름 ", position: "책임", status: "LEAVE" },
        },
        { kind: "insert", clientRowId: "new-future", values: future },
        { kind: "delete", rowId: removed.rowId, rowVersion: 1 },
      ],
    };
    const res = ok(await batch(clients.admin, body));
    const futureId = res.idMap[0]!.rowId;
    expect(res).toEqual({
      ok: true,
      idMap: [{ clientRowId: "new-future", rowId: futureId }],
      versions: [
        { rowId: base.rowId, rowVersion: 2 },
        { rowId: futureId, rowVersion: 1 },
        { rowId: removed.rowId, rowVersion: 2 },
      ],
    });
    expect(await row(base.rowId)).toMatchObject({
      name: "고친 이름",
      position: "책임",
      status: "LEAVE",
      row_version: 2,
      deleted: false,
    });
    expect(await row(removed.rowId)).toMatchObject({
      row_version: 2,
      deleted: true,
    });
    expect(await row(futureId)).toEqual({
      employee_no: future.employeeNo,
      name: future.name,
      org_id: org,
      position: "검사",
      hire_date: "2099-03-01",
      status: "ACTIVE",
      email: "a.b@ex.co",
      monthly_salary: "1234567.89",
      row_version: 1,
      deleted: false,
    });
    // 등록 기본급: 입사일이 미래면 입사일, 지났으면 오늘(업무 시간대)부터다.
    const { rows: profiles } = await db.query(
      `select employee_id, org_id, created_by, monthly_salary::text as salary,
              effective_from = greatest($2::date, (current_timestamp at time zone 'Asia/Seoul')::date) as from_ok,
              source, evidence_ref, reason, status
         from payroll_profiles where employee_id = any($1) order by effective_from`,
      [[base.rowId, removed.rowId, futureId], "2024-01-31"],
    );
    expect(profiles).toEqual([
      {
        employee_id: base.rowId,
        org_id: org,
        created_by: ids.admin,
        salary: "1234567.89",
        from_ok: true,
        source: "BASELINE",
        evidence_ref: "employee.registration",
        reason: "사원 등록 시 확인한 기본급",
        status: "ACTIVE",
      },
      expect.objectContaining({
        employee_id: futureId,
        salary: "1234567.89",
        from_ok: false,
      }),
    ]);
    const { rows: futureFrom } = await db.query(
      `select effective_from::text as d from payroll_profiles where employee_id = $1`,
      [futureId],
    );
    expect(futureFrom).toEqual([{ d: "2099-03-01" }]);
    // 현재 급여는 효력 중인 급여 기준이다(미래 입사자는 아직 없다).
    expect(
      employeeRow.parse((await detail(clients.admin, base.rowId)).body)
        .monthlySalary,
    ).toBe("1234567.89");
    expect(
      employeeRow.parse((await detail(clients.admin, futureId)).body)
        .monthlySalary,
    ).toBeNull();
    expectProblem(
      await detail(clients.admin, removed.rowId),
      404,
      "NOT_FOUND",
      "사원을 찾을 수 없습니다",
    );
    expect(await lastAudit(ids.admin, "employee.batch")).toEqual({
      outcome: "SUCCESS",
      subject_ids: [base.rowId, futureId, removed.rowId],
      changed_fields: [
        "name",
        "position",
        "status",
        "employeeNo",
        "orgId",
        "hireDate",
        "email",
        "monthlySalary",
      ],
      source: "web",
    });
    expect(await storedResult(ids.admin, requestId)).toEqual([
      {
        payload_hash: sha256(batchSaveRequest.parse(body).changes),
        http_status: 200,
        result: res,
      },
    ]);
    expect(delta(before, await audits(ids.admin))).toEqual({
      "employee.batch SUCCESS": 3,
      "employee.sensitive_read SUCCESS": 2,
    });
  });

  it("조직 관리자의 급여 쓰기는 행을 바꾸지 않고 DENIED 감사 뒤 403이다", async () => {
    const { rowId } = await insertEmployee();
    const before = await row(rowId);
    const audit = await audits(ids.manager);
    expectProblem(
      await batch(clients.manager, {
        requestId: randomUUID(),
        changes: [
          {
            kind: "update",
            rowId,
            rowVersion: 1,
            values: { monthlySalary: "1.00" },
          },
        ],
      }),
      403,
      "FORBIDDEN",
      "급여 수정 권한이 없습니다",
    );
    // 등록의 monthlySalary: null도 급여 쓰기다.
    expectProblem(
      await batch(clients.manager, {
        requestId: randomUUID(),
        changes: [insert("new-null", { monthlySalary: null })],
      }),
      403,
      "FORBIDDEN",
      "급여 수정 권한이 없습니다",
    );
    // emp.delete가 없다.
    expectProblem(
      await batch(clients.manager, {
        requestId: randomUUID(),
        changes: [
          {
            kind: "update",
            rowId,
            rowVersion: 1,
            values: { email: "x@ex.co" },
          },
          { kind: "delete", rowId: selfEmployee, rowVersion: 1 },
        ],
      }),
      403,
      "FORBIDDEN",
      "저장 권한이 없습니다",
    );
    expectProblem(
      await batch(buyer, {
        requestId: randomUUID(),
        changes: [{ kind: "delete", rowId, rowVersion: 1 }],
      }),
      403,
      "FORBIDDEN",
      "저장 권한이 없습니다",
    );
    expect(await row(rowId)).toEqual(before);
    expect(delta(audit, await audits(ids.manager))).toEqual({
      "employee.batch DENIED": 3,
    });
    expect(await lastAudit(ids.manager, "employee.batch")).toEqual({
      outcome: "DENIED",
      subject_ids: [],
      changed_fields: [],
      source: "web",
    });
  });

  it("범위 밖이 섞인 묶음은 범위 안 수정도 반영하지 않고 FAILED 감사 뒤 404다", async () => {
    const { rowId } = await insertEmployee();
    const before = await row(rowId);
    const audit = await audits(ids.manager);
    expectProblem(
      await batch(clients.manager, {
        requestId: randomUUID(),
        changes: [
          {
            kind: "update",
            rowId,
            rowVersion: 1,
            values: { position: "변경되면 안 됨" },
          },
          {
            kind: "update",
            rowId: OTHER_ORG_EMPLOYEE,
            rowVersion: 1,
            values: { position: "범위 밖" },
          },
        ],
      }),
      404,
      "NOT_FOUND",
      "저장 대상 사원을 찾을 수 없습니다",
    );
    expect(await row(rowId)).toEqual(before);
    expect(delta(audit, await audits(ids.manager))).toEqual({
      "employee.batch FAILED": 1,
    });
    // 사원이 없는 SELF는 대상 조회에서 403이고 등록만 있으면 범위를 보지 않는다.
    const noScope = await actorOf(USERS.noScope);
    const noScopeBefore = await audits(noScope);
    const empty = {
      requestId: randomUUID(),
      changes: [{ kind: "update", rowId, rowVersion: 1, values: {} }],
    };
    expectZod(await batch(clients.noScope, empty), batchSaveRequest, empty);
    expectProblem(
      await batch(clients.noScope, {
        requestId: randomUUID(),
        changes: [
          { kind: "update", rowId, rowVersion: 1, values: { position: "x" } },
        ],
      }),
      403,
      "FORBIDDEN",
      "접근 범위가 없습니다",
    );
    const insertOnly = await batch(clients.noScope, {
      requestId: randomUUID(),
      changes: [insert("new-noscope", { monthlySalary: undefined })],
    });
    expect(insertOnly.status).toBe(422);
    expect(rejected.parse(insertOnly.body)).toEqual({
      ok: false,
      rowErrors: [
        {
          rowKey: "new-noscope",
          field: "orgId",
          message: "허용된 조직이 아닙니다",
        },
      ],
      conflicts: [],
    });
    expect(delta(noScopeBefore, await audits(noScope))).toEqual({
      "employee.batch FAILED": 2,
      "employee.batch DENIED": 1,
    });
  });

  it("같은 행 버전의 동시 수정은 하나만 반영한다", async () => {
    const { rowId } = await insertEmployee();
    const race = { "x-ax-test-race": "employees-version" };
    const results = await Promise.all(
      ["경쟁 저장 A", "경쟁 저장 B"].map((position) =>
        batch(
          clients.admin,
          {
            requestId: randomUUID(),
            changes: [
              { kind: "update", rowId, rowVersion: 1, values: { position } },
            ],
          },
          race,
        ),
      ),
    );
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    const conflict = results.find((r) => r.status === 409)!;
    expect(rejected.parse(conflict.body)).toEqual({
      ok: false,
      rowErrors: [],
      conflicts: [{ rowId, currentVersion: 2 }],
    });
    const after = await row(rowId);
    expect(after.row_version).toBe(2);
    expect(["경쟁 저장 A", "경쟁 저장 B"]).toContain(after.position);
  });

  it("같은 요청의 동시 등록은 한 행만 만들고 같은 결과를 돌려주며 권한이 바뀌면 403이다", async () => {
    const change = insert("new-idem", { monthlySalary: "9876543.21" });
    const body = { requestId: randomUUID(), changes: [change] };
    const race = { "x-ax-test-race": "employees-same-request" };
    const before = await audits(ids.admin);
    const results = await Promise.all([
      batch(clients.admin, body, race),
      batch(clients.admin, body, race),
    ]);
    const first = ok(results[0]!);
    expect(ok(results[1]!)).toEqual(first);
    const rowId = first.idMap[0]!.rowId;
    const { rows } = await db.query(
      `select id from employees where employee_no = $1`,
      [change.values.employeeNo],
    );
    expect(rows).toEqual([{ id: rowId }]);
    const { rows: profiles } = await db.query(
      `select count(*)::int as n from payroll_profiles where employee_id = $1`,
      [rowId],
    );
    expect(profiles).toEqual([{ n: 1 }]);
    expect(delta(before, await audits(ids.admin))).toEqual({
      "employee.batch SUCCESS": 1,
    });
    await db.query(
      `update app_users set authz_version = authz_version + 1 where id = $1`,
      [ids.admin],
    );
    expectProblem(await batch(clients.admin, body), 403, "FORBIDDEN", CHANGED);
    expect(delta(before, await audits(ids.admin))).toEqual({
      "employee.batch SUCCESS": 1,
      "employee.batch DENIED": 1,
    });
  });

  it("저장한 버전 충돌을 그대로 재전송하고 고친 새 요청은 받는다", async () => {
    const { rowId } = await insertEmployee();
    const before = await audits(ids.admin);
    const stale = {
      requestId: randomUUID(),
      changes: [
        {
          kind: "update",
          rowId,
          rowVersion: 6,
          values: { position: "잘못된 버전" },
        },
      ],
    };
    const first = await batch(clients.admin, stale);
    expect(first.status).toBe(409);
    expect(rejected.parse(first.body)).toEqual({
      ok: false,
      rowErrors: [],
      conflicts: [{ rowId, currentVersion: 1 }],
    });
    const again = await batch(clients.admin, stale);
    expect(again.status).toBe(409);
    expect(again.body).toEqual(first.body);
    expect(await storedResult(ids.admin, stale.requestId)).toEqual([
      {
        payload_hash: sha256(stale.changes),
        http_status: 409,
        result: first.body,
      },
    ]);
    expect((await row(rowId)).position).toBe("검사");
    ok(
      await batch(clients.admin, {
        requestId: randomUUID(),
        changes: [
          {
            kind: "update",
            rowId,
            rowVersion: 1,
            values: { position: "다시 저장" },
          },
        ],
      }),
    );
    expect((await row(rowId)).position).toBe("다시 저장");
    // 결과 저장(409)은 FAILED 감사 하나, 재전송은 감사가 없다.
    expect(delta(before, await audits(ids.admin))).toEqual({
      "employee.batch FAILED": 1,
      "employee.batch SUCCESS": 1,
    });
  });

  it("행 오류는 422, 충돌이 섞이면 409로 저장하고 재전송에 그대로 준다", async () => {
    const { rowId } = await insertEmployee();
    const before = await audits(ids.admin);
    const body = {
      requestId: randomUUID(),
      changes: [
        insert("new-missing-org", { orgId: randomUUID() }),
        {
          kind: "update",
          rowId,
          rowVersion: 1,
          values: { monthlySalary: "1.00" },
        },
        { kind: "delete", rowId: retired, rowVersion: 1 },
      ],
    };
    const res = await batch(clients.admin, body);
    expect(res.status).toBe(422);
    expect(rejected.parse(res.body)).toEqual({
      ok: false,
      rowErrors: [
        {
          rowKey: "new-missing-org",
          field: "orgId",
          message: "허용된 조직이 아닙니다",
        },
        {
          rowKey: rowId,
          field: "monthlySalary",
          message:
            "기존 사원의 월급은 급여 기준 관리에서 효력일과 함께 변경하세요.",
        },
        {
          rowKey: retired,
          field: "status",
          message: "퇴직 사원 원장은 변경할 수 없습니다.",
        },
      ],
      conflicts: [],
    });
    const again = await batch(clients.admin, body);
    expect(again.status).toBe(422);
    expect(again.body).toEqual(res.body);
    const mixed = await batch(clients.admin, {
      requestId: randomUUID(),
      changes: [
        {
          kind: "update",
          rowId: retired,
          rowVersion: 3,
          values: { name: "x" },
        },
      ],
    });
    expect(mixed.status).toBe(409);
    expect(rejected.parse(mixed.body)).toEqual({
      ok: false,
      rowErrors: [
        {
          rowKey: retired,
          field: "status",
          message: "퇴직 사원 원장은 변경할 수 없습니다.",
        },
      ],
      conflicts: [{ rowId: retired, currentVersion: 1 }],
    });
    // 조직 관리자는 다른 조직에 등록할 수 없다. 대문자 조직 id는 같은 조직이어도 다른 값이다.
    const managerRes = await batch(clients.manager, {
      requestId: randomUUID(),
      changes: [
        insert("new-other-org", { orgId: otherOrg, monthlySalary: undefined }),
        insert("new-upper-org", {
          orgId: org.toUpperCase(),
          monthlySalary: undefined,
        }),
      ],
    });
    expect(managerRes.status).toBe(422);
    expect(rejected.parse(managerRes.body).rowErrors).toEqual([
      {
        rowKey: "new-other-org",
        field: "orgId",
        message: "허용된 조직이 아닙니다",
      },
      {
        rowKey: "new-upper-org",
        field: "orgId",
        message: "허용된 조직이 아닙니다",
      },
    ]);
    expect(delta(before, await audits(ids.admin))).toEqual({
      "employee.batch FAILED": 2,
    });
    expect((await row(rowId)).row_version).toBe(1);
  });

  it("조직 관리자는 자기 조직에 등록하고 SELF는 등록할 수 없다", async () => {
    const res = ok(
      await batch(clients.manager, {
        requestId: randomUUID(),
        changes: [
          insert("new-manager", {
            orgId: org,
            monthlySalary: undefined,
            email: "mgr@ex.co",
          }),
        ],
      }),
    );
    const created = await row(res.idMap[0]!.rowId);
    expect(created).toMatchObject({
      org_id: org,
      email: "mgr@ex.co",
      monthly_salary: null,
    });
    const { rows } = await db.query(
      `select count(*)::int as n from payroll_profiles where employee_id = $1`,
      [res.idMap[0]!.rowId],
    );
    expect(rows).toEqual([{ n: 0 }]);
    const self = await batch(clients.self, {
      requestId: randomUUID(),
      changes: [insert("new-self", { monthlySalary: undefined })],
    });
    expect(self.status).toBe(422);
    expect(rejected.parse(self.body).rowErrors).toEqual([
      { rowKey: "new-self", field: "orgId", message: "허용된 조직이 아닙니다" },
    ]);
  });

  it("이미 쓰는 사번과 5초 넘는 잠금 대기는 FAILED 감사 뒤 500이다", async () => {
    const { employeeNo } = await insertEmployee();
    const before = await audits(ids.admin);
    const duplicate = insert("new-duplicate");
    duplicate.values.employeeNo = employeeNo;
    // service.ts:443-446은 23505를 422로, 55P03/57014를 503으로 바꾸려 하지만 drizzle 0.45가 DB 오류를
    // DrizzleQueryError(code 없음, cause에 원래 오류)로 감싸 그 분기에 닿지 않는다. 실제 응답은 500이다.
    expectProblem(
      await batch(clients.admin, {
        requestId: randomUUID(),
        changes: [duplicate],
      }),
      500,
      "INTERNAL",
      "요청을 처리하지 못했습니다",
    );
    // TS와 같은 SHA-256 키를 다른 연결이 잡고 있으면 lock_timeout(5초)까지 기다린 뒤 실패한다.
    const requestId = randomUUID();
    const key = createHash("sha256")
      .update(`${ids.admin}:employee.batch:${requestId}`)
      .digest()
      .readBigInt64BE(0);
    const holder = await db.connect();
    try {
      await holder.query("begin");
      await holder.query("select pg_advisory_xact_lock($1)", [key.toString()]);
      const change = insert("new-locked");
      const started = Date.now();
      expectProblem(
        await batch(clients.admin, { requestId, changes: [change] }),
        500,
        "INTERNAL",
        "요청을 처리하지 못했습니다",
      );
      expect(Date.now() - started).toBeGreaterThanOrEqual(4500);
      const { rows } = await db.query(
        `select count(*)::int as n from employees where employee_no = $1`,
        [change.values.employeeNo],
      );
      expect(rows).toEqual([{ n: 0 }]);
    } finally {
      await holder.query("rollback");
      holder.release();
    }
    expect(await storedResult(ids.admin, requestId)).toEqual([]);
    expect(delta(before, await audits(ids.admin))).toEqual({
      "employee.batch FAILED": 2,
    });
  });

  it("요청 출처, JSON, 인증 뒤 본문 오류는 FAILED 감사 뒤 Zod 422, 깨진 JSON은 500이다", async () => {
    expectProblem(
      await batch(clients.admin, null, { origin: "http://elsewhere.test" }),
      403,
      "FORBIDDEN",
      "허용되지 않은 요청 출처입니다",
    );
    expectProblem(
      await batch(clients.admin, {}, { "content-type": "text/plain" }),
      422,
      "VALIDATION",
      "JSON 요청이 필요합니다",
    );
    expectProblem(
      await batch(api.anonymous(), null),
      401,
      "UNAUTHENTICATED",
      "로그인이 필요합니다",
    );
    const id = "11111111-1111-4111-8111-111111111111";
    const good = {
      employeeNo: "E1",
      name: "a",
      orgId: id,
      position: "",
      hireDate: "2024-01-01",
      status: "ACTIVE",
      email: "",
    };
    const del = (rowId: string, rowVersion: unknown = 1) => ({
      kind: "delete",
      rowId,
      rowVersion,
    });
    const bodies: unknown[] = [
      null,
      [],
      {},
      { requestId: "x", changes: {} },
      { requestId: id, changes: [] },
      { requestId: id, changes: [null, 1, "x", [], true] },
      { requestId: id, changes: [{}, { kind: "x" }, { kind: 1 }] },
      { requestId: id, changes: [{ kind: "insert" }] },
      {
        requestId: id,
        changes: [
          {
            z: 1,
            kind: "insert",
            clientRowId: 5,
            values: {},
            "0": 2,
          },
        ],
      },
      {
        requestId: id,
        changes: [
          {
            kind: "insert",
            clientRowId: "",
            values: {
              ...good,
              employeeNo: "e",
              name: "  ",
              orgId: "x",
              position: "x".repeat(51),
              hireDate: "2024-02-30",
              status: "RETIRED",
              email: "a@b",
              monthlySalary: "01",
              extra: 1,
            },
          },
        ],
      },
      {
        requestId: id,
        changes: [{ kind: "insert", clientRowId: "a", values: [] }],
      },
      {
        requestId: id,
        changes: [
          { kind: "insert", clientRowId: "a", values: { ...good, email: 5 } },
          {
            kind: "insert",
            clientRowId: "b",
            values: { ...good, monthlySalary: 5 },
          },
          {
            kind: "insert",
            clientRowId: "c",
            values: { ...good, email: `${"a".repeat(250)}@b.co` },
          },
          {
            kind: "insert",
            clientRowId: "d".repeat(101),
            values: { ...good, email: "a".repeat(260), name: "가".repeat(81) },
          },
        ],
      },
      {
        requestId: id,
        changes: [
          { kind: "update", rowId: id, rowVersion: 1, values: {} },
          {
            kind: "update",
            rowId: randomUUID(),
            rowVersion: 0,
            values: { employeeNo: "E1" },
          },
          { kind: "update", rowId: randomUUID(), rowVersion: 1, values: null },
          {
            kind: "update",
            rowId: randomUUID(),
            rowVersion: 1,
            values: { x: 1 },
          },
          {
            kind: "update",
            rowId: randomUUID(),
            rowVersion: 1,
            values: { name: 1 },
          },
        ],
      },
      { requestId: id, changes: [del(id), del(id, 2)] },
      {
        requestId: id,
        changes: [
          del("e0000000-0000-4000-8000-000000000001"),
          del("E0000000-0000-4000-8000-000000000001"),
        ],
      },
      { requestId: "x", x: 1, changes: [del(id), del(id, 2), del(id, 3)] },
      {
        requestId: id,
        changes: [
          { kind: "insert", clientRowId: "", values: good },
          { kind: "insert", clientRowId: "", values: good },
          { kind: "update", rowId: id, rowVersion: 1, values: { name: "x" } },
          del("y"),
        ],
      },
      {
        requestId: id,
        changes: [del(id), del(id.toUpperCase()), del(id, "1")],
      },
      {
        requestId: id,
        changes: Array.from({ length: 101 }, (_, i) => del(id, i + 1)),
      },
      {
        requestId: id,
        changes: [
          del(id, 1e20),
          del(randomUUID(), -1e20),
          del(randomUUID(), 1.5),
          { ...del(randomUUID()), values: {} },
        ],
      },
      {
        requestId: id,
        changes: [
          {
            kind: "update",
            rowId: id,
            rowVersion: 1,
            values: {
              email: "a.@b.co",
              position: "😀".repeat(51),
              hireDate: "2024-1-01",
              monthlySalary: "12345678901234567",
            },
          },
        ],
      },
    ];
    const before = await audits(ids.admin);
    for (const body of bodies)
      expectZod(await batch(clients.admin, body), batchSaveRequest, body);
    expectProblem(
      await batch(clients.admin, new RawBody('{"changes":')),
      500,
      "INTERNAL",
      "요청을 처리하지 못했습니다",
    );
    expect(delta(before, await audits(ids.admin))).toEqual({
      "employee.batch FAILED": bodies.length + 1,
    });
    // 권한 없는 계정도 본문 검사가 먼저다.
    const buyerId = await actorOf("purchase-user");
    const buyerBefore = await audits(buyerId);
    expectZod(await batch(buyer, null), batchSaveRequest, null);
    expect(delta(buyerBefore, await audits(buyerId))).toEqual({
      "employee.batch FAILED": 1,
    });
  });
});

// 모듈 계획 0.6절 멱등 사례. employee.batch는 인라인 멱등이고 해시 입력은 batchSaveRequest.parse(body).changes
// 배열(요청 순서 그대로)이다(service.ts:222). 다른 해시는 409 IDEMPOTENCY_KEY_REUSED "같은 요청 ID에 다른 내용이
// 있습니다"다. (1) monthlySalary 생략과 null은 다른 해시, (2) changes 순서 반전은 다른 해시(정렬하지 않음),
// (3) .default()는 스키마에 없다, (4) name의 trim은 같은 해시, (5) 중첩 values 키 순서는 같은 해시다.
// requestId는 해시에 들어가지 않고 대문자 요청 ID는 다른 키다. (6)은 tests/api/command-handoff.test.ts가 본다.
describe("멱등 (0.6)", () => {
  it("employee.batch: 같은 해시는 저장 결과, 다른 해시는 409", async () => {
    const a = insert("idem-a");
    const b = insert("idem-b", { monthlySalary: undefined });
    const requestId = randomUUID();
    const body = { requestId, changes: [a, b] };
    const before = await audits(ids.admin);
    const first = ok(await batch(clients.admin, body));
    expect(await storedResult(ids.admin, requestId)).toEqual([
      {
        payload_hash: sha256(batchSaveRequest.parse(body).changes),
        http_status: 200,
        result: first,
      },
    ]);
    // (4) trim과 (5) 키 순서만 다른 본문은 같은 해시다.
    const same = {
      changes: [
        {
          values: {
            ...Object.fromEntries(Object.entries(a.values).reverse()),
            name: `  ${a.values.name}  `,
          },
          clientRowId: a.clientRowId,
          kind: "insert",
        },
        b,
      ],
      requestId,
    };
    expect(ok(await batch(clients.admin, same))).toEqual(first);
    for (const other of [
      // (1) 생략과 null
      {
        ...body,
        changes: [a, { ...b, values: { ...b.values, monthlySalary: null } }],
      },
      // (2) 순서 반전
      { ...body, changes: [b, a] },
      { ...body, changes: [a] },
      { ...body, changes: [{ ...a, clientRowId: " idem-a " }, b] },
      {
        ...body,
        changes: [
          a,
          { ...b, values: { ...b.values, orgId: org.toUpperCase() } },
        ],
      },
    ])
      expectProblem(
        await batch(clients.admin, other),
        409,
        "IDEMPOTENCY_KEY_REUSED",
        REUSED,
      );
    // 대문자 요청 ID는 다른 키다. 같은 사번이라 DB 오류 500이다(결과를 저장하지 않는다).
    const upper = { ...body, requestId: requestId.toUpperCase() };
    expectProblem(
      await batch(clients.admin, upper),
      500,
      "INTERNAL",
      "요청을 처리하지 못했습니다",
    );
    expect(await storedResult(ids.admin, upper.requestId)).toEqual([]);
    expect(delta(before, await audits(ids.admin))).toEqual({
      "employee.batch SUCCESS": 1,
      "employee.batch FAILED": 6,
    });
    const { rows } = await db.query(
      `select count(*)::int as n from employees where employee_no = any($1)`,
      [[a.values.employeeNo, b.values.employeeNo]],
    );
    expect(rows).toEqual([{ n: 2 }]);
  });
});
