import { createHash, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { corporationCommand } from "../../packages/contracts/corporations";
import {
  api,
  type ApiResponse,
  type Client,
  db,
  expectUpstream,
  RawBody,
} from "./harness";

// 법인 원장과 부서 소속(GET/POST /api/org-master/corporations). tests/integration/corporations.test.ts를
// HTTP로 옮겼다(원본은 Task 10.4까지 둔다). 원본의 myProfile 호출은 GET /api/my-profile/view로 바꿨다.
// 로그인은 언제나 Caddy를 거친다. AX_RECORD_SIDE=rust면 이 경로만 같은 쿠키로 api:8081에 직접 보낸다.
// 원본의 corporation-test issuer 사원 계정은 api.createUser로 바꿨다.
// 법인 코드와 부서 코드는 next와 rust 기록이 같도록 고정 값을 쓰고 시험 앞뒤에 지운다.
const rust = process.env.AX_RECORD_SIDE === "rust";
const PATH = "/api/org-master/corporations";
const PROFILE = "/api/my-profile/view";
const CORPS = [
  "APICORP-C",
  "APICORP-B",
  "APICORP-E1",
  "APICORP-E2",
  "APICORP-I",
];
const ORGS = ["APICORP-D", "APICORP-E"];
const MEMBER = "api-corp-member";
const DENIED = "전사 조직 기준을 관리할 권한이 없습니다.";
const BAD_QUERY = "기준일과 부서를 확인하세요.";
const BAD_BODY = "법인 기준 입력값을 확인하세요.";
const MISSING = "법인 또는 부서를 찾을 수 없습니다.";
const DUPLICATE = "이미 등록된 법인 코드 또는 사업자등록번호입니다.";
const MOVED = "부서 소속이 변경되었습니다. 다시 조회하세요.";
const LATE = "새 소속은 기존 이력 이후의 오늘 또는 미래 날짜에 배정하세요.";
const REUSED = "같은 요청 ID의 내용이 다릅니다.";

const problem = z
  .object({ code: z.string(), message: z.string(), correlationId: z.uuid() })
  .strict();
const created = z.object({ id: z.uuid() }).strict();
const directory = z
  .object({
    today: z.iso.date(),
    asOf: z.iso.date(),
    corporations: z.array(
      z
        .object({
          id: z.uuid(),
          code: z.string(),
          name: z.string(),
          businessNumber: z.string().nullable(),
          rowVersion: z.number().int(),
        })
        .strict(),
    ),
    departments: z.array(
      z
        .object({
          id: z.uuid(),
          code: z.string(),
          name: z.string(),
          corporationId: z.uuid().nullable(),
          latestId: z.uuid().nullable(),
        })
        .strict(),
    ),
    history: z.array(
      z
        .object({
          id: z.uuid(),
          orgId: z.uuid(),
          corporationId: z.uuid(),
          startsOn: z.iso.date(),
          reason: z.string(),
          cancelled: z.boolean(),
        })
        .strict(),
    ),
  })
  .strict();
const profileCorporation = z
  .object({
    profile: z.object({ corporation: z.string().nullable() }).nullable(),
  })
  .transform((v) => v.profile?.corporation);

let hr: Client;
let limited: Client;
let member: Client;
let hrId: string;
let orgId: string;
let spareOrg: string;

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
const read = (c: Client, query = "") =>
  call(c, "GET", query ? `${PATH}?${query}` : PATH);
const change = (c: Client, body: unknown, headers?: Record<string, string>) =>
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
function ok(res: ApiResponse) {
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return created.parse(res.body).id;
}
async function view(asOf: string, org = orgId) {
  const res = await read(
    hr,
    new URLSearchParams({ orgId: org, asOf }).toString(),
  );
  expect(res.status).toBe(200);
  return directory.parse(res.body);
}
async function profile() {
  const res = await call(member, "GET", PROFILE);
  expect(res.status).toBe(200);
  return profileCorporation.parse(res.body);
}

function save(code: string, name: string) {
  return {
    action: "save",
    requestId: randomUUID(),
    id: null as string | null,
    rowVersion: null as number | null,
    code,
    name,
    businessNumber: null as string | null,
  };
}

async function audits(action: string) {
  const { rows } = await db.query(
    `select outcome, count(*)::int as n from audit_events
      where actor_id = $1 and action = $2 group by 1`,
    [hrId, action],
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
    await db.query(`select id from organizations where code = any($1)`, [ORGS])
  ).rows.map((r) => r.id as string);
  await db.query(
    `delete from hr_corporation_assignments where org_id = any($1) or corporation_id in (
       select id from hr_corporations where code = any($2))`,
    [orgs, CORPS],
  );
  await db.query(`delete from hr_corporations where code = any($1)`, [CORPS]);
  await db.query(
    `delete from app_users where issuer = 'local-password' and subject = $1`,
    [MEMBER],
  );
  await db.query(`delete from "user" where username = $1`, [MEMBER]);
  await db.query(`delete from employees where org_id = any($1)`, [orgs]);
  await db.query(`delete from organizations where id = any($1)`, [orgs]);
}

beforeAll(async () => {
  await purge();
  orgId = (
    await db.query(
      `insert into organizations (code, name) values ($1, '가상 법인 검증 부서') returning id`,
      [ORGS[0]],
    )
  ).rows[0].id;
  spareOrg = (
    await db.query(
      `insert into organizations (code, name) values ($1, '가상 법인 오류 부서') returning id`,
      [ORGS[1]],
    )
  ).rows[0].id;
  const employee = (
    await db.query(
      `insert into employees (org_id, name, employee_no, hire_date)
       values ($1, '법인 소속 확인용 가상 직원', 'APICORP-01', '2020-01-01') returning id`,
      [orgId],
    )
  ).rows[0].id as string;
  member = await api.createUser({
    username: MEMBER,
    role: "ORG_MANAGER",
    orgId,
    dataScope: "ORG",
    employeeId: employee,
  });
  hr = await api.as("hr-admin");
  limited = await api.as("org-manager");
  hrId = (
    await db.query(
      `select id from app_users where issuer = 'local-password' and subject = 'hr-admin'`,
    )
  ).rows[0].id;
});

afterAll(async () => {
  await purge();
  await api.cleanup();
});

describe("원본 흐름", () => {
  it("전사 HR이 법인 원장을 관리하고 부서의 현재/예약 소속과 취소 이력을 기준일별로 조회한다", async () => {
    const initial = save(CORPS[0], "가상 법인");
    expect(await profile()).toBeNull();
    expectProblem(await change(limited, initial), 403, "FORBIDDEN", DENIED);
    expectProblem(await read(limited), 403, "FORBIDDEN", DENIED);
    const firstSave = await change(hr, initial);
    const old = ok(firstSave);
    expect((await change(hr, initial)).body).toEqual(firstSave.body);
    expectProblem(
      await change(hr, { ...initial, requestId: randomUUID() }),
      409,
      "CONFLICT",
      DUPLICATE,
    );
    const next = ok(
      await change(hr, { ...initial, requestId: randomUUID(), code: CORPS[1] }),
    );
    expect(
      ok(
        await change(hr, {
          ...initial,
          id: next,
          code: CORPS[1],
          name: "변경한 법인명",
          rowVersion: 1,
          requestId: randomUUID(),
        }),
      ),
    ).toBe(next);
    expectProblem(
      await change(hr, {
        ...initial,
        id: next,
        code: CORPS[1],
        rowVersion: 1,
        requestId: randomUUID(),
      }),
      409,
      "CONFLICT",
      "법인 정보가 변경되었습니다. 다시 조회하세요.",
    );
    const first = ok(
      await change(hr, {
        action: "assign",
        requestId: randomUUID(),
        orgId,
        corporationId: old,
        previousId: null,
        startsOn: "2020-01-01",
        reason: "기존 인사원장",
      }),
    );
    const assign = {
      action: "assign",
      orgId,
      corporationId: next,
      previousId: first,
      startsOn: "2098-01-01",
      reason: "조직 변경 예정",
    };
    // 완료 순서가 실행마다 달라 api-diff가 묶음 안에서 정렬해 비교한다.
    const race = { "x-ax-test-race": "corporation-assign" };
    const writes = await Promise.all([
      change(hr, { ...assign, requestId: randomUUID() }, race),
      change(hr, { ...assign, requestId: randomUUID() }, race),
    ]);
    expect(writes.map((w) => w.status).sort()).toEqual([200, 409]);
    expectProblem(
      writes.find((w) => w.status === 409) as ApiResponse,
      409,
      "CONFLICT",
      MOVED,
    );
    expect(
      (await view("2019-12-31")).departments.find((d) => d.id === orgId)
        ?.corporationId,
    ).toBeNull();
    expect(
      (await view("2097-12-31")).departments.find((d) => d.id === orgId)
        ?.corporationId,
    ).toBe(old);
    const planned = await view("2098-01-01");
    expect(await profile()).toBe(initial.name);
    const department = planned.departments.find((d) => d.id === orgId);
    expect(department?.corporationId).toBe(next);
    expect(department?.latestId).toBe(planned.history[0].id);
    expect(planned.history).toEqual([
      {
        id: planned.history[0].id,
        orgId,
        corporationId: next,
        startsOn: "2098-01-01",
        reason: assign.reason,
        cancelled: false,
      },
      {
        id: first,
        orgId,
        corporationId: old,
        startsOn: "2020-01-01",
        reason: "기존 인사원장",
        cancelled: false,
      },
    ]);
    expect(planned.asOf).toBe("2098-01-01");
    expect(planned.corporations.filter((c) => CORPS.includes(c.code))).toEqual([
      {
        id: next,
        code: CORPS[1],
        name: "변경한 법인명",
        businessNumber: null,
        rowVersion: 2,
      },
      {
        id: old,
        code: CORPS[0],
        name: "가상 법인",
        businessNumber: null,
        rowVersion: 1,
      },
    ]);
    expectProblem(
      await change(hr, {
        action: "cancel",
        orgId,
        assignmentId: first,
        requestId: randomUUID(),
      }),
      409,
      "CONFLICT",
      "마지막으로 예약한 미래 소속만 취소할 수 있습니다.",
    );
    const cancel = {
      action: "cancel",
      requestId: randomUUID(),
      orgId,
      assignmentId: planned.history[0].id,
    };
    const cancelled = await change(hr, cancel);
    expect(ok(cancelled)).toBe(cancel.assignmentId);
    expect((await change(hr, cancel)).body).toEqual(cancelled.body);
    const after = await view("2098-01-01");
    const row = after.departments.find((d) => d.id === orgId);
    expect(row).toMatchObject({ corporationId: old, latestId: first });
    expect(after.history[0]).toMatchObject({
      cancelled: true,
      reason: assign.reason,
    });
    // 기준일이 없으면 오늘이고 부서를 고르지 않으면 이력이 없다.
    const today = directory.parse((await read(hr)).body);
    expect(today.asOf).toBe(today.today);
    expect(today.history).toEqual([]);
    const codes = today.departments.map((d) => d.code);
    expect(codes).toEqual([...codes].sort());
  });
});

describe("오류", () => {
  it("요청 출처, JSON, 인증을 본문 검사보다 먼저 확인한다", async () => {
    expectProblem(
      await change(hr, null, { origin: "http://elsewhere.test" }),
      403,
      "FORBIDDEN",
      "허용되지 않은 요청 출처입니다",
    );
    expectProblem(
      await change(hr, {}, { "content-type": "text/plain" }),
      422,
      "VALIDATION",
      "JSON 요청이 필요합니다",
    );
    for (const res of [
      await change(api.anonymous(), null),
      await read(api.anonymous(), "asOf=x"),
    ])
      expectProblem(res, 401, "UNAUTHENTICATED", "로그인이 필요합니다");
  });

  it("조회 조건 오류는 권한 확인 전 422다", async () => {
    for (const query of [
      "asOf=2026-02-30",
      "asOf=20260101",
      "orgId=x",
      `orgId=${orgId}&page=1`,
      "asOf=",
      "asOf=2026-01-01&asOf=bad",
    ]) {
      expectProblem(await read(hr, query), 422, "VALIDATION", BAD_QUERY);
      expectProblem(await read(limited, query), 422, "VALIDATION", BAD_QUERY);
    }
    // 같은 이름이 여러 번 오면 마지막 값을 쓴다.
    const res = await read(hr, "asOf=bad&asOf=2026-01-01");
    expect(directory.parse(res.body).asOf).toBe("2026-01-01");
  });

  it("본문 오류는 details 없는 422이고 감사를 남기지 않는다", async () => {
    const id = "11111111-1111-4111-8111-111111111111";
    const base = save(CORPS[2], "가상 오류 법인");
    const assign = {
      action: "assign",
      requestId: id,
      orgId: id,
      corporationId: id,
      startsOn: "2099-01-01",
      reason: "사유",
      previousId: null,
    };
    const bodies: unknown[] = [
      null,
      [],
      {},
      { action: "nope" },
      { ...base, code: "apicorp" },
      { ...base, name: " " },
      { ...base, name: "가".repeat(121) },
      { ...base, businessNumber: "123" },
      { ...base, businessNumber: " 0123456789" },
      { ...base, businessNumber: undefined },
      { ...base, rowVersion: 0 },
      { ...base, memo: "버림" },
      { ...assign, startsOn: "2099-02-30" },
      { ...assign, reason: "가".repeat(201) },
      { ...assign, previousId: undefined },
      { action: "cancel", requestId: id, orgId: id },
      { action: "cancel", requestId: id, orgId: id, assignmentId: "x" },
    ];
    const before = [
      await audits("org.corporation.save"),
      await audits("org.corporation.assign"),
      await audits("org.corporation.cancel"),
    ];
    for (const body of bodies) {
      expectProblem(await change(hr, body), 422, "VALIDATION", BAD_BODY);
      expectProblem(await change(limited, body), 422, "VALIDATION", BAD_BODY);
    }
    expectProblem(
      await change(hr, new RawBody('{"action":')),
      422,
      "VALIDATION",
      BAD_BODY,
    );
    expect([
      await audits("org.corporation.save"),
      await audits("org.corporation.assign"),
      await audits("org.corporation.cancel"),
    ]).toEqual(before);
  });

  it("업무 오류는 TS와 같은 상태와 문구이고 실패 감사를 남긴다", async () => {
    const saves = await audits("org.corporation.save");
    const assigns = await audits("org.corporation.assign");
    expectProblem(
      await change(hr, { ...save(CORPS[2], "가상 법인"), rowVersion: 1 }),
      422,
      "VALIDATION",
      "법인 변경 버전을 확인하세요.",
    );
    const one = ok(
      await change(hr, {
        ...save(CORPS[2], "가상 오류 법인 1"),
        businessNumber: "0123456789",
      }),
    );
    const two = ok(await change(hr, save(CORPS[3], "가상 오류 법인 2")));
    expectProblem(
      await change(hr, {
        ...save(CORPS[3], "가상 오류 법인 2"),
        id: two,
        rowVersion: 1,
        businessNumber: "0123456789",
      }),
      409,
      "CONFLICT",
      DUPLICATE,
    );
    expectProblem(
      await change(hr, {
        ...save("APICORP-E9", "가상 오류 법인 2"),
        id: two,
        rowVersion: 1,
      }),
      422,
      "VALIDATION",
      "등록한 법인 코드는 변경할 수 없습니다.",
    );
    expectProblem(
      await change(hr, {
        ...save("APICORP-E9", "가상 없는 법인"),
        id: randomUUID(),
        rowVersion: 1,
      }),
      404,
      "NOT_FOUND",
      MISSING,
    );
    const assign = (body: Record<string, unknown>) =>
      change(hr, {
        action: "assign",
        requestId: randomUUID(),
        orgId: spareOrg,
        corporationId: one,
        startsOn: "2020-01-01",
        reason: "가상 배정",
        previousId: null,
        ...body,
      });
    expectProblem(
      await assign({ orgId: randomUUID() }),
      404,
      "NOT_FOUND",
      MISSING,
    );
    expectProblem(
      await assign({ corporationId: randomUUID() }),
      404,
      "NOT_FOUND",
      MISSING,
    );
    const latest = ok(await assign({}));
    expectProblem(
      await assign({ startsOn: "2099-01-01" }),
      409,
      "CONFLICT",
      MOVED,
    );
    for (const startsOn of ["2020-01-01", "2021-01-01"])
      expectProblem(
        await assign({ previousId: latest, corporationId: two, startsOn }),
        422,
        "VALIDATION",
        LATE,
      );
    expectProblem(
      await assign({ previousId: latest, startsOn: "2099-01-01" }),
      422,
      "VALIDATION",
      "이전 배정과 다른 법인을 선택하세요.",
    );
    expectProblem(
      await change(hr, {
        action: "cancel",
        requestId: randomUUID(),
        orgId: randomUUID(),
        assignmentId: latest,
      }),
      404,
      "NOT_FOUND",
      MISSING,
    );
    // 404는 DENIED, 409와 422는 FAILED(approvals/service.ts:99-107).
    expect(delta(saves, await audits("org.corporation.save"))).toEqual({
      SUCCESS: 2,
      FAILED: 3,
      DENIED: 1,
    });
    expect(delta(assigns, await audits("org.corporation.assign"))).toEqual({
      SUCCESS: 1,
      FAILED: 4,
      DENIED: 2,
    });
  });
});

// 모듈 계획 0.6절 멱등 사례. org.corporation.*의 해시 입력은 corporationCommand.safeParse(body).data
// 전체다(corporations.ts:84-97). (1) nullable 필수(id, rowVersion, businessNumber, previousId)는 생략이
// 422이고 null은 다른 해시다. (2) 배열, (3) .default(), (5) 중첩 배열은 스키마에 없다. (4) code, name,
// reason의 .trim()은 같은 해시다. 정의 밖 키는 strictObject라 422다.
// (6) Next와 Rust 동시 요청은 command-handoff.test.ts가 본다.
describe("멱등 (0.6)", () => {
  async function stored(operation: string, requestId: string) {
    const { rows } = await db.query(
      `select payload_hash from command_results
        where actor_id = $1 and operation = $2 and idempotency_key = $3`,
      [hrId, operation, requestId],
    );
    return rows.map((r) => r.payload_hash);
  }
  const digest = (body: unknown) =>
    createHash("sha256")
      .update(JSON.stringify(corporationCommand.parse(body)))
      .digest("hex");

  it("org.corporation.*: 같은 해시는 저장 결과, 다른 해시는 409", async () => {
    const before = {
      save: await audits("org.corporation.save"),
      assign: await audits("org.corporation.assign"),
      cancel: await audits("org.corporation.cancel"),
    };
    const corp = { ...save(CORPS[4], "가상 멱등 법인"), businessNumber: null };
    const saved = await change(hr, corp);
    const corpId = ok(saved);
    expect(await stored("org.corporation.save", corp.requestId)).toEqual([
      digest(corp),
    ]);
    const { action, requestId, id, rowVersion, code, name, businessNumber } =
      corp;
    for (const same of [
      { ...corp, code: ` ${code} `, name: `\t${name}  ` },
      { businessNumber, name, code, rowVersion, id, requestId, action },
    ])
      expect((await change(hr, same)).body).toEqual(saved.body);
    for (const other of [
      { ...corp, businessNumber: "9876543210" },
      { ...corp, name: "다른 법인" },
    ])
      expectProblem(
        await change(hr, other),
        409,
        "IDEMPOTENCY_KEY_REUSED",
        REUSED,
      );
    for (const invalid of [
      { ...corp, businessNumber: undefined },
      { ...corp, memo: "버림" },
    ])
      expectProblem(await change(hr, invalid), 422, "VALIDATION", BAD_BODY);

    const assign = {
      action: "assign",
      requestId: randomUUID(),
      orgId: spareOrg,
      corporationId: corpId,
      startsOn: "2099-06-01",
      reason: "가상 멱등 배정",
      previousId: (await view("2099-06-01", spareOrg)).departments.find(
        (d) => d.id === spareOrg,
      )?.latestId as string,
    };
    const assigned = await change(hr, assign);
    const assignmentId = ok(assigned);
    expect(await stored("org.corporation.assign", assign.requestId)).toEqual([
      digest(assign),
    ]);
    expect(
      (await change(hr, { ...assign, reason: ` ${assign.reason}\n` })).body,
    ).toEqual(assigned.body);
    for (const other of [
      { ...assign, corporationId: corpId.toUpperCase() },
      { ...assign, previousId: null },
    ])
      expectProblem(
        await change(hr, other),
        409,
        "IDEMPOTENCY_KEY_REUSED",
        REUSED,
      );

    const cancel = {
      action: "cancel",
      requestId: randomUUID(),
      orgId: spareOrg,
      assignmentId,
    };
    const cancelled = await change(hr, cancel);
    expect(ok(cancelled)).toBe(assignmentId);
    expect(await stored("org.corporation.cancel", cancel.requestId)).toEqual([
      digest(cancel),
    ]);
    expect(
      (
        await change(hr, {
          assignmentId,
          orgId: spareOrg,
          requestId: cancel.requestId,
          action: "cancel",
        })
      ).body,
    ).toEqual(cancelled.body);
    expectProblem(
      await change(hr, { ...cancel, assignmentId: assignmentId.toUpperCase() }),
      409,
      "IDEMPOTENCY_KEY_REUSED",
      REUSED,
    );
    expectProblem(
      await change(hr, { ...cancel, memo: "버림" }),
      422,
      "VALIDATION",
      BAD_BODY,
    );
    expect({
      save: delta(before.save, await audits("org.corporation.save")),
      assign: delta(before.assign, await audits("org.corporation.assign")),
      cancel: delta(before.cancel, await audits("org.corporation.cancel")),
    }).toEqual({
      save: { SUCCESS: 1, FAILED: 2 },
      assign: { SUCCESS: 1, FAILED: 2 },
      cancel: { SUCCESS: 1, FAILED: 1 },
    });
  });
});
