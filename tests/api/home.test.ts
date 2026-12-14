import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { homeModeUpdate } from "../../packages/contracts/home";
import { policyForRole } from "../../packages/core/authz";
import {
  api,
  type ApiResponse,
  type Client,
  db,
  expectUpstream,
  RawBody,
} from "./harness";

// 홈과 내 정보(GET /api/home, GET /api/home/system, GET/PUT /api/home/mode, GET /api/my-profile, GET /api/my-profile/view).
// tests/integration/home-mode.test.ts를 HTTP로 옮기고(원본은 Task 10.4까지 둔다), 원본 시험이 없는
// /api/home, /api/my-profile, /api/my-profile/view는 권한별(emp.read 없음, approval.decide 없음,
// 역할 정책 없음) 응답 모양과 readSection 실패 처리를 더한다.
// 로그인은 언제나 Caddy를 거친다. AX_RECORD_SIDE=rust면 이 경로들만 같은 쿠키로 api:8081에 직접 보낸다.
// 응답을 next와 rust 기록에서 같게 하려고 시험 전용 조직, 사원, 법인, 결재 요청(접수 번호 고정)을 만들고
// 끝나면 지운다.
// 원본의 "비활성 계정은 읽기와 쓰기가 403"은 HTTP에서는 요청 컨텍스트가 먼저 막는다(활성화된 업무 계정이
// 아닙니다). 서비스의 403 "업무 계정 정보가 변경되었습니다"는 요청 컨텍스트 확인과 서비스 조회 사이에 권한
// 버전이 바뀔 때만 나와 HTTP로는 결정적으로 재현할 수 없다.
const rust = process.env.AX_RECORD_SIDE === "rust";
const CODES = ["API-HOME-A", "API-HOME-B"];
const CORPS = ["API-HOME-C1", "API-HOME-C2", "API-HOME-C3"];
const COURSE = "api-home-course";
const RECEIPTS = [990000001, 990000002, 990000003, 990000004, 990000005];
const BROKEN_RECEIPT = 990000009;
const USERS = {
  member: "api-home-member",
  plain: "api-home-plain",
  admin: "api-home-admin",
  reviewer: "api-home-reviewer",
  buyer: "api-home-buyer",
  nobody: "api-home-nobody",
};
const EMPLOYEES = [
  "API-HOME-01",
  "API-HOME-02",
  "API-HOME-03",
  "API-HOME-04",
  "API-HOME-05",
];
const NO_EMP_READ = "인사 정보를 조회할 권한이 없습니다";

const problem = z
  .object({ code: z.string(), message: z.string(), correlationId: z.uuid() })
  .strict();
const mode = z.object({ mode: z.enum(["portal", "work"]) }).strict();
const directoryEmployee = z
  .object({
    id: z.uuid(),
    employeeNo: z.string(),
    name: z.string(),
    orgId: z.uuid(),
    status: z.string(),
  })
  .strict();
const directoryOrg = z
  .object({
    id: z.uuid(),
    code: z.string(),
    name: z.string(),
    parentId: z.uuid().nullable(),
  })
  .strict();
// OrganizationOverview["self"]. corporation은 배정이 없으면 키가 없다.
const self = z
  .object({
    employee: directoryEmployee.nullable(),
    organization: directoryOrg.nullable(),
    corporation: z.object({ code: z.string(), name: z.string() }).strict(),
    manager: directoryEmployee.nullable(),
  })
  .partial({ corporation: true })
  .strict();
const permissions = z.array(z.string());
const dataScope = z.enum(["ALL", "ORG", "SELF"]);
const home = z
  .object({
    initialMode: z.enum(["portal", "work"]),
    permissions,
    dataScope,
    salaryRead: z.boolean(),
    latestDraft: z
      .object({
        id: z.uuid(),
        rowVersion: z.number(),
        updatedAt: z.iso.datetime(),
        course: z
          .object({ id: z.string(), code: z.string(), name: z.string() })
          .strict()
          .nullable(),
        status: z.literal("DRAFT"),
      })
      .strict()
      .nullable(),
    failed: z
      .object({
        education: z.boolean(),
        organization: z.boolean(),
        approvals: z.boolean(),
      })
      .strict(),
    pendingApprovals: z.array(
      z
        .object({ id: z.uuid(), receipt: z.string(), title: z.string() })
        .strict(),
    ),
    organization: self,
  })
  .strict();
