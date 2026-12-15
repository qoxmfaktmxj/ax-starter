import { createHash, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { performanceCommand } from "../../packages/contracts/performance";
import { businessDate } from "../../packages/core/time-zone";
import {
  api,
  type ApiResponse,
  type Client,
  db,
  expectUpstream,
  RawBody,
} from "./harness";

// 평가(GET/POST /api/performance). tests/integration/performance.test.ts를 HTTP로 옮겼다(원본은 Task 10.4까지
// 둔다). 원본의 fixture issuer 계정은 api.createUser 계정(조직 범위 인사 관리자, 평가자, 평가 대상, 다른 조직
// 관리자 등)으로 바꿨다. 조회 기록이 전사 데이터에 흔들리지 않게 관리자는 조직 범위이고, 전사 범위 계정은 쓰기만
// 한다. 로그인은 언제나 Caddy를 거친다. AX_RECORD_SIDE=rust면 /api/performance만 같은 쿠키로 api:8081에 직접
// 보낸다. 기록 비교(api:diff)를 위해 조직, 사번, 평가 제목은 실행마다 같은 값을 쓰고 시작과 끝에 지운다.
// 본문 오류는 safeParse 뒤 422 "기간, 평가 기준 또는 점수를 확인하세요."이고 approvalWrite 전이라 감사가 없다.
const rust = process.env.AX_RECORD_SIDE === "rust";
const PATH = "/api/performance";
const TAG = "API-PRF";
const USERS = {
  manager: "api-prf-manager",
  evaluator: "api-prf-evaluator",
  subject: "api-prf-subject",
  outsider: "api-prf-outsider",
  finance: "api-prf-finance",
  wide: "api-prf-wide",
  plain: "api-prf-plain",
  temp: "api-prf-temp",
};
const FORBIDDEN = "평가 업무 권한을 확인하세요.";
const MISSING = "접근 범위에서 평가를 찾을 수 없습니다.";
const INVALID = "기간, 평가 기준 또는 점수를 확인하세요.";
const NO_EMPLOYEE = "평가 조직의 활성 사원을 확인하세요.";
const STALE = "평가 상태가 변경되었습니다. 다시 조회하세요.";
const CONFLICT = "PERFORMANCE_CONFLICT";
const REUSED = "같은 요청 ID의 내용이 다릅니다.";

const problem = z
  .object({ code: z.string(), message: z.string(), correlationId: z.uuid() })
  .strict();
const created = z.object({ id: z.uuid() }).strict();
const criterion = z
  .object({ name: z.string(), description: z.string() })
  .strict();
const review = z
  .object({
    id: z.uuid(),
    cycleId: z.uuid(),
    rowVersion: z.number().int(),
    status: z.enum(["assigned", "submitted", "finalized"]),
    snapshot: z
      .object({
        title: z.string(),
        beginsOn: z.iso.date(),
        endsOn: z.iso.date(),
        criteria: z.array(criterion),
        employeeNo: z.string(),
        employeeName: z.string(),
        evaluatorNo: z.string(),
        evaluatorName: z.string(),
      })
      .strict(),
    result: z
      .object({ scores: z.array(z.number().int()), feedback: z.string() })
      .strict()
      .nullable(),
  })
  .strict();
// PerformanceWorkspace(packages/contracts/performance.ts).
const workspace = z
  .object({
    today: z.iso.date(),
    organizations: z.array(
      z.object({ id: z.uuid(), name: z.string() }).strict(),
    ),
    cycles: z.array(
      z
        .object({
          id: z.uuid(),
          orgId: z.uuid(),
          title: z.string(),
          beginsOn: z.iso.date(),
          endsOn: z.iso.date(),
          criteria: z.array(criterion),
          rowVersion: z.number().int(),
          hasAssignments: z.boolean(),
        })
        .strict(),
    ),
    reviews: z.array(review),
    assignments: z.array(review),
    ownResults: z.array(review),
  })
  .strict();

const clients: Record<keyof typeof USERS, Client> = {} as never;
const ids: Record<keyof typeof USERS, string> = {} as never;
let org: string;
let otherOrg: string;
const no = (n: string) => `${TAG}-${n}`;
const emp: Record<
  | "admin"
  | "evaluator"
  | "subject"
  | "second"
  | "outsider"
  | "finance"
  | "nobody"
  | "retired",
  string
> = {} as never;
const today = businessDate();

async function call(
  c: Client,
  method: string,
  path: string,
  body?: unknown,
  headers?: Record<string, string>,
  unrecorded = false,
): Promise<ApiResponse> {
  const res = await (rust ? api.via("rust", c) : c).request(
    method,
    path,
    body,
    headers,
    () => unrecorded,
  );
  expectUpstream(res, path);
  return res;
}
const get = (c: Client, query = "", unrecorded = false) =>
  call(c, "GET", query ? `${PATH}?${query}` : PATH, undefined, {}, unrecorded);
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
const invalid = (res: ApiResponse, message: string) =>
  expectProblem(res, 422, "VALIDATION", message);

function ok(res: ApiResponse) {
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return created.parse(res.body).id;
}

async function read(c: Client, cycle?: string, unrecorded = false) {
  const res = await get(c, cycle ? `cycle=${cycle}` : "", unrecorded);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return workspace.parse(res.body);
}

const request = () => ({ requestId: randomUUID() });
const criteria = [
  { name: "목표 달성", description: "가상 지표의 결과를 확인" },
];
const saveCycle = (extra: Record<string, unknown> = {}) => ({
  ...request(),
  action: "saveCycle",
  id: null,
  rowVersion: null,
  orgId: org,
  title: "가상 평가",
  beginsOn: today,
  endsOn: today,
  criteria,
  ...extra,
});
const assign = (cycleId: string, extra: Record<string, unknown> = {}) => ({
  ...request(),
  action: "assign",
  cycleId,
  rowVersion: null,
  employeeNo: no("03"),
  evaluatorNo: no("02"),
  ...extra,
});
const submit = (id: string, extra: Record<string, unknown> = {}) => ({
  ...request(),
  action: "submit",
  id,
  rowVersion: 1,
  scores: [4],
  feedback: "가상 평가 의견",
  ...extra,
});
const finalize = (id: string, rowVersion: number) => ({
  ...request(),
  action: "finalize",
  id,
  rowVersion,
});

// actor의 performance.* 감사 건수("action outcome" -> 건수).
async function audits(actorId: string) {
  const { rows } = await db.query(
    `select action || ' ' || outcome as key, count(*)::int as n from audit_events
      where actor_id = $1 and action like 'performance.%' group by 1`,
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
    `delete from performance_reviews where org_id in (${orgs})`,
    like,
  );
  await db.query(
    `delete from performance_cycles where org_id in (${orgs})`,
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
  orgId: string,
  status = "ACTIVE",
) {
  const { rows } = await db.query(
    `insert into employees (employee_no, name, org_id, hire_date, status, retired_on)
     values ($1, $2, $3, '2020-01-01', $4::varchar,
       case when $4::varchar = 'RETIRED' then date '2024-01-01' end)
     returning id`,
    [employeeNo, name, orgId, status],
  );
  return rows[0].id as string;
}

beforeAll(async () => {
  await purge();
  const insertOrg = async (code: string) =>
    (
      await db.query(
        `insert into organizations (code, name) values ($1, '평가 검사 조직') returning id`,
        [code],
      )
    ).rows[0].id as string;
  org = await insertOrg(TAG);
  otherOrg = await insertOrg(`${TAG}-B`);
  emp.admin = await insertEmployee(no("01"), "가상 인사 관리자", org);
  emp.evaluator = await insertEmployee(no("02"), "가상 평가자", org);
  emp.subject = await insertEmployee(no("03"), "가상 평가 대상", org);
  emp.second = await insertEmployee(no("04"), "가상 두번째 대상", org);
  emp.finance = await insertEmployee(no("05"), "가상 재무 담당", org);
  emp.nobody = await insertEmployee(no("06"), "가상 계정 없음", org);
  emp.retired = await insertEmployee(no("07"), "가상 퇴직자", org, "RETIRED");
  emp.outsider = await insertEmployee(no("08"), "가상 다른 조직", otherOrg);
  const accounts: [keyof typeof USERS, string, string, string, string?][] = [
    ["manager", "HR_ADMIN", "ORG", org, emp.admin],
    ["evaluator", "ORG_MANAGER", "ORG", org, emp.evaluator],
    ["subject", "ORG_MANAGER", "ORG", org, emp.subject],
    ["outsider", "HR_ADMIN", "ORG", otherOrg, emp.outsider],
    ["finance", "FINANCE_MANAGER", "ORG", org, emp.finance],
    ["wide", "HR_ADMIN", "ALL", org],
    ["plain", "ORG_MANAGER", "ORG", org],
    ["temp", "HR_ADMIN", "ORG", org],
  ];
  for (const [key, role, dataScope, orgId, employeeId] of accounts) {
    clients[key] = await api.createUser({
      username: USERS[key],
      role,
      orgId,
      dataScope,
      employeeId,
    });
    ids[key] = await actorOf(USERS[key]);
  }
});

afterAll(async () => {
  await purge();
  await api.cleanup();
});

describe("조회", () => {
  it("세션, 평가 기간 형식, 권한 순서로 거절한다", async () => {
    expectProblem(
      await get(api.anonymous()),
      401,
      "UNAUTHENTICATED",
      "로그인이 필요합니다",
    );
    const id = randomUUID();
    // URLSearchParams.get은 같은 이름의 첫 값이다.
    for (const query of ["cycle=x", "cycle=", `cycle=x&cycle=${id}`])
      invalid(await get(clients.finance, query), "평가 기간을 선택하세요.");
    expectProblem(await get(clients.finance), 403, "FORBIDDEN", FORBIDDEN);
    expectProblem(await get(clients.plain), 403, "FORBIDDEN", FORBIDDEN);
    expect((await get(clients.manager, `cycle=${id}&cycle=x`)).status).toBe(
      200,
    );
  });

  it("조직 범위 관리자는 자기 조직만, 평가자는 빈 배정을 본다", async () => {
    expect(await read(clients.manager)).toEqual({
      today,
      organizations: [{ id: org, name: "평가 검사 조직" }],
      cycles: [],
      reviews: [],
      assignments: [],
      ownResults: [],
    });
    expect(await read(clients.evaluator, randomUUID())).toEqual({
      today,
      organizations: [],
      cycles: [],
      reviews: [],
      assignments: [],
      ownResults: [],
    });
  });
});

describe("변경 오류", () => {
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
      await post(api.anonymous(), null),
      401,
      "UNAUTHENTICATED",
      "로그인이 필요합니다",
    );
  });

  it("본문 오류는 권한 확인 전 422이고 감사를 남기지 않는다", async () => {
    const id = "11111111-1111-4111-8111-111111111111";
    const bodies: unknown[] = [
      null,
      [],
      "saveCycle",
      {},
      { action: "x" },
      { action: "saveCycle" },
      saveCycle({ id: undefined }),
      saveCycle({ rowVersion: 0 }),
      saveCycle({ orgId: "x" }),
      saveCycle({ title: " " }),
      saveCycle({ title: "가".repeat(101) }),
      saveCycle({ beginsOn: "2026-02-30" }),
      saveCycle({ criteria: [] }),
      saveCycle({
        criteria: Array.from({ length: 11 }, (_, n) => ({
          name: `기준 ${n}`,
          description: "설명",
        })),
      }),
      saveCycle({ criteria: [{ name: "기준", description: "" }] }),
      saveCycle({
        criteria: [{ name: "기준", description: "가".repeat(301) }],
      }),
      saveCycle({ criteria: [{ name: "기준", description: "설명", x: 1 }] }),
      saveCycle({ criteria: [null] }),
      saveCycle({ extra: 1 }),
      assign(id, { rowVersion: undefined }),
      assign(id, { employeeNo: "" }),
      assign(id, { evaluatorNo: "가".repeat(21) }),
      assign(id, { cycleId: "x" }),
      submit(id, { scores: [] }),
      submit(id, { scores: [0] }),
      submit(id, { scores: [6] }),
      submit(id, { scores: [4.5] }),
      submit(id, { scores: Array.from({ length: 11 }, () => 3) }),
      submit(id, { feedback: " " }),
      submit(id, { feedback: "가".repeat(1001) }),
      submit(id, { rowVersion: null }),
      finalize(id, 0),
      { ...finalize(id, 1), scores: [1] },
      { ...finalize(id, 1), requestId: "x" },
    ];
    for (const [client, actor] of [
      [clients.finance, ids.finance],
      [clients.manager, ids.manager],
    ] as const) {
      const before = await audits(actor);
      for (const body of bodies) invalid(await post(client, body), INVALID);
      expect(delta(before, await audits(actor))).toEqual({});
    }
    invalid(await post(clients.manager, new RawBody('{"action":')), INVALID);
  });

  it("권한이 없으면 403이고 operation 이름으로 DENIED 감사를 남긴다", async () => {
    const before = await audits(ids.finance);
    expectProblem(
      await post(clients.finance, saveCycle()),
      403,
      "FORBIDDEN",
      FORBIDDEN,
    );
    expectProblem(
      await post(clients.finance, submit(randomUUID())),
      403,
      "FORBIDDEN",
      "이 작업을 수행할 권한이 없습니다.",
    );
    expectProblem(
      await post(clients.finance, finalize(randomUUID(), 1)),
      403,
      "FORBIDDEN",
      FORBIDDEN,
    );
    expectProblem(
      await post(clients.finance, assign(randomUUID())),
      403,
      "FORBIDDEN",
      FORBIDDEN,
    );
    expect(delta(before, await audits(ids.finance))).toEqual({
      "performance.saveCycle DENIED": 1,
      "performance.submit DENIED": 1,
      "performance.finalize DENIED": 1,
      "performance.assign DENIED": 1,
    });
    expect(await lastAudit(ids.finance, "performance.saveCycle")).toEqual({
      outcome: "DENIED",
      subject_ids: [],
      changed_fields: [],
    });
  });

  it("범위 밖 조직과 없는 대상은 404, 업무 검사는 422다", async () => {
    const before = await audits(ids.manager);
    // 조직 범위 관리자는 조직 id를 원문 문자열로 비교한다(대문자는 다른 조직).
    for (const orgId of [org.toUpperCase(), otherOrg])
      expectProblem(
        await post(clients.manager, saveCycle({ orgId })),
        404,
        "NOT_FOUND",
        MISSING,
      );
    expectProblem(
      await post(clients.wide, saveCycle({ orgId: randomUUID() })),
      404,
      "NOT_FOUND",
      MISSING,
    );
    invalid(
      await post(
        clients.manager,
        saveCycle({ beginsOn: "2026-02-02", endsOn: "2026-02-01" }),
      ),
      "평가 종료일은 시작일 이후여야 합니다.",
    );
    invalid(
      await post(
        clients.manager,
        saveCycle({
          criteria: [
            { name: "Goal", description: "가상 설명" },
            { name: " goal ", description: "가상 설명" },
          ],
        }),
      ),
      "평가 기준 이름은 중복할 수 없습니다.",
    );
    for (const extra of [{ rowVersion: 1 }, { id: randomUUID() }])
      invalid(
        await post(clients.manager, saveCycle(extra)),
        "평가 기간 버전을 확인하세요.",
      );
    expectProblem(
      await post(
        clients.manager,
        saveCycle({ id: randomUUID(), rowVersion: 1 }),
      ),
      404,
      "NOT_FOUND",
      MISSING,
    );
    for (const body of [
      assign(randomUUID()),
      submit(randomUUID()),
      finalize(randomUUID(), 1),
    ])
      expectProblem(
        await post(clients.manager, body),
        404,
        "NOT_FOUND",
        MISSING,
      );
    expect(delta(before, await audits(ids.manager))).toEqual({
      "performance.saveCycle DENIED": 3,
      "performance.saveCycle FAILED": 4,
      "performance.assign DENIED": 1,
      "performance.submit DENIED": 1,
      "performance.finalize DENIED": 1,
    });
  });
});

