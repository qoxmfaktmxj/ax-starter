import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { api, Client, db, expectUpstream, type ApiResponse } from "./harness";

// 감사 조회(GET /api/audit). 원본 tests/integration/audit-scope.test.ts는 서비스 함수를 직접 불러
// 남겨 두고(Task 10.4), 같은 규칙을 HTTP로 다시 확인한다. AX_RECORD_SIDE=rust면 이 경로만 같은
// 쿠키로 api:8081에 직접 보낸다.
// audit_events는 추가만 되는 표라 시험 행을 지울 수 없다. 그래서 행은 고정 id, 고정 시각(2001, 2002년)으로
// 넣고(on conflict do nothing) 조회는 항상 이 시각을 감싸는 from/to로 한다. 그러면 다른 시험이 쌓는
// 감사 행과 섞이지 않아 Next와 Rust 기록을 비교할 수 있다.
const rust = process.env.AX_RECORD_SIDE === "rust";
const ORG_A = "11111111-1111-4111-8111-111111111111";

const problem = z
  .object({ code: z.string(), message: z.string(), correlationId: z.uuid() })
  .strict();
// db/schema.ts audit_events의 select() 전체 행. 키는 drizzle 필드명(camelCase)이다.
const row = z
  .object({
    id: z.uuid(),
    actorId: z.uuid().nullable(),
    occurredAt: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/),
    correlationId: z.uuid(),
    action: z.string(),
    outcome: z.string(),
    subjectIds: z.array(z.string()).nullable(),
    source: z.string(),
    client: z.string().nullable(),
    changedFields: z.array(z.string()).nullable(),
  })
  .strict();
const listSchema = z.object({ rows: z.array(row) }).strict();

async function get(c: Client, path: string): Promise<ApiResponse> {
  const res = await (rust ? api.via("rust", c) : c).request("GET", path);
  expectUpstream(res, path);
  return res;
}

function expectProblem(
  res: ApiResponse,
  status: number,
  code: string,
  message: string,
) {
  expect(res.status).toBe(status);
  expect(problem.parse(res.body)).toMatchObject({ code, message });
}

