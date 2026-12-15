import { createHash, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { departmentCommand } from "../../packages/contracts/org-master";
import {
  api,
  type ApiResponse,
  type Client,
  db,
  expectUpstream,
  RawBody,
} from "./harness";

// 조직 기준(GET/POST /api/org-master). tests/integration/org-master.test.ts를 HTTP로 옮겼다(원본은
// Task 10.4까지 둔다). 원본이 함께 부르는 조직장 지정(POST /api/organization)과 관리 목록
// (GET /api/organization)도 HTTP로 부른다.
// 로그인은 언제나 Caddy를 거친다. AX_RECORD_SIDE=rust면 이 두 경로만 같은 쿠키로 api:8081에 직접 보낸다.
// 원본의 org-master-test issuer 관리자는 api.createUser(HR_ADMIN, 전사 범위)로 바꿨다.
// 부서 코드는 next와 rust 기록이 같도록 고정 값을 쓰고 시험 앞뒤에 지운다.
const rust = process.env.AX_RECORD_SIDE === "rust";
const PATH = "/api/org-master";
const ORGANIZATION = "/api/organization";
const PREFIX = "APIOM";
const ALTERNATE = "api-orgm-alt";
const PLAN = "APIOM 예약 개편";
const DENIED = "전사 조직 기준을 관리할 권한이 없습니다.";
const INVALID = "부서 코드, 이름, 상위 부서를 확인하세요.";
const CYCLE = "자기 부서 또는 하위 부서를 상위 부서로 지정할 수 없습니다.";
const ORG_A = "11111111-1111-4111-8111-111111111111";

const problem = z
  .object({ code: z.string(), message: z.string(), correlationId: z.uuid() })
  .strict();
const saved = z.object({ id: z.uuid(), rowVersion: z.number().int() }).strict();
const department = z
  .object({
    id: z.uuid(),
    code: z.string(),
    name: z.string(),
    parentId: z.uuid().nullable(),
    rowVersion: z.number().int(),
    directEmployeeCount: z.number().int(),
  })
  .strict();
const departments = z.array(department);

let hr: Client;
let limited: Client;
let alternate: Client;
let hrId: string;
let limitedId: string;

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
const list = (c: Client) => call(c, "GET", PATH);
const save = (c: Client, body: unknown, headers?: Record<string, string>) =>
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
// safeParse 실패는 details 없는 422다(org-master/service.ts:72-74).
function expectInvalid(res: ApiResponse) {
  expect(res.status, JSON.stringify(res.body)).toBe(422);
  expect(problem.parse(res.body)).toMatchObject({
    code: "VALIDATION",
    message: INVALID,
  });
}
function ok(res: ApiResponse) {
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return saved.parse(res.body);
}

function create(code: string, name: string, parentId: string | null = null) {
  return {
    requestId: randomUUID(),
    id: null as string | null,
    rowVersion: null as number | null,
    code: `${PREFIX}-${code}`,
    name,
    parentId,
  };
}

async function audits(actorId: string) {
  const { rows } = await db.query(
    `select outcome, count(*)::int as n from audit_events
      where actor_id = $1 and action = 'org.master.save' group by 1`,
    [actorId],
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

async function purge() {
  const orgs = (
    await db.query(`select id from organizations where code like $1`, [
      `${PREFIX}-%`,
    ])
  ).rows.map((r) => r.id as string);
  await db.query(
    `delete from hr_reorganization_changes where plan_id in (
       select id from hr_reorganizations where title = $1)`,
    [PLAN],
  );
  await db.query(`delete from hr_reorganizations where title = $1`, [PLAN]);
  await db.query(
    `update organizations set manager_employee_id = null where id = any($1)`,
    [orgs],
  );
  await db.query(`delete from employees where org_id = any($1)`, [orgs]);
  // 하위 부서부터 지운다.
  await db.query(
    `update organizations set parent_id = null where id = any($1)`,
    [orgs],
  );
  await db.query(`delete from organizations where id = any($1)`, [orgs]);
  await db.query(
    `delete from command_results where actor_id in (
       select id from app_users where issuer = 'local-password' and subject = $1)`,
    [ALTERNATE],
  );
  await db.query(
    `delete from app_users where issuer = 'local-password' and subject = $1`,
    [ALTERNATE],
  );
  await db.query(`delete from "user" where username = $1`, [ALTERNATE]);
}

async function actorOf(subject: string) {
  const { rows } = await db.query(
    `select id from app_users where issuer = 'local-password' and subject = $1`,
    [subject],
  );
  return rows[0].id as string;
}

beforeAll(async () => {
  await purge();
  alternate = await api.createUser({
    username: ALTERNATE,
    role: "HR_ADMIN",
    orgId: ORG_A,
    dataScope: "ALL",
  });
  hr = await api.as("hr-admin");
  limited = await api.as("org-manager");
  hrId = await actorOf("hr-admin");
  limitedId = await actorOf("org-manager");
});

afterAll(async () => {
  await purge();
  await api.cleanup();
});

describe("원본 흐름", () => {
  it("조직 기준과 책임자 버전을 공유하고 재직/휴직 소속 규모를 집계한다", async () => {
    const request = create("P", "검사 상위 부서");
    expectProblem(await list(limited), 403, "FORBIDDEN", DENIED);
    const limitedBefore = await audits(limitedId);
    expectProblem(await save(limited, request), 403, "FORBIDDEN", DENIED);
    expect(delta(limitedBefore, await audits(limitedId))).toEqual({
      DENIED: 1,
    });
    const before = await audits(hrId);
    const first = await save(hr, request);
    const root = ok(first);
    expect(root.rowVersion).toBe(1);
    expect((await save(hr, request)).body).toEqual(first.body);
    expectProblem(
      await save(hr, { ...request, name: "다른 이름" }),
      409,
      "IDEMPOTENCY_KEY_REUSED",
      "같은 요청 ID의 내용이 다릅니다.",
    );
    const childRequest = create("C", "검사 하위 부서", root.id);
    const child = ok(await save(hr, childRequest));
    expectProblem(
      await save(hr, { ...childRequest, requestId: randomUUID() }),
      409,
      "CONFLICT",
      "이미 등록된 부서 코드입니다.",
    );
    expectProblem(
      await save(hr, {
        ...childRequest,
        requestId: randomUUID(),
        id: root.id,
        rowVersion: root.rowVersion,
        code: request.code,
        parentId: child.id,
      }),
      422,
      "VALIDATION",
      CYCLE,
    );
    for (const [index, status, retiredOn] of [
      [0, "ACTIVE", null],
      [1, "LEAVE", null],
      [2, "RETIRED", "2024-01-01"],
    ] as const)
      await db.query(
        `insert into employees (employee_no, name, org_id, hire_date, status, retired_on)
         values ($1, '검사 사원', $2, '2021-01-01', $3, $4)`,
        [`${PREFIX}-EMP-${index}`, child.id, status, retiredOn],
      );
    const { rows } = await db.query(
      `select id from employees where employee_no = $1`,
      [`${PREFIX}-EMP-0`],
    );
    const employee = rows[0].id as string;
    const binding = await call(hr, "POST", ORGANIZATION, {
      requestId: randomUUID(),
      kind: "manager",
      targetId: child.id,
      employeeId: employee,
      rowVersion: child.rowVersion,
    });
    expect(binding.status).toBe(200);
    const bound = z
      .object({ rowVersion: z.number().int() })
      .strict()
      .parse(binding.body);
    const edit = {
      ...childRequest,
      id: child.id,
      requestId: randomUUID(),
      rowVersion: child.rowVersion,
      code: `${PREFIX}-RENAMED`,
      name: "이름 변경 부서",
    };
    expectProblem(
      await save(hr, edit),
      409,
      "VERSION_CONFLICT",
      "부서 정보가 변경되었습니다. 목록을 다시 조회하세요.",
    );
    const updated = ok(
      await save(hr, { ...edit, rowVersion: bound.rowVersion }),
    );
    expect(updated).toEqual({ id: child.id, rowVersion: bound.rowVersion + 1 });
    const res = await list(hr);
    expect(res.status).toBe(200);
    const rowsOf = departments.parse(res.body);
    const codes = rowsOf.map((d) => d.code);
    expect(codes).toEqual([...codes].sort());
    expect(rowsOf).toContainEqual({
      id: root.id,
      code: request.code,
      name: "검사 상위 부서",
      parentId: null,
      rowVersion: 1,
      directEmployeeCount: 0,
    });
    expect(rowsOf).toContainEqual({
      id: child.id,
      code: edit.code,
      name: edit.name,
      parentId: root.id,
      rowVersion: updated.rowVersion,
      directEmployeeCount: 2,
    });
    const directory = await call(hr, "GET", ORGANIZATION);
    expect(directory.status).toBe(200);
    expect(
      (
        directory.body as {
          management: { organizations: Record<string, unknown>[] };
        }
      ).management.organizations,
    ).toContainEqual(
      expect.objectContaining({
        id: child.id,
        name: edit.name,
        managerEmployeeId: employee,
      }),
    );
    // 성공 감사는 처음 실행한 명령만, 실패 감사는 409와 422 FAILED(approvals/service.ts:99-107).
    expect(delta(before, await audits(hrId))).toEqual({
      SUCCESS: 3,
      FAILED: 4,
    });
    const { rows: events } = await db.query(
      `select subject_ids, changed_fields from audit_events
        where actor_id = $1 and action = 'org.master.save' and outcome = 'SUCCESS'
        order by occurred_at desc limit 1`,
      [hrId],
    );
    expect(events).toEqual([
      { subject_ids: [child.id], changed_fields: ["code", "name", "parentId"] },
    ]);
  });

  it("서로 다른 관리자의 동시 상위 부서 이동으로도 순환이 생기지 않는다", async () => {
    const leftInput = create("L", "검사 왼쪽 부서");
    const rightInput = create("R", "검사 오른쪽 부서");
    const left = ok(await save(hr, leftInput));
    const right = ok(await save(alternate, rightInput));
    // 완료 순서가 실행마다 달라 api-diff가 묶음 안에서 정렬해 비교한다.
    const race = { "x-ax-test-race": "org-master-cycle" };
    const results = await Promise.all([
      save(
        hr,
        { ...leftInput, ...left, requestId: randomUUID(), parentId: right.id },
        race,
      ),
      save(
        alternate,
        {
          ...rightInput,
          ...right,
          requestId: randomUUID(),
          parentId: left.id,
        },
        race,
      ),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 422]);
    expectProblem(
      results.find((r) => r.status === 422) as ApiResponse,
      422,
      "VALIDATION",
      CYCLE,
    );
    // 이긴 쪽이 실행마다 달라 뒤 시험의 부서 목록(api-diff 대상)에 남기지 않는다.
    const codes = [leftInput.code, rightInput.code];
    await db.query(
      `update organizations set parent_id = null where code = any($1)`,
      [codes],
    );
    await db.query(`delete from organizations where code = any($1)`, [codes]);
  });
});

describe("오류", () => {
  it("요청 출처, JSON, 인증을 본문 검사보다 먼저 확인한다", async () => {
    expectProblem(
      await save(hr, null, { origin: "http://elsewhere.test" }),
      403,
      "FORBIDDEN",
      "허용되지 않은 요청 출처입니다",
    );
    expectProblem(
      await save(hr, {}, { "content-type": "text/plain" }),
      422,
      "VALIDATION",
      "JSON 요청이 필요합니다",
    );
    expectProblem(
      await save(api.anonymous(), null),
      401,
      "UNAUTHENTICATED",
      "로그인이 필요합니다",
    );
    expectProblem(
      await list(api.anonymous()),
      401,
      "UNAUTHENTICATED",
      "로그인이 필요합니다",
    );
  });

  it("본문 오류는 권한 확인 전 details 없는 422이고 감사를 남기지 않는다", async () => {
    const id = "11111111-1111-4111-8111-111111111111";
    const base = create("V", "검사 부서");
    const bodies: unknown[] = [
      null,
      [],
      {},
      { ...base, code: "apiom-v" },
      { ...base, code: `${PREFIX}-${"V".repeat(15)}` },
      { ...base, code: " " },
      { ...base, name: "   " },
      { ...base, name: "😀".repeat(121) },
      { ...base, id, rowVersion: null },
      { ...base, rowVersion: 1 },
      { ...base, id, rowVersion: 0 },
      { ...base, id, rowVersion: 1.5 },
      { ...base, parentId: undefined },
      { ...base, parentId: "x" },
      { ...base, requestId: "x" },
      { ...base, memo: "버림" },
    ];
    const before = [await audits(hrId), await audits(limitedId)];
    for (const body of bodies) {
      expectInvalid(await save(hr, body));
      expectInvalid(await save(limited, body));
    }
    expectInvalid(await save(hr, new RawBody('{"code":')));
    expect([await audits(hrId), await audits(limitedId)]).toEqual(before);
  });

  it("업무 오류는 TS와 같은 상태와 문구다", async () => {
    const before = await audits(hrId);
    expectProblem(
      await save(hr, create("X", "검사 부서", randomUUID())),
      422,
      "VALIDATION",
      "상위 부서를 찾을 수 없습니다.",
    );
    expectProblem(
      await save(hr, {
        ...create("X", "검사 부서"),
        id: randomUUID(),
        rowVersion: 1,
      }),
      404,
      "NOT_FOUND",
      "변경할 부서를 찾을 수 없습니다.",
    );
    // 이모지 120자 이름은 코드 포인트 120자라 받는다.
    const parent = ok(await save(hr, create("Y", "😀".repeat(120))));
    const closed = (
      await db.query(
        `insert into organizations (code, name, closed_on)
         values ($1, '폐지 부서', '2024-01-01') returning id`,
        [`${PREFIX}-CLOSED`],
      )
    ).rows[0].id as string;
    const listed = departments.parse((await list(hr)).body);
    expect(listed.some((d) => d.id === closed)).toBe(false);
    expect(listed.find((d) => d.id === parent.id)?.name).toBe("😀".repeat(120));
    for (const body of [
      create("Z", "검사 부서", closed),
      { ...create("Z", "검사 부서"), id: closed, rowVersion: 1 },
    ])
      expectProblem(
        await save(hr, body),
        422,
        "VALIDATION",
        "폐지한 부서는 변경하거나 상위 부서로 지정할 수 없습니다.",
      );
    // 확정한 조직개편안이 옮기는 부서와 그 상위 부서는 바꾸지 않는다.
    const moved = ok(await save(hr, create("M", "개편 대상 부서")));
    const plan = (
      await db.query(
        `insert into hr_reorganizations (title, effective_on, status, created_by, confirmed_by, confirmed_at)
         values ($1, '2099-12-31', 'CONFIRMED', $2, $2, now()) returning id`,
        [PLAN, hrId],
      )
    ).rows[0].id as string;
    await db.query(
      `insert into hr_reorganization_changes (plan_id, seq, change) values ($1, 1, $2)`,
      [plan, { kind: "MOVE", orgId: moved.id, parentId: parent.id }],
    );
    const reserved =
      "조직개편 예약에 포함된 부서는 개편안을 취소하거나 적용한 뒤 변경하세요.";
    for (const body of [
      { ...create("M", "개편 대상 부서"), ...moved, name: "바꾼 이름" },
      create("N", "새 하위 부서", parent.id),
    ])
      expectProblem(await save(hr, body), 409, "CONFLICT", reserved);
    // 상위 부서가 없는 변경(MOVE parentId null)은 대상 부서만 막는다.
    await db.query(
      `update hr_reorganization_changes set change = $2 where plan_id = $1`,
      [plan, { kind: "MOVE", orgId: moved.id, parentId: null }],
    );
    ok(await save(hr, create("N", "새 하위 부서", parent.id)));
    expect(delta(before, await audits(hrId))).toEqual({
      SUCCESS: 3,
      FAILED: 5,
      DENIED: 1,
    });
  });
});

// 모듈 계획 0.6절 멱등 사례. org.master.save의 해시 입력은 departmentCommand.safeParse(body).data
// 전체다(org-master/service.ts:79-85). (1) id, rowVersion, parentId는 nullable 필수라 생략은 422다.
// (2) 배열, (3) .default(), (5) 중첩 배열은 스키마에 없다. (4) code와 name의 .trim()은 같은 해시다.
// 정의 밖 키는 strictObject라 422다. (6) Next와 Rust 동시 요청은 command-handoff.test.ts가 본다.
describe("멱등 (0.6)", () => {
  it("org.master.save: 같은 해시는 저장 결과, 다른 해시는 409", async () => {
    const body = create("I", "멱등 부서");
    const before = await audits(hrId);
    const first = await save(hr, body);
    const created = ok(first);
    const { rows } = await db.query(
      `select payload_hash from command_results
        where actor_id = $1 and operation = 'org.master.save' and idempotency_key = $2`,
      [hrId, body.requestId],
    );
    expect(rows.map((r) => r.payload_hash)).toEqual([
      createHash("sha256")
        .update(JSON.stringify(departmentCommand.parse(body)))
        .digest("hex"),
    ]);
    const { requestId, id, rowVersion, code, name, parentId } = body;
    for (const same of [
      { ...body, code: ` ${code}\t`, name: `  ${name}\n` },
      { parentId, name, code, rowVersion, id, requestId },
    ])
      expect((await save(hr, same)).body).toEqual(first.body);
    for (const other of [
      { ...body, name: "다른 멱등 부서" },
      { ...body, parentId: created.id },
    ])
      expectProblem(
        await save(hr, other),
        409,
        "IDEMPOTENCY_KEY_REUSED",
        "같은 요청 ID의 내용이 다릅니다.",
      );
    for (const invalid of [
      { ...body, parentId: undefined },
      { ...body, memo: "버림" },
    ])
      expectInvalid(await save(hr, invalid));
    // 대문자 요청 ID는 다른 키라 다시 실행하고 같은 코드라 409다.
    expectProblem(
      await save(hr, { ...body, requestId: requestId.toUpperCase() }),
      409,
      "CONFLICT",
      "이미 등록된 부서 코드입니다.",
    );
    expect(delta(before, await audits(hrId))).toEqual({
      SUCCESS: 1,
      FAILED: 3,
    });
  });
});
