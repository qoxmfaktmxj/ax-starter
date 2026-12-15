import { createHash, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import {
  recruitmentCommand,
  recruitmentQuery,
  recruitmentStages,
} from "../../packages/contracts/recruiting";
import {
  api,
  type ApiResponse,
  type Client,
  db,
  expectUpstream,
  RawBody,
} from "./harness";

// 채용/입사(GET/POST /api/recruiting). tests/integration/recruiting.test.ts를 HTTP로 옮겼다(원본은 Task 10.4까지
// 둔다). 원본의 fixture issuer 계정은 시드 hr-admin(관리)과 api.createUser 계정(권한 없는 조직 관리자, 조직 범위
// 인사 관리자, 권한 버전 시험용 인사 관리자)으로 바꿨다. 로그인은 언제나 Caddy를 거친다. AX_RECORD_SIDE=rust면
// /api/recruiting만 같은 쿠키로 api:8081에 직접 보낸다. 기록 비교(api:diff)를 위해 조직, 공고 코드, 사번, 이메일은
// 실행마다 같은 값을 쓰고 시작과 끝에 지운다. 본문 오류(Zod 422)는 route가 Service 전에 던져 감사가 없다.
const rust = process.env.AX_RECORD_SIDE === "rust";
const PATH = "/api/recruiting";
const TAG = "API-RCT";
const MAIL = "api-rct";
const USERS = {
  manager: "api-rct-manager",
  orgAdmin: "api-rct-orgadmin",
  temp: "api-rct-temp",
};
const DENIED = "채용과 입사를 관리할 권한이 없습니다.";
const NO_POSTING = "채용공고를 찾을 수 없습니다.";
const NO_CANDIDATE = "지원자를 찾을 수 없습니다.";
const REUSED = "요청 ID가 다른 내용에 사용되었습니다.";
const CONFLICT = "RECRUITMENT_CONFLICT";

const problem = z
  .object({ code: z.string(), message: z.string(), correlationId: z.uuid() })
  .strict();
const created = z.object({ id: z.uuid() }).strict();
// RecruitmentOverview(packages/contracts/recruiting.ts).
const overview = z
  .object({
    postings: z.array(
      z
        .object({
          id: z.uuid(),
          code: z.string(),
          title: z.string(),
          position: z.string(),
          orgName: z.string(),
          isOpen: z.boolean(),
          rowVersion: z.number().int(),
        })
        .strict(),
    ),
    canHire: z.boolean(),
    organizations: z.array(
      z.object({ id: z.uuid(), code: z.string(), name: z.string() }).strict(),
    ),
    today: z.iso.date(),
    candidates: z.array(
      z
        .object({
          id: z.uuid(),
          name: z.string(),
          email: z.string(),
          stage: z.enum(recruitmentStages),
          employeeId: z.uuid().nullable(),
          employeeNo: z.string().nullable(),
          interviewAt: z.iso.datetime().nullable(),
          hireDate: z.iso.date().nullable(),
          rowVersion: z.number().int(),
        })
        .strict(),
    ),
    hasNextPage: z.boolean(),
  })
  .strict();

let admin: Client;
let adminId: string;
const clients: Record<keyof typeof USERS, Client> = {} as never;
const ids: Record<keyof typeof USERS, string> = {} as never;
let org: string;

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
const conflict = (res: ApiResponse, message: string) =>
  expectProblem(res, 409, CONFLICT, message);

// TS errorResponse가 ZodError로 만드는 422 본문(http.ts:75-88).
function expectZod(
  res: ApiResponse,
  schema: typeof recruitmentCommand | typeof recruitmentQuery,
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

const send = <T extends Record<string, unknown>>(action: T) => ({
  requestId: randomUUID(),
  ...action,
});
const posting = (code: string, extra: Record<string, unknown> = {}) =>
  send({
    action: "createPosting",
    orgId: org,
    code,
    title: "가상 채용",
    position: "담당",
    ...extra,
  });
const candidate = (postingId: string, email: string, name = "가상 지원자") =>
  send({ action: "createCandidate", postingId, name, email });
const step = (
  action: string,
  candidateId: string,
  rowVersion: number,
  extra: Record<string, unknown> = {},
) => send({ action, candidateId, rowVersion, ...extra });
const hire = (
  candidateId: string,
  rowVersion: number,
  employeeNo: string,
  hireDate = "2024-02-13",
) => step("hire", candidateId, rowVersion, { hireDate, employeeNo });

// actor의 recruiting.* 감사 건수("action outcome" -> 건수).
async function audits(actorId: string) {
  const { rows } = await db.query(
    `select action || ' ' || outcome as key, count(*)::int as n from audit_events
      where actor_id = $1 and action like 'recruiting.%' group by 1`,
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

async function candidateRow(id: string) {
  const { rows } = await db.query(
    `select posting_id, name, email, stage::text as stage, interview_at, employee_id,
       to_char(hire_date, 'YYYY-MM-DD') as hire_date, row_version
     from recruitment_candidates where id = $1`,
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
  const like = [`${TAG}%`];
  await db.query(
    `delete from recruitment_candidates where posting_id in (
       select id from recruitment_postings where code like $1)`,
    like,
  );
  await db.query(`delete from recruitment_postings where code like $1`, like);
  await db.query(
    `delete from command_results where actor_id in (
       select id from app_users where subject = any($1))`,
    [loginNames],
  );
  await db.query(`delete from app_users where subject = any($1)`, [loginNames]);
  await db.query(`delete from "user" where username = any($1)`, [loginNames]);
  await db.query(
    `delete from employees where employee_no like $1 or org_id in (
       select id from organizations where code like $1)`,
    like,
  );
  await db.query(`delete from organizations where code like $1`, like);
}

beforeAll(async () => {
  await purge();
  org = (
    await db.query(
      `insert into organizations (code, name) values ($1, '가상 채용 조직') returning id`,
      [TAG],
    )
  ).rows[0].id;
  clients.manager = await api.createUser({
    username: USERS.manager,
    role: "ORG_MANAGER",
    orgId: org,
    dataScope: "ORG",
  });
  clients.orgAdmin = await api.createUser({
    username: USERS.orgAdmin,
    role: "HR_ADMIN",
    orgId: org,
    dataScope: "ORG",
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
});

afterAll(async () => {
  await purge();
  await api.cleanup();
});

describe("조회", () => {
  it("세션, 조회 조건, 권한 순서로 거절하고 감사를 남기지 않는다", async () => {
    expectProblem(
      await get(api.anonymous()),
      401,
      "UNAUTHENTICATED",
      "로그인이 필요합니다",
    );
    const before = await audits(ids.manager);
    const bad = { page: "0" };
    expectZod(await get(clients.manager, bad), recruitmentQuery, bad);
    expectProblem(await get(clients.manager), 403, "FORBIDDEN", DENIED);
    expectProblem(await get(clients.orgAdmin), 403, "FORBIDDEN", DENIED);
    expect(delta(before, await audits(ids.manager))).toEqual({});
  });

  it("조회 조건 Zod 오류는 422다", async () => {
    const queries: Record<string, string>[] = [
      { postingId: "x" },
      { postingId: "" },
      { page: "" },
      { page: "10001" },
      { page: "1.5" },
      { page: "x" },
      { page: "-1e20" },
      { postingId: "x", page: "0" },
    ];
    for (const query of queries)
      expectZod(await get(admin, query), recruitmentQuery, query);
  });

  it("공고 목록, 조직, 업무 날짜를 주고 없는 공고는 404다", async () => {
    const body = await read(admin, { extra: "무시" });
    expect(body.canHire).toBe(true);
    expect(body.candidates).toEqual([]);
    expect(body.hasNextPage).toBe(false);
    expect(body.organizations).toContainEqual({
      id: org,
      code: TAG,
      name: "가상 채용 조직",
    });
    expect(body.today).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expectProblem(
      await get(admin, { postingId: randomUUID() }),
      404,
      "NOT_FOUND",
      NO_POSTING,
    );
  });
});

describe("변경 오류", () => {
  it("요청 출처, JSON, 인증을 본문 검사보다 먼저 확인한다", async () => {
    expectProblem(
      await post(admin, null, { origin: "http://elsewhere.test" }),
      403,
      "FORBIDDEN",
      "허용되지 않은 요청 출처입니다",
    );
    expectProblem(
      await post(admin, {}, { "content-type": "text/plain" }),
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
      "createPosting",
      {},
      { action: "x" },
      { action: "PASS" },
      { action: "createPosting" },
      { action: "hire" },
      posting("a b"),
      posting(""),
      posting("   "),
      posting("A".repeat(21)),
      posting("가"),
      posting("ok", { title: "", position: "가".repeat(51), orgId: "x" }),
      posting("ok", { extra: 1 }),
      candidate(id, "x"),
      candidate(id, `${"a".repeat(250)}@example.test`),
      candidate(id, "@example.test", ""),
      { ...candidate(id, "a@example.test"), rowVersion: 1 },
      send({ action: "closePosting", postingId: id, rowVersion: 0 }),
      step("scheduleInterview", id, 1, { interviewAt: "2024-02-12T10:30:00" }),
      step("scheduleInterview", id, 1, { interviewAt: "2024-02-12T10:30Z" }),
      step("scheduleInterview", id, 1, { interviewAt: "2024-02-30T10:30" }),
      step("scheduleInterview", id, 1, { interviewAt: "2024-02-12" }),
      step("scheduleInterview", id, 1),
      step("pass", id, 0),
      step("reject", id, 1.5, { extra: 1 }),
      step("pass", "x", 1, { candidateId: undefined }),
      hire(id, 1, "가"),
      hire(id, 1, "a_b"),
      hire(id, 1, "A".repeat(21)),
      hire(id, 1, "E-1", "2024-02-30"),
      { ...hire(id, 1, "E-1"), hireDate: undefined, employeeNo: 1 },
    ];
    for (const [client, actor] of [
      [clients.manager, ids.manager],
      [admin, adminId],
    ] as const) {
      const before = await audits(actor);
      for (const body of bodies)
        expectZod(await post(client, body), recruitmentCommand, body);
      expect(delta(before, await audits(actor))).toEqual({});
    }
    expectZod(
      await post(admin, new RawBody('{"action":')),
      recruitmentCommand,
      null,
    );
  });

  it("관리 권한이 없거나 전사 범위가 아니면 403이고 DENIED 감사를 남긴다", async () => {
    const managerBefore = await audits(ids.manager);
    const orgAdminBefore = await audits(ids.orgAdmin);
    expectProblem(
      await post(clients.manager, posting(`${TAG}-X`)),
      403,
      "FORBIDDEN",
      DENIED,
    );
    expectProblem(
      await post(clients.orgAdmin, step("pass", randomUUID(), 1)),
      403,
      "FORBIDDEN",
      DENIED,
    );
    expect(delta(managerBefore, await audits(ids.manager))).toEqual({
      "recruiting.createPosting DENIED": 1,
    });
    expect(delta(orgAdminBefore, await audits(ids.orgAdmin))).toEqual({
      "recruiting.pass DENIED": 1,
    });
    expect(await lastAudit(ids.manager, "recruiting.createPosting")).toEqual({
      outcome: "DENIED",
      subject_ids: [],
      changed_fields: [],
    });
  });

  it("없는 조직, 공고, 지원자는 422와 404이고 FAILED 감사를 남긴다", async () => {
    const before = await audits(adminId);
    expectProblem(
      await post(admin, posting(`${TAG}-X`, { orgId: randomUUID() })),
      422,
      "VALIDATION",
      "채용 조직을 다시 선택하세요.",
    );
    expectProblem(
      await post(
        admin,
        send({
          action: "closePosting",
          postingId: randomUUID(),
          rowVersion: 1,
        }),
      ),
      404,
      "NOT_FOUND",
      NO_POSTING,
    );
    expectProblem(
      await post(admin, candidate(randomUUID(), `${MAIL}-x@example.test`)),
      404,
      "NOT_FOUND",
      NO_POSTING,
    );
    for (const action of ["pass", "reject"])
      expectProblem(
        await post(admin, step(action, randomUUID(), 1)),
        404,
        "NOT_FOUND",
        NO_CANDIDATE,
      );
    expectProblem(
      await post(admin, hire(randomUUID(), 1, `${TAG}-E0`)),
      404,
      "NOT_FOUND",
      NO_CANDIDATE,
    );
    expect(delta(before, await audits(adminId))).toEqual({
      "recruiting.createPosting FAILED": 1,
      "recruiting.closePosting FAILED": 1,
      "recruiting.createCandidate FAILED": 1,
      "recruiting.pass FAILED": 1,
      "recruiting.reject FAILED": 1,
      "recruiting.hire FAILED": 1,
    });
  });
});

describe("원본 흐름", () => {
  it("중복 지원과 이중 입사를 막고 합격자 원장 등록 및 감사 기록을 남긴다", async () => {
    const before = await audits(adminId);
    const code = `${TAG}-01`;
    const email = `${MAIL}-1@example.test`;
    const employeeNo = `${TAG}-E1`;
    const first = posting(` ${code.toLowerCase()} `, {
      title: " 가상 채용 ",
      position: " 담당 ",
    });
    const postingId = ok(await post(admin, first));
    expect(ok(await post(admin, first))).toBe(postingId);
    expect(await lastAudit(adminId, "recruiting.createPosting")).toEqual({
      outcome: "SUCCESS",
      subject_ids: [postingId],
      changed_fields: ["code", "title", "position", "orgId"],
    });
    conflict(
      await post(admin, posting(code)),
      "이미 등록된 채용공고 코드입니다.",
    );
    // TS는 공고 id를 원문 문자열로 비교한다(대문자는 없는 공고).
    expectProblem(
      await get(admin, { postingId: postingId.toUpperCase() }),
      404,
      "NOT_FOUND",
      NO_POSTING,
    );
    const listed = await read(admin, { postingId });
    expect(listed.postings).toContainEqual({
      id: postingId,
      code,
      title: "가상 채용",
      position: "담당",
      orgName: "가상 채용 조직",
      isOpen: true,
      rowVersion: 1,
    });

    const applicant = candidate(postingId, ` ${email.toUpperCase()} `);
    const candidateId = ok(await post(admin, applicant));
    expect(await lastAudit(adminId, "recruiting.createCandidate")).toEqual({
      outcome: "SUCCESS",
      subject_ids: [postingId, candidateId],
      changed_fields: ["stage"],
    });
    conflict(
      await post(admin, candidate(postingId, email)),
      "이메일이 같은 지원자가 공고에 등록되어 있습니다.",
    );
    conflict(
      await post(admin, hire(candidateId, 1, employeeNo)),
      "합격 지원자만 사원 원장에 등록할 수 있습니다.",
    );
    conflict(
      await post(
        admin,
        send({ action: "closePosting", postingId, rowVersion: 2 }),
      ),
      "채용공고가 변경되었습니다. 다시 조회하세요.",
    );
    ok(
      await post(
        admin,
        send({ action: "closePosting", postingId, rowVersion: 1 }),
      ),
    );
    expect(await lastAudit(adminId, "recruiting.closePosting")).toEqual({
      outcome: "SUCCESS",
      subject_ids: [postingId],
      changed_fields: ["isOpen"],
    });
    conflict(
      await post(admin, candidate(postingId, `${MAIL}-closed@example.test`)),
      "접수가 종료된 채용공고입니다.",
    );
    conflict(
      await post(
        admin,
        send({ action: "closePosting", postingId, rowVersion: 2 }),
      ),
      "접수가 종료된 채용공고입니다.",
    );

    ok(
      await post(
        admin,
        step("scheduleInterview", candidateId, 1, {
          interviewAt: "2024-02-12T10:30",
        }),
      ),
    );
    expect(await lastAudit(adminId, "recruiting.scheduleInterview")).toEqual({
      outcome: "SUCCESS",
      subject_ids: [candidateId, postingId],
      changed_fields: ["stage", "interviewAt"],
    });
    expect(await candidateRow(candidateId)).toMatchObject({
      stage: "INTERVIEW",
      interview_at: new Date("2024-02-12T01:30:00.000Z"),
      row_version: 2,
    });
    conflict(
      await post(admin, step("pass", candidateId, 1)),
      "지원자 상태가 변경되었습니다. 다시 조회하세요.",
    );
    ok(await post(admin, step("pass", candidateId, 2)));
    expect(await lastAudit(adminId, "recruiting.pass")).toEqual({
      outcome: "SUCCESS",
      subject_ids: [candidateId, postingId],
      changed_fields: ["stage"],
    });
    conflict(
      await post(
        admin,
        step("scheduleInterview", candidateId, 3, {
          interviewAt: "2024-02-13T10:30",
        }),
      ),
      "현재 단계에서는 면접 일시를 등록할 수 없습니다.",
    );
    conflict(
      await post(admin, step("reject", candidateId, 3)),
      "접수 또는 면접 단계의 지원자만 불합격 처리할 수 있습니다.",
    );
    // 입사일은 면접일(업무 날짜)부터 오늘까지다.
    for (const hireDate of ["2024-02-11", "2999-01-01"])
      expectProblem(
        await post(admin, hire(candidateId, 3, employeeNo, hireDate)),
        422,
        "VALIDATION",
        "면접일 이후부터 오늘까지의 입사일을 선택하세요.",
      );

    const command = hire(candidateId, 3, ` ${employeeNo.toLowerCase()} `);
    const [a, b] = await Promise.all([
      post(admin, command),
      post(admin, command),
    ]);
    expect(a.body).toEqual(b.body);
    const employeeId = ok(a);
    expect(await lastAudit(adminId, "recruiting.hire")).toEqual({
      outcome: "SUCCESS",
      subject_ids: [candidateId, postingId, employeeId],
      changed_fields: ["stage", "employeeId", "hireDate"],
    });
    conflict(
      await post(admin, hire(candidateId, 3, employeeNo)),
      "지원자 상태가 변경되었습니다. 다시 조회하세요.",
    );
    conflict(
      await post(admin, hire(candidateId, 4, employeeNo)),
      "합격 지원자만 사원 원장에 등록할 수 있습니다.",
    );
    const after = await read(admin, { postingId });
    expect(after.candidates).toEqual([
      {
        id: candidateId,
        name: "가상 지원자",
        email,
        stage: "HIRED",
        employeeId,
        employeeNo,
        interviewAt: "2024-02-12T01:30:00.000Z",
        hireDate: "2024-02-13",
        rowVersion: 4,
      },
    ]);
    expect(after.postings).toContainEqual(
      expect.objectContaining({ id: postingId, isOpen: false, rowVersion: 2 }),
    );
    const { rows } = await db.query(
      `select employee_no, name, email, org_id, position, status,
         to_char(hire_date, 'YYYY-MM-DD') as hire_date, row_version
       from employees where id = $1`,
      [employeeId],
    );
    expect(rows).toEqual([
      {
        employee_no: employeeNo,
        name: "가상 지원자",
        email,
        org_id: org,
        position: "담당",
        status: "ACTIVE",
        hire_date: "2024-02-13",
        row_version: 1,
      },
    ]);
    expect(delta(before, await audits(adminId))).toEqual({
      "recruiting.createPosting SUCCESS": 1,
      "recruiting.createPosting FAILED": 1,
      "recruiting.createCandidate SUCCESS": 1,
      "recruiting.createCandidate FAILED": 2,
      "recruiting.closePosting SUCCESS": 1,
      "recruiting.closePosting FAILED": 2,
      "recruiting.scheduleInterview SUCCESS": 1,
      "recruiting.scheduleInterview FAILED": 1,
      "recruiting.pass SUCCESS": 1,
      "recruiting.pass FAILED": 1,
      "recruiting.reject FAILED": 1,
      "recruiting.hire SUCCESS": 1,
      "recruiting.hire FAILED": 5,
    });
  });

  it("불합격, 미래 면접 합격, 이메일과 사번 중복 입사를 막는다", async () => {
    const postingId = ok(await post(admin, posting(`${TAG}-02`)));
    const rejected = ok(
      await post(admin, candidate(postingId, `${MAIL}-2@example.test`)),
    );
    ok(await post(admin, step("reject", rejected, 1)));
    expect(await candidateRow(rejected)).toMatchObject({
      stage: "REJECTED",
      row_version: 2,
    });
    conflict(
      await post(admin, step("reject", rejected, 2)),
      "접수 또는 면접 단계의 지원자만 불합격 처리할 수 있습니다.",
    );
    conflict(
      await post(
        admin,
        step("scheduleInterview", rejected, 2, {
          interviewAt: "2024-02-12T10:30",
        }),
      ),
      "현재 단계에서는 면접 일시를 등록할 수 없습니다.",
    );

    const future = ok(
      await post(admin, candidate(postingId, `${MAIL}-3@example.test`)),
    );
    conflict(
      await post(admin, step("pass", future, 1)),
      "면접 일시가 지난 지원자만 합격 처리할 수 있습니다.",
    );
    ok(
      await post(
        admin,
        step("scheduleInterview", future, 1, {
          interviewAt: "2099-12-31T23:59",
        }),
      ),
    );
    // 면접 단계에서 일정을 다시 잡을 수 있다.
    ok(
      await post(
        admin,
        step("scheduleInterview", future, 2, {
          interviewAt: "2099-12-30T00:00",
        }),
      ),
    );
    conflict(
      await post(admin, step("pass", future, 3)),
      "면접 일시가 지난 지원자만 합격 처리할 수 있습니다.",
    );

    // 원장에 이메일(trim, 소문자 비교)이 같은 사원이 있으면 입사할 수 없다.
    const dupEmail = `${MAIL}-dup@example.test`;
    await db.query(
      `insert into employees (employee_no, name, org_id, hire_date, email)
       values ($1, '가상 기존 사원', $2, '2020-01-01', $3)`,
      [`${TAG}-E9`, org, ` ${dupEmail.toUpperCase()} `],
    );
    const passed = ok(await post(admin, candidate(postingId, dupEmail)));
    ok(
      await post(
        admin,
        step("scheduleInterview", passed, 1, {
          interviewAt: "2024-02-12T23:59",
        }),
      ),
    );
    ok(await post(admin, step("pass", passed, 2)));
    conflict(
      await post(admin, hire(passed, 3, `${TAG}-E2`)),
      "이메일이 같은 사원이 이미 원장에 등록되어 있습니다.",
    );
    // 면접일은 업무 날짜(KST)다: 2024-02-12T23:59 KST는 2024-02-12다.
    expectProblem(
      await post(admin, hire(passed, 3, `${TAG}-E2`, "2024-02-11")),
      422,
      "VALIDATION",
      "면접일 이후부터 오늘까지의 입사일을 선택하세요.",
    );
    await db.query(
      `update employees set deleted_at = now() where employee_no = $1`,
      [`${TAG}-E9`],
    );
    conflict(
      await post(admin, hire(passed, 3, `${TAG}-E9`)),
      "이미 등록된 사번입니다.",
    );
    const employeeId = ok(
      await post(admin, hire(passed, 3, `${TAG}-E2`, "2024-02-12")),
    );
    // 같은 이메일로 다른 공고에 지원해도 이미 입사한 지원자가 있으면 막는다.
    const other = ok(await post(admin, posting(`${TAG}-03`)));
    const again = ok(await post(admin, candidate(other, dupEmail)));
    ok(
      await post(
        admin,
        step("scheduleInterview", again, 1, {
          interviewAt: "2024-02-12T10:30",
        }),
      ),
    );
    ok(await post(admin, step("pass", again, 2)));
    await db.query(`update employees set deleted_at = now() where id = $1`, [
      employeeId,
    ]);
    conflict(
      await post(admin, hire(again, 3, `${TAG}-E3`)),
      "이메일이 같은 사원이 이미 원장에 등록되어 있습니다.",
    );
  });

  it("지원자는 25명씩 최신 순이다", async () => {
    const postingId = ok(await post(admin, posting(`${TAG}-04`)));
    await db.query(
      `insert into recruitment_candidates (posting_id, name, email, created_at)
       select $1, '가상 지원자 ' || n, 'api-rct-page-' || n || '@example.test',
         timestamptz '2024-01-01 00:00:00+00' + n * interval '1 minute'
       from generate_series(0, 25) as n`,
      [postingId],
    );
    const first = await read(admin, { postingId });
    expect(first.candidates).toHaveLength(25);
    expect(first.hasNextPage).toBe(true);
    expect(first.candidates[0]).toMatchObject({
      name: "가상 지원자 25",
      stage: "APPLIED",
      employeeId: null,
      employeeNo: null,
      interviewAt: null,
      hireDate: null,
      rowVersion: 1,
    });
    const second = await read(admin, { postingId, page: "2" });
    expect(second.candidates.map((c) => c.name)).toEqual(["가상 지원자 0"]);
    expect(second.hasNextPage).toBe(false);
    expect((await read(admin, { postingId, page: "3" })).candidates).toEqual(
      [],
    );
  });

  it("저장 뒤 권한 버전이 바뀌면 재전송은 403이다", async () => {
    const command = posting(`${TAG}-05`);
    const id = ok(await post(clients.temp, command));
    expect(ok(await post(clients.temp, command))).toBe(id);
    await db.query(
      `update app_users set authz_version = authz_version + 1 where id = $1`,
      [ids.temp],
    );
    const before = await audits(ids.temp);
    expectProblem(await post(clients.temp, command), 403, "FORBIDDEN", DENIED);
    expect(delta(before, await audits(ids.temp))).toEqual({
      "recruiting.createPosting DENIED": 1,
    });
    ok(await post(clients.temp, posting(`${TAG}-06`)));
  });
});

// 모듈 계획 0.6절 멱등 사례. recruiting.change는 인라인 멱등이고 해시 입력은 recruitmentCommand.parse(body)
// 전체다(route.ts:35, service.ts:330-332). 다른 해시는 409 RECRUITMENT_CONFLICT "요청 ID가 다른 내용에
// 사용되었습니다."다. (1) optional과 nullable 필드는 명령 스키마에 없다(생략은 422). (2) 배열과 (5) 중첩 객체 안
// 배열은 스키마에 없다. (3) .default()는 명령 스키마에 없다. (4) code의 trim과 대문자, email의 trim과 소문자,
// title과 position과 name의 trim, employeeNo의 trim과 대문자는 같은 해시다. 키 순서는 해시에 들어가지 않는다.
// 저장한 결과는 성공뿐이다. (6) Next와 Rust 동시 요청은 tests/api/command-handoff.test.ts가 본다.
describe("멱등 (0.6)", () => {
  const digest = (body: unknown) =>
    createHash("sha256")
      .update(JSON.stringify(recruitmentCommand.parse(body)))
      .digest("hex");
  async function stored(requestId: string) {
    const { rows } = await db.query(
      `select payload_hash, authz_version, http_status, result from command_results
        where actor_id = $1 and operation = 'recruiting.change' and idempotency_key = $2`,
      [adminId, requestId],
    );
    return rows;
  }

  it("createPosting과 createCandidate: transform과 키 순서는 같은 해시, 다른 값은 409", async () => {
    const before = await audits(adminId);
    const body = posting(" api-rct-07 ", { title: " 멱등 공고 " });
    const postingId = ok(await post(admin, body));
    expect(await stored(body.requestId)).toEqual([
      {
        payload_hash: digest(body),
        authz_version: 1,
        http_status: 200,
        result: { id: postingId },
      },
    ]);
    for (const same of [
      { ...body, code: `${TAG}-07`, title: "멱등 공고" },
      {
        position: body.position,
        title: body.title,
        code: body.code,
        orgId: body.orgId,
        requestId: body.requestId,
        action: body.action,
      },
    ])
      expect(ok(await post(admin, same))).toBe(postingId);
    for (const other of [
      { ...body, title: "다른 공고" },
      { ...body, orgId: org.toUpperCase() },
      { ...body, code: `${TAG}-08` },
    ])
      conflict(await post(admin, other), REUSED);

    const applicant = candidate(
      postingId,
      " API-RCT-7@Example.Test ",
      " 멱등 ",
    );
    const candidateId = ok(await post(admin, applicant));
    expect(
      ok(
        await post(admin, {
          ...applicant,
          email: "api-rct-7@example.test",
          name: "멱등",
        }),
      ),
    ).toBe(candidateId);
    conflict(
      await post(admin, { ...applicant, email: "api-rct-8@example.test" }),
      REUSED,
    );
    expect(delta(before, await audits(adminId))).toEqual({
      "recruiting.createPosting SUCCESS": 1,
      "recruiting.createPosting FAILED": 3,
      "recruiting.createCandidate SUCCESS": 1,
      "recruiting.createCandidate FAILED": 1,
    });
  });

  it("scheduleInterview와 hire: 행 버전이 올라도 같은 해시는 저장 결과, 다른 action은 409", async () => {
    const postingId = ok(await post(admin, posting(`${TAG}-09`)));
    const candidateId = ok(
      await post(admin, candidate(postingId, `${MAIL}-9@example.test`)),
    );
    const schedule = step("scheduleInterview", candidateId, 1, {
      interviewAt: "2024-02-12T10:30",
    });
    expect(ok(await post(admin, schedule))).toBe(candidateId);
    expect(ok(await post(admin, schedule))).toBe(candidateId);
    conflict(
      await post(admin, { ...schedule, interviewAt: "2024-02-12T10:31" }),
      REUSED,
    );
    conflict(
      await post(admin, {
        action: "pass",
        candidateId,
        rowVersion: 1,
        requestId: schedule.requestId,
      }),
      REUSED,
    );
    ok(await post(admin, step("pass", candidateId, 2)));
    const body = hire(candidateId, 3, " api-rct-e7 ");
    const employeeId = ok(await post(admin, body));
    expect(await stored(body.requestId)).toEqual([
      {
        payload_hash: digest(body),
        authz_version: 1,
        http_status: 200,
        result: { id: employeeId },
      },
    ]);
    expect(ok(await post(admin, { ...body, employeeNo: `${TAG}-E7` }))).toBe(
      employeeId,
    );
    conflict(await post(admin, { ...body, hireDate: "2024-02-12" }), REUSED);
  });
});
