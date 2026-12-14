import { createHash, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import {
  projectCommand,
  projectQuery,
  projectTaskStatuses,
  type ProjectsWorkspace,
} from "../../packages/contracts/projects";
import {
  api,
  type ApiResponse,
  type Client,
  db,
  expectUpstream,
  RawBody,
} from "./harness";

// tests/integration/projects.test.ts를 HTTP로 옮긴 시험(모듈 계획 0.6절).
// 로그인은 언제나 Caddy를 거친다. AX_RECORD_SIDE=rust면 /api/projects만 같은 쿠키로 api:8081에 직접 보낸다.
// 목록 응답을 next와 rust 기록에서 같게 하려고 시험 전용 조직 두 개와 사원을 만들고 끝나면 지운다.
// 원본의 project-test issuer 계정은 api.createUser로 바꿨다(SALES_MANAGER 3명, PURCHASER 1명, ORG 범위,
// 그중 1명은 다른 조직). ALL 범위 분기와 범위 403을 보려고 ALL, SELF 범위 SALES_MANAGER를 1명씩 더 만든다.
// 조회 경로의 권한 버전 403(approvalActor 무잠금 재조회)은 요청 처리 중 두 조회 사이에 버전이 바뀔 때만
// 나와 HTTP로는 결정적으로 재현할 수 없다. crates/kernel/tests/write.rs가 approval_actor로 시험한다.
const rust = process.env.AX_RECORD_SIDE === "rust";
const PATH = "/api/projects";
const CODES = ["API-PRJ-A", "API-PRJ-B"];
const USERS = {
  manager: "api-prj-manager",
  teammate: "api-prj-peer",
  outside: "api-prj-outside",
  buyer: "api-prj-buyer",
  all: "api-prj-all",
  self: "api-prj-self",
};
const MISSING = "프로젝트, 작업 또는 사원을 찾을 수 없습니다.";
const CONFLICT = "작업 상태가 변경됐습니다. 다시 조회하세요.";
const SCOPE = "프로젝트를 처리할 조직 권한이 필요합니다.";

const problem = z
  .object({ code: z.string(), message: z.string(), correlationId: z.uuid() })
  .strict();
const created = z.object({ id: z.uuid() }).strict();
const summary = z
  .object({
    id: z.uuid(),
    title: z.string(),
    owner: z.string(),
    budget: z.string(),
    actualCost: z.string(),
    minutes: z.number(),
    tasks: z.number(),
    completed: z.number(),
  })
  .strict();
const workspace = z
  .object({
    orgId: z.string().nullable(),
    organizations: z.array(
      z.object({ id: z.uuid(), name: z.string() }).strict(),
    ),
    employees: z.array(
      z
        .object({ id: z.uuid(), name: z.string(), employeeNo: z.string() })
        .strict(),
    ),
    projects: z.array(summary),
    hasNext: z.boolean(),
    detail: z
      .object({
        project: summary,
        tasks: z.array(
          z
            .object({
              id: z.uuid(),
              title: z.string(),
              owner: z.string(),
              status: z.enum(projectTaskStatuses),
              rowVersion: z.number(),
              actualCost: z.string(),
              minutes: z.number(),
            })
            .strict(),
        ),
        time: z.array(
          z
            .object({
              id: z.uuid(),
              date: z.iso.date(),
              taskId: z.uuid(),
              employee: z.string(),
              minutes: z.number(),
              hourlyRate: z.string(),
              cost: z.string(),
            })
            .strict(),
        ),
      })
      .strict()
      .nullable(),
  })
  .strict() satisfies z.ZodType<ProjectsWorkspace>;

let orgA: string;
let orgB: string;
let owner: string;
let worker: string;
let retired: string;
let foreignOwner: string;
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
function expectZod(res: ApiResponse, schema: z.ZodType, input: unknown) {
  const error = schema.safeParse(input).error;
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

function ok(res: ApiResponse) {
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return created.parse(res.body).id;
}

// 시험 조직의 업무 행, 시험 계정, 사원, 조직을 지운다. 이전 실행이 남긴 흔적도 지운다.
async function purge() {
  const orgs = (
    await db.query(`select id from organizations where code = any($1)`, [CODES])
  ).rows.map((r) => r.id as string);
  await db.query(
    `delete from project_time_entries where task_id in (
       select t.id from project_tasks t join projects p on p.id = t.project_id
       where p.org_id = any($1))`,
    [orgs],
  );
  await db.query(
    `delete from project_tasks where project_id in (
       select id from projects where org_id = any($1))`,
    [orgs],
  );
  await db.query(`delete from projects where org_id = any($1)`, [orgs]);
  const names = Object.values(USERS);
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

async function insertOrg(code: string, name: string) {
  const { rows } = await db.query(
    `insert into organizations (code, name) values ($1, $2) returning id`,
    [code, name],
  );
  return rows[0].id as string;
}

async function insertEmployee(
  orgId: string,
  employeeNo: string,
  name: string,
  status = "ACTIVE",
) {
  const { rows } = await db.query(
    `insert into employees (employee_no, name, org_id, hire_date, status)
     values ($1, $2, $3, '2026-01-02', $4) returning id`,
    [employeeNo, name, orgId, status],
  );
  return rows[0].id as string;
}

beforeAll(async () => {
  await purge();
  orgA = await insertOrg(CODES[0], "가상 프로젝트 조직 A");
  orgB = await insertOrg(CODES[1], "가상 프로젝트 조직 B");
  owner = await insertEmployee(orgA, "API-PRJ-01", "가상 책임자");
  worker = await insertEmployee(orgA, "API-PRJ-02", "가상 투입자");
  retired = await insertEmployee(orgA, "API-PRJ-03", "가상 퇴직자", "RETIRED");
  foreignOwner = await insertEmployee(orgB, "API-PRJ-04", "가상 타조직 책임자");
  const roles: Record<keyof typeof USERS, [string, string, string]> = {
    manager: ["SALES_MANAGER", orgA, "ORG"],
    teammate: ["SALES_MANAGER", orgA, "ORG"],
    outside: ["SALES_MANAGER", orgB, "ORG"],
    buyer: ["PURCHASER", orgA, "ORG"],
    all: ["SALES_MANAGER", orgA, "ALL"],
    self: ["SALES_MANAGER", orgA, "SELF"],
  };
  for (const key of Object.keys(USERS) as (keyof typeof USERS)[]) {
    const [role, orgId, dataScope] = roles[key];
    clients[key] = await api.createUser({
      username: USERS[key],
      role,
      orgId,
      dataScope,
    });
    const { rows } = await db.query(
      `select id from app_users where issuer = 'local-password' and subject = $1`,
      [USERS[key]],
    );
    actors[key] = rows[0].id;
  }
});

afterAll(async () => {
  await purge();
  await api.cleanup();
});

describe("원본 흐름", () => {
  it("프로젝트와 작업을 조직 범위로 관리하고 투입시간의 실제원가를 합산한다", async () => {
    const {
      manager: me,
      teammate: peer,
      outside: foreign,
      buyer: denied,
    } = clients;
    const create = {
      action: "project",
      requestId: randomUUID(),
      orgId: orgA,
      title: "가상 구축 프로젝트",
      ownerId: owner,
      budget: "100000",
    };
    expectProblem(
      await post(denied, create),
      403,
      "FORBIDDEN",
      "이 작업을 수행할 권한이 없습니다.",
    );
    expectProblem(await post(foreign, create), 404, "NOT_FOUND", MISSING);
    expectProblem(
      await post(foreign, { ...create, orgId: orgB }),
      404,
      "NOT_FOUND",
      MISSING,
    );
    const first = await post(me, create);
    const project = ok(first);
    expect((await post(me, create)).body).toEqual(first.body);
    expectProblem(
      await get(foreign, `projectId=${project}`),
      404,
      "NOT_FOUND",
      MISSING,
    );
    const task = ok(
      await post(me, {
        action: "task",
        requestId: randomUUID(),
        orgId: orgA,
        projectId: project,
        ownerId: owner,
        title: "현장 설정",
      }),
    );
    const time = {
      action: "time",
      requestId: randomUUID(),
      orgId: orgA,
      taskId: task,
      employeeId: worker,
      date: "2026-11-28",
      minutes: 45,
      hourlyRate: "40001",
    };
    expectProblem(await post(me, time), 409, "VERSION_CONFLICT", CONFLICT);
    const start = {
      action: "status",
      requestId: randomUUID(),
      orgId: orgA,
      taskId: task,
      status: "DOING",
      rowVersion: 1,
    };
    // 완료 순서가 실행마다 달라 api-diff가 묶음 안에서 정렬해 비교한다.
    const race = { "x-ax-test-race": "projects-start" };
    const updates = await Promise.all([
      post(me, start, race),
      post(peer, { ...start, requestId: randomUUID() }, race),
    ]);
    expect(updates.map((u) => u.status).sort()).toEqual([200, 409]);
    expectProblem(
      updates.find((u) => u.status === 409) as ApiResponse,
      409,
      "VERSION_CONFLICT",
      CONFLICT,
    );
    const logged = await post(me, time);
    ok(logged);
    expect((await post(me, time)).body).toEqual(logged.body);
    ok(
      await post(peer, {
        ...time,
        requestId: randomUUID(),
        date: "2026-11-29",
        minutes: 30,
        hourlyRate: "25001",
      }),
    );
    ok(
      await post(me, {
        ...start,
        requestId: randomUUID(),
        rowVersion: 2,
        status: "DONE",
      }),
    );
    expectProblem(
      await post(peer, { ...time, requestId: randomUUID() }),
      409,
      "VERSION_CONFLICT",
      CONFLICT,
    );
    const result = await get(peer, `orgId=${orgA}&projectId=${project}`);
    expect(result.status).toBe(200);
    const body = workspace.parse(result.body);
    expect(body.detail).toMatchObject({
      project: {
        id: project,
        title: "가상 구축 프로젝트",
        owner: "가상 책임자",
        budget: "100000",
        actualCost: "42502",
        minutes: 75,
        tasks: 1,
        completed: 1,
      },
      tasks: [
        {
          id: task,
          title: "현장 설정",
          owner: "가상 책임자",
          status: "DONE",
          rowVersion: 3,
          actualCost: "42502",
          minutes: 75,
        },
      ],
      time: [
        {
          date: "2026-11-29",
          taskId: task,
          employee: "가상 투입자",
          minutes: 30,
          hourlyRate: "25001",
          cost: "12501",
        },
        {
          date: "2026-11-28",
          taskId: task,
          employee: "가상 투입자",
          minutes: 45,
          hourlyRate: "40001",
          cost: "30001",
        },
      ],
    });
    const { rows } = await db.query(
      `select action, outcome, count(*)::int as n from audit_events
        where actor_id = any($1) and action like 'projects.%'
        group by action, outcome order by action, outcome`,
      [[actors.manager, actors.teammate, actors.outside, actors.buyer]],
    );
    // 성공 감사는 처음 실행한 명령만, 실패 감사는 403/404 DENIED, 409 FAILED(approvals/service.ts:99-107).
    expect(rows).toEqual([
      { action: "projects.project", outcome: "DENIED", n: 3 },
      { action: "projects.project", outcome: "SUCCESS", n: 1 },
      { action: "projects.status", outcome: "FAILED", n: 1 },
      { action: "projects.status", outcome: "SUCCESS", n: 2 },
      { action: "projects.task", outcome: "SUCCESS", n: 1 },
      { action: "projects.time", outcome: "FAILED", n: 2 },
      { action: "projects.time", outcome: "SUCCESS", n: 2 },
    ]);
  });
});

describe("조회", () => {
  it("세션이 없으면 401, 권한이 없으면 403이다", async () => {
    expectProblem(
      await get(api.anonymous()),
      401,
      "UNAUTHENTICATED",
      "로그인이 필요합니다",
    );
    expectProblem(
      await get(clients.buyer),
      403,
      "FORBIDDEN",
      "이 작업을 수행할 권한이 없습니다.",
    );
    // 권한은 있으나 ALL, ORG 밖 범위(SELF)는 조직 권한 403이다(service.ts:30-51 scope).
    expectProblem(await get(clients.self), 403, "FORBIDDEN", SCOPE);
  });

  it("ORG 범위는 자기 조직과 재직 사원만 본다", async () => {
    const res = await get(clients.manager);
    expect(res.status).toBe(200);
    const body = workspace.parse(res.body);
    expect(body.orgId).toBe(orgA);
    expect(body.organizations).toEqual([
      { id: orgA, name: "가상 프로젝트 조직 A" },
    ]);
    expect(body.employees).toEqual([
      { id: owner, name: "가상 책임자", employeeNo: "API-PRJ-01" },
      { id: worker, name: "가상 투입자", employeeNo: "API-PRJ-02" },
    ]);
    expect(body.projects.map((p) => p.title)).toEqual(["가상 구축 프로젝트"]);
    expect(body.hasNext).toBe(false);
    expect(body.detail).toBeNull();
  });

  it("다른 조직, 대문자 조직 ID, 없는 프로젝트는 404이다", async () => {
    for (const query of [
      `orgId=${orgB}`,
      `orgId=${orgA.toUpperCase()}`,
      `projectId=${randomUUID()}`,
    ])
      expectProblem(
        await get(clients.manager, query),
        404,
        "NOT_FOUND",
        MISSING,
      );
  });

  it("조회 조건 오류는 Zod 422다", async () => {
    for (const query of [
      "page=0",
      "page=abc",
      "page=1.5",
      "page=Infinity",
      "page=1e20",
      "page=10001",
      "orgId=x&projectId=&page=",
    ])
      expectZod(
        await get(clients.manager, query),
        projectQuery,
        Object.fromEntries(new URLSearchParams(query)),
      );
  });

  it("쪽 번호는 30건씩 나누고 다음 쪽 여부를 알려 준다", async () => {
    // 다른 조직에 31건을 만든다. 생성 시각을 1분씩 달리해 순서를 고정한다.
    await db.query(
      `insert into projects (org_id, title, owner_id, budget, created_by, created_at)
       select $1, '가상 목록 ' || lpad(n::text, 2, '0'), $2, n, $3,
              now() - make_interval(mins => n)
       from generate_series(1, 31) as n`,
      [orgB, foreignOwner, actors.outside],
    );
    const first = workspace.parse(
      (await get(clients.outside, "page=+0x1")).body,
    );
    expect(first.projects).toHaveLength(30);
    expect(first.projects[0]).toMatchObject({
      title: "가상 목록 01",
      owner: "가상 타조직 책임자",
      budget: "1",
      actualCost: "0",
      minutes: 0,
      tasks: 0,
      completed: 0,
    });
    expect(first.hasNext).toBe(true);
    const second = workspace.parse((await get(clients.outside, "page=2")).body);
    expect(second.projects.map((p) => p.title)).toEqual(["가상 목록 31"]);
    expect(second.hasNext).toBe(false);
    const third = workspace.parse(
      (await get(clients.outside, " page = 3 &page=3")).body,
    );
    expect(third.projects).toEqual([]);
  });

  it("ALL 범위는 모든 조직을 고르고 요청한 조직을 본다", async () => {
    const res = await get(clients.all, `orgId=${orgB}&page=2`);
    expect(res.status).toBe(200);
    const body = workspace.parse(res.body);
    expect(body.orgId).toBe(orgB);
    expect(body.organizations.map((o) => o.id)).toEqual(
      expect.arrayContaining([orgA, orgB]),
    );
    expect(body.employees.map((e) => e.id)).toEqual([foreignOwner]);
    expect(body.projects.map((p) => p.title)).toEqual(["가상 목록 31"]);
    expectProblem(
      await get(clients.all, `orgId=${orgB.toUpperCase()}`),
      404,
      "NOT_FOUND",
      MISSING,
    );
  });
});

describe("명령 오류", () => {
  it("요청 출처, JSON, 인증을 본문 검사보다 먼저 확인한다", async () => {
    expectProblem(
      await post(clients.manager, null, { origin: "http://elsewhere.test" }),
      403,
      "FORBIDDEN",
      "허용되지 않은 요청 출처입니다",
    );
    expectProblem(
      await post(clients.manager, {}, { "content-type": "text/plain" }),
      422,
      "VALIDATION",
      "JSON 요청이 필요합니다",
    );
    expectProblem(
      await post(clients.manager, undefined),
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

  it("본문 오류는 권한 확인 전 Zod 422이고 실패 감사를 남기지 않는다", async () => {
    const id = "11111111-1111-4111-8111-111111111111";
    const bodies: unknown[] = [
      null,
      [],
      "project",
      {},
      { action: "nope" },
      { action: "project" },
      {
        action: "project",
        orgId: "x",
        requestId: 1,
        title: "   ",
        ownerId: null,
        budget: "01",
      },
      {
        action: "task",
        orgId: id,
        requestId: id,
        projectId: id,
        ownerId: id,
        title: "가".repeat(121),
      },
      // Zod 4.6 길이는 코드 포인트다. 이모지 121자는 넘친다(UTF-16 단위로는 242).
      {
        action: "project",
        orgId: id,
        requestId: id,
        title: "😀".repeat(121),
        ownerId: id,
        budget: "0",
      },
      { action: "status", taskId: "x", rowVersion: 0, status: "TODO" },
      { action: "status", rowVersion: 1.5, status: 1 },
      { action: "status", rowVersion: "1" },
      { action: "status", rowVersion: 1e20 },
      { action: "status", rowVersion: -1e20 },
      {
        action: "time",
        date: "2026-02-30",
        minutes: 1441,
        hourlyRate: "-1",
        employeeId: "",
      },
      { action: "time", date: "1900-02-29", minutes: 0.5 },
      { action: "time", date: 20260101, minutes: true, hourlyRate: 1 },
      { action: "time", minutes: 1e20 },
    ];
    const before = await db.query(
      `select count(*)::int as n from audit_events where actor_id = any($1)`,
      [[actors.manager, actors.buyer]],
    );
    for (const body of bodies) {
      expectZod(await post(clients.manager, body), projectCommand, body);
      expectZod(await post(clients.buyer, body), projectCommand, body);
    }
    const after = await db.query(
      `select count(*)::int as n from audit_events where actor_id = any($1)`,
      [[actors.manager, actors.buyer]],
    );
    expect(after.rows[0].n).toBe(before.rows[0].n);
  });

  it("업무 오류는 TS와 같은 상태와 문구다", async () => {
    const me = clients.manager;
    const project = ok(
      await post(me, {
        action: "project",
        requestId: randomUUID(),
        orgId: orgA,
        title: "가상 오류 프로젝트",
        ownerId: owner,
        budget: "0",
      }),
    );
    const base = { requestId: randomUUID(), orgId: orgA };
    // 퇴직 사원, 다른 조직 사원, 다른 조직 프로젝트, 없는 작업은 404.
    for (const body of [
      { ...base, action: "project", title: "x", ownerId: retired, budget: "1" },
      {
        ...base,
        action: "task",
        projectId: project,
        title: "x",
        ownerId: foreignOwner,
      },
      {
        ...base,
        action: "task",
        projectId: randomUUID(),
        title: "x",
        ownerId: owner,
      },
      {
        ...base,
        action: "status",
        taskId: randomUUID(),
        rowVersion: 1,
        status: "DOING",
      },
    ])
      expectProblem(
        await post(me, { ...body, requestId: randomUUID() }),
        404,
        "NOT_FOUND",
        MISSING,
      );
    const task = ok(
      await post(me, {
        action: "task",
        requestId: randomUUID(),
        orgId: orgA,
        projectId: project,
        title: "가상 오류 작업",
        ownerId: owner,
      }),
    );
    // TODO에서 DONE, 다른 행 버전은 409.
    for (const [status, rowVersion] of [
      ["DONE", 1],
      ["DOING", 2],
    ] as const)
      expectProblem(
        await post(me, {
          action: "status",
          requestId: randomUUID(),
          orgId: orgA,
          taskId: task,
          status,
          rowVersion,
        }),
        409,
        "VERSION_CONFLICT",
        CONFLICT,
      );
    ok(
      await post(me, {
        action: "status",
        requestId: randomUUID(),
        orgId: orgA,
        taskId: task,
        status: "DOING",
        rowVersion: 1,
      }),
    );
    const time = {
      action: "time",
      orgId: orgA,
      taskId: task,
      employeeId: worker,
      date: "2026-12-01",
      minutes: 1440,
      hourlyRate: "999999999999999",
    };
    expectProblem(
      await post(me, { ...time, requestId: randomUUID(), date: "9999-12-31" }),
      422,
      "VALIDATION",
      "투입일은 오늘까지 선택할 수 있습니다.",
    );
    expectProblem(
      await post(me, { ...time, requestId: randomUUID(), employeeId: retired }),
      404,
      "NOT_FOUND",
      MISSING,
    );
    // 최대 시간당 원가와 최대 분: 원가는 (단가 * 분 + 30) / 60의 정수 몫이다.
    ok(await post(me, { ...time, requestId: randomUUID() }));
    const { rows } = await db.query(
      `select cost::text from project_time_entries where task_id = $1`,
      [task],
    );
    expect(rows).toEqual([{ cost: "23999999999999976" }]);
  });

  it("ALL 범위는 조직 대조 없이 쓰고 대문자 조직 ID도 받는다", async () => {
    const res = await post(clients.all, {
      action: "project",
      requestId: randomUUID(),
      orgId: orgB.toUpperCase(),
      title: "가상 전사 프로젝트",
      ownerId: foreignOwner.toUpperCase(),
      budget: "7",
    });
    const id = ok(res);
    const { rows } = await db.query(
      `select org_id, owner_id from projects where id = $1`,
      [id],
    );
    expect(rows).toEqual([{ org_id: orgB, owner_id: foreignOwner }]);
    // ORG 범위는 TS처럼 문자열로 조직을 비교해 대문자 조직 ID를 404로 거절한다.
    expectProblem(
      await post(clients.manager, {
        action: "project",
        requestId: randomUUID(),
        orgId: orgA.toUpperCase(),
        title: "가상",
        ownerId: owner,
        budget: "7",
      }),
      404,
      "NOT_FOUND",
      MISSING,
    );
  });

  it("ALL, ORG 밖 범위는 쓰기 전 조직 권한 403이고 DENIED 감사를 남긴다", async () => {
    const count = async () =>
      (
        await db.query(
          `select count(*)::int as n from audit_events
            where actor_id = $1 and action = 'projects.project' and outcome = 'DENIED'`,
          [actors.self],
        )
      ).rows[0].n as number;
    const before = await count();
    expectProblem(
      await post(clients.self, {
        action: "project",
        requestId: randomUUID(),
        orgId: orgA,
        title: "가상 범위 밖",
        ownerId: owner,
        budget: "1",
      }),
      403,
      "FORBIDDEN",
      SCOPE,
    );
    expect(await count()).toBe(before + 1);
    const { rows } = await db.query(
      `select count(*)::int as n from projects where title = '가상 범위 밖'`,
    );
    expect(rows[0].n).toBe(0);
  });

  it("깨진 JSON은 null 본문의 Zod 422, BOM이 앞에 붙은 본문은 그대로 읽는다", async () => {
    expectZod(
      await post(clients.manager, new RawBody('{"action":"project",')),
      projectCommand,
      null,
    );
    const body = {
      action: "project",
      requestId: randomUUID(),
      orgId: orgA,
      title: "가상 BOM 프로젝트",
      ownerId: owner,
      budget: "3",
    };
    const id = ok(
      await post(clients.manager, new RawBody(`﻿${JSON.stringify(body)}`)),
    );
    const { rows } = await db.query(
      `select title, budget::text from projects where id = $1`,
      [id],
    );
    expect(rows).toEqual([{ title: "가상 BOM 프로젝트", budget: "3" }]);
  });
});

// 모듈 계획 0.6절 멱등 사례. projectCommand에는 optional 필드(1), 배열(2, 5), .default()(3)가 없다.
// (4)는 title의 .trim()과 정의 밖 키 제거로 본다. 같은 해시이면 저장 결과를, 다르면 409를 돌려준다.
// (6) Next와 Rust 동시 요청은 tests/api/command-handoff.test.ts가 operation마다 시험한다.
describe("멱등 (0.6)", () => {
  async function newTask() {
    const me = clients.manager;
    const project = ok(
      await post(me, {
        action: "project",
        requestId: randomUUID(),
        orgId: orgA,
        title: "가상 멱등 프로젝트",
        ownerId: owner,
        budget: "1",
      }),
    );
    return {
      project,
      task: ok(
        await post(me, {
          action: "task",
          requestId: randomUUID(),
          orgId: orgA,
          projectId: project,
          title: "가상 멱등 작업",
          ownerId: owner,
        }),
      ),
    };
  }

  type Case = {
    operation: string;
    body: (requestId: string) => Promise<Record<string, unknown>>;
    same: (body: Record<string, unknown>) => Record<string, unknown>;
    upper: string;
    changed: (body: Record<string, unknown>) => Record<string, unknown>;
  };
  const cases: Case[] = [
    {
      operation: "projects.project",
      body: async (requestId) => ({
        action: "project",
        requestId,
        orgId: orgA,
        title: "가상 멱등 등록",
        ownerId: owner,
        budget: "10",
      }),
      same: (b) => ({ ...b, title: `  ${b.title}\t`, memo: "버림" }),
      upper: "ownerId",
      changed: (b) => ({ ...b, budget: "11" }),
    },
    {
      operation: "projects.task",
      body: async (requestId) => ({
        action: "task",
        requestId,
        orgId: orgA,
        projectId: (await newTask()).project,
        title: "가상 멱등 작업 등록",
        ownerId: owner,
      }),
      same: (b) => ({ ...b, title: ` ${b.title}\n`, status: "DONE" }),
      upper: "projectId",
      changed: (b) => ({ ...b, ownerId: worker }),
    },
    {
      operation: "projects.status",
      body: async (requestId) => ({
        action: "status",
        requestId,
        orgId: orgA,
        taskId: (await newTask()).task,
        rowVersion: 1,
        status: "DOING",
      }),
      same: (b) => ({ ...b, title: "버림" }),
      upper: "taskId",
      changed: (b) => ({ ...b, rowVersion: 2 }),
    },
    {
      operation: "projects.time",
      body: async (requestId) => {
        const { task } = await newTask();
        ok(
          await post(clients.manager, {
            action: "status",
            requestId: randomUUID(),
            orgId: orgA,
            taskId: task,
            rowVersion: 1,
            status: "DOING",
          }),
        );
        return {
          action: "time",
          requestId,
          orgId: orgA,
          taskId: task,
          employeeId: worker,
          date: "2026-12-02",
          minutes: 60,
          hourlyRate: "1000",
        };
      },
      same: (b) => ({ ...b, cost: "0" }),
      upper: "employeeId",
      changed: (b) => ({ ...b, minutes: 61 }),
    },
  ];

  async function stored(operation: string, requestId: string) {
    const { rows } = await db.query(
      `select payload_hash from command_results
        where actor_id = $1 and operation = $2 and idempotency_key = $3`,
      [actors.manager, operation, requestId],
    );
    return rows.map((r) => r.payload_hash);
  }
  async function successes(operation: string) {
    const { rows } = await db.query(
      `select count(*)::int as n from audit_events
        where actor_id = $1 and action = $2 and outcome = 'SUCCESS'`,
      [actors.manager, operation],
    );
    return rows[0].n as number;
  }

  for (const c of cases)
    it(`${c.operation}: 같은 해시는 저장 결과, 다른 해시는 409`, async () => {
      const me = clients.manager;
      const requestId = randomUUID();
      const body = await c.body(requestId);
      const before = await successes(c.operation);
      const first = await post(me, body);
      ok(first);
      expect(await stored(c.operation, requestId)).toEqual([
        createHash("sha256")
          .update(JSON.stringify(projectCommand.parse(body)))
          .digest("hex"),
      ]);
      // (4) 공백 제거와 정의 밖 키 제거 뒤 같은 해시.
      expect((await post(me, c.same(body))).body).toEqual(first.body);
      // 대소문자만 다른 UUID는 Zod가 바꾸지 않아 다른 해시다.
      const upper = { ...body, [c.upper]: String(body[c.upper]).toUpperCase() };
      for (const other of [upper, c.changed(body)])
        expectProblem(
          await post(me, other),
          409,
          "IDEMPOTENCY_KEY_REUSED",
          "같은 요청 ID의 내용이 다릅니다.",
        );
      expect(await successes(c.operation)).toBe(before + 1);
    });
});

describe("제목 길이", () => {
  it("이모지 120자 제목은 코드 포인트 120자라 받는다", async () => {
    const title = "😀".repeat(120);
    const id = ok(
      await post(clients.manager, {
        action: "project",
        requestId: randomUUID(),
        orgId: orgA,
        title,
        ownerId: owner,
        budget: "0",
      }),
    );
    const { rows } = await db.query(
      `select title from projects where id = $1`,
      [id],
    );
    expect(rows[0].title).toBe(title);
  });
});
