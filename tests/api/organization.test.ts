import { createHash, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { employeeStatuses } from "../../packages/contracts/employees";
import { organizationUpdate } from "../../packages/contracts/organization";
import {
  api,
  type ApiResponse,
  type Client,
  db,
  expectUpstream,
  RawBody,
} from "./harness";

// 조직 화면(GET/POST /api/organization). tests/integration/organization.test.ts를 HTTP로 옮겼다(원본은
// Task 10.4까지 둔다). GET은 directory 보기(getOrganizationOverview 기본값)로 관리 권한(org.manage, 전사
// 범위)이 있으면 관리 목록까지 준다. 본인(self) 보기는 tests/api/home.test.ts가 본다.
// 로그인은 언제나 Caddy를 거친다. AX_RECORD_SIDE=rust면 /api/organization만 같은 쿠키로 api:8081에 직접 보낸다.
// 원본의 fixture issuer 계정 중 로그인해야 하는 계정(target, observer, tempAdmin)은 api.createUser로 바꿨다.
// 같은 issuer 대조(ALREADY_LINKED)를 보려고 sameIssuer는 local-password, otherIssuer는 다른 issuer로 넣는다.
// 원본의 "요청 시점 권한 버전(before)으로 보낸 요청은 403"은 요청 컨텍스트가 요청마다 권한 버전을 다시 읽어
// HTTP로 재현할 수 없다. crates/org/tests/organization_update.rs가 본다.
const rust = process.env.AX_RECORD_SIDE === "rust";
const PATH = "/api/organization";
const ORG_CODE = "API-ORG-DIR";
const IDEM_CODE = "API-ORG-IDEM";
const OTHER_ORG_EMPLOYEE = "00000000-0000-4000-8000-000000000013";
const FIXTURE_ISSUER = "api-org-fixture";
const USERS = {
  target: "api-org-target",
  observer: "api-org-observer",
  temp: "api-org-temp",
};
const RAW = {
  same: "api-org-same",
  other: "api-org-other",
  inactive: "api-org-inactive",
};
const NO_MANAGE = "인사 기준정보 관리 권한이 없습니다";
const SAME_ORG = "같은 조직의 재직 사원을 선택하세요";
const VERSION = "다른 사용자가 변경했습니다. 새로 조회하세요";
const REUSED = "같은 요청 ID에 다른 내용이 있습니다";

const problem = z
  .object({ code: z.string(), message: z.string(), correlationId: z.uuid() })
  .strict();
const reply = z.object({ rowVersion: z.number().int() }).strict();
const directoryEmployee = z
  .object({
    id: z.uuid(),
    employeeNo: z.string(),
    name: z.string(),
    orgId: z.uuid(),
    status: z.enum(employeeStatuses),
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
// OrganizationOverview(directory 보기). corporation은 적용 중인 배정이 없으면 키가 없다.
const overview = z
  .object({
    self: z
      .object({
        employee: directoryEmployee.nullable(),
        organization: directoryOrg.nullable(),
        corporation: z.object({ code: z.string(), name: z.string() }).strict(),
        manager: directoryEmployee.nullable(),
      })
      .strict()
      .partial({ corporation: true }),
    management: z
      .object({
        accounts: z.array(
          z
            .object({
              id: z.uuid(),
              subject: z.string(),
              provider: z.enum(["password", "oidc"]),
              orgId: z.uuid().nullable(),
              employeeId: z.uuid().nullable(),
              active: z.boolean(),
              rowVersion: z.number().int(),
            })
            .strict(),
        ),
        organizations: z.array(
          directoryOrg
            .extend({
              managerEmployeeId: z.uuid().nullable(),
              rowVersion: z.number().int(),
            })
            .strict(),
        ),
        employees: z.array(directoryEmployee),
      })
      .strict()
      .nullable(),
  })
  .strict();

let org: string;
let idemOrg: string;
let member: string;
let first: string;
let second: string;
let onLeave: string;
let removed: string;
let idemEmployee: string;
let admin: Client;
let manager: Client;
let buyer: Client;
const clients: Record<keyof typeof USERS, Client> = {} as never;
const ids: Record<keyof typeof USERS | keyof typeof RAW | "admin", string> =
  {} as never;

async function call(
  c: Client,
  method: string,
  body?: unknown,
  headers?: Record<string, string>,
): Promise<ApiResponse> {
  const res = await (rust ? api.via("rust", c) : c).request(
    method,
    PATH,
    body,
    headers,
  );
  expectUpstream(res, PATH);
  return res;
}
const get = (c: Client) => call(c, "GET");
const post = (c: Client, body: unknown, headers?: Record<string, string>) =>
  call(c, "POST", body, headers);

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
  const error = organizationUpdate.safeParse(input).error;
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
  return reply.parse(res.body).rowVersion;
}

function update(
  kind: "account" | "manager",
  targetId: string,
  employeeId: string | null,
  rowVersion: number,
) {
  return { requestId: randomUUID(), kind, targetId, employeeId, rowVersion };
}

// actor의 organization.* 감사 건수("action outcome" -> 건수).
async function audits(actorId: string) {
  const { rows } = await db.query(
    `select action || ' ' || outcome as key, count(*)::int as n from audit_events
      where actor_id = $1 and action like 'organization.%' group by 1`,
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

async function account(id: string) {
  const { rows } = await db.query(
    `select employee_id, row_version, authz_version from app_users where id = $1`,
    [id],
  );
  return rows[0];
}
async function organization(id: string) {
  const { rows } = await db.query(
    `select manager_employee_id, row_version from organizations where id = $1`,
    [id],
  );
  return rows[0];
}

const loginNames = Object.values(USERS);
const rawNames = Object.values(RAW);
async function purge() {
  await db.query(
    `delete from command_results where actor_id in (
       select id from app_users where subject = any($1))`,
    [[...loginNames, ...rawNames]],
  );
  await db.query(`delete from app_users where subject = any($1)`, [
    [...loginNames, ...rawNames],
  ]);
  await db.query(`delete from "user" where username = any($1)`, [loginNames]);
  const orgs = (
    await db.query(`select id from organizations where code = any($1)`, [
      [ORG_CODE, IDEM_CODE],
    ])
  ).rows.map((r) => r.id as string);
  await db.query(
    `update organizations set manager_employee_id = null where id = any($1)`,
    [orgs],
  );
  await db.query(`delete from employees where org_id = any($1)`, [orgs]);
  await db.query(`delete from organizations where id = any($1)`, [orgs]);
}

async function insertEmployee(
  orgId: string,
  employeeNo: string,
  name: string,
  status = "ACTIVE",
  deleted = false,
) {
  const { rows } = await db.query(
    `insert into employees (employee_no, name, org_id, hire_date, status, deleted_at)
     values ($1, $2, $3, '2024-01-01', $4, case when $5 then now() end) returning id`,
    [employeeNo, name, orgId, status, deleted],
  );
  return rows[0].id as string;
}

async function actorOf(subject: string, issuer = "local-password") {
  const { rows } = await db.query(
    `select id from app_users where issuer = $1 and subject = $2`,
    [issuer, subject],
  );
  return rows[0].id as string;
}

beforeAll(async () => {
  await purge();
  org = (
    await db.query(
      `insert into organizations (code, name) values ($1, '연결 검사 조직') returning id`,
      [ORG_CODE],
    )
  ).rows[0].id;
  idemOrg = (
    await db.query(
      `insert into organizations (code, name) values ($1, '멱등 검사 조직') returning id`,
      [IDEM_CODE],
    )
  ).rows[0].id;
  member = await insertEmployee(org, "API-ORG-00", "구성원 검사");
  first = await insertEmployee(org, "API-ORG-01", "기준정보 검사 1");
  second = await insertEmployee(org, "API-ORG-02", "기준정보 검사 2");
  onLeave = await insertEmployee(org, "API-ORG-03", "기준정보 검사 3", "LEAVE");
  removed = await insertEmployee(
    org,
    "API-ORG-04",
    "기준정보 검사 4",
    "ACTIVE",
    true,
  );
  idemEmployee = await insertEmployee(idemOrg, "API-ORG-05", "멱등 검사 사원");
  for (const [subject, issuer, active] of [
    [RAW.same, "local-password", 1],
    [RAW.other, FIXTURE_ISSUER, 1],
    [RAW.inactive, "local-password", 0],
  ] as const)
    await db.query(
      `insert into app_users (issuer, subject, org_id, role_code, data_scope, active)
       values ($1, $2, $3, 'ORG_MANAGER', 'ORG', $4)`,
      [issuer, subject, org, active],
    );
  clients.target = await api.createUser({
    username: USERS.target,
    role: "ORG_MANAGER",
    orgId: org,
    dataScope: "ORG",
  });
  clients.observer = await api.createUser({
    username: USERS.observer,
    role: "ORG_MANAGER",
    orgId: org,
    dataScope: "ORG",
    employeeId: member,
  });
  clients.temp = await api.createUser({
    username: USERS.temp,
    role: "HR_ADMIN",
    orgId: org,
    dataScope: "ALL",
  });
  for (const key of Object.keys(USERS) as (keyof typeof USERS)[])
    ids[key] = await actorOf(USERS[key]);
  for (const key of Object.keys(RAW) as (keyof typeof RAW)[])
    ids[key] = await actorOf(
      RAW[key],
      key === "other" ? FIXTURE_ISSUER : "local-password",
    );
  admin = await api.as("hr-admin");
  manager = await api.as("org-manager");
  buyer = await api.as("purchase-user");
  ids.admin = await actorOf("hr-admin");
});

afterAll(async () => {
  await purge();
  await api.cleanup();
});

describe("조회 (directory 보기)", () => {
  it("관리 권한이 없으면 본인 정보만, 있으면 관리 목록까지 준다", async () => {
    const mine = await get(manager);
    expect(mine.status).toBe(200);
    const own = overview.parse(mine.body);
    expect(own.management).toBeNull();
    expect(own.self.employee?.employeeNo).toBe("E002");
    expect(own.self.manager?.employeeNo).toBe("E002");

    const all = await get(admin);
    expect(all.status).toBe(200);
    const body = overview.parse(all.body);
    expect(body.self.employee?.employeeNo).toBe("E001");
    const management = body.management!;
    expect(management.organizations).toContainEqual({
      id: org,
      code: ORG_CODE,
      name: "연결 검사 조직",
      parentId: null,
      managerEmployeeId: null,
      rowVersion: 1,
    });
    const accounts = new Map(management.accounts.map((a) => [a.subject, a]));
    expect(accounts.get(RAW.same)).toEqual({
      id: ids.same,
      subject: RAW.same,
      provider: "password",
      orgId: org,
      employeeId: null,
      active: true,
      rowVersion: 1,
    });
    expect(accounts.get(RAW.other)).toMatchObject({ provider: "oidc" });
    expect(accounts.get(RAW.inactive)).toMatchObject({ active: false });
    expect(accounts.get(USERS.observer)).toMatchObject({ employeeId: member });
    // 계정은 subject, issuer 순, 조직은 code 순, 사원은 사번 순이다.
    const subjects = management.accounts.map((a) => a.subject);
    expect(subjects).toEqual([...subjects].sort());
    const codes = management.organizations.map((o) => o.code);
    expect(codes).toEqual([...codes].sort());
    const numbers = management.employees.map((e) => e.employeeNo);
    expect(numbers).toEqual([...numbers].sort());
    // 삭제한 사원은 목록에 없고 휴직 사원은 상태와 함께 나온다.
    const employees = management.employees.filter((e) => e.orgId === org);
    expect(employees).toEqual([
      {
        id: member,
        employeeNo: "API-ORG-00",
        name: "구성원 검사",
        orgId: org,
        status: "ACTIVE",
      },
      {
        id: first,
        employeeNo: "API-ORG-01",
        name: "기준정보 검사 1",
        orgId: org,
        status: "ACTIVE",
      },
      {
        id: second,
        employeeNo: "API-ORG-02",
        name: "기준정보 검사 2",
        orgId: org,
        status: "ACTIVE",
      },
      {
        id: onLeave,
        employeeNo: "API-ORG-03",
        name: "기준정보 검사 3",
        orgId: org,
        status: "LEAVE",
      },
    ]);
    expect(management.employees.some((e) => e.id === removed)).toBe(false);
  });

  it("세션이 없으면 401, emp.read가 없으면 403이다", async () => {
    expectProblem(
      await get(api.anonymous()),
      401,
      "UNAUTHENTICATED",
      "로그인이 필요합니다",
    );
    expectProblem(
      await get(buyer),
      403,
      "FORBIDDEN",
      "인사 정보를 조회할 권한이 없습니다",
    );
  });

  it("사원이 연결되지 않은 계정은 본인 정보가 모두 null이다", async () => {
    const res = await get(clients.target);
    expect(res.status).toBe(200);
    expect(overview.parse(res.body)).toEqual({
      self: { employee: null, organization: null, manager: null },
      management: null,
    });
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

  it("본문 오류는 organization.update FAILED 감사 뒤 Zod 422다", async () => {
    const id = "11111111-1111-4111-8111-111111111111";
    const valid = {
      requestId: id,
      kind: "account",
      targetId: id,
      employeeId: null,
      rowVersion: 1,
    };
    const bodies: unknown[] = [
      null,
      [],
      "account",
      {},
      { ...valid, kind: "nope" },
      { ...valid, requestId: "x", targetId: 1 },
      { ...valid, employeeId: undefined },
      { ...valid, employeeId: "" },
      { ...valid, rowVersion: 0 },
      { ...valid, rowVersion: -3 },
      { ...valid, rowVersion: 1.5 },
      { ...valid, rowVersion: "1" },
      { ...valid, rowVersion: 1e20 },
      { ...valid, rowVersion: -1e20 },
      { ...valid, memo: "x", "0": 1 },
    ];
    // 관리 권한이 없는 계정도 본문 검사가 먼저다.
    for (const [client, actor] of [
      [manager, await actorOf("org-manager")],
      [admin, ids.admin],
    ] as const) {
      const before = await audits(actor);
      for (const body of bodies) expectZod(await post(client, body), body);
      expect(delta(before, await audits(actor))).toEqual({
        "organization.update FAILED": bodies.length,
      });
      expect(await lastAudit(actor, "organization.update")).toEqual({
        outcome: "FAILED",
        subject_ids: [],
        changed_fields: [],
      });
    }
    // 깨진 JSON은 null 본문이다.
    expectZod(await post(admin, new RawBody('{"kind":')), null);
  });

  it("관리 권한이 없으면 403이고 대상만 담은 DENIED 감사를 남긴다", async () => {
    const actor = await actorOf("org-manager");
    const before = await audits(actor);
    for (const kind of ["manager", "account"] as const) {
      const target = kind === "manager" ? org : ids.target;
      expectProblem(
        await post(manager, update(kind, target, first, 1)),
        403,
        "FORBIDDEN",
        NO_MANAGE,
      );
      expect(await lastAudit(actor, `organization.${kind}`)).toEqual({
        outcome: "DENIED",
        subject_ids: [target],
        changed_fields: [],
      });
    }
    expect(delta(before, await audits(actor))).toEqual({
      "organization.manager DENIED": 1,
      "organization.account DENIED": 1,
    });
  });

  it("없는 대상은 404이고 저장한 결과를 재전송에 그대로 돌려준다", async () => {
    const before = await audits(ids.admin);
    for (const kind of ["manager", "account"] as const) {
      const body = update(kind, randomUUID(), null, 1);
      const res = await post(admin, body);
      expectProblem(res, 404, "NOT_FOUND", "변경 대상을 찾을 수 없습니다");
      const again = await post(admin, body);
      expectProblem(again, 404, "NOT_FOUND", "변경 대상을 찾을 수 없습니다");
      expect(await lastAudit(ids.admin, `organization.${kind}`)).toEqual({
        outcome: "FAILED",
        subject_ids: [body.targetId],
        changed_fields: [],
      });
    }
    // 업무 오류는 트랜잭션 안의 FAILED 감사 하나뿐이다(재전송은 감사가 없다).
    expect(delta(before, await audits(ids.admin))).toEqual({
      "organization.manager FAILED": 1,
      "organization.account FAILED": 1,
    });
  });
});

describe("원본 흐름", () => {
  it("계정 연결을 동시 재전송에도 한 번만 반영하고 다른 내용은 거절한다", async () => {
    const cmd = update("account", ids.target, first, 1);
    const before = await audits(ids.admin);
    const results = await Promise.all([post(admin, cmd), post(admin, cmd)]);
    expect(results.map(ok)).toEqual([2, 2]);
    expect(await account(ids.target)).toEqual({
      employee_id: first,
      row_version: 2,
      authz_version: 2,
    });
    expect(delta(before, await audits(ids.admin))).toEqual({
      "organization.account SUCCESS": 1,
    });
    expect(await lastAudit(ids.admin, "organization.account")).toEqual({
      outcome: "SUCCESS",
      subject_ids: [ids.target, first],
      changed_fields: ["employeeId"],
    });
    expectProblem(
      await post(admin, { ...cmd, employeeId: second }),
      409,
      "IDEMPOTENCY_KEY_REUSED",
      REUSED,
    );
    expectProblem(
      await post(admin, {
        ...cmd,
        requestId: randomUUID(),
        employeeId: second,
      }),
      409,
      "VERSION_CONFLICT",
      VERSION,
    );
    expectProblem(
      await post(admin, {
        ...cmd,
        requestId: randomUUID(),
        targetId: ids.same,
      }),
      409,
      "ALREADY_LINKED",
      "같은 로그인 제공자의 다른 계정에 연결된 사원입니다",
    );
    expect(
      ok(
        await post(admin, {
          ...cmd,
          requestId: randomUUID(),
          targetId: ids.other,
        }),
      ),
    ).toBe(2);
    const directory = overview.parse((await get(admin)).body).management!;
    expect(
      directory.accounts.find((a) => a.subject === RAW.other),
    ).toMatchObject({ employeeId: first, rowVersion: 2 });
    expect(
      ok(
        await post(admin, {
          ...cmd,
          requestId: randomUUID(),
          employeeId: null,
          rowVersion: 2,
        }),
      ),
    ).toBe(3);
    expect(await lastAudit(ids.admin, "organization.account")).toEqual({
      outcome: "SUCCESS",
      subject_ids: [ids.target],
      changed_fields: ["employeeId"],
    });
    const cleared = overview.parse((await get(clients.target)).body);
    expect(cleared.self).toEqual({
      employee: null,
      organization: null,
      manager: null,
    });
  });

  it("동시 조직장 변경은 버전으로 하나만 받고 공석으로 비울 수 있다", async () => {
    const cmd = update("manager", org, first, 1);
    // 완료 순서가 실행마다 달라 api-diff가 묶음 안에서 정렬해 비교한다.
    const race = { "x-ax-test-race": "organization-manager" };
    const attempts = await Promise.all([
      post(admin, cmd, race),
      post(
        admin,
        { ...cmd, requestId: randomUUID(), employeeId: second },
        race,
      ),
    ]);
    expect(attempts.map((a) => a.status).sort()).toEqual([200, 409]);
    expectProblem(
      attempts.find((a) => a.status === 409) as ApiResponse,
      409,
      "VERSION_CONFLICT",
      VERSION,
    );
    const saved = await organization(org);
    expect(saved.row_version).toBe(2);
    expect([first, second]).toContain(saved.manager_employee_id);
    expect(
      ok(
        await post(admin, {
          ...cmd,
          requestId: randomUUID(),
          employeeId: null,
          rowVersion: 2,
        }),
      ),
    ).toBe(3);
    expect(await organization(org)).toEqual({
      manager_employee_id: null,
      row_version: 3,
    });
    expect(await lastAudit(ids.admin, "organization.manager")).toEqual({
      outcome: "SUCCESS",
      subject_ids: [org],
      changed_fields: ["managerEmployeeId"],
    });
  });

  it("비활성 계정, 휴직, 삭제, 다른 조직 사원은 422이고 아무것도 바꾸지 않는다", async () => {
    const before = await organization(org);
    for (const employeeId of [OTHER_ORG_EMPLOYEE, onLeave, removed]) {
      expectProblem(
        await post(admin, update("account", ids.same, employeeId, 1)),
        422,
        "VALIDATION",
        SAME_ORG,
      );
      expectProblem(
        await post(
          admin,
          update("manager", org, employeeId, before.row_version),
        ),
        422,
        "VALIDATION",
        SAME_ORG,
      );
    }
    expectProblem(
      await post(admin, update("account", ids.inactive, second, 1)),
      422,
      "VALIDATION",
      "비활성 계정에는 사원을 연결할 수 없습니다",
    );
    // 없는 사원도 같은 422다.
    expectProblem(
      await post(admin, update("account", ids.same, randomUUID(), 1)),
      422,
      "VALIDATION",
      SAME_ORG,
    );
    expect(await account(ids.same)).toEqual({
      employee_id: null,
      row_version: 1,
      authz_version: 1,
    });
    expect(await organization(org)).toEqual(before);
    expect(await lastAudit(ids.admin, "organization.account")).toMatchObject({
      outcome: "FAILED",
      changed_fields: [],
    });
  });

  it("휴직한 조직장은 구성원에게 숨기고 관리자는 바꾸거나 비울 수 있다", async () => {
    const { row_version } = await organization(org);
    const assigned = ok(
      await post(admin, update("manager", org, second, row_version)),
    );
    const managerOf = async () =>
      overview.parse((await get(clients.observer)).body).self;
    expect((await managerOf()).manager?.id).toBe(second);
    await db.query(`update employees set status = 'LEAVE' where id = $1`, [
      second,
    ]);
    try {
      const personal = await managerOf();
      expect(personal.organization?.id).toBe(org);
      expect(personal.manager).toBeNull();
      const management = overview.parse((await get(admin)).body).management!;
      expect(
        management.organizations.find((o) => o.id === org)?.managerEmployeeId,
      ).toBe(second);
      expect(management.employees.find((e) => e.id === second)?.status).toBe(
        "LEAVE",
      );
      const replaced = ok(
        await post(admin, update("manager", org, first, assigned)),
      );
      expect((await managerOf()).manager?.id).toBe(first);
      ok(await post(admin, update("manager", org, null, replaced)));
      expect((await managerOf()).manager).toBeNull();
    } finally {
      await db.query(`update employees set status = 'ACTIVE' where id = $1`, [
        second,
      ]);
    }
  });

  it("자기 계정 연결은 새 권한 버전으로 재전송하고 그 뒤 권한이 바뀌면 403이다", async () => {
    const command = update("account", ids.temp, first, 1);
    const before = await audits(ids.temp);
    const saved = ok(await post(clients.temp, command));
    expect(await account(ids.temp)).toEqual({
      employee_id: first,
      row_version: 2,
      authz_version: 2,
    });
    // 저장 결과의 권한 버전은 자기 연결로 1 올린 값이라 바로 재전송해도 같은 결과다.
    expect(ok(await post(clients.temp, command))).toBe(saved);
    ok(
      await post(admin, {
        ...command,
        requestId: randomUUID(),
        employeeId: second,
        rowVersion: saved,
      }),
    );
    expectProblem(
      await post(clients.temp, command),
      403,
      "FORBIDDEN",
      "권한이 변경되었습니다",
    );
    expect(await account(ids.temp)).toEqual({
      employee_id: second,
      row_version: 3,
      authz_version: 3,
    });
    expect(delta(before, await audits(ids.temp))).toEqual({
      "organization.account SUCCESS": 1,
      "organization.account DENIED": 1,
    });
    expect(await lastAudit(ids.temp, "organization.account")).toEqual({
      outcome: "DENIED",
      subject_ids: [ids.temp],
      changed_fields: [],
    });
  });
});

// 모듈 계획 0.6절 멱등 사례. organization.update는 인라인 멱등이고 해시 입력은 [kind, targetId,
// employeeId, rowVersion]이다(service.ts:255-256). (1) employeeId는 nullable 필수라 생략은 422이고 null은
// 다른 해시다. (2) 배열, (3) .default(), (4) .transform(), (5) 중첩 배열은 스키마에 없다. 정의 밖 키는
// strict라 422다. 본문 키 순서와 requestId는 해시에 들어가지 않는다.
// (6) Next와 Rust 동시 요청은 tests/api/command-handoff.test.ts가 본다.
describe("멱등 (0.6)", () => {
  it("organization.update: 같은 해시는 저장 결과, 다른 해시는 409", async () => {
    const requestId = randomUUID();
    const body = {
      requestId,
      kind: "manager",
      targetId: idemOrg,
      employeeId: idemEmployee,
      rowVersion: 1,
    };
    const before = await audits(ids.admin);
    expect(ok(await post(admin, body))).toBe(2);
    const { rows } = await db.query(
      `select payload_hash, http_status, result from command_results
        where actor_id = $1 and operation = 'organization.update' and idempotency_key = $2`,
      [ids.admin, requestId],
    );
    expect(rows).toEqual([
      {
        payload_hash: createHash("sha256")
          .update(JSON.stringify(["manager", idemOrg, idemEmployee, 1]))
          .digest("hex"),
        http_status: 200,
        result: { rowVersion: 2 },
      },
    ]);
    // 키 순서만 다른 본문은 같은 해시다.
    const reordered = {
      rowVersion: 1,
      employeeId: idemEmployee,
      targetId: idemOrg,
      kind: "manager",
      requestId,
    };
    expect(ok(await post(admin, reordered))).toBe(2);
    for (const other of [
      { ...body, targetId: idemOrg.toUpperCase() },
      { ...body, employeeId: idemEmployee.toUpperCase() },
      { ...body, employeeId: null },
      { ...body, rowVersion: 2 },
      { ...body, kind: "account" },
    ])
      expectProblem(
        await post(admin, other),
        409,
        "IDEMPOTENCY_KEY_REUSED",
        REUSED,
      );
    for (const invalid of [
      { ...body, memo: "버림" },
      { ...body, employeeId: undefined },
    ])
      expectZod(await post(admin, invalid), invalid);
    // 대문자 요청 ID는 다른 키다. 행 버전이 이미 올라 409이고 그 결과도 저장한다.
    const upper = { ...body, requestId: requestId.toUpperCase() };
    expectProblem(await post(admin, upper), 409, "VERSION_CONFLICT", VERSION);
    expectProblem(await post(admin, upper), 409, "VERSION_CONFLICT", VERSION);
    const stored = await db.query(
      `select idempotency_key, http_status, result from command_results
        where actor_id = $1 and operation = 'organization.update' and idempotency_key = $2`,
      [ids.admin, upper.requestId],
    );
    expect(stored.rows).toEqual([
      {
        idempotency_key: upper.requestId,
        http_status: 409,
        result: { code: "VERSION_CONFLICT", message: VERSION },
      },
    ]);
    expect(delta(before, await audits(ids.admin))).toEqual({
      "organization.manager SUCCESS": 1,
      "organization.manager FAILED": 5,
      "organization.account FAILED": 1,
      "organization.update FAILED": 2,
    });
    expect(await organization(idemOrg)).toEqual({
      manager_employee_id: idemEmployee,
      row_version: 2,
    });
  });
});