const myProfileSelf = z.object({ self }).strict();
const myProfile = z
  .object({
    permissions,
    dataScope,
    salaryRead: z.boolean(),
    profile: z
      .object({
        employeeNo: z.string(),
        name: z.string(),
        status: z.string(),
        organization: z.string().nullable(),
        corporation: z.string().nullable(),
        manager: z.string().nullable(),
      })
      .strict()
      .nullable(),
  })
  .strict();

const clients: Record<keyof typeof USERS, Client> = {} as never;
const actors: Record<keyof typeof USERS, string> = {} as never;
const employees: string[] = [];
let orgA: string;
let orgB: string;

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
const get = (c: Client, path: string) => call(c, "GET", path);
const putMode = (c: Client, body: unknown, headers?: Record<string, string>) =>
  call(c, "PUT", "/api/home/mode", body, headers);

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
function expectZod(res: ApiResponse, input: unknown) {
  const error = homeModeUpdate.safeParse(input).error;
  expect(error).toBeDefined();
  expect(res.status).toBe(422);
  expect(res.body).toEqual({
    code: "VALIDATION",
    message: "입력값을 확인하세요",
    details: error?.flatten(),
    issues: error?.issues.map(({ path, message }) => ({ path, message })),
    correlationId: expect.any(String),
  });
}

function ok<T>(res: ApiResponse, schema: z.ZodType<T>): T {
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return schema.parse(res.body);
}

const ordered = (role: string) => [...policyForRole(role).permissions];

async function purge() {
  const names = Object.values(USERS);
  const accounts = (
    await db.query(
      `select id from app_users where issuer = 'local-password' and subject = any($1)`,
      [names],
    )
  ).rows.map((r) => r.id as string);
  const requests = (
    await db.query(
      `select id from approval_requests where receipt = any($1::bigint[])`,
      [[...RECEIPTS, BROKEN_RECEIPT]],
    )
  ).rows.map((r) => r.id as string);
  await db.query(
    `delete from education_submissions where approval_id = any($1)`,
    [requests],
  );
  await db.query(`delete from approval_steps where request_id = any($1)`, [
    requests,
  ]);
  await db.query(`delete from approval_requests where id = any($1)`, [
    requests,
  ]);
  await db.query(`delete from education_drafts where owner_id = any($1)`, [
    accounts,
  ]);
  await db.query(`delete from education_courses where id = $1`, [COURSE]);
  await db.query(
    `delete from hr_corporation_assignments where corporation_id in (
       select id from hr_corporations where code = any($1))`,
    [CORPS],
  );
  await db.query(`delete from hr_corporations where code = any($1)`, [CORPS]);
  await db.query(
    `delete from app_users where issuer = 'local-password' and subject = any($1)`,
    [names],
  );
  await db.query(`delete from "user" where username = any($1)`, [names]);
  const orgs = (
    await db.query(`select id from organizations where code = any($1)`, [CODES])
  ).rows.map((r) => r.id as string);
  await db.query(
    `update organizations set manager_employee_id = null where id = any($1)`,
    [orgs],
  );
  await db.query(`delete from employees where employee_no = any($1)`, [
    EMPLOYEES,
  ]);
  await db.query(`delete from organizations where id = any($1)`, [orgs]);
}

async function insertOrg(code: string, name: string) {
  const { rows } = await db.query(
    `insert into organizations (code, name) values ($1, $2) returning id`,
    [code, name],
  );
  return rows[0].id as string;
}

async function insertEmployee(orgId: string, employeeNo: string, name: string) {
  const { rows } = await db.query(
    `insert into employees (employee_no, name, org_id, hire_date, status)
     values ($1, $2, $3, '2026-01-02', 'ACTIVE') returning id`,
    [employeeNo, name, orgId],
  );
  return rows[0].id as string;
}

async function insertCorporation(code: string, name: string) {
  const { rows } = await db.query(
    `insert into hr_corporations (code, name) values ($1, $2) returning id`,
    [code, name],
  );
  return rows[0].id as string;
}