describe("원본 흐름", () => {
  it("기간과 기준을 고정하고 배정 평가자만 제출, 확정 후 본인만 결과 조회", async () => {
    const before = await audits(ids.manager);
    const cycle = saveCycle({ title: " 가상 평가 " });
    expectProblem(
      await post(clients.subject, cycle),
      403,
      "FORBIDDEN",
      FORBIDDEN,
    );
    const cycleId = ok(await post(clients.manager, cycle));
    expect(ok(await post(clients.manager, cycle))).toBe(cycleId);
    expect(await lastAudit(ids.manager, "performance.saveCycle")).toEqual({
      outcome: "SUCCESS",
      subject_ids: [cycleId],
      changed_fields: ["cycle", "criteria"],
    });
    // 배정 전에는 기간을 고칠 수 있다.
    conflict(
      await post(
        clients.manager,
        saveCycle({ id: cycleId, rowVersion: 2, title: "고친 평가" }),
      ),
      "평가 기간이 변경되었습니다. 다시 조회하세요.",
    );
    expect(
      ok(
        await post(
          clients.manager,
          saveCycle({ id: cycleId, rowVersion: 1, title: "고친 평가" }),
        ),
      ),
    ).toBe(cycleId);

    const createAssignment = assign(cycleId, {
      employeeNo: ` ${no("03")} `,
    });
    expectProblem(
      await post(clients.outsider, createAssignment),
      404,
      "NOT_FOUND",
      MISSING,
    );
    invalid(
      await post(clients.manager, {
        ...createAssignment,
        evaluatorNo: no("03"),
      }),
      "대상 사원과 평가자는 달라야 합니다.",
    );
    for (const employeeNo of [no("99"), no("07"), no("08")])
      expectProblem(
        await post(clients.manager, assign(cycleId, { employeeNo })),
        404,
        "NOT_FOUND",
        NO_EMPLOYEE,
      );
    for (const evaluatorNo of [no("05"), no("06")])
      invalid(
        await post(clients.manager, assign(cycleId, { evaluatorNo })),
        "평가 권한이 있는 활성 계정을 평가자로 지정하세요.",
      );
    conflict(
      await post(clients.manager, assign(cycleId, { rowVersion: 1 })),
      "평가 배정 상태가 바뀌었거나 이미 결과를 제출했습니다.",
    );
    const id = ok(await post(clients.manager, createAssignment));
    expect(ok(await post(clients.manager, createAssignment))).toBe(id);
    expect(await lastAudit(ids.manager, "performance.assign")).toEqual({
      outcome: "SUCCESS",
      subject_ids: [id],
      changed_fields: ["evaluator"],
    });
    conflict(
      await post(clients.manager, assign(cycleId)),
      "평가 배정 상태가 바뀌었거나 이미 결과를 제출했습니다.",
    );
    conflict(
      await post(
        clients.manager,
        saveCycle({ id: cycleId, rowVersion: 2, title: "다시 고친 평가" }),
      ),
      "평가자가 배정된 기간은 기준을 변경할 수 없습니다.",
    );
    // 두 번째 대상은 배정 뒤 평가자를 바꾼다.
    const second = ok(
      await post(clients.manager, assign(cycleId, { employeeNo: no("04") })),
    );
    expect(
      ok(
        await post(
          clients.manager,
          assign(cycleId, {
            employeeNo: no("04"),
            evaluatorNo: no("01"),
            rowVersion: 1,
          }),
        ),
      ),
    ).toBe(second);

    expect(await read(clients.subject, cycleId)).toEqual({
      today,
      organizations: [],
      cycles: [],
      reviews: [],
      assignments: [],
      ownResults: [],
    });
    expect(await read(clients.outsider, cycleId)).toMatchObject({
      cycles: [],
      reviews: [],
      assignments: [],
      ownResults: [],
    });

    const result = submit(id, { feedback: " 가상 평가 의견 " });
    expectProblem(
      await post(clients.subject, result),
      404,
      "NOT_FOUND",
      MISSING,
    );
    invalid(
      await post(clients.evaluator, { ...result, scores: [4, 5] }),
      "모든 평가 기준의 점수를 입력하세요.",
    );
    conflict(
      await post(clients.manager, finalize(id, 1)),
      "평가자가 제출한 결과만 확정할 수 있습니다.",
    );
    const assigned = await read(clients.evaluator, cycleId);
    expect(assigned.assignments).toEqual([
      {
        id,
        cycleId,
        rowVersion: 1,
        status: "assigned",
        snapshot: {
          title: "고친 평가",
          beginsOn: today,
          endsOn: today,
          criteria,
          employeeNo: no("03"),
          employeeName: "가상 평가 대상",
          evaluatorNo: no("02"),
          evaluatorName: "가상 평가자",
        },
        result: null,
      },
    ]);
    expect(assigned.ownResults).toEqual([]);
    expect(ok(await post(clients.evaluator, result))).toBe(id);
    expect(ok(await post(clients.evaluator, result))).toBe(id);
    expect(await lastAudit(ids.evaluator, "performance.submit")).toEqual({
      outcome: "SUCCESS",
      subject_ids: [id],
      changed_fields: ["status", "evaluation"],
    });
    conflict(await post(clients.evaluator, submit(id)), STALE);
    conflict(
      await post(clients.evaluator, submit(id, { rowVersion: 2 })),
      "평가 기간 중 한 번만 결과를 제출할 수 있습니다.",
    );
    expect((await read(clients.subject, cycleId)).ownResults).toEqual([]);
    expectProblem(
      await post(clients.outsider, finalize(id, 2)),
      404,
      "NOT_FOUND",
      MISSING,
    );
    expect(ok(await post(clients.manager, finalize(id, 2)))).toBe(id);
    conflict(await post(clients.manager, finalize(id, 3)), STALE);
    expect(await read(clients.subject, cycleId)).toMatchObject({
      ownResults: [
        {
          id,
          status: "finalized",
          rowVersion: 3,
          result: { scores: [4], feedback: "가상 평가 의견" },
        },
      ],
    });
    expect(await read(clients.outsider, cycleId)).toMatchObject({
      ownResults: [],
      reviews: [],
    });

    // 관리자 보기와 민감 열람 감사(관리 보기의 평가, 본인 배정, 본인 결과의 id).
    // 평가 두 건은 무작위 UUID 순서(id 오름차순)라 Next와 Rust 기록 순서가 실행마다 다르다. 기록하지 않고
    // 아래 단언은 id로 정렬해 본다.
    const sensitive = await audits(ids.manager);
    const managed = await read(clients.manager, cycleId, true);
    expect(managed.cycles).toEqual([
      {
        id: cycleId,
        orgId: org,
        title: "고친 평가",
        beginsOn: today,
        endsOn: today,
        criteria,
        rowVersion: 2,
        hasAssignments: true,
      },
    ]);
    expect(managed.reviews.map((r) => [r.id, r.status, r.rowVersion])).toEqual(
      [
        [id, "finalized", 3],
        [second, "assigned", 2],
      ].sort((a, b) => (String(a[0]) < String(b[0]) ? -1 : 1)),
    );
    expect(managed.assignments.map((r) => r.id)).toEqual([second]);
    expect(
      managed.reviews.find((r) => r.id === second)?.snapshot,
    ).toMatchObject({
      evaluatorNo: no("01"),
      evaluatorName: "가상 인사 관리자",
    });
    expect(delta(sensitive, await audits(ids.manager))).toEqual({
      "performance.sensitive_read SUCCESS": 1,
    });
    const { rows } = await db.query(
      `select subject_ids from audit_events
        where actor_id = $1 and action = 'performance.sensitive_read'
        order by occurred_at desc, id desc limit 1`,
      [ids.manager],
    );
    expect([...rows[0].subject_ids].sort()).toEqual([id, second].sort());
    expect(delta(before, await audits(ids.manager))).toEqual({
      "performance.saveCycle SUCCESS": 2,
      "performance.saveCycle FAILED": 2,
      "performance.assign SUCCESS": 3,
      "performance.assign DENIED": 3,
      "performance.assign FAILED": 5,
      "performance.finalize SUCCESS": 1,
      "performance.finalize FAILED": 2,
      "performance.sensitive_read SUCCESS": 1,
    });
  });

  it("종료된 기간에는 배정할 수 없고 시작 전 기간에는 제출할 수 없다", async () => {
    const ended = ok(
      await post(
        clients.manager,
        saveCycle({
          title: "가상 종료 평가",
          beginsOn: "2020-01-01",
          endsOn: "2020-01-31",
        }),
      ),
    );
    conflict(
      await post(clients.manager, assign(ended)),
      "종료된 평가 기간에 배정할 수 없습니다.",
    );
    const upcoming = ok(
      await post(
        clients.manager,
        saveCycle({
          title: "가상 예정 평가",
          beginsOn: "2099-01-01",
          endsOn: "2099-01-31",
        }),
      ),
    );
    const id = ok(await post(clients.manager, assign(upcoming)));
    conflict(
      await post(clients.evaluator, submit(id)),
      "평가 기간 중 한 번만 결과를 제출할 수 있습니다.",
    );
    // 평가자 배정 목록은 제출하지 않은 것(submitted_at null)이 먼저다.
    const listed = await read(clients.evaluator);
    expect(listed.assignments[0]?.status).toBe("assigned");
  });

  it("저장 뒤 권한 버전이 바뀌면 재전송은 403이다", async () => {
    const command = saveCycle({ title: "가상 권한 평가" });
    const id = ok(await post(clients.temp, command));
    expect(ok(await post(clients.temp, command))).toBe(id);
    await db.query(
      `update app_users set authz_version = authz_version + 1 where id = $1`,
      [ids.temp],
    );
    const before = await audits(ids.temp);
    expectProblem(
      await post(clients.temp, command),
      403,
      "FORBIDDEN",
      "권한이 변경되었습니다.",
    );
    expect(delta(before, await audits(ids.temp))).toEqual({
      "performance.saveCycle DENIED": 1,
    });
    ok(await post(clients.temp, saveCycle({ title: "가상 권한 평가 2" })));
  });
});

