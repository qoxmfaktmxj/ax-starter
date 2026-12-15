import { createHash, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import {
  personnelCommand,
  personnelDetails,
  personnelKinds,
  personnelQuery,
  personnelSources,
  personnelStatuses,
} from "../../packages/contracts/personnel";
import {
  api,
  type ApiResponse,
  type Client,
  db,
  expectUpstream,
  RawBody,
} from "./harness";

// 인사기록카드(GET/POST /api/personnel). tests/integration/personnel.test.ts를 HTTP로 옮겼다(원본은 Task 10.4까지
// 둔다). 원본의 fixture issuer 계정은 시드 hr-admin(관리)과 api.createUser 계정(본인, 다른 사원, 권한 없음)으로
// 바꿨다. 원본의 "요청 컨텍스트에서 권한 하나를 뺀 관리자"는 요청마다 현재 역할로 권한을 다시 만들어 HTTP로
// 재현할 수 없다. crates/org/tests/personnel_access.rs가 본다. 로그인은 언제나 Caddy를 거친다.
// AX_RECORD_SIDE=rust면 /api/personnel만 같은 쿠키로 api:8081에 직접 보낸다. 기록 비교(api:diff)를 위해 조직과
// 사번은 실행마다 같은 값을 쓰고 시작과 끝에 지운다. 본문 오류(Zod 422)는 route가 Service 전에 던져 감사가 없다.
const rust = process.env.AX_RECORD_SIDE === "rust";
const PATH = "/api/personnel";
const TAG = "API-PSN";
const SEED_E001 = "00000000-0000-4000-8000-000000000001";
const USERS = {
  self: "api-psn-self",
  other: "api-psn-other",
  stranger: "api-psn-stranger",
  finance: "api-psn-finance",
  temp: "api-psn-temp",
};
const DENIED = "인사기록카드 열람 또는 처리 권한을 확인하세요.";
const MISSING = "인사기록을 찾을 수 없습니다.";
const REUSED = "요청 ID가 다른 내용에 사용되었습니다.";
const selfKinds = personnelKinds.filter((kind) => kind !== "DISCIPLINE");

const problem = z
  .object({ code: z.string(), message: z.string(), correlationId: z.uuid() })
  .strict();
const created = z.object({ id: z.uuid() }).strict();
const summary = z
  .object({
    id: z.uuid(),
    employeeNo: z.string(),
    name: z.string(),
    orgName: z.string(),
  })
  .strict();
// PersonnelOverview(packages/contracts/personnel.ts).
const overview = z
  .object({
    view: z.enum(["manage", "self"]),
    canManage: z.boolean(),
    canSelf: z.boolean(),
    allowedKinds: z.array(z.enum(personnelKinds)),
    kind: z.enum(personnelKinds),
    employees: z.array(summary),
    selected: summary.nullable(),
    records: z.array(
      z
        .object({
          id: z.uuid(),
          kind: z.enum(personnelKinds),
          details: personnelDetails,
          source: z.enum(personnelSources),
          status: z.enum(personnelStatuses),
          rowVersion: z.number().int(),
          approvedAt: z.iso.datetime().nullable(),
        })
        .strict(),
    ),
    hasNextPage: z.boolean(),
    canChange: z.boolean(),
  })
  .strict();

let admin: Client;
let adminId: string;
const clients: Record<keyof typeof USERS, Client> = {} as never;
const ids: Record<keyof typeof USERS, string> = {} as never;
let org: string;
let otherOrg: string;
const emp: Record<
  | "target"
  | "other"
  | "retired"
  | "removed"
  | "paged"
  | "leave"
  | "idem"
  | "free",
  string
> = {} as never;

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
const get = (c: Client, query: Record<string, string> = {}) =>
  call(c, "GET", `${PATH}?${new URLSearchParams(query)}`);
const post = (c: Client, body: unknown, headers?: Record<string, string>) =>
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

// TS errorResponse가 ZodError로 만드는 422 본문(http.ts:75-88).
function expectZod(
  res: ApiResponse,
  schema: typeof personnelCommand | typeof personnelQuery,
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
  return created.parse(res.body).id;
}

async function read(c: Client, query: Record<string, string> = {}) {
  const res = await get(c, query);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return overview.parse(res.body);
}
const browse = (
  kind: string,
  employeeId?: string,
  view = "manage",
): Record<string, string> =>
  employeeId ? { kind, employeeId, view } : { kind, view };

const career = (extra: Record<string, unknown> = {}) => ({
  kind: "CAREER",
  employer: "가상 근무처",
  position: "담당",
  from: "2016-01-01",
  to: "2018-03-31",
  ...extra,
});
function create(
  employeeId: string,
  details: Record<string, unknown> | null,
  source = "EMPLOYEE_STATEMENT",
) {
  return {
    action: "create",
    requestId: randomUUID(),
    employeeId,
    details,
    source,
  };
}
function target(action: string, recordId: string, rowVersion: number) {
  return { action, requestId: randomUUID(), recordId, rowVersion };
}

// actor의 personnel.* 감사 건수("action outcome" -> 건수).
async function audits(actorId: string) {
  const { rows } = await db.query(
    `select action || ' ' || outcome as key, count(*)::int as n from audit_events
      where actor_id = $1 and action like 'personnel.%' group by 1`,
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
    `select outcome, subject_ids, changed_fields from audit_events
      where actor_id = $1 and action = $2 order by occurred_at desc, id desc limit 1`,
    [actorId, action],
  );
  return rows[0];
}

async function record(id: string) {
  const { rows } = await db.query(
    `select employee_id, kind, details, source, status, row_version, created_by,
       approved_by, approved_at is not null as approved
     from personnel_records where id = $1`,
    [id],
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

const loginNames = Object.values(USERS);
async function purge() {
  const orgs = `select id from organizations where code like $1`;
  const like = [`${TAG}%`];
  await db.query(
    `delete from personnel_records where employee_id in (
       select id from employees where org_id in (${orgs}))`,
    like,
  );
  await db.query(
    `delete from command_results where actor_id in (
       select id from app_users where subject = any($1))`,
    [loginNames],
  );
  await db.query(`delete from app_users where subject = any($1)`, [loginNames]);
  await db.query(`delete from "user" where username = any($1)`, [loginNames]);
  await db.query(`delete from employees where org_id in (${orgs})`, like);
  await db.query(`delete from organizations where code like $1`, like);
}

async function insertEmployee(
  employeeNo: string,
  name: string,
  status = "ACTIVE",
  deleted = false,
) {
  const { rows } = await db.query(
    `insert into employees (employee_no, name, org_id, hire_date, status, retired_on, deleted_at)
     values ($1, $2, $3, '2021-01-01', $4::varchar,
       case when $4::varchar = 'RETIRED' then date '2024-01-01' end, case when $5 then now() end)
     returning id`,
    [employeeNo, name, org, status, deleted],
  );
  return rows[0].id as string;
}

beforeAll(async () => {
  await purge();
  org = (
    await db.query(
      `insert into organizations (code, name) values ($1, '검증용 조직') returning id`,
      [TAG],
    )
  ).rows[0].id;
  otherOrg = (
    await db.query(
      `insert into organizations (code, name) values ($1, '다른 조직') returning id`,
      [`${TAG}-B`],
    )
  ).rows[0].id;
  emp.target = await insertEmployee(`${TAG}-01`, "가상 사원");
  emp.other = await insertEmployee(`${TAG}-02`, "가상 사원 둘");
  emp.retired = await insertEmployee(`${TAG}-03`, "가상 퇴직자", "RETIRED");
  emp.removed = await insertEmployee(`${TAG}-04`, "가상 삭제", "ACTIVE", true);
  emp.paged = await insertEmployee(`${TAG}-05`, "가상 기록 많음");
  emp.leave = await insertEmployee(`${TAG}-06`, "가상 휴직자");
  emp.idem = await insertEmployee(`${TAG}-07`, "가상 멱등 대상");
  emp.free = await insertEmployee(`${TAG}-08`, "가상 권한 버전");
  clients.self = await api.createUser({
    username: USERS.self,
    role: "ORG_MANAGER",
    orgId: org,
    dataScope: "ORG",
    employeeId: emp.target,
  });
  clients.other = await api.createUser({
    username: USERS.other,
    role: "ORG_MANAGER",
    orgId: org,
    dataScope: "ORG",
    employeeId: emp.other,
  });
  // 계정의 조직과 사원의 조직이 다르면 본인 기록이 없다.
  clients.stranger = await api.createUser({
    username: USERS.stranger,
    role: "ORG_MANAGER",
    orgId: otherOrg,
    dataScope: "ORG",
    employeeId: emp.leave,
  });
  clients.finance = await api.createUser({
    username: USERS.finance,
    role: "FINANCE_MANAGER",
    orgId: org,
    dataScope: "ALL",
  });
  clients.temp = await api.createUser({
    username: USERS.temp,
    role: "HR_ADMIN",
    orgId: org,
    dataScope: "ALL",
  });
  for (const key of Object.keys(USERS) as (keyof typeof USERS)[])
    ids[key] = await actorOf(USERS[key]);
  admin = await api.as("hr-admin");
  adminId = await actorOf("hr-admin");
  // 쪽수 시험용 승인 기록 21건(가장 최근이 근무처 20).
  await db.query(
    `insert into personnel_records (employee_id, kind, details, source, status, created_by,
       created_at, approved_by, approved_at)
     select $1, 'CAREER',
       jsonb_build_object('kind', 'CAREER', 'employer', '근무처 ' || n, 'position', '담당',
         'from', '2016-01-01', 'to', null),
       'HR_RECORD', 'APPROVED', $2, timestamptz '2024-01-01 00:00:00+00' + n * interval '1 day',
       $2, timestamptz '2024-02-01 01:02:03.456+00'
     from generate_series(0, 20) as n`,
    [emp.paged, adminId],
  );
});

afterAll(async () => {
  await purge();
  await api.cleanup();
});

describe("조회", () => {
  it("세션, 조회 조건, 권한 순서로 거절한다", async () => {
    expectProblem(
      await get(api.anonymous()),
      401,
      "UNAUTHENTICATED",
      "로그인이 필요합니다",
    );
    const bad = { page: "0" };
    expectZod(await get(clients.finance, bad), personnelQuery, bad);
    expectProblem(await get(clients.finance), 403, "FORBIDDEN", DENIED);
    expectProblem(await get(clients.stranger), 403, "FORBIDDEN", DENIED);
  });

  it("조회 조건 Zod 오류는 422다", async () => {
    const queries: Record<string, string>[] = [
      { view: "MANAGE" },
      { view: "" },
      { kind: "career" },
      { employee: "가".repeat(81) },
      { employeeId: "x" },
      { page: "" },
      { page: "10001" },
      { page: "1.5" },
      { page: "x" },
      { page: "-1e20" },
      { view: "x", employee: "가".repeat(81), employeeId: "x", kind: "x" },
    ];
    for (const query of queries)
      expectZod(await get(admin, query), personnelQuery, query);
  });

  it("본인 보기는 승인된 본인 기록만, 징계와 관리 보기와 다른 사원은 403이다", async () => {
    const mine = await read(clients.self, { extra: "무시" });
    expect(mine).toEqual({
      view: "self",
      canManage: false,
      canSelf: true,
      allowedKinds: selfKinds,
      kind: "CAREER",
      employees: [],
      selected: {
        id: emp.target,
        employeeNo: `${TAG}-01`,
        name: "가상 사원",
        orgName: "검증용 조직",
      },
      records: [],
      hasNextPage: false,
      canChange: false,
    });
    // 관리 보기를 요청해도 관리 권한이 없으면 403, 본인 id는 원문 문자열로 비교한다.
    for (const query of [
      browse("CAREER", undefined, "manage"),
      browse("DISCIPLINE", undefined, "self"),
      browse("CAREER", emp.other, "self"),
      browse("CAREER", emp.target.toUpperCase(), "self"),
    ])
      expectProblem(await get(clients.self, query), 403, "FORBIDDEN", DENIED);
    expect(
      (await read(clients.self, browse("CAREER", emp.target, "self"))).selected
        ?.id,
    ).toBe(emp.target);
  });

  it("관리 보기는 검색, 대상 사원, 처리 가능 여부를 준다", async () => {
    const body = await read(admin, {
      view: "manage",
      employee: ` ${TAG}-0 `,
      employeeId: emp.target.toUpperCase(),
    });
    expect(body).toMatchObject({
      view: "manage",
      canManage: true,
      allowedKinds: [...personnelKinds],
      kind: "CAREER",
      selected: {
        id: emp.target,
        employeeNo: `${TAG}-01`,
        name: "가상 사원",
        orgName: "검증용 조직",
      },
      records: [],
      hasNextPage: false,
      canChange: true,
    });
    // 검색은 사번 순, 삭제한 사원은 빼고 퇴직 사원은 넣는다.
    expect(body.employees.map((e) => e.employeeNo)).toEqual([
      `${TAG}-01`,
      `${TAG}-02`,
      `${TAG}-03`,
      `${TAG}-05`,
      `${TAG}-06`,
      `${TAG}-07`,
      `${TAG}-08`,
    ]);
    expect(
      (await read(admin, { view: "manage", employee: "API_PSN" })).employees,
    ).toEqual([]);
    // 퇴직 사원과 관리자 본인은 처리할 수 없다.
    for (const employeeId of [emp.retired, SEED_E001])
      expect((await read(admin, browse("CAREER", employeeId))).canChange).toBe(
        false,
      );
    for (const employeeId of [randomUUID(), emp.removed])
      expectProblem(
        await get(admin, browse("CAREER", employeeId)),
        404,
        "NOT_FOUND",
        "사원을 찾을 수 없습니다.",
      );
    // 대상이 없으면 기록과 처리 가능 여부가 비어 있다.
    expect(await read(admin, browse("EDUCATION"))).toMatchObject({
      view: "manage",
      kind: "EDUCATION",
      selected: null,
      records: [],
      canChange: false,
    });
  });

  it("기록은 20건씩 최신 순이고 승인 시각은 ISO 문자열이다", async () => {
    const first = await read(admin, browse("CAREER", emp.paged));
    expect(first.records).toHaveLength(20);
    expect(first.hasNextPage).toBe(true);
    expect(first.records[0]).toMatchObject({
      kind: "CAREER",
      details: {
        kind: "CAREER",
        employer: "근무처 20",
        position: "담당",
        from: "2016-01-01",
        to: null,
      },
      source: "HR_RECORD",
      status: "APPROVED",
      rowVersion: 1,
      approvedAt: "2024-02-01T01:02:03.456Z",
    });
    const second = await read(admin, {
      ...browse("CAREER", emp.paged),
      page: "2",
    });
    expect(second.records.map((r) => r.details)).toEqual([
      expect.objectContaining({ employer: "근무처 0" }),
    ]);
    expect(second.hasNextPage).toBe(false);
  });

  it("민감 분류는 대상이 있을 때만 열람 감사를 남긴다", async () => {
    const before = await audits(adminId);
    await read(admin, browse("MILITARY"));
    await read(admin, browse("CAREER", emp.other));
    expect(delta(before, await audits(adminId))).toEqual({});
    await read(admin, browse("MILITARY", emp.other.toUpperCase()));
    await read(admin, browse("DISCIPLINE", emp.other));
    expect(delta(before, await audits(adminId))).toEqual({
      "personnel.sensitive_read.military SUCCESS": 1,
      "personnel.sensitive_read.discipline SUCCESS": 1,
    });
    expect(
      await lastAudit(adminId, "personnel.sensitive_read.military"),
    ).toMatchObject({ outcome: "SUCCESS", subject_ids: [emp.other] });
  });
});

describe("변경 오류", () => {
  it("요청 출처, JSON, 인증을 본문 검사보다 먼저 확인한다", async () => {
    expectProblem(
      await post(clients.self, null, { origin: "http://elsewhere.test" }),
      403,
      "FORBIDDEN",
      "허용되지 않은 요청 출처입니다",
    );
    expectProblem(
      await post(clients.self, {}, { "content-type": "text/plain" }),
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

  it("본문 오류는 권한 확인 전 Zod 422이고 감사를 남기지 않는다", async () => {
    const id = "11111111-1111-4111-8111-111111111111";
    const bodies: unknown[] = [
      null,
      [],
      "create",
      {},
      { action: "APPROVE" },
      { action: "create" },
      { action: "approve" },
      { ...target("approve", id, 0), extra: 1 },
      { ...create(id, career()), source: "X" },
      create(id, null),
      create(id, { kind: "career" }),
      create(id, career({ to: undefined })),
      create(id, career({ from: "2018-04-01" })),
      create(id, career({ employer: "", to: "2010-01-01", extra: 1 })),
      create(id, career({ employer: "900101-1234567" })),
      create(id, career({ employer: "x".repeat(101) })),
      create(id, {
        kind: "EDUCATION",
        school: "대학",
        level: "PHD",
        major: "",
        year: 1899,
      }),
      create(id, { kind: "CERTIFICATE", title: "", issuer: null, date: "x" }),
      create(id, { kind: "DISCIPLINE", measure: "FIRE", date: "2022" }),
      create(id, {
        kind: "EMERGENCY_CONTACT",
        relationship: "FAMILY",
        phone: "9001011234567",
      }),
      create(id, {
        kind: "EMERGENCY_CONTACT",
        relationship: "FAMILY",
        phone: "010.1234.5678",
      }),
      create(id, {
        kind: "MILITARY",
        status: "COMPLETED",
        idNumber: "000000-0000000",
      }),
      { ...create(id, career()), recordId: id },
      {
        ...target("update", id, 1),
        details: career(),
        source: "HR_RECORD",
        employeeId: id,
      },
    ];
    for (const [client, actor] of [
      [clients.self, ids.self],
      [admin, adminId],
    ] as const) {
      const before = await audits(actor);
      for (const body of bodies)
        expectZod(await post(client, body), personnelCommand, body);
      expect(delta(before, await audits(actor))).toEqual({});
    }
    expectZod(
      await post(admin, new RawBody('{"action":')),
      personnelCommand,
      null,
    );
  });

  it("관리 권한이 없으면 403이고 대상 없는 DENIED 감사를 남긴다", async () => {
    const before = await audits(ids.self);
    expectProblem(
      await post(clients.self, create(emp.other, career())),
      403,
      "FORBIDDEN",
      DENIED,
    );
    expectProblem(
      await post(clients.finance, target("approve", randomUUID(), 1)),
      403,
      "FORBIDDEN",
      DENIED,
    );
    expect(delta(before, await audits(ids.self))).toEqual({
      "personnel.create DENIED": 1,
    });
    expect(await lastAudit(ids.self, "personnel.create")).toEqual({
      outcome: "DENIED",
      subject_ids: [],
      changed_fields: [],
    });
    expect(await lastAudit(ids.finance, "personnel.approve")).toEqual({
      outcome: "DENIED",
      subject_ids: [],
      changed_fields: [],
    });
  });

  it("없는 기록과 사원은 404, 본인 기록은 403, 퇴직 사원은 409다", async () => {
    const before = await audits(adminId);
    for (const action of ["approve", "discard"])
      expectProblem(
        await post(admin, target(action, randomUUID(), 1)),
        404,
        "NOT_FOUND",
        MISSING,
      );
    expectProblem(
      await post(admin, {
        ...target("update", randomUUID(), 1),
        details: career(),
        source: "HR_RECORD",
      }),
      404,
      "NOT_FOUND",
      MISSING,
    );
    for (const employeeId of [randomUUID(), emp.removed])
      expectProblem(
        await post(admin, create(employeeId, career())),
        404,
        "NOT_FOUND",
        "사원을 찾을 수 없습니다.",
      );
    expectProblem(
      await post(admin, create(SEED_E001, career())),
      403,
      "FORBIDDEN",
      "관리자가 본인의 인사기록을 처리할 수 없습니다.",
    );
    expectProblem(
      await post(admin, create(emp.retired, career())),
      409,
      "PERSONNEL_CONFLICT",
      "퇴직 사원의 인사기록은 읽기 전용입니다.",
    );
    expect(delta(before, await audits(adminId))).toEqual({
      "personnel.approve FAILED": 1,
      "personnel.discard FAILED": 1,
      "personnel.update FAILED": 1,
      "personnel.create FAILED": 3,
      "personnel.create DENIED": 1,
    });
  });
});

describe("원본 흐름", () => {
  it("본인/관리자와 민감 분류를 분리하고 승인된 구조화 기록만 노출한다", async () => {
    const before = await audits(adminId);
    const first = create(emp.target, career({ employer: " 가상 근무처 " }));
    const recordId = ok(await post(admin, first));
    expect(ok(await post(admin, first))).toBe(recordId);
    expect(await record(recordId)).toEqual({
      employee_id: emp.target,
      kind: "CAREER",
      details: career(),
      source: "EMPLOYEE_STATEMENT",
      status: "DRAFT",
      row_version: 1,
      created_by: adminId,
      approved_by: null,
      approved: false,
    });
    expect(await lastAudit(adminId, "personnel.create")).toEqual({
      outcome: "SUCCESS",
      subject_ids: [emp.target, recordId],
      changed_fields: ["kind", "source", "status"],
    });
    const draft = await read(admin, browse("CAREER", emp.target));
    expect(draft.records).toEqual([
      {
        id: recordId,
        kind: "CAREER",
        details: career(),
        source: "EMPLOYEE_STATEMENT",
        status: "DRAFT",
        rowVersion: 1,
        approvedAt: null,
      },
    ]);
    expect((await read(clients.self)).records).toEqual([]);

    ok(
      await post(admin, {
        ...target("update", recordId, 1),
        details: career({ employer: "검증한 근무처", to: null }),
        source: "HR_RECORD",
      }),
    );
    expect(await lastAudit(adminId, "personnel.update")).toEqual({
      outcome: "SUCCESS",
      subject_ids: [emp.target, recordId],
      changed_fields: ["details", "source"],
    });
    expectProblem(
      await post(admin, target("approve", recordId, 1)),
      409,
      "PERSONNEL_CONFLICT",
      "인사기록이 변경되었습니다. 다시 조회하세요.",
    );
    ok(await post(admin, target("approve", recordId, 2)));
    expect(await lastAudit(adminId, "personnel.approve")).toEqual({
      outcome: "SUCCESS",
      subject_ids: [emp.target, recordId],
      changed_fields: ["status"],
    });
    expect(await record(recordId)).toMatchObject({
      status: "APPROVED",
      row_version: 3,
      approved_by: adminId,
      approved: true,
    });
    const approved = await read(clients.self);
    expect(approved.records).toEqual([
      expect.objectContaining({
        status: "APPROVED",
        source: "HR_RECORD",
        rowVersion: 3,
        details: career({ employer: "검증한 근무처", to: null }),
      }),
    ]);
    expect(approved.records[0]!.approvedAt).toMatch(
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/,
    );
    expectProblem(
      await get(clients.other, browse("CAREER", emp.target, "self")),
      403,
      "FORBIDDEN",
      DENIED,
    );
    expectProblem(
      await post(admin, {
        ...target("update", recordId, 3),
        details: career(),
        source: "HR_RECORD",
      }),
      409,
      "PERSONNEL_CONFLICT",
      "작성 중인 인사기록만 변경할 수 있습니다.",
    );

    // 분류 변경과 폐기.
    const second = ok(await post(admin, create(emp.target, career())));
    expectProblem(
      await post(admin, {
        ...target("update", second, 1),
        details: { kind: "MILITARY", status: "COMPLETED" },
        source: "HR_RECORD",
      }),
      409,
      "PERSONNEL_CONFLICT",
      "인사기록 분류는 변경할 수 없습니다.",
    );
    ok(await post(admin, target("discard", second, 1)));
    expect(await record(second)).toMatchObject({
      status: "DISCARDED",
      row_version: 2,
      approved_by: null,
    });
    expect(
      (await read(admin, browse("CAREER", emp.target))).records.map(
        (r) => r.status,
      ),
    ).toEqual(["DISCARDED", "APPROVED"]);
    expect((await read(clients.self)).records).toHaveLength(1);

    // 비상 연락처는 숫자만 저장하고 본인 열람은 민감 열람 감사를 남긴다(번호는 감사에 없다).
    const phone = "01000000000";
    const contact = create(emp.target, {
      kind: "EMERGENCY_CONTACT",
      relationship: "FAMILY",
      phone: "010-0000-0000",
    });
    const contactId = ok(await post(admin, contact));
    ok(await post(admin, target("approve", contactId, 1)));
    const selfBefore = await audits(ids.self);
    expect(
      (await read(clients.self, browse("EMERGENCY_CONTACT", undefined, "self")))
        .records[0]?.details,
    ).toEqual({ kind: "EMERGENCY_CONTACT", relationship: "FAMILY", phone });
    expect(delta(selfBefore, await audits(ids.self))).toEqual({
      "personnel.sensitive_read.emergency_contact SUCCESS": 1,
    });
    const events = await db.query(
      `select subject_ids from audit_events
        where actor_id = $1 and action = 'personnel.sensitive_read.emergency_contact'`,
      [ids.self],
    );
    expect(events.rows).toEqual([{ subject_ids: [emp.target] }]);
    expect(JSON.stringify(events.rows)).not.toContain(phone);

    // 징계는 본인 보기에서 열 수 없다.
    const punishment = create(
      emp.target,
      { kind: "DISCIPLINE", measure: "WARNING", date: "2022-03-01" },
      "HR_RECORD",
    );
    const disciplineId = ok(await post(admin, punishment));
    ok(await post(admin, target("approve", disciplineId, 1)));
    expectProblem(
      await get(clients.self, browse("DISCIPLINE", undefined, "self")),
      403,
      "FORBIDDEN",
      DENIED,
    );

    // 대문자 사원 id로 등록하면 감사 대상도 원문이다.
    const upper = ok(
      await post(admin, create(emp.other.toUpperCase(), career())),
    );
    expect(await lastAudit(adminId, "personnel.create")).toEqual({
      outcome: "SUCCESS",
      subject_ids: [emp.other.toUpperCase(), upper],
      changed_fields: ["kind", "source", "status"],
    });
    expect(await record(upper)).toMatchObject({ employee_id: emp.other });

    expect(delta(before, await audits(adminId))).toEqual({
      "personnel.create SUCCESS": 5,
      "personnel.update SUCCESS": 1,
      "personnel.update FAILED": 2,
      "personnel.approve SUCCESS": 3,
      "personnel.approve FAILED": 1,
      "personnel.discard SUCCESS": 1,
    });

    // 휴직 등 재직이 아니면 본인 기록이 없다.
    await db.query(`update employees set status = 'LEAVE' where id = $1`, [
      emp.target,
    ]);
    try {
      expectProblem(await get(clients.self), 403, "FORBIDDEN", DENIED);
    } finally {
      await db.query(`update employees set status = 'ACTIVE' where id = $1`, [
        emp.target,
      ]);
    }
  });

  it("저장 뒤 권한 버전이 바뀌면 재전송은 403이다", async () => {
    const command = create(emp.free, career());
    const id = ok(await post(clients.temp, command));
    expect(ok(await post(clients.temp, command))).toBe(id);
    await db.query(
      `update app_users set authz_version = authz_version + 1 where id = $1`,
      [ids.temp],
    );
    const before = await audits(ids.temp);
    expectProblem(await post(clients.temp, command), 403, "FORBIDDEN", DENIED);
    expect(delta(before, await audits(ids.temp))).toEqual({
      "personnel.create DENIED": 1,
    });
    ok(await post(clients.temp, create(emp.free, career())));
  });
});

// 모듈 계획 0.6절 멱등 사례. personnel.change는 인라인 멱등이고 해시 입력은 personnelCommand.parse(body)
// 전체다(route.ts:35, service.ts:326). 다른 해시는 409 PERSONNEL_CONFLICT "요청 ID가 다른 내용에
// 사용되었습니다."다. (1) details.to는 nullable 필수라 생략은 422이고 null은 다른 해시다. (2) 배열과 (5) 중첩
// 객체 안 배열은 스키마에 없다(중첩 객체 details의 키 순서는 해시에 들어가지 않는다). (3) .default()는 명령
// 스키마에 없다. (4) 제목 trim과 전화번호의 공백, 하이픈 제거는 같은 해시다. 저장한 결과는 성공뿐이다.
// (6) Next와 Rust 동시 요청은 tests/api/command-handoff.test.ts가 본다.
describe("멱등 (0.6)", () => {
  const digest = (body: unknown) =>
    createHash("sha256")
      .update(JSON.stringify(personnelCommand.parse(body)))
      .digest("hex");
  async function stored(requestId: string) {
    const { rows } = await db.query(
      `select payload_hash, authz_version, http_status, result from command_results
        where actor_id = $1 and operation = 'personnel.change' and idempotency_key = $2`,
      [adminId, requestId],
    );
    return rows;
  }

  it("personnel.create: transform과 키 순서는 같은 해시, 다른 값은 409", async () => {
    const body = create(emp.idem, {
      kind: "EMERGENCY_CONTACT",
      relationship: "FRIEND",
      phone: " 010 1234-5678 ",
    });
    const before = await audits(adminId);
    const id = ok(await post(admin, body));
    expect(await stored(body.requestId)).toEqual([
      {
        payload_hash: digest(body),
        authz_version: 1,
        http_status: 200,
        result: { id },
      },
    ]);
    for (const same of [
      {
        ...body,
        details: {
          phone: "01012345678",
          relationship: "FRIEND",
          kind: "EMERGENCY_CONTACT",
        },
      },
      {
        source: body.source,
        details: body.details,
        employeeId: body.employeeId,
        requestId: body.requestId,
        action: body.action,
      },
    ])
      expect(ok(await post(admin, same))).toBe(id);
    for (const other of [
      { ...body, source: "HR_RECORD" },
      { ...body, employeeId: emp.idem.toUpperCase() },
      { ...body, details: { ...body.details, relationship: "FAMILY" } },
      { ...body, details: { ...body.details, phone: "+821012345678" } },
    ])
      expectProblem(
        await post(admin, other),
        409,
        "PERSONNEL_CONFLICT",
        REUSED,
      );
    expect(delta(before, await audits(adminId))).toEqual({
      "personnel.create SUCCESS": 1,
      "personnel.create FAILED": 4,
    });
  });

  it("personnel.update와 approve: null과 생략, 제목 trim", async () => {
    const recordId = ok(await post(admin, create(emp.idem, career())));
    const body = {
      ...target("update", recordId, 1),
      details: career({ employer: " 멱등 근무처 ", to: null }),
      source: "HR_RECORD",
    };
    const before = await audits(adminId);
    expect(ok(await post(admin, body))).toBe(recordId);
    expect(await stored(body.requestId)).toEqual([
      {
        payload_hash: digest(body),
        authz_version: 1,
        http_status: 200,
        result: { id: recordId },
      },
    ]);
    // 행 버전이 올랐어도 같은 해시는 저장 결과다.
    expect(
      ok(
        await post(admin, {
          ...body,
          details: career({ employer: "멱등 근무처", to: null }),
        }),
      ),
    ).toBe(recordId);
    expectProblem(
      await post(admin, {
        ...body,
        details: career({ employer: "멱등 근무처" }),
      }),
      409,
      "PERSONNEL_CONFLICT",
      REUSED,
    );
    const omitted = { ...body, details: career({ to: undefined }) };
    expectZod(await post(admin, omitted), personnelCommand, omitted);

    const approve = target("approve", recordId, 2);
    expect(ok(await post(admin, approve))).toBe(recordId);
    expect(ok(await post(admin, { ...approve }))).toBe(recordId);
    // approve와 discard는 같은 대상이라도 다른 해시다.
    expectProblem(
      await post(admin, { ...approve, action: "discard" }),
      409,
      "PERSONNEL_CONFLICT",
      REUSED,
    );
    expect(await record(recordId)).toMatchObject({
      status: "APPROVED",
      row_version: 3,
    });
    expect(delta(before, await audits(adminId))).toEqual({
      "personnel.update SUCCESS": 1,
      "personnel.update FAILED": 1,
      "personnel.approve SUCCESS": 1,
      "personnel.discard FAILED": 1,
    });
  });
});