async function assign(
  corporationId: string,
  startsOn: string,
  cancelled = false,
) {
  await db.query(
    `insert into hr_corporation_assignments (org_id, corporation_id, starts_on, reason, registered_by, cancelled_at, cancelled_by)
     values ($1, $2, $3, '홈 시험 배정', $4, ${cancelled ? "now(), $4" : "null, null"})`,
    [orgA, corporationId, startsOn, actors.member],
  );
}

async function insertRequest(
  receipt: number,
  owner: string,
  title: string,
  submittedAt: string,
) {
  // 같은 제출 시각이면 id 내림차순이라, 실행마다 같은 순서가 되도록 id를 접수 번호로 고정한다(api-diff 대조).
  const { rows } = await db.query(
    `insert into approval_requests (id, receipt, kind, title, owner_id, employee_id, org_id, applicant, organization, submitted_at)
     values ($7, $1, 'education', $2, $3, $4, $5, '홈 시험 사원', '홈 시험 조직', $6) returning id`,
    [
      receipt,
      title,
      owner,
      employees[0],
      orgA,
      submittedAt,
      `a7e00000-0000-4000-8000-${String(receipt).padStart(12, "0")}`,
    ],
  );
  return rows[0].id as string;
}

async function insertStep(
  requestId: string,
  status: "PENDING" | "APPROVED",
  actedBy: string | null,
) {
  await db.query(
    `insert into approval_steps (request_id, ordinal, label, account_id, employee_id, name, status, acted_by)
     values ($1, 1, '검토', $2, $3, '홈 시험 검토자', $4, $5)`,
    [requestId, actors.reviewer, employees[2], status, actedBy],
  );
}

beforeAll(async () => {
  await purge();
  orgA = await insertOrg(CODES[0], "홈 시험 조직");
  orgB = await insertOrg(CODES[1], "홈 시험 조직 B");
  employees.push(
    await insertEmployee(orgA, EMPLOYEES[0], "홈 시험 사원"),
    await insertEmployee(orgA, EMPLOYEES[1], "홈 시험 조직장"),
    await insertEmployee(orgA, EMPLOYEES[2], "홈 시험 검토자"),
    await insertEmployee(orgB, EMPLOYEES[3], "홈 시험 단독 사원"),
    await insertEmployee(orgB, EMPLOYEES[4], "홈 시험 타조직 조직장"),
  );
  // 조직 A의 조직장은 같은 조직 재직 사원이다. 조직 B의 조직장은 다른 조직(A)에 속한 사원으로 두어
  // 조직장 조회 조건(같은 조직)에서 빠지게 한다.
  await db.query(
    `update organizations set manager_employee_id = $2 where id = $1`,
    [orgA, employees[1]],
  );
  await db.query(
    `update organizations set manager_employee_id = $2 where id = $1`,
    [orgB, employees[1]],
  );
  const roles: Record<
    keyof typeof USERS,
    [string, string, string, string | undefined]
  > = {
    member: ["ORG_MANAGER", orgA, "ORG", employees[0]],
    plain: ["ORG_MANAGER", orgB, "ORG", employees[3]],
    admin: ["HR_ADMIN", orgA, "ALL", undefined],
    reviewer: ["EDUCATION_REVIEWER", orgA, "ORG", employees[2]],
    buyer: ["PURCHASE_REQUESTER", orgA, "ORG", employees[0]],
    nobody: ["UNKNOWN_ROLE", orgA, "SELF", employees[0]],
  };
  for (const key of Object.keys(USERS) as (keyof typeof USERS)[]) {
    const [role, orgId, scope, employeeId] = roles[key];
    clients[key] = await api.createUser({
      username: USERS[key],
      role,
      orgId,
      dataScope: scope,
      employeeId,
    });
    const { rows } = await db.query(
      `select id from app_users where issuer = 'local-password' and subject = $1`,
      [USERS[key]],
    );
    actors[key] = rows[0].id;
  }
  // 오늘 적용 중인 법인은 시작일이 가장 늦은 유효 배정(C2)이다. 취소한 배정(C3)과 미래 배정(C1)은 빠진다.
  const [c1, c2, c3] = [
    await insertCorporation(CORPS[0], "홈 시험 미래 법인"),
    await insertCorporation(CORPS[1], "홈 시험 법인"),
    await insertCorporation(CORPS[2], "홈 시험 취소 법인"),
  ];
  await assign(c2, "2000-01-01");
  await assign(c3, "2001-01-01", true);
  await assign(c1, "2999-01-01");
  await db.query(
    `insert into education_courses (id, code, name) values ($1, 'API-HOME-EDU', '홈 시험 과정')`,
    [COURSE],
  );
  // 회원의 초안: 과정 있는 오래된 초안, 과정 있는 최신 초안, 상신한(목록에서 빠지는) 더 최신 초안.
  const drafts = [
    [actors.member, COURSE, "2001-01-01T00:00:00Z"],
    [actors.member, COURSE, "2001-02-03T04:05:06.789654Z"],
    [actors.member, COURSE, "2001-03-01T00:00:00Z"],
    [actors.admin, null, "2001-01-01T00:00:00Z"],
  ] as const;
  const draftIds: string[] = [];
  for (const [owner, course, at] of drafts) {
    const { rows } = await db.query(
      `insert into education_drafts (owner_id, course_id, reason, updated_at)
       values ($1, $2, '홈 시험 사유', $3) returning id`,
      [owner, course, at],
    );
    draftIds.push(rows[0].id);
  }
  const submitted = await insertRequest(
    RECEIPTS[4],
    actors.member,
    "상신한 교육 신청",
    "2001-03-02T00:00:00Z",
  );
  await db.query(
    `insert into education_submissions (approval_id, draft_id, course_id, course_code, course_name, reason)
     values ($1, $2, $3, 'API-HOME-EDU', '홈 시험 과정', '홈 시험 사유')`,
    [submitted, draftIds[2], COURSE],
  );
  // 검토자 결재함: 대기 4건(제출 시각이 같은 두 건 포함)과 처리한 1건.
  const pending = [
    [RECEIPTS[0], "대기 1", "2001-01-01T00:00:00Z"],
    [RECEIPTS[1], "대기 2", "2001-01-03T00:00:00Z"],
    [RECEIPTS[2], "대기 3", "2001-01-02T00:00:00Z"],
    [RECEIPTS[3], "대기 4", "2001-01-02T00:00:00Z"],
  ] as const;
  for (const [receipt, title, at] of pending)
    await insertStep(
      await insertRequest(receipt, actors.member, title, at),
      "PENDING",
      null,
    );
  await insertStep(submitted, "APPROVED", actors.reviewer);
});