// 모듈 계획 0.6절 멱등 사례. performance.*는 공통 command()이고 해시 입력은 performanceCommand.safeParse().data
// 전체다(service.ts:203, :274, :380). 다른 해시는 409 IDEMPOTENCY_KEY_REUSED "같은 요청 ID의 내용이 다릅니다."다.
// (1) id, rowVersion은 nullable 필수라 생략은 422이고 null만 받는다. (2) criteria와 scores는 정렬하지 않아 순서를
// 바꾸면 409다. (3) .default()는 스키마에 없다. (4) title, criteria, feedback, 사번의 trim은 같은 해시다. (5) criteria
// 원소 객체의 키 순서는 해시에 들어가지 않는다. 저장한 결과는 성공뿐이다. (6) Next와 Rust 동시 요청은
// tests/api/command-handoff.test.ts가 본다.
describe("멱등 (0.6)", () => {
  const digest = (body: unknown) =>
    createHash("sha256")
      .update(JSON.stringify(performanceCommand.parse(body)))
      .digest("hex");
  async function stored(actorId: string, operation: string, requestId: string) {
    const { rows } = await db.query(
      `select payload_hash, authz_version, http_status, result from command_results
        where actor_id = $1 and operation = $2 and idempotency_key = $3`,
      [actorId, operation, requestId],
    );
    return rows;
  }
  const two = [
    { name: " 첫째 기준 ", description: " 가상 설명 하나 " },
    { name: "둘째 기준", description: "가상 설명 둘" },
  ];

  it("saveCycle과 assign: trim과 키 순서는 같은 해시, 배열 순서와 null 생략은 다르다", async () => {
    const before = await audits(ids.manager);
    const body = saveCycle({ title: " 가상 멱등 평가 ", criteria: two });
    const cycleId = ok(await post(clients.manager, body));
    expect(
      await stored(ids.manager, "performance.saveCycle", body.requestId),
    ).toEqual([
      {
        payload_hash: digest(body),
        authz_version: 1,
        http_status: 200,
        result: { id: cycleId },
      },
    ]);
    for (const same of [
      {
        ...body,
        title: "가상 멱등 평가",
        criteria: [
          { description: "가상 설명 하나", name: "첫째 기준" },
          two[1],
        ],
      },
      {
        criteria: body.criteria,
        endsOn: body.endsOn,
        beginsOn: body.beginsOn,
        title: body.title,
        orgId: body.orgId,
        rowVersion: null,
        id: null,
        requestId: body.requestId,
        action: body.action,
      },
    ])
      expect(ok(await post(clients.manager, same))).toBe(cycleId);
    for (const other of [
      { ...body, criteria: [...two].reverse() },
      { ...body, title: "다른 멱등 평가" },
    ])
      expectProblem(
        await post(clients.manager, other),
        409,
        "IDEMPOTENCY_KEY_REUSED",
        REUSED,
      );
    invalid(await post(clients.manager, { ...body, id: undefined }), INVALID);

    const assignment = assign(cycleId, { evaluatorNo: ` ${no("02")} ` });
    const id = ok(await post(clients.manager, assignment));
    expect(
      ok(await post(clients.manager, { ...assignment, evaluatorNo: no("02") })),
    ).toBe(id);
    expectProblem(
      await post(clients.manager, { ...assignment, rowVersion: 1 }),
      409,
      "IDEMPOTENCY_KEY_REUSED",
      REUSED,
    );
    invalid(
      await post(clients.manager, { ...assignment, rowVersion: undefined }),
      INVALID,
    );
    expect(delta(before, await audits(ids.manager))).toEqual({
      "performance.saveCycle SUCCESS": 1,
      "performance.saveCycle FAILED": 2,
      "performance.assign SUCCESS": 1,
      "performance.assign FAILED": 1,
    });

    // submit과 finalize: scores 순서는 다른 해시, feedback trim은 같은 해시.
    const result = submit(id, { scores: [1, 2], feedback: " 멱등 의견 " });
    expect(ok(await post(clients.evaluator, result))).toBe(id);
    expect(
      await stored(ids.evaluator, "performance.submit", result.requestId),
    ).toEqual([
      {
        payload_hash: digest(result),
        authz_version: 1,
        http_status: 200,
        result: { id },
      },
    ]);
    expect(
      ok(await post(clients.evaluator, { ...result, feedback: "멱등 의견" })),
    ).toBe(id);
    expectProblem(
      await post(clients.evaluator, { ...result, scores: [2, 1] }),
      409,
      "IDEMPOTENCY_KEY_REUSED",
      REUSED,
    );
    const done = finalize(id, 2);
    expect(ok(await post(clients.manager, done))).toBe(id);
    expect(
      ok(
        await post(clients.manager, {
          rowVersion: 2,
          id,
          requestId: done.requestId,
          action: "finalize",
        }),
      ),
    ).toBe(id);
    expectProblem(
      await post(clients.manager, { ...done, rowVersion: 3 }),
      409,
      "IDEMPOTENCY_KEY_REUSED",
      REUSED,
    );
  });
});