const rowId = (n: number) =>
  `a0d17000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const bulkId = (n: number) =>
  `a0d17001-0000-4000-8000-${String(n).padStart(12, "0")}`;
const corr = "a0d17002-0000-4000-8000-000000000001";
const ACTOR = "00000000-0000-4000-8000-000000000001";

// 2001년 고정 행 5개. 1번은 마이크로초(.789654)까지 가진 시각이라 JS Date가 밀리초로 자르는 것을 본다.
const fixed = [
  [1, "2001-02-03 04:05:06.789654+00", null, '["s1","s2"]', '["a","b"]', "ua"],
  [2, "2001-02-03 04:05:07+00", ACTOR, null, null, null],
  [3, "2001-02-04 00:00:00+00", ACTOR, "[]", "[]", null],
  [4, "2001-02-05 00:00:00.001+00", null, '["s3"]', '["c"]', "ub"],
  [5, "2001-03-01 00:00:00+00", ACTOR, "[]", "[]", null],
] as const;

const ids = (res: ApiResponse) =>
  listSchema.parse(res.body).rows.map((r) => r.id);
const fixedIds = (...n: number[]) => n.map(rowId);
const END_2001 = "2001-12-31T00:00:00Z";

let admin: Client;
let manager: Client;
let orgAdmin: Client;
let salesAll: Client;

beforeAll(async () => {
  for (const [n, at, actor, subjects, changed, client] of fixed)
    await db.query(
      `insert into audit_events (id, actor_id, occurred_at, correlation_id, action, outcome, subject_ids, source, client, changed_fields)
       values ($1, $2, $3, $4, $5, 'SUCCESS', $6::jsonb, 'web', $7, $8::jsonb)
       on conflict (id) do nothing`,
      [rowId(n), actor, at, corr, `audit.test.${n}`, subjects, client, changed],
    );
  // 한 쪽 수 시험용 105행. 2002년에 1초 간격이다.
  await db.query(
    `insert into audit_events (id, occurred_at, correlation_id, action, outcome, source)
     select ('a0d17001-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid,
            timestamptz '2002-01-01 00:00:00+00' + n * interval '1 second',
            $1, 'audit.test.bulk', 'SUCCESS', 'web'
       from generate_series(1, 105) n
     on conflict (id) do nothing`,
    [corr],
  );
  admin = await api.as("hr-admin");
  manager = await api.as("org-manager");
  const stamp = "api-audit";
  for (const t of ["hr-org", "sales-all"])
    await db.query(
      `delete from app_users where issuer = 'local-password' and subject = $1`,
      [`${stamp}-${t}`],
    );
  await db.query(`delete from "user" where username like $1`, [`${stamp}-%`]);
  orgAdmin = await api.createUser({
    username: `${stamp}-hr-org`,
    role: "HR_ADMIN",
    orgId: ORG_A,
    dataScope: "ORG",
  });
  salesAll = await api.createUser({
    username: `${stamp}-sales-all`,
    role: "SALES_MANAGER",
    orgId: ORG_A,
    dataScope: "ALL",
  });
});

afterAll(() => api.cleanup());

describe("GET /api/audit 권한", () => {
  it("세션이 없으면 401이다", async () => {
    expectProblem(
      await get(api.anonymous(), "/api/audit"),
      401,
      "UNAUTHENTICATED",
      "로그인이 필요합니다",
    );
  });

  it("audit.read가 없으면 403이다(범위와 상관없이 권한을 먼저 본다)", async () => {
    for (const c of [manager, salesAll])
      expectProblem(
        await get(c, "/api/audit"),
        403,
        "FORBIDDEN",
        "감사 기록 권한이 없습니다",
      );
  });

  it("조직 범위 HR 관리자는 403이다", async () => {
    expectProblem(
      await get(orgAdmin, "/api/audit"),
      403,
      "FORBIDDEN",
      "감사 기록은 전사 범위 계정만 조회할 수 있습니다",
    );
  });

  it("권한 오류가 범위 안 조회보다 먼저다(잘못된 from도 403)", async () => {
    expectProblem(
      await get(orgAdmin, "/api/audit?from=garbage"),
      403,
      "FORBIDDEN",
      "감사 기록은 전사 범위 계정만 조회할 수 있습니다",
    );
  });
});

describe("GET /api/audit 조회", () => {
  it("행은 감사 표의 모든 열을 camelCase 키로 담고 최신순이다", async () => {
    const res = await get(admin, `/api/audit?from=2001-01-01&to=${END_2001}`);
    expect(res.status).toBe(200);
    const { rows } = listSchema.parse(res.body);
    expect(rows.map((r) => r.id)).toEqual(fixedIds(5, 4, 3, 2, 1));
    // 시각은 JS Date.toISOString 형식(밀리초 3자리, 나머지는 자른다).
    expect(rows.map((r) => r.occurredAt)).toEqual([
      "2001-03-01T00:00:00.000Z",
      "2001-02-05T00:00:00.001Z",
      "2001-02-04T00:00:00.000Z",
      "2001-02-03T04:05:07.000Z",
      "2001-02-03T04:05:06.789Z",
    ]);
    const one = rows[4];
    expect(one).toEqual({
      id: rowId(1),
      actorId: null,
      occurredAt: "2001-02-03T04:05:06.789Z",
      correlationId: corr,
      action: "audit.test.1",
      outcome: "SUCCESS",
      subjectIds: ["s1", "s2"],
      source: "web",
      client: "ua",
      changedFields: ["a", "b"],
    });
    // JSON 열이 NULL이면 null, 빈 배열은 빈 배열이다.
    expect(rows[3]).toMatchObject({
      actorId: ACTOR,
      subjectIds: null,
      client: null,
      changedFields: null,
    });
    expect(rows[2]).toMatchObject({ subjectIds: [], changedFields: [] });
  });

  it("한 번에 100행까지만 최신순으로 준다", async () => {
    const res = await get(
      admin,
      "/api/audit?from=2002-01-01T00:00:00Z&to=2002-12-31T00:00:00Z",
    );
    expect(res.status).toBe(200);
    const got = ids(res);
    expect(got).toHaveLength(100);
    // 105행 중 가장 늦은 100행: n = 105 ... 6.
    expect(got[0]).toBe(bulkId(105));
    expect(got[99]).toBe(bulkId(6));
  });

  it("범위 밖이면 빈 목록이다", async () => {
    const res = await get(admin, "/api/audit?from=2100-01-01T00:00:00Z");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ rows: [] });
  });

  it("from과 to는 포함 경계이고 밀리초까지만 비교한다", async () => {
    const cases: [string, number[]][] = [
      // 날짜만 쓰면 UTC 자정이다.
      [`from=2001-02-04&to=2001-02-05T00:00:00.001Z`, [4, 3]],
      [`from=2001-02-04&to=2001-02-05T00:00:00.000Z`, [3]],
      // 마이크로초 .789654는 밀리초로 자른 .789와 같거나 크다(from 포함), to .789는 .789654보다 작다.
      [`from=2001-02-03T04:05:06.789Z&to=2001-02-03T04:05:07.000Z`, [2, 1]],
      [`from=2001-01-01&to=2001-02-03T04:05:06.789Z`, []],
      [`from=2001-01-01&to=2001-02-03T04:05:06.790Z`, [1]],
      // 오프셋이 있으면 그 시각의 UTC로 바꾼다. 인코딩한 + 이다.
      [`from=2001-02-04T09:00:00%2B09:00&to=${END_2001}`, [5, 4, 3]],
      [`from=2001-02-03T23:00:00-01:00&to=${END_2001}`, [5, 4, 3]],
      // 마이크로초 자리가 더 있어도 밀리초로 자른다.
      [`from=2001-02-05T00:00:00.0019Z&to=${END_2001}`, [5, 4]],
      // 빈 값은 없는 것으로 본다.
      [`from=&to=${END_2001}`, [5, 4, 3, 2, 1].slice(0, 5)],
      // 같은 키가 둘이면 첫 값이다.
      [`from=2001-03-01&from=garbage&to=${END_2001}`, [5]],
      [`from=2001-03-01&to=${END_2001}&to=garbage`, [5]],
      // 연, 연월, 연장 연도, 24시.
      [`from=2001-03&to=${END_2001}`, [5]],
      [`from=2001&to=2001-02-03T00:00:00Z`, []],
      [`from=%2B002001-03-01T00:00:00Z&to=${END_2001}`, [5]],
      [`from=2001-02-28T24:00:00Z&to=${END_2001}`, [5]],
      // V8는 ISO 날짜의 일이 31까지면 달 길이를 넘겨 다음 달로 굴린다(2월 30일 = 3월 2일).
      [`from=2001-02-30&to=${END_2001}`, []],
      [`from=2001-02-29&to=${END_2001}`, [5]],
      [`from=2001-02-31&to=${END_2001}`, []],
    ];
    for (const [query, expected] of cases) {
      const res = await get(admin, `/api/audit?${query}`);
      expect(res.status, query).toBe(200);
      expect(ids(res), query).toEqual(fixedIds(...expected));
    }
  });

  it("오프셋 없는 날짜와 시각은 서버 시간대(UTC)의 시각이고 옛 형식도 읽는다", async () => {
    const same = [
      "2001-03-01T00:00:00",
      "2001-03-01 00:00:00",
      "2001-03-01T00:00",
      "2001/03/01",
      "2001-3-1",
      "3/1/2001",
      "2001-03-01 00:00:00 +0000",
      "2001-03-01T00:00:00+0000",
      "2001-03-01 00:00:00 GMT",
    ];
    for (const from of same) {
      const res = await get(
        admin,
        `/api/audit?from=${encodeURIComponent(from)}&to=${END_2001}`,
      );
      expect(res.status, from).toBe(200);
      expect(ids(res), from).toEqual(fixedIds(5));
    }
  });
});

describe("GET /api/audit 잘못된 from, to", () => {
  // new Date("garbage")는 Invalid Date이고 drizzle이 toISOString에서 RangeError를 던져 500이 된다.
  const invalid = [
    "garbage",
    "2001-13-01",
    "2001-02-32",
    "2001-00-10",
    "2001-03-01T25:00:00Z",
    "2001-03-01T00:60:00Z",
    "2001-03-01T24:00:01Z",
    "%20",
    "1e3",
    "20010301",
    "2001-03-01T00:00:00+09",
    "+275760-09-13T00:00:00.001Z",
  ];
  it("from이 날짜로 읽히지 않으면 500이다", async () => {
    for (const from of invalid) {
      const res = await get(admin, `/api/audit?from=${from}`);
      expectProblem(res, 500, "INTERNAL", "요청을 처리하지 못했습니다");
    }
  });
  it("to가 날짜로 읽히지 않으면 500이다", async () => {
    for (const to of ["garbage", "2001-13-01", "%20"]) {
      const res = await get(admin, `/api/audit?to=${to}`);
      expectProblem(res, 500, "INTERNAL", "요청을 처리하지 못했습니다");
    }
  });
  it("유효한 from과 잘못된 to 조합도 500이다", async () => {
    const res = await get(admin, `/api/audit?from=2001-01-01&to=nope`);
    expectProblem(res, 500, "INTERNAL", "요청을 처리하지 못했습니다");
  });
});