afterAll(async () => {
  await purge();
  await api.cleanup();
});

describe("홈 화면 방식(원본 home-mode.test.ts)", () => {
  it("처음에는 업무 방식이고 계정마다 마지막 선택을 되살린다", async () => {
    const { member, admin } = clients;
    expect(ok(await get(member, "/api/home/mode"), mode)).toEqual({
      mode: "work",
    });
    expect(ok(await putMode(member, { mode: "portal" }), mode)).toEqual({
      mode: "portal",
    });
    expect(ok(await get(member, "/api/home/mode"), mode)).toEqual({
      mode: "portal",
    });
    expect(ok(await get(admin, "/api/home/mode"), mode)).toEqual({
      mode: "work",
    });
    expect(ok(await get(member, "/api/home"), home).initialMode).toBe("portal");
    expect(ok(await putMode(member, { mode: "work" }), mode)).toEqual({
      mode: "work",
    });
    expect(ok(await get(member, "/api/home/mode"), mode)).toEqual({
      mode: "work",
    });
  });

  it("지원하지 않는 방식과 다른 계정을 겨냥한 변경은 Zod 422이고 값은 그대로다", async () => {
    const { admin } = clients;
    const inputs: unknown[] = [
      { mode: "other" },
      { mode: "portal", actorId: actors.member },
      {},
      { mode: 1 },
      { mode: "x", b: 1, a: 2 },
      { a: 1 },
      { mode: "work", 'a"b': 1, 한: 2 },
      { mode: "work", 1: 1, b: 2, 0: 3 },
      [],
      "work",
      null,
    ];
    for (const input of inputs) expectZod(await putMode(admin, input), input);
    expectZod(await putMode(admin, new RawBody("{not json")), null);
    expect(ok(await get(admin, "/api/home/mode"), mode)).toEqual({
      mode: "work",
    });
  });

  it("요청 출처, JSON 형식, 로그인을 Zod보다 먼저 본다", async () => {
    const { admin } = clients;
    expectProblem(
      await putMode(
        admin,
        { mode: "other" },
        { origin: "http://evil.invalid" },
      ),
      403,
      "FORBIDDEN",
      "허용되지 않은 요청 출처입니다",
    );
    expectProblem(
      await putMode(admin, { mode: "other" }, { "content-type": "text/plain" }),
      422,
      "VALIDATION",
      "JSON 요청이 필요합니다",
    );
    expectProblem(
      await putMode(api.anonymous(), { mode: "other" }),
      401,
      "UNAUTHENTICATED",
      "로그인이 필요합니다",
    );
    expectProblem(
      await get(api.anonymous(), "/api/home/mode"),
      401,
      "UNAUTHENTICATED",
      "로그인이 필요합니다",
    );
  });

  it("BOM이 붙은 본문도 읽는다", async () => {
    const { admin } = clients;
    expect(
      ok(await putMode(admin, new RawBody('﻿{"mode":"work"}')), mode),
    ).toEqual({ mode: "work" });
  });
});

