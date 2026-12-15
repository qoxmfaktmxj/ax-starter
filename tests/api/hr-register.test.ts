import { createHash, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import {
  hrBasisKinds,
  hrRegisterCommand,
  hrRegisterQuery,
} from "../../packages/contracts/hr-register";
import {
  api,
  type ApiResponse,
  type Client,
  db,
  expectUpstream,
  RawBody,
} from "./harness";

// 인사 기준과 발령(GET/POST /api/hr-register). tests/integration/hr-register.test.ts를 HTTP로 옮겼다(원본은
// Task 10.4까지 둔다). 원본의 fixture issuer 계정은 시드 hr-admin(쓰기), org-manager(권한 없음)와
// api.createUser 계정으로 바꿨다. 로그인은 언제나 Caddy를 거친다. AX_RECORD_SIDE=rust면 /api/hr-register만
// 같은 쿠키로 api:8081에 직접 보낸다. 기록 비교(api:diff)를 위해 조직, 사원, 기준 코드는 실행마다 같은 값을
// 쓰고 시작과 끝에 지운다. 본문 오류(Zod 422)는 route가 Service 전에 던져 감사가 없다.
const rust = process.env.AX_RECORD_SIDE === "rust";
const PATH = "/api/hr-register";
const TAG = "API-HRR";
const USERS = {
  linked: "api-hrr-linked",
  orgAdmin: "api-hrr-orgadmin",
  temp: "api-hrr-temp",
};
const DENIED = "인사 기준과 발령을 관리할 권한이 없습니다";
const REUSED = "같은 요청 ID에 다른 내용이 있습니다";
const VERSION = "다른 사용자가 사원을 변경했습니다. 다시 조회하세요";
const DATE_RANGE =
  "입사일과 최근 발령일 이후부터 오늘까지의 시행일을 선택하세요";
const BASIS_AGAIN = "발령 사유, 직급, 직책을 다시 선택하세요";

const problem = z
  .object({ code: z.string(), message: z.string(), correlationId: z.uuid() })
  .strict();
const created = z.object({ id: z.uuid() }).strict();
const assignment = z
  .object({
    orgId: z.uuid(),
    orgName: z.string(),
    position: z.string(),
    grade: z.string(),
  })
  .strict();
const employee = z
  .object({
    id: z.uuid(),
    employeeNo: z.string(),
    name: z.string(),
    rowVersion: z.number().int(),
    assignment,
  })
  .strict();
// HrRegister(packages/contracts/hr-register.ts).
const register = z
  .object({
    effectiveDate: z.iso.date(),
    basis: z.array(
      z
        .object({
          id: z.uuid(),
          kind: z.enum(hrBasisKinds),
          code: z.string(),
          name: z.string(),
        })
        .strict(),
    ),
    organizations: z.array(
      z.object({ id: z.uuid(), code: z.string(), name: z.string() }).strict(),
    ),
    employees: z.array(employee),
    selected: employee.nullable(),
    history: z.array(
      z
        .object({
          id: z.uuid(),
          effectiveDate: z.iso.date(),
          reason: z.string(),
          before: assignment,
          after: assignment,
        })
        .strict(),
    ),
    hasNextHistoryPage: z.boolean(),
  })
  .strict();

let admin: Client;
let manager: Client;
let adminId: string;
const clients: Record<keyof typeof USERS, Client> = {} as never;
const ids: Record<keyof typeof USERS, string> = {} as never;
const org: Record<"home" | "lab" | "closed", string> = {} as never;
const emp: Record<
  "target" | "retired" | "removed" | "managed" | "paged" | "idem" | "free",
  string
> = {} as never;
let pagedReason: string;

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
  schema: typeof hrRegisterCommand | typeof hrRegisterQuery,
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
  return register.parse(res.body);
}

function basis(kind: string, code: string, name: string) {
  return { action: "createBasis", requestId: randomUUID(), kind, code, name };
}

// actor의 hr.register.* 감사 건수("action outcome" -> 건수).
async function audits(actorId: string) {
  const { rows } = await db.query(
    `select action || ' ' || outcome as key, count(*)::int as n from audit_events
      where actor_id = $1 and action like 'hr.register.%' group by 1`,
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

async function employeeRow(id: string) {
  const { rows } = await db.query(
    `select org_id, position, row_version from employees where id = $1`,
    [id],
  );
  return rows[0];
}

async function basisId(kind: string, code: string) {
  const { rows } = await db.query(
    `select id from hr_basis where kind = $1 and code = $2`,
    [kind, code],
  );
  return rows[0]?.id as string | undefined;
}

async function actorOf(subject: string) {
  const { rows } = await db.query(
    `select id from app_users where issuer = 'local-password' and subject = $1`,
    [subject],
  );
  return rows[0].id as string;
}

function addDays(day: string, days: number) {
  const at = new Date(`${day}T00:00:00Z`);
  at.setUTCDate(at.getUTCDate() + days);
  return at.toISOString().slice(0, 10);
}

const loginNames = Object.values(USERS);
async function purge() {
  const orgs = `select id from organizations where code like $1`;
  const like = [`${TAG}-%`];
  await db.query(
    `delete from hr_appointments where employee_id in (
       select id from employees where org_id in (${orgs}))`,
    like,
  );
  await db.query(`delete from hr_basis where code like $1`, like);
  await db.query(
    `delete from command_results where actor_id in (
       select id from app_users where subject = any($1))`,
    [loginNames],
  );
  await db.query(`delete from app_users where subject = any($1)`, [loginNames]);
  await db.query(`delete from "user" where username = any($1)`, [loginNames]);
  await db.query(
    `update organizations set manager_employee_id = null where code like $1`,
    like,
  );
  await db.query(`delete from employees where org_id in (${orgs})`, like);
  await db.query(`delete from organizations where code like $1`, like);
}

async function insertOrg(code: string, name: string, closed = false) {
  const { rows } = await db.query(
    `insert into organizations (code, name, closed_on)
     values ($1, $2, case when $3 then date '2020-01-01' end) returning id`,
    [code, name, closed],
  );
  return rows[0].id as string;
}

async function insertEmployee(
  employeeNo: string,
  name: string,
  status = "ACTIVE",
  deleted = false,
) {
  const { rows } = await db.query(
    `insert into employees (employee_no, name, org_id, hire_date, position, status, retired_on, deleted_at)
     values ($1, $2, $3, '2022-01-01', '담당', $4::varchar,
       case when $4::varchar = 'RETIRED' then date '2024-01-01' end, case when $5 then now() end)
     returning id`,
    [employeeNo, name, org.home, status, deleted],
  );
  return rows[0].id as string;
}

beforeAll(async () => {
  await purge();
  org.home = await insertOrg(`${TAG}-A`, "본사");
  org.lab = await insertOrg(`${TAG}-B`, "연구소");
  org.closed = await insertOrg(`${TAG}-C`, "폐지 조직", true);
  emp.target = await insertEmployee(`${TAG}-01`, "가상 발령 대상");
  emp.retired = await insertEmployee(`${TAG}-02`, "가상 퇴직자", "RETIRED");
  emp.removed = await insertEmployee(`${TAG}-03`, "가상 삭제", "ACTIVE", true);
  emp.managed = await insertEmployee(`${TAG}-04`, "가상 조직장");
  emp.paged = await insertEmployee(`${TAG}-05`, "가상 이력 많음");
  emp.idem = await insertEmployee(`${TAG}-06`, "가상 멱등 대상");
  emp.free = await insertEmployee(`${TAG}-07`, "가상 권한 버전");
  await db.query(
    `update organizations set manager_employee_id = $1 where id = $2`,
    [emp.managed, org.lab],
  );
  clients.linked = await api.createUser({
    username: USERS.linked,
    role: "ORG_MANAGER",
    orgId: org.home,
    dataScope: "ORG",
    employeeId: emp.target,
  });
  clients.orgAdmin = await api.createUser({
    username: USERS.orgAdmin,
    role: "HR_ADMIN",
    orgId: org.home,
    dataScope: "ORG",
  });
  clients.temp = await api.createUser({
    username: USERS.temp,
    role: "HR_ADMIN",
    orgId: org.home,
    dataScope: "ALL",
  });
  for (const key of Object.keys(USERS) as (keyof typeof USERS)[])
    ids[key] = await actorOf(USERS[key]);
  admin = await api.as("hr-admin");
  manager = await api.as("org-manager");
  adminId = await actorOf("hr-admin");
  // 이력 쪽수 시험용 발령 21건(가장 최근 직급은 "직급 20").
  pagedReason = (
    await db.query(
      `insert into hr_basis (kind, code, name) values ('REASON', $1, '이력 사유') returning id`,
      [`${TAG}-PAGED`],
    )
  ).rows[0].id;
  await db.query(
    `insert into hr_appointments (employee_id, effective_date, reason_id, reason, before_assignment,
       after_assignment, actor_id, applied_at)
     select $1, date '2022-01-01' + n, $2, '이력 사유',
       jsonb_build_object('orgId', $3::text, 'orgName', '본사', 'position', '담당', 'grade', '직급 ' || (n - 1)),
       jsonb_build_object('orgId', $3::text, 'orgName', '본사', 'position', '담당', 'grade', '직급 ' || n),
       $4, timestamptz '2022-01-01 00:00:00+00' + n * interval '1 day'
     from generate_series(0, 20) as n`,
    [emp.paged, pagedReason, org.home, adminId],
  );
});

afterAll(async () => {
  await purge();
  await api.cleanup();
});

describe("조회", () => {
  it("세션, 조회 조건, 권한, 사원 순서로 거절한다", async () => {
    expectProblem(
      await get(api.anonymous()),
      401,
      "UNAUTHENTICATED",
      "로그인이 필요합니다",
    );
    // 권한이 없는 계정도 조회 조건 검사가 먼저다.
    const bad = { historyPage: "0" };
    expectZod(await get(manager, bad), hrRegisterQuery, bad);
    expectProblem(await get(manager), 403, "FORBIDDEN", DENIED);
    // 전사 범위가 아니면 역할에 권한이 있어도 403이다.
    expectProblem(await get(clients.orgAdmin), 403, "FORBIDDEN", DENIED);
    for (const employeeId of [randomUUID(), emp.removed])
      expectProblem(
        await get(admin, { employeeId }),
        404,
        "NOT_FOUND",
        "사원을 찾을 수 없습니다",
      );
  });

  it("조회 조건 Zod 오류는 422다", async () => {
    const queries: Record<string, string>[] = [
      { historyPage: "" },
      { historyPage: "-1" },
      { historyPage: "1.5" },
      { historyPage: "x" },
      { historyPage: "100001" },
      { historyPage: "1e20" },
      { historyPage: "Infinity" },
      { employeeId: "x" },
      { employeeId: "" },
      { employee: "가".repeat(81) },
      { employee: "가".repeat(81), employeeId: "x", historyPage: "0" },
    ];
    for (const query of queries)
      expectZod(await get(admin, query), hrRegisterQuery, query);
  });

  it("기준, 열린 조직, 사원 검색과 선택 사원을 준다", async () => {
    const body = await read(admin, {
      employee: ` ${TAG}-0 `,
      employeeId: emp.target.toUpperCase(),
      extra: "무시",
    });
    // 업무 기준 시간대의 오늘(businessDate).
    expect(body.effectiveDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    // 기준은 구분, 코드 순, 조직은 폐지하지 않은 조직만 코드 순이다.
    const order = body.basis.map((b) => `${b.kind}/${b.code}`);
    expect(order).toEqual(
      [...order].sort((a, b) => {
        const [ka, ca] = a.split("/");
        const [kb, cb] = b.split("/");
        return (
          hrBasisKinds.indexOf(ka as never) -
            hrBasisKinds.indexOf(kb as never) || (ca! < cb! ? -1 : 1)
        );
      }),
    );
    expect(body.basis).toContainEqual({
      id: pagedReason,
      kind: "REASON",
      code: `${TAG}-PAGED`,
      name: "이력 사유",
    });
    const mine = body.organizations.filter((o) => o.code.startsWith(TAG));
    expect(mine).toEqual([
      { id: org.home, code: `${TAG}-A`, name: "본사" },
      { id: org.lab, code: `${TAG}-B`, name: "연구소" },
    ]);
    // 검색은 사번 순, 삭제한 사원은 빼고 퇴직 사원은 넣는다. 직급은 비워 준다.
    expect(body.employees.map((e) => e.employeeNo)).toEqual([
      `${TAG}-01`,
      `${TAG}-02`,
      `${TAG}-04`,
      `${TAG}-05`,
      `${TAG}-06`,
      `${TAG}-07`,
    ]);
    expect(body.employees[0]).toEqual({
      id: emp.target,
      employeeNo: `${TAG}-01`,
      name: "가상 발령 대상",
      rowVersion: 1,
      assignment: {
        orgId: org.home,
        orgName: "본사",
        position: "담당",
        grade: "",
      },
    });
    expect(
      body.employees.find((e) => e.id === emp.paged)?.assignment.grade,
    ).toBe("");
    expect(body.selected).toEqual(body.employees[0]);
    expect(body.history).toEqual([]);
    expect(body.hasNextHistoryPage).toBe(false);

    // LIKE 특수 문자는 글자로 찾는다.
    expect((await read(admin, { employee: "API_HRR" })).employees).toEqual([]);
    expect((await read(admin, { employee: "%" })).employees).toEqual([]);
    // 검색어가 없으면 사원 목록이 비어 있다.
    const empty = await read(admin);
    expect(empty.employees).toEqual([]);
    expect(empty.selected).toBeNull();
  });

  it("발령 이력은 20건씩 최신 순이고 현재 직급은 가장 최근 발령이다", async () => {
    const first = await read(admin, { employeeId: emp.paged });
    expect(first.history).toHaveLength(20);
    expect(first.hasNextHistoryPage).toBe(true);
    expect(first.history[0]).toMatchObject({
      effectiveDate: "2022-01-21",
      reason: "이력 사유",
      before: { orgId: org.home, grade: "직급 19" },
      after: {
        orgId: org.home,
        orgName: "본사",
        position: "담당",
        grade: "직급 20",
      },
    });
    expect(first.selected?.assignment.grade).toBe("직급 20");
    const second = await read(admin, {
      employeeId: emp.paged,
      historyPage: "2",
    });
    expect(second.history.map((h) => h.effectiveDate)).toEqual(["2022-01-01"]);
    expect(second.hasNextHistoryPage).toBe(false);
    expect(second.selected?.assignment.grade).toBe("직급 20");
    const beyond = await read(admin, {
      employeeId: emp.paged,
      historyPage: "3",
    });
    expect(beyond.history).toEqual([]);
    expect(beyond.selected?.assignment.grade).toBe("직급 20");
  });
});

describe("변경 오류", () => {
  it("요청 출처, JSON, 인증을 본문 검사보다 먼저 확인한다", async () => {
    expectProblem(
      await post(manager, null, { origin: "http://elsewhere.test" }),
      403,
      "FORBIDDEN",
      "허용되지 않은 요청 출처입니다",
    );
    expectProblem(
      await post(manager, {}, { "content-type": "text/plain" }),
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
    const appoint = {
      action: "applyAppointment",
      requestId: id,
      employeeId: id,
      rowVersion: 1,
      effectiveDate: "2026-01-02",
      orgId: id,
      gradeId: null,
      positionId: null,
      reasonId: id,
    };
    const bodies: unknown[] = [
      null,
      [],
      "createBasis",
      {},
      { action: "nope" },
      { action: "createBasis" },
      basis("grade", "", ""),
      basis("GRADE", "a b", "가".repeat(51)),
      basis("GRADE", "😀".repeat(21), " "),
      { ...basis("GRADE", "x", "x"), requestId: "x", "0": 1, z: 2 },
      { ...appoint, gradeId: undefined },
      { ...appoint, positionId: "" },
      { ...appoint, rowVersion: 0 },
      { ...appoint, rowVersion: -1e20 },
      { ...appoint, rowVersion: 1.5 },
      { ...appoint, rowVersion: "1" },
      { ...appoint, effectiveDate: "2026-02-30" },
      { ...appoint, code: "x" },
    ];
    for (const [client, actor] of [
      [manager, await actorOf("org-manager")],
      [admin, adminId],
    ] as const) {
      const before = await audits(actor);
      for (const body of bodies)
        expectZod(await post(client, body), hrRegisterCommand, body);
      expect(delta(before, await audits(actor))).toEqual({});
    }
    // 깨진 JSON은 null 본문이다.
    expectZod(
      await post(admin, new RawBody('{"action":')),
      hrRegisterCommand,
      null,
    );
  });

  it("권한이 없으면 403이고 발령은 사원 id를 담은 DENIED 감사를 남긴다", async () => {
    const actor = await actorOf("org-manager");
    const before = await audits(actor);
    expectProblem(
      await post(manager, basis("GRADE", `${TAG}-X`, "거절")),
      403,
      "FORBIDDEN",
      DENIED,
    );
    expect(await lastAudit(actor, "hr.register.basis.create")).toEqual({
      outcome: "DENIED",
      subject_ids: [],
      changed_fields: [],
    });
    const raw = emp.target.toUpperCase();
    expectProblem(
      await post(clients.orgAdmin, {
        action: "applyAppointment",
        requestId: randomUUID(),
        employeeId: raw,
        rowVersion: 1,
        effectiveDate: "2022-01-02",
        orgId: org.lab,
        gradeId: null,
        positionId: null,
        reasonId: pagedReason,
      }),
      403,
      "FORBIDDEN",
      DENIED,
    );
    expect(
      await lastAudit(ids.orgAdmin, "hr.register.appointment.apply"),
    ).toEqual({ outcome: "DENIED", subject_ids: [raw], changed_fields: [] });
    expect(delta(before, await audits(actor))).toEqual({
      "hr.register.basis.create DENIED": 1,
    });
    expect(await basisId("GRADE", `${TAG}-X`)).toBeUndefined();
  });
});

describe("원본 흐름", () => {
  it("현재 권한을 확인하고 발령, 원장, 감사 기록을 함께 저장한다", async () => {
    const before = await audits(adminId);
    const reason = basis("REASON", ` ${TAG.toLowerCase()}-r1 `, " 승진 ");
    const reasonId = ok(await post(admin, reason));
    expect(ok(await post(admin, reason))).toBe(reasonId);
    expect(await basisId("REASON", `${TAG}-R1`)).toBe(reasonId);
    expectProblem(
      await post(admin, { ...reason, requestId: randomUUID() }),
      409,
      "DUPLICATE_CODE",
      "같은 구분에 등록된 코드입니다",
    );
    // 같은 코드라도 구분이 다르면 등록한다.
    const gradeId = ok(await post(admin, basis("GRADE", `${TAG}-R1`, "선임")));
    const positionId = ok(
      await post(admin, basis("POSITION", `${TAG}-P1`, "팀장")),
    );
    expect(await lastAudit(adminId, "hr.register.basis.create")).toEqual({
      outcome: "SUCCESS",
      subject_ids: [positionId],
      changed_fields: ["kind", "code", "name"],
    });

    const loaded = await read(admin, {
      employeeId: emp.target,
      employee: `${TAG}-01`,
    });
    expect(loaded.employees.map((row) => row.id)).toEqual([emp.target]);
    expect(loaded.basis).toContainEqual({
      id: reasonId,
      kind: "REASON",
      code: `${TAG}-R1`,
      name: "승진",
    });
    const rowVersion = loaded.selected!.rowVersion;
    const today = loaded.effectiveDate;
    const appointment = {
      action: "applyAppointment",
      requestId: randomUUID(),
      employeeId: emp.target,
      effectiveDate: today,
      orgId: org.lab,
      positionId,
      gradeId,
      reasonId,
      rowVersion,
    };
    const apply = (extra: Record<string, unknown>) =>
      post(admin, { ...appointment, requestId: randomUUID(), ...extra });

    // 계정이 연결된 사원, 조직장인 사원은 다른 조직으로 옮기지 못한다.
    expectProblem(
      await post(admin, appointment),
      409,
      "LINKED_EMPLOYEE",
      "이동 전 사원의 계정 연결과 조직 책임자 지정을 해제하세요",
    );
    expectProblem(
      await apply({ employeeId: emp.managed }),
      409,
      "LINKED_EMPLOYEE",
      "이동 전 사원의 계정 연결과 조직 책임자 지정을 해제하세요",
    );
    await db.query(`update app_users set employee_id = null where id = $1`, [
      ids.linked,
    ]);
    // 저장하지 않은 오류는 같은 요청 ID로 다시 처리한다.
    expectProblem(
      await apply({ reasonId: gradeId }),
      422,
      "VALIDATION",
      BASIS_AGAIN,
    );
    expectProblem(
      await apply({ gradeId: positionId }),
      422,
      "VALIDATION",
      BASIS_AGAIN,
    );
    expectProblem(
      await apply({ positionId: randomUUID() }),
      422,
      "VALIDATION",
      BASIS_AGAIN,
    );
    // TS는 DB의 소문자 id와 본문 원문을 문자열로 비교한다.
    expectProblem(
      await apply({ reasonId: reasonId.toUpperCase() }),
      422,
      "VALIDATION",
      BASIS_AGAIN,
    );
    expectProblem(
      await apply({ effectiveDate: addDays(today, 1) }),
      422,
      "VALIDATION",
      DATE_RANGE,
    );
    expectProblem(
      await apply({ effectiveDate: "2021-12-31" }),
      422,
      "VALIDATION",
      DATE_RANGE,
    );
    for (const orgId of [org.closed, randomUUID()])
      expectProblem(
        await apply({ orgId }),
        422,
        "VALIDATION",
        "발령 조직을 다시 선택하세요",
      );
    expectProblem(
      await apply({ orgId: org.home, gradeId: null, positionId: null }),
      422,
      "VALIDATION",
      "변경할 조직, 직급 또는 직책을 선택하세요",
    );
    expectProblem(
      await apply({ employeeId: emp.retired }),
      409,
      "RETIRED_EMPLOYEE",
      "퇴직 사원에게는 발령을 적용할 수 없습니다.",
    );
    for (const employeeId of [randomUUID(), emp.removed])
      expectProblem(
        await apply({ employeeId }),
        404,
        "NOT_FOUND",
        "사원을 찾을 수 없습니다",
      );
    expectProblem(
      await apply({ rowVersion: rowVersion + 1 }),
      409,
      "VERSION_CONFLICT",
      VERSION,
    );
    expect(await employeeRow(emp.target)).toEqual({
      org_id: org.home,
      position: "담당",
      row_version: rowVersion,
    });

    // 다른 요청 ID 두 개를 동시에 보내면 하나만 적용하고 나머지는 행 버전 충돌이다.
    const race = { "x-ax-test-race": "hr-register-appointment" };
    const concurrent = await Promise.all([
      post(admin, appointment, race),
      post(admin, { ...appointment, requestId: randomUUID() }, race),
    ]);
    expect(concurrent.map((r) => r.status).sort()).toEqual([200, 409]);
    const loser = concurrent.find((r) => r.status === 409)!;
    expectProblem(loser, 409, "VERSION_CONFLICT", VERSION);
    const winner = concurrent.find((r) => r.status === 200)!;
    const applied = await read(admin, { employeeId: emp.target });
    expect(applied.selected).toMatchObject({
      rowVersion: rowVersion + 1,
      assignment: {
        orgId: org.lab,
        orgName: "연구소",
        grade: "선임",
        position: "팀장",
      },
    });
    expect(applied.history).toEqual([
      {
        id: created.parse(winner.body).id,
        effectiveDate: today,
        reason: "승진",
        before: {
          orgId: org.home,
          orgName: "본사",
          position: "담당",
          grade: "",
        },
        after: {
          orgId: org.lab,
          orgName: "연구소",
          position: "팀장",
          grade: "선임",
        },
      },
    ]);
    expect(await employeeRow(emp.target)).toEqual({
      org_id: org.lab,
      position: "팀장",
      row_version: rowVersion + 1,
    });
    const { rows } = await db.query(
      `select subject_ids, changed_fields from audit_events
        where actor_id = $1 and action = 'hr.register.appointment.apply' and outcome = 'SUCCESS'
          and $2 = any(select jsonb_array_elements_text(subject_ids))`,
      [adminId, emp.target],
    );
    expect(rows).toEqual([
      {
        subject_ids: [emp.target, applied.history[0]!.id],
        changed_fields: ["orgId", "grade", "position"],
      },
    ]);
    // 실패 감사의 대상은 본문의 사원 id 원문이다.
    expectProblem(
      await apply({ employeeId: emp.target.toUpperCase() }),
      409,
      "VERSION_CONFLICT",
      VERSION,
    );
    expect(await lastAudit(adminId, "hr.register.appointment.apply")).toEqual({
      outcome: "FAILED",
      subject_ids: [emp.target.toUpperCase()],
      changed_fields: [],
    });

    // 최근 발령일보다 이른 시행일은 받지 않는다. 직급만 바꾸면 그 필드만 바뀐다.
    const next = {
      ...appointment,
      requestId: randomUUID(),
      rowVersion: rowVersion + 1,
      orgId: org.lab,
      gradeId: null,
      positionId: null,
    };
    expectProblem(
      await post(admin, { ...next, effectiveDate: addDays(today, -1) }),
      422,
      "VALIDATION",
      DATE_RANGE,
    );
    expectProblem(
      await post(admin, next),
      422,
      "VALIDATION",
      "변경할 조직, 직급 또는 직책을 선택하세요",
    );
    const senior = ok(await post(admin, basis("GRADE", `${TAG}-G2`, "책임")));
    const promoted = ok(await post(admin, { ...next, gradeId: senior }));
    expect(await lastAudit(adminId, "hr.register.appointment.apply")).toEqual({
      outcome: "SUCCESS",
      subject_ids: [emp.target, promoted],
      changed_fields: ["grade"],
    });
    expect(
      (await read(admin, { employeeId: emp.target })).selected?.assignment,
    ).toEqual({
      orgId: org.lab,
      orgName: "연구소",
      position: "팀장",
      grade: "책임",
    });

    expect(delta(before, await audits(adminId))).toEqual({
      "hr.register.basis.create SUCCESS": 4,
      "hr.register.basis.create FAILED": 1,
      "hr.register.appointment.apply SUCCESS": 2,
      "hr.register.appointment.apply FAILED": 19,
    });
  });

  it("저장 뒤 권한 버전이 바뀌면 재전송은 403, 조회도 다시 로그인한 권한으로 본다", async () => {
    const command = basis("POSITION", `${TAG}-T1`, "권한 버전");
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
      "권한이 변경되었습니다",
    );
    expect(delta(before, await audits(ids.temp))).toEqual({
      "hr.register.basis.create DENIED": 1,
    });
    // 새 요청 ID는 현재 권한 버전으로 처리한다.
    ok(
      await post(clients.temp, {
        ...basis("POSITION", `${TAG}-T2`, "새 요청"),
      }),
    );
    expect((await read(clients.temp)).basis).toContainEqual(
      expect.objectContaining({ code: `${TAG}-T2` }),
    );
  });
});

// 모듈 계획 0.6절 멱등 사례. hr.register는 인라인 멱등이고 해시 입력은 hrRegisterCommand.parse(body) 전체다
// (route.ts:35, service.ts:326-328). (1) gradeId, positionId는 nullable 필수라 생략은 422이고 null은 다른
// 해시다. (2) 배열, (3) .default(), (5) 중첩 배열은 스키마에 없다. (4) code의 trim과 대문자 변환, name의 trim은
// 같은 해시다. 정의 밖 키는 strict라 422다. 본문 키 순서는 해시에 들어가지 않는다(Zod 출력은 shape 순서).
// 다른 해시는 409 IDEMPOTENCY_KEY_REUSED이고 저장한 결과는 성공뿐이다.
// (6) Next와 Rust 동시 요청은 tests/api/command-handoff.test.ts가 본다.
describe("멱등 (0.6)", () => {
  const digest = (body: unknown) =>
    createHash("sha256")
      .update(JSON.stringify(hrRegisterCommand.parse(body)))
      .digest("hex");
  async function stored(requestId: string) {
    const { rows } = await db.query(
      `select payload_hash, authz_version, http_status, result from command_results
        where actor_id = $1 and operation = 'hr.register' and idempotency_key = $2`,
      [adminId, requestId],
    );
    return rows;
  }

  it("hr.register createBasis: transform은 같은 해시, 다른 값은 409", async () => {
    const requestId = randomUUID();
    const body = {
      action: "createBasis",
      requestId,
      kind: "GRADE",
      code: ` ${TAG.toLowerCase()}-i1 `,
      name: " 멱등 직급 ",
    };
    const before = await audits(adminId);
    const id = ok(await post(admin, body));
    expect(await stored(requestId)).toEqual([
      {
        payload_hash: digest(body),
        authz_version: 1,
        http_status: 200,
        result: { id },
      },
    ]);
    for (const same of [
      { ...body, code: `${TAG}-I1`, name: "멱등 직급" },
      {
        name: body.name,
        code: body.code,
        kind: body.kind,
        requestId,
        action: body.action,
      },
    ])
      expect(ok(await post(admin, same))).toBe(id);
    for (const other of [
      { ...body, kind: "POSITION" },
      { ...body, name: "다른 직급" },
      { ...body, code: `${TAG}-I2` },
    ])
      expectProblem(
        await post(admin, other),
        409,
        "IDEMPOTENCY_KEY_REUSED",
        REUSED,
      );
    for (const invalid of [
      { ...body, memo: "버림" },
      { ...body, name: undefined },
    ])
      expectZod(await post(admin, invalid), hrRegisterCommand, invalid);
    // 대문자 요청 ID는 다른 키다. 코드가 이미 있어 409이고 실패는 저장하지 않는다.
    const upper = { ...body, requestId: requestId.toUpperCase() };
    expectProblem(
      await post(admin, upper),
      409,
      "DUPLICATE_CODE",
      "같은 구분에 등록된 코드입니다",
    );
    expect(await stored(upper.requestId)).toEqual([]);
    expect(delta(before, await audits(adminId))).toEqual({
      "hr.register.basis.create SUCCESS": 1,
      "hr.register.basis.create FAILED": 4,
    });
  });

  it("hr.register applyAppointment: null과 생략, 같은 값의 대문자 UUID는 다른 해시다", async () => {
    const grade = ok(
      await post(admin, basis("GRADE", `${TAG}-I3`, "멱등 발령 직급")),
    );
    const reason = ok(
      await post(admin, basis("REASON", `${TAG}-I3`, "멱등 사유")),
    );
    const today = (await read(admin)).effectiveDate;
    const requestId = randomUUID();
    const body = {
      action: "applyAppointment",
      requestId,
      employeeId: emp.idem,
      rowVersion: 1,
      effectiveDate: today,
      orgId: org.home,
      gradeId: grade,
      positionId: null,
      reasonId: reason,
    };
    const before = await audits(adminId);
    const id = ok(await post(admin, body));
    expect(await stored(requestId)).toEqual([
      {
        payload_hash: digest(body),
        authz_version: 1,
        http_status: 200,
        result: { id },
      },
    ]);
    // 재전송은 행 버전이 이미 올랐어도 저장 결과를 돌려준다.
    expect(ok(await post(admin, { ...body }))).toBe(id);
    for (const other of [
      { ...body, positionId: grade },
      { ...body, gradeId: null },
      { ...body, employeeId: emp.idem.toUpperCase() },
      { ...body, rowVersion: 2 },
    ])
      expectProblem(
        await post(admin, other),
        409,
        "IDEMPOTENCY_KEY_REUSED",
        REUSED,
      );
    const omitted = { ...body, positionId: undefined };
    expectZod(await post(admin, omitted), hrRegisterCommand, omitted);
    expect(await employeeRow(emp.idem)).toEqual({
      org_id: org.home,
      position: "담당",
      row_version: 2,
    });
    expect(delta(before, await audits(adminId))).toEqual({
      "hr.register.appointment.apply SUCCESS": 1,
      "hr.register.appointment.apply FAILED": 4,
    });
  });
});