describe("GET /api/home", () => {
  it("세션이 없으면 401이다", async () => {
    for (const path of ["/api/home", "/api/home/system"])
      expectProblem(
        await get(api.anonymous(), path),
        401,
        "UNAUTHENTICATED",
        "로그인이 필요합니다",
      );
  });

  it("조직장은 최신 초안, 본인 조직 정보, 빈 결재 미리보기를 받는다", async () => {
    const body = ok(await get(clients.member, "/api/home"), home);
    expect(body).toEqual({
      initialMode: "work",
      permissions: ordered("ORG_MANAGER"),
      dataScope: "ORG",
      salaryRead: false,
      latestDraft: {
        id: expect.any(String),
        rowVersion: 1,
        updatedAt: "2001-02-03T04:05:06.789Z",
        course: { id: COURSE, code: "API-HOME-EDU", name: "홈 시험 과정" },
        status: "DRAFT",
      },
      failed: { education: false, organization: false, approvals: false },
      pendingApprovals: [],
      organization: {
        employee: {
          id: employees[0],
          employeeNo: EMPLOYEES[0],
          name: "홈 시험 사원",
          orgId: orgA,
          status: "ACTIVE",
        },
        organization: {
          id: orgA,
          code: CODES[0],
          name: "홈 시험 조직",
          parentId: null,
        },
        corporation: { code: CORPS[1], name: "홈 시험 법인" },
        manager: {
          id: employees[1],
          employeeNo: EMPLOYEES[1],
          name: "홈 시험 조직장",
          orgId: orgA,
          status: "ACTIVE",
        },
      },
    });
  });

  it("배정 법인과 같은 조직 조직장이 없으면 corporation 키가 없고 manager는 null이다", async () => {
    const body = ok(await get(clients.plain, "/api/home"), home);
    expect(body.organization).toEqual({
      employee: {
        id: employees[3],
        employeeNo: EMPLOYEES[3],
        name: "홈 시험 단독 사원",
        orgId: orgB,
        status: "ACTIVE",
      },
      organization: {
        id: orgB,
        code: CODES[1],
        name: "홈 시험 조직 B",
        parentId: null,
      },
      manager: null,
    });
    expect(Object.keys(body.organization)).not.toContain("corporation");
    expect(body.latestDraft).toBeNull();
  });

  it("사원이 연결되지 않은 HR 관리자는 급여 읽기와 과정 없는 초안을 받는다", async () => {
    const body = ok(await get(clients.admin, "/api/home"), home);
    expect(body).toMatchObject({
      permissions: ordered("HR_ADMIN"),
      dataScope: "ALL",
      salaryRead: true,
      latestDraft: { course: null, updatedAt: "2001-01-01T00:00:00.000Z" },
      failed: { education: false, organization: false, approvals: false },
      pendingApprovals: [],
      organization: { employee: null, organization: null, manager: null },
    });
    expect(Object.keys(body.organization)).toEqual([
      "employee",
      "organization",
      "manager",
    ]);
  });

  it("emp.read가 없는 검토자는 결재 미리보기 3건만 받고 조직 정보는 비어 있다", async () => {
    const body = ok(await get(clients.reviewer, "/api/home"), home);
    expect(body).toEqual({
      initialMode: "work",
      permissions: ordered("EDUCATION_REVIEWER"),
      dataScope: "ORG",
      salaryRead: false,
      latestDraft: null,
      failed: { education: false, organization: false, approvals: false },
      // 제출 시각 내림차순, 같으면 id 내림차순이다. 상신한 신청은 이미 처리해 빠진다.
      pendingApprovals: expect.any(Array),
      organization: { employee: null, organization: null, manager: null },
    });
    const rows = (
      await db.query(
        `select id, receipt, title from approval_requests where receipt = any($1::bigint[])
         order by submitted_at desc, id desc limit 3`,
        [RECEIPTS.slice(0, 4)],
      )
    ).rows.map((r) => ({
      id: r.id,
      receipt: `AX-${String(r.receipt).padStart(8, "0")}`,
      title: r.title,
    }));
    expect(body.pendingApprovals).toEqual(rows);
    expect(rows[0].title).toBe("대기 2");
  });

  // 시스템 홈(workspaceHome(ctx, false))은 결재 목록을 부르지 않는다. 나머지 영역은 /api/home과 같다.
  it("시스템 홈은 결재 미리보기 없이 같은 화면 데이터를 준다", async () => {
    for (const key of ["reviewer", "member", "admin"] as const) {
      const full = ok(await get(clients[key], "/api/home"), home);
      const system = ok(await get(clients[key], "/api/home/system"), home);
      expect(system).toEqual({ ...full, pendingApprovals: [] });
    }
  });

  it("approval.decide와 emp.read가 없는 계정은 모든 영역이 비어 있다", async () => {
    for (const [key, role] of [
      ["buyer", "PURCHASE_REQUESTER"],
      ["nobody", "UNKNOWN_ROLE"],
    ] as const) {
      const body = ok(await get(clients[key], "/api/home"), home);
      expect(body).toEqual({
        initialMode: "work",
        permissions: ordered(role),
        dataScope: key === "buyer" ? "ORG" : "SELF",
        salaryRead: false,
        latestDraft: null,
        failed: { education: false, organization: false, approvals: false },
        pendingApprovals: [],
        organization: { employee: null, organization: null, manager: null },
      });
    }
  });

  // readSection(home/workspace.ts:8-19): 401/403이 아닌 오류는 그 영역만 failed=true, data=null이다.
  // JS Date 범위(+275760-09-13) 밖 시각은 TS toISOString이 RangeError를 던진다. Postgres는 294276년까지 받는다.
  it("한 영역 조회가 실패하면 그 영역만 failed이고 나머지는 그대로다", async () => {
    const broken = await insertRequest(
      BROKEN_RECEIPT,
      actors.member,
      "시각이 깨진 신청",
      "280000-01-01T00:00:00Z",
    );
    await insertStep(broken, "PENDING", null);
    const { rows } = await db.query(
      `insert into education_drafts (owner_id, course_id, reason, updated_at)
       values ($1, $2, '깨진 초안', '280000-01-01T00:00:00Z') returning id`,
      [actors.member, COURSE],
    );
    try {
      const reviewer = ok(await get(clients.reviewer, "/api/home"), home);
      expect(reviewer.failed).toEqual({
        education: false,
        organization: false,
        approvals: true,
      });
      expect(reviewer.pendingApprovals).toEqual([]);
      // 시스템 홈은 결재 목록을 부르지 않아 깨진 결재 행이 있어도 실패가 아니다.
      const system = ok(await get(clients.reviewer, "/api/home/system"), home);
      expect(system.failed).toEqual({
        education: false,
        organization: false,
        approvals: false,
      });
      const member = ok(await get(clients.member, "/api/home"), home);
      expect(member.failed).toEqual({
        education: true,
        organization: false,
        approvals: false,
      });
      expect(member.latestDraft).toBeNull();
      expect(member.organization.employee?.id).toBe(employees[0]);
    } finally {
      await db.query(`delete from education_drafts where id = $1`, [
        rows[0].id,
      ]);
      await db.query(`delete from approval_steps where request_id = $1`, [
        broken,
      ]);
      await db.query(`delete from approval_requests where id = $1`, [broken]);
    }
  });

  it("비활성 계정은 홈과 화면 방식 읽기, 쓰기가 403이다", async () => {
    const { nobody } = clients;
    await db.query(`update app_users set active = 0 where id = $1`, [
      actors.nobody,
    ]);
    try {
      for (const res of [
        await get(nobody, "/api/home"),
        await get(nobody, "/api/home/system"),
        await get(nobody, "/api/home/mode"),
        await putMode(nobody, { mode: "portal" }),
        await get(nobody, "/api/my-profile"),
        await get(nobody, "/api/my-profile/view"),
      ])
        expectProblem(res, 403, "FORBIDDEN", "활성화된 업무 계정이 아닙니다");
    } finally {
      await db.query(`update app_users set active = 1 where id = $1`, [
        actors.nobody,
      ]);
    }
  });
});

describe("GET /api/my-profile", () => {
  it("본인 사원, 조직, 법인, 조직장을 self로 준다", async () => {
    const body = ok(
      await get(clients.member, "/api/my-profile"),
      myProfileSelf,
    );
    const view = ok(await get(clients.member, "/api/home"), home);
    expect(body).toEqual({ self: view.organization });
    expect(body.self.corporation).toEqual({
      code: CORPS[1],
      name: "홈 시험 법인",
    });
  });

  it("사원이 없으면 self는 모두 null이고 관리자도 관리 목록을 받지 않는다", async () => {
    expect(
      ok(await get(clients.admin, "/api/my-profile"), myProfileSelf),
    ).toEqual({ self: { employee: null, organization: null, manager: null } });
  });

  it("emp.read가 없으면 403이다", async () => {
    for (const key of ["reviewer", "buyer", "nobody"] as const)
      expectProblem(
        await get(clients[key], "/api/my-profile"),
        403,
        "FORBIDDEN",
        NO_EMP_READ,
      );
    expectProblem(
      await get(api.anonymous(), "/api/my-profile"),
      401,
      "UNAUTHENTICATED",
      "로그인이 필요합니다",
    );
  });
});

describe("GET /api/my-profile/view", () => {
  it("사원 정보를 이름만으로 요약한다", async () => {
    expect(
      ok(await get(clients.member, "/api/my-profile/view"), myProfile),
    ).toEqual({
      permissions: ordered("ORG_MANAGER"),
      dataScope: "ORG",
      salaryRead: false,
      profile: {
        employeeNo: EMPLOYEES[0],
        name: "홈 시험 사원",
        status: "ACTIVE",
        organization: "홈 시험 조직",
        corporation: "홈 시험 법인",
        manager: "홈 시험 조직장",
      },
    });
    expect(
      ok(await get(clients.plain, "/api/my-profile/view"), myProfile).profile,
    ).toEqual({
      employeeNo: EMPLOYEES[3],
      name: "홈 시험 단독 사원",
      status: "ACTIVE",
      organization: "홈 시험 조직 B",
      corporation: null,
      manager: null,
    });
  });

  it("사원이 없거나 emp.read가 없으면 profile은 null이다", async () => {
    expect(
      ok(await get(clients.admin, "/api/my-profile/view"), myProfile),
    ).toEqual({
      permissions: ordered("HR_ADMIN"),
      dataScope: "ALL",
      salaryRead: true,
      profile: null,
    });
    for (const [key, role, scope] of [
      ["reviewer", "EDUCATION_REVIEWER", "ORG"],
      ["buyer", "PURCHASE_REQUESTER", "ORG"],
      ["nobody", "UNKNOWN_ROLE", "SELF"],
    ] as const)
      expect(
        ok(await get(clients[key], "/api/my-profile/view"), myProfile),
      ).toEqual({
        permissions: ordered(role),
        dataScope: scope,
        salaryRead: false,
        profile: null,
      });
    expectProblem(
      await get(api.anonymous(), "/api/my-profile/view"),
      401,
      "UNAUTHENTICATED",
      "로그인이 필요합니다",
    );
  });
});
