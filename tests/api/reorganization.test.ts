import { createHash, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import {
  reorganizationChange,
  reorganizationCommand,
  type ReorganizationChange,
} from "../../packages/contracts/reorganization";
import {
  api,
  type ApiResponse,
  type Client,
  db,
  expectUpstream,
  RawBody,
} from "./harness";

// 조직도(GET /api/org-master/chart)와 조직개편안(GET/POST /api/org-master/reorganizations).
// tests/integration/reorganization.test.ts를 HTTP로 옮겼다(원본은 Task 10.4까지 둔다). 효력일 도래 적용
// (applyDueReorganizations 직접 호출)은 HTTP로 부를 수 없어 crates/org/tests/reorganization_apply.rs가 본다.
// 원본이 함께 부르는 부서 저장(POST /api/org-master)도 HTTP로 부른다.
// 로그인은 언제나 Caddy를 거친다. AX_RECORD_SIDE=rust면 같은 쿠키로 api:8081에 직접 보낸다.
// 부서 코드, 사번, 개편안 제목은 next와 rust 기록이 같도록 고정 값을 쓰고 시험 앞뒤에 지운다.
const rust = process.env.AX_RECORD_SIDE === "rust";
const CHART = "/api/org-master/chart";
const PLANS = "/api/org-master/reorganizations";
const DEPARTMENTS = "/api/org-master";
const PREFIX = "APIRG";
const DENIED = "전사 조직 기준을 관리할 권한이 없습니다.";
const BAD_CHART = "기준일과 부서를 확인하세요.";
const BAD_PLAN_QUERY = "조직개편안을 다시 선택하세요.";
const INVALID = "조직개편안 입력값을 확인하세요.";
const MISSING = "조직개편안을 찾을 수 없습니다.";
const REUSED = "같은 요청 ID의 내용이 다릅니다.";

const problem = z
  .object({ code: z.string(), message: z.string(), correlationId: z.uuid() })
  .strict();
const saved = z.object({ id: z.uuid(), rowVersion: z.number().int() }).strict();
const node = z
  .object({
    id: z.uuid(),
    code: z.string(),
    name: z.string(),
    parentId: z.uuid().nullable(),
    directCount: z.number().int(),
    totalCount: z.number().int(),
  })
  .strict();
const chartSchema = z
  .object({
    today: z.iso.date(),
    asOf: z.iso.date(),
    departments: z.array(node),
    members: z.array(
      z
        .object({
          id: z.uuid(),
          employeeNo: z.string(),
          name: z.string(),
          orgId: z.uuid(),
        })
        .strict(),
    ),
  })
  .strict();
const status = z.enum(["DRAFT", "CONFIRMED", "APPLIED", "CANCELLED", "FAILED"]);
const summary = {
  id: z.uuid(),
  title: z.string(),
  effectiveOn: z.iso.date(),
  status,
  changeCount: z.number().int(),
  failure: z.string().nullable(),
  rowVersion: z.number().int(),
};
const detailSchema = z
  .object({
    ...summary,
    reasonId: z.uuid().nullable(),
    changes: z.array(reorganizationChange),
    diff: z.array(
      z
        .object({
          kind: z.enum(["CREATE", "RENAME", "MOVE", "CLOSE", "ASSIGN"]),
          target: z.string(),
          before: z.string(),
          after: z.string(),
        })
        .strict(),
    ),
    issues: z.array(z.string()),
    before: z.array(node),
    after: z.array(node),
  })
  .strict();
const directorySchema = z
  .object({
    today: z.iso.date(),
    plans: z.array(z.object(summary).strict()),
    reasons: z.array(z.object({ id: z.uuid(), name: z.string() }).strict()),
    selected: detailSchema.nullable(),
  })
  .strict();

let hr: Client;
let limited: Client;
let hrId: string;
let limitedId: string;
const [root, alpha, beta, child, created] = Array.from({ length: 5 }, () =>
  randomUUID(),
);
const people = Array.from({ length: 3 }, () => randomUUID());
const reasonId = randomUUID();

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
const change = (c: Client, body: unknown, headers?: Record<string, string>) =>
  call(c, "POST", PLANS, body, headers);
const readChart = (c: Client, query = "") =>
  call(c, "GET", query ? `${CHART}?${query}` : CHART);
const readPlans = (c: Client, query = "") =>
  call(c, "GET", query ? `${PLANS}?${query}` : PLANS);

function expectProblem(
  res: ApiResponse,
  status: number,
  code: string,
  message: string,
) {
  expect(res.status, JSON.stringify(res.body)).toBe(status);
  expect(problem.parse(res.body)).toMatchObject({ code, message });
}
// safeParse 실패는 details 없는 422다(reorganization.ts:346-347, :378-379, :429-430).
function expectInvalid(res: ApiResponse, message = INVALID) {
  expectProblem(res, 422, "VALIDATION", message);
}
function ok(res: ApiResponse) {
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return saved.parse(res.body);
}
async function chart(query: Record<string, string>) {
  const res = await readChart(hr, new URLSearchParams(query).toString());
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return chartSchema.parse(res.body);
}
async function departmentsAt(asOf: string) {
  const data = await chart({ asOf });
  expect(data.asOf).toBe(asOf);
  return new Map(data.departments.map((n) => [n.id, n]));
}
async function directory(id?: string) {
  const res = await readPlans(hr, id ? `id=${id}` : "");
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return directorySchema.parse(res.body);
}
async function detail(id: string) {
  const selected = (await directory(id)).selected;
  expect(selected?.id).toBe(id);
  return selected as z.infer<typeof detailSchema>;
}

const changes = (): ReorganizationChange[] => [
  {
    kind: "CREATE",
    orgId: created,
    code: `${PREFIX}-N`,
    name: "가상 신설팀",
    parentId: beta,
  },
  { kind: "RENAME", orgId: beta, name: "가상 베타본부" },
  { kind: "MOVE", orgId: child, parentId: created },
  { kind: "ASSIGN", employeeId: people[0], orgId: created },
  { kind: "ASSIGN", employeeId: people[1], orgId: beta },
  { kind: "CLOSE", orgId: alpha },
];
function draft(title: string, extra: Record<string, unknown> = {}) {
  return {
    action: "save",
    requestId: randomUUID(),
    id: null as string | null,
    rowVersion: null as number | null,
    title: `${PREFIX} ${title}`,
    effectiveOn: "2099-01-01",
    reasonId: reasonId as string | null,
    changes: changes() as unknown[],
    ...extra,
  };
}
const target = (action: string, plan: { id: string; rowVersion: number }) => ({
  action,
  requestId: randomUUID(),
  id: plan.id,
  rowVersion: plan.rowVersion,
});

async function audits(actorId: string) {
  const { rows } = await db.query(
    `select action, outcome, count(*)::int as n from audit_events
      where actor_id = $1 and action like 'org.reorganization.%' group by 1, 2`,
    [actorId],
  );
  return Object.fromEntries(
    rows.map((r) => [`${r.action}:${r.outcome}`, r.n]),
  ) as Record<string, number>;
}
function delta(before: Record<string, number>, after: Record<string, number>) {
  return Object.fromEntries(
    Object.entries(after)
      .map(([k, v]) => [k, v - (before[k] ?? 0)])
      .filter(([, v]) => v !== 0),
  );
}

async function today() {
  const { rows } = await db.query(
    `select (clock_timestamp() at time zone 'Asia/Seoul')::date::text as day`,
  );
  return rows[0].day as string;
}

async function purge() {
  const plans = `select id from hr_reorganizations where title like $1`;
  const like = [`${PREFIX} %`];
  await db.query(
    `delete from hr_reorganization_changes where plan_id in (${plans})`,
    like,
  );
  await db.query(`delete from hr_reorganizations where title like $1`, like);
  const orgs = (
    await db.query(`select id from organizations where code like $1`, [
      `${PREFIX}-%`,
    ])
  ).rows.map((r) => r.id as string);
  await db.query(
    `delete from hr_appointments where employee_id in (
       select id from employees where employee_no like $1)`,
    [`${PREFIX}-%`],
  );
  await db.query(`delete from employees where employee_no like $1`, [
    `${PREFIX}-%`,
  ]);
  await db.query(
    `update organizations set manager_employee_id = null, parent_id = null where id = any($1)`,
    [orgs],
  );
  await db.query(`delete from organizations where id = any($1)`, [orgs]);
  await db.query(`delete from hr_basis where kind = 'REASON' and code = $1`, [
    PREFIX,
  ]);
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
  for (const [id, code, name, parentId] of [
    [root, "R", "가상 본부", null],
    [alpha, "A", "가상 알파팀", root],
    [beta, "B", "가상 베타팀", root],
    [child, "C", "가상 하위팀", alpha],
  ] as const)
    await db.query(
      `insert into organizations (id, code, name, parent_id) values ($1, $2, $3, $4)`,
      [id, `${PREFIX}-${code}`, name, parentId],
    );
  for (const [index, id] of people.entries())
    await db.query(
      `insert into employees (id, employee_no, name, org_id, hire_date)
       values ($1, $2, $3, $4, '2020-01-01')`,
      [
        id,
        `${PREFIX}-E${index}`,
        `개편 가상사원${index}`,
        index === 2 ? child : alpha,
      ],
    );
  await db.query(
    `insert into hr_basis (id, kind, code, name) values ($1, 'REASON', $2, '조직개편')`,
    [reasonId, PREFIX],
  );
  hr = await api.as("hr-admin");
  limited = await api.as("org-manager");
  hrId = await actorOf("hr-admin");
  limitedId = await actorOf("org-manager");
});

afterAll(async () => {
  await purge();
});

describe("원본 흐름", () => {
  it("조직개편안을 검토, 예약, 취소하고 기준일별 조직도를 계산한다", async () => {
    const plan = draft("조직개편");
    const limitedBefore = await audits(limitedId);
    expectProblem(await change(limited, plan), 403, "FORBIDDEN", DENIED);
    expectProblem(await readChart(limited), 403, "FORBIDDEN", DENIED);
    expectProblem(await readPlans(limited), 403, "FORBIDDEN", DENIED);
    expect(delta(limitedBefore, await audits(limitedId))).toEqual({
      "org.reorganization.save:DENIED": 1,
    });

    const before = await audits(hrId);
    const first = await change(hr, plan);
    const draftPlan = ok(first);
    expect(draftPlan.rowVersion).toBe(1);
    expect((await change(hr, plan)).body).toEqual(first.body);
    expectProblem(
      await change(hr, { ...plan, title: `${PREFIX} 다른 내용` }),
      409,
      "IDEMPOTENCY_KEY_REUSED",
      REUSED,
    );

    const review = await detail(draftPlan.id);
    expect(review).toMatchObject({
      title: `${PREFIX} 조직개편`,
      effectiveOn: "2099-01-01",
      status: "DRAFT",
      changeCount: 6,
      failure: null,
      rowVersion: 1,
      reasonId,
      issues: [],
    });
    expect(review.changes).toEqual(changes());
    expect(review.diff).toEqual([
      {
        kind: "CREATE",
        target: `${PREFIX}-N / 가상 신설팀`,
        before: "없음",
        after: "가상 베타본부",
      },
      {
        kind: "RENAME",
        target: `${PREFIX}-B / 가상 베타팀`,
        before: "가상 베타팀",
        after: "가상 베타본부",
      },
      {
        kind: "MOVE",
        target: `${PREFIX}-C / 가상 하위팀`,
        before: "가상 알파팀",
        after: "가상 신설팀",
      },
      {
        kind: "ASSIGN",
        target: `${PREFIX}-E0 개편 가상사원0`,
        before: "가상 알파팀",
        after: "가상 신설팀",
      },
      {
        kind: "ASSIGN",
        target: `${PREFIX}-E1 개편 가상사원1`,
        before: "가상 알파팀",
        after: "가상 베타본부",
      },
      {
        kind: "CLOSE",
        target: `${PREFIX}-A / 가상 알파팀`,
        before: "운영",
        after: "폐지",
      },
    ]);
    expect(review.before.some((n) => n.id === alpha)).toBe(true);
    expect(review.after.some((n) => n.id === alpha)).toBe(false);
    const listed = await directory();
    expect(listed.selected).toBeNull();
    expect(listed.plans[0]).toEqual({
      id: draftPlan.id,
      title: `${PREFIX} 조직개편`,
      effectiveOn: "2099-01-01",
      status: "DRAFT",
      changeCount: 6,
      failure: null,
      rowVersion: 1,
    });
    expect(listed.reasons).toContainEqual({ id: reasonId, name: "조직개편" });

    // 사원이 남는 폐지는 확정하지 못한다.
    const invalid = ok(
      await change(
        hr,
        draft("사원이 남는 폐지", {
          changes: [{ kind: "CLOSE", orgId: alpha }],
        }),
      ),
    );
    expect((await detail(invalid.id)).issues).toEqual([
      "하위 부서가 남아 있는 부서는 폐지할 수 없습니다: 가상 알파팀",
      "소속 사원이 남아 있는 부서는 폐지할 수 없습니다: 가상 알파팀 (2명)",
    ]);
    expectInvalid(
      await change(hr, target("confirm", invalid)),
      "하위 부서가 남아 있는 부서는 폐지할 수 없습니다: 가상 알파팀",
    );

    expectProblem(
      await change(
        hr,
        target("confirm", {
          ...draftPlan,
          rowVersion: draftPlan.rowVersion + 1,
        }),
      ),
      409,
      "VERSION_CONFLICT",
      "조직개편안이 변경되었습니다. 다시 조회하세요.",
    );
    const confirm = target("confirm", draftPlan);
    const confirmedRes = await change(hr, confirm);
    const confirmed = ok(confirmedRes);
    expect(confirmed).toEqual({ id: draftPlan.id, rowVersion: 2 });
    expect((await change(hr, confirm)).body).toEqual(confirmedRes.body);
    expectProblem(
      await change(hr, { ...plan, requestId: randomUUID(), ...confirmed }),
      409,
      "CONFLICT",
      "예약하거나 취소한 개편안은 수정할 수 없습니다.",
    );
    expectProblem(
      await change(hr, target("confirm", confirmed)),
      409,
      "CONFLICT",
      "작성 중인 개편안만 예약할 수 있습니다.",
    );

    const beforeDay = await departmentsAt("2098-12-31");
    expect(beforeDay.get(alpha)).toMatchObject({
      directCount: 2,
      totalCount: 3,
    });
    expect(beforeDay.get(child)?.parentId).toBe(alpha);
    expect(beforeDay.has(created)).toBe(false);
    const after = await departmentsAt("2099-01-01");
    expect(after.has(alpha)).toBe(false);
    expect(after.get(beta)).toMatchObject({
      name: "가상 베타본부",
      directCount: 1,
      totalCount: 3,
    });
    expect(after.get(created)).toMatchObject({
      code: `${PREFIX}-N`,
      parentId: beta,
      directCount: 1,
    });
    expect(after.get(child)?.parentId).toBe(created);
    expect(after.get(root)?.totalCount).toBe(3);
    const members = await chart({ asOf: "2099-01-01", orgId: created });
    expect(members.members).toEqual([
      {
        id: people[0],
        employeeNo: `${PREFIX}-E0`,
        name: "개편 가상사원0",
        orgId: created,
      },
    ]);
    expect(
      (await chart({ asOf: "2098-12-31", orgId: alpha })).members.map(
        (m) => m.employeeNo,
      ),
    ).toEqual([`${PREFIX}-E0`, `${PREFIX}-E1`]);
    // 오늘 기준과 과거 기준(발령 이력과 적용한 개편안을 되돌린다) 조직도.
    const current = await chart({});
    expect(current.asOf).toBe(current.today);
    expect(current.members).toEqual([]);
    expect(current.departments.map((n) => n.code)).toEqual(
      [...current.departments.map((n) => n.code)].sort((a, b) =>
        a.localeCompare(b),
      ),
    );
    await chart({ asOf: "2024-01-01" });

    // 같은 부서를 다른 예약에서 바꾸면 겹침으로 거부한다.
    const overlap = ok(
      await change(
        hr,
        draft("겹치는 개편", {
          effectiveOn: "2099-02-01",
          reasonId: null,
          changes: [{ kind: "RENAME", orgId: beta, name: "겹치는 이름" }],
        }),
      ),
    );
    expectProblem(
      await change(hr, target("confirm", overlap)),
      409,
      "CONFLICT",
      `같은 부서나 사원을 바꾸는 다른 예약 개편안이 있습니다: ${PREFIX} 조직개편`,
    );
    // 예약에 포함된 부서는 직접 수정할 수 없다.
    expectProblem(
      await call(hr, "POST", DEPARTMENTS, {
        requestId: randomUUID(),
        id: beta,
        rowVersion: 1,
        code: `${PREFIX}-B`,
        name: "직접 수정",
        parentId: root,
      }),
      409,
      "CONFLICT",
      "조직개편 예약에 포함된 부서는 개편안을 취소하거나 적용한 뒤 변경하세요.",
    );

    const cancel = target("cancel", confirmed);
    const cancelledRes = await change(hr, cancel);
    const cancelled = ok(cancelledRes);
    expect(cancelled).toEqual({ id: draftPlan.id, rowVersion: 3 });
    expect((await change(hr, cancel)).body).toEqual(cancelledRes.body);
    const closed = await detail(draftPlan.id);
    expect(closed).toMatchObject({ status: "CANCELLED", issues: [] });
    expect(closed.before.some((n) => n.id === alpha)).toBe(true);
    expect(closed.after.some((n) => n.id === alpha)).toBe(false);
    expectProblem(
      await change(hr, target("cancel", cancelled)),
      409,
      "CONFLICT",
      "작성 중이거나 예약한 개편안만 취소할 수 있습니다.",
    );
    const restored = await departmentsAt("2099-01-01");
    expect(restored.get(alpha)).toMatchObject({ directCount: 2 });
    expect(restored.has(created)).toBe(false);

    // 같은 내용을 다시 예약하고 효력일이 된 예약은 취소하지 못한다. 적용은 Rust 통합 시험이 본다.
    // 시험 worker가 효력일 도래 예약을 적용하지 않도록 바로 미래로 되돌리고 취소한다.
    const again = ok(await change(hr, draft("조직개편")));
    const reserved = ok(await change(hr, target("confirm", again)));
    const day = await today();
    await db.query(
      `update hr_reorganizations set effective_on = $2 where id = $1`,
      [again.id, day],
    );
    const due = await change(hr, target("cancel", reserved));
    await db.query(
      `update hr_reorganizations set effective_on = '2099-01-01' where id = $1`,
      [again.id],
    );
    expectProblem(
      due,
      409,
      "CONFLICT",
      "효력일이 된 개편안은 취소할 수 없습니다.",
    );
    ok(await change(hr, target("cancel", reserved)));

    expect(delta(before, await audits(hrId))).toEqual({
      "org.reorganization.save:SUCCESS": 4,
      "org.reorganization.save:FAILED": 2,
      "org.reorganization.confirm:SUCCESS": 2,
      "org.reorganization.confirm:FAILED": 4,
      "org.reorganization.cancel:SUCCESS": 2,
      "org.reorganization.cancel:FAILED": 2,
    });
    const { rows } = await db.query(
      `select action, subject_ids, changed_fields from audit_events
        where actor_id = $1 and outcome = 'SUCCESS' and subject_ids ? $2
        order by occurred_at, id`,
      [hrId, draftPlan.id],
    );
    expect(rows).toEqual([
      {
        action: "org.reorganization.save",
        subject_ids: [draftPlan.id],
        changed_fields: ["title", "effectiveOn", "reasonId", "changes"],
      },
      {
        action: "org.reorganization.confirm",
        subject_ids: [draftPlan.id],
        changed_fields: ["status"],
      },
      {
        action: "org.reorganization.cancel",
        subject_ids: [draftPlan.id],
        changed_fields: ["status"],
      },
    ]);
  });
});

describe("오류", () => {
  it("요청 출처, JSON, 인증을 본문과 조회 조건 검사보다 먼저 확인한다", async () => {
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
      await readChart(api.anonymous(), "asOf=x"),
      await readPlans(api.anonymous(), "id=x"),
    ])
      expectProblem(res, 401, "UNAUTHENTICATED", "로그인이 필요합니다");
  });

  it("조회 조건 오류는 권한 확인 전 422다", async () => {
    for (const query of [
      "asOf=2026-02-30",
      "asOf=20260101",
      "asOf=",
      "orgId=x",
      `orgId=${root}&page=1`,
      "asOf=2026-01-01&asOf=bad",
    ]) {
      expectInvalid(await readChart(hr, query), BAD_CHART);
      expectInvalid(await readChart(limited, query), BAD_CHART);
    }
    for (const query of ["id=x", "id=", `id=${root}&page=1`, "page=1"]) {
      expectInvalid(await readPlans(hr, query), BAD_PLAN_QUERY);
      expectInvalid(await readPlans(limited, query), BAD_PLAN_QUERY);
    }
    // 같은 이름이 여러 번 오면 마지막 값을 쓴다.
    expect((await chart({ asOf: "2099-01-01" })).asOf).toBe("2099-01-01");
    const res = await readChart(hr, "asOf=bad&asOf=2026-01-01");
    expect(chartSchema.parse(res.body).asOf).toBe("2026-01-01");
    expectProblem(
      await readPlans(hr, `id=${randomUUID()}`),
      404,
      "NOT_FOUND",
      MISSING,
    );
  });

  it("본문 오류는 권한 확인 전 details 없는 422이고 감사를 남기지 않는다", async () => {
    const id = "11111111-1111-4111-8111-111111111111";
    const base = draft("오류");
    const create = changes()[0];
    const bodies: unknown[] = [
      null,
      [],
      {},
      { action: "nope" },
      { ...base, action: undefined },
      { ...base, id: undefined },
      { ...base, rowVersion: undefined },
      { ...base, reasonId: undefined },
      { ...base, title: "   " },
      { ...base, title: "가".repeat(121) },
      { ...base, effectiveOn: "2099-02-30" },
      { ...base, effectiveOn: "20990101" },
      { ...base, rowVersion: 0 },
      { ...base, rowVersion: 1.5 },
      { ...base, id: "x" },
      { ...base, requestId: "x" },
      { ...base, reasonId: "x" },
      { ...base, memo: "버림" },
      { ...base, changes: null },
      { ...base, changes: Array.from({ length: 201 }, () => create) },
      { ...base, changes: [{ kind: "NOPE", orgId: id }] },
      { ...base, changes: [{ ...create, code: "apirg-x" }] },
      { ...base, changes: [{ ...create, code: "A".repeat(21) }] },
      { ...base, changes: [{ ...create, name: " " }] },
      { ...base, changes: [{ ...create, parentId: undefined }] },
      { ...base, changes: [{ ...create, memo: 1 }] },
      { ...base, changes: [{ kind: "RENAME", orgId: id }] },
      { ...base, changes: [{ kind: "MOVE", orgId: id }] },
      { ...base, changes: [{ kind: "CLOSE", orgId: "x" }] },
      { ...base, changes: [{ kind: "ASSIGN", employeeId: id }] },
      { action: "confirm", requestId: id, id, rowVersion: null },
      { action: "confirm", requestId: id, id: null, rowVersion: 1 },
      { action: "cancel", requestId: id, id, rowVersion: 1, title: "x" },
      { action: "cancel", requestId: id, id },
    ];
    const audited = [await audits(hrId), await audits(limitedId)];
    for (const body of bodies) {
      expectInvalid(await change(hr, body));
      expectInvalid(await change(limited, body));
    }
    expectInvalid(await change(hr, new RawBody('{"action":')));
    expect([await audits(hrId), await audits(limitedId)]).toEqual(audited);
  });

  it("업무 오류는 TS와 같은 상태와 문구이고 실패 감사를 남긴다", async () => {
    const before = await audits(hrId);
    expectProblem(
      await change(
        hr,
        draft("없는 개편안", { id: randomUUID(), rowVersion: 1 }),
      ),
      404,
      "NOT_FOUND",
      MISSING,
    );
    expectProblem(
      await change(hr, target("confirm", { id: randomUUID(), rowVersion: 1 })),
      404,
      "NOT_FOUND",
      MISSING,
    );
    expectInvalid(
      await change(hr, draft("없는 사유", { reasonId: randomUUID() })),
      "발령 사유를 다시 선택하세요.",
    );
    const empty = ok(await change(hr, draft("빈 개편안", { changes: [] })));
    expectInvalid(
      await change(hr, target("confirm", empty)),
      "변경 내용을 추가하세요.",
    );
    const noReason = ok(
      await change(
        hr,
        draft("사유 없는 이동", {
          reasonId: null,
          changes: [{ kind: "ASSIGN", employeeId: people[2], orgId: beta }],
        }),
      ),
    );
    expectInvalid(
      await change(hr, target("confirm", noReason)),
      "사원 이동에는 발령 사유를 선택하세요.",
    );
    // 오늘 이전 효력일은 검토 결과 첫 줄에 안내하고 확정하지 않는다.
    const past = ok(
      await change(
        hr,
        draft("지난 효력일", {
          effectiveOn: "2020-01-01",
          changes: [{ kind: "RENAME", orgId: root, name: "지난 이름" }],
        }),
      ),
    );
    expect((await detail(past.id)).issues).toEqual([
      "효력일은 내일 이후로 지정하세요.",
    ]);
    expectInvalid(
      await change(hr, target("confirm", past)),
      "효력일은 내일 이후로 지정하세요.",
    );
    // 검증 실패 사유를 한 개편안 안에서 모두 보여 준다.
    const broken = ok(
      await change(
        hr,
        draft("검증 실패", {
          changes: [
            {
              kind: "CREATE",
              orgId: randomUUID(),
              code: `${PREFIX}-A`,
              name: "중복 코드",
              parentId: null,
            },
            { kind: "RENAME", orgId: beta, name: "가상 베타팀" },
            { kind: "MOVE", orgId: root, parentId: child },
            { kind: "ASSIGN", employeeId: people[2], orgId: child },
            { kind: "ASSIGN", employeeId: randomUUID(), orgId: beta },
          ],
        }),
      ),
    );
    const issues = (await detail(broken.id)).issues;
    expect(issues[0]).toBe(`이미 사용 중인 부서 코드입니다: ${PREFIX}-A`);
    expect(issues).toContain("현재와 같은 부서 이름입니다: 가상 베타팀");
    expect(issues).toContain(
      `현재와 같은 부서로 이동할 수 없습니다: ${PREFIX}-E2 개편 가상사원2`,
    );
    expect(
      issues.some((i) => i.startsWith("이동할 사원을 찾을 수 없습니다: ")),
    ).toBe(true);
    const cycle = ok(
      await change(
        hr,
        draft("순환", {
          changes: [{ kind: "MOVE", orgId: root, parentId: child }],
        }),
      ),
    );
    expect((await detail(cycle.id)).issues).toEqual([
      "부서 계층이 순환합니다: 가상 본부",
    ]);
    const duplicate = ok(
      await change(
        hr,
        draft("중복 변경", {
          changes: [
            { kind: "CLOSE", orgId: child },
            { kind: "CLOSE", orgId: child },
          ],
        }),
      ),
    );
    expect((await detail(duplicate.id)).issues).toEqual([
      "같은 대상의 같은 변경을 한 개편안에 두 번 넣을 수 없습니다.",
    ]);
    // 작성 중인 개편안은 효력일 검사 없이 취소한다.
    ok(await change(hr, target("cancel", empty)));
    expect(delta(before, await audits(hrId))).toEqual({
      "org.reorganization.save:SUCCESS": 6,
      "org.reorganization.save:DENIED": 1,
      "org.reorganization.save:FAILED": 1,
      "org.reorganization.confirm:DENIED": 1,
      "org.reorganization.confirm:FAILED": 3,
      "org.reorganization.cancel:SUCCESS": 1,
    });
  });
});

// 모듈 계획 0.6절 멱등 사례. org.reorganization.*의 해시 입력은 reorganizationCommand.safeParse(body).data
// 전체다(reorganization.ts:429-442). save: (1) id, rowVersion, reasonId, changes[].parentId는 nullable 필수라
// 생략은 422이고 null은 그대로 해시에 들어간다. (2) changes는 정렬하지 않아 순서를 바꾸면 409다. (3) .default()는
// 없다. (4) title, changes[].name, changes[].code의 .trim()은 같은 해시다. (5) changes 원소의 키 순서는 Zod shape
// 순서로 다시 쓰여 같은 해시다. confirm, cancel: (1)(2)(3)(4)(5) 해당 필드가 없고 키 순서만 같은 해시, 대문자 id는
// 다른 해시다. 정의 밖 키는 strictObject라 422다. (6) Next와 Rust 동시 요청은 command-handoff.test.ts가 본다.
describe("멱등 (0.6)", () => {
  async function storedHash(operation: string, requestId: string) {
    const { rows } = await db.query(
      `select payload_hash from command_results
        where actor_id = $1 and operation = $2 and idempotency_key = $3`,
      [hrId, operation, requestId],
    );
    return rows.map((r) => r.payload_hash as string);
  }
  const digest = (body: unknown) =>
    createHash("sha256")
      .update(JSON.stringify(reorganizationCommand.parse(body)))
      .digest("hex");

  it("org.reorganization.save: 같은 해시는 저장 결과, 다른 해시는 409", async () => {
    const body = draft("멱등 저장", {
      changes: [
        {
          kind: "CREATE",
          orgId: randomUUID(),
          code: `${PREFIX}-I`,
          name: "멱등 신설팀",
          parentId: null,
        },
        { kind: "RENAME", orgId: child, name: "멱등 이름" },
      ],
    });
    const before = await audits(hrId);
    const first = await change(hr, body);
    ok(first);
    expect(await storedHash("org.reorganization.save", body.requestId)).toEqual(
      [digest(body)],
    );
    const [create, rename] = body.changes as Record<string, unknown>[];
    const { action, requestId, id, rowVersion, title, effectiveOn, reasonId } =
      body;
    for (const same of [
      {
        ...body,
        title: `  ${title}\t`,
        changes: [
          { ...create, code: ` ${create.code} `, name: `\n${create.name} ` },
          { ...rename, name: ` ${rename.name}` },
        ],
      },
      {
        changes: [
          {
            parentId: create.parentId,
            name: create.name,
            code: create.code,
            orgId: create.orgId,
            kind: create.kind,
          },
          { name: rename.name, orgId: rename.orgId, kind: rename.kind },
        ],
        reasonId,
        effectiveOn,
        title,
        rowVersion,
        id,
        requestId,
        action,
      },
    ])
      expect((await change(hr, same)).body).toEqual(first.body);
    for (const other of [
      { ...body, changes: [rename, create] },
      { ...body, reasonId: null },
      { ...body, changes: [{ ...create, parentId: root }, rename] },
      { ...body, changes: [create] },
    ])
      expectProblem(
        await change(hr, other),
        409,
        "IDEMPOTENCY_KEY_REUSED",
        REUSED,
      );
    for (const invalid of [
      { ...body, reasonId: undefined },
      { ...body, changes: [{ ...create, parentId: undefined }, rename] },
      { ...body, memo: "버림" },
    ])
      expectInvalid(await change(hr, invalid));
    expect(delta(before, await audits(hrId))).toEqual({
      "org.reorganization.save:SUCCESS": 1,
      "org.reorganization.save:FAILED": 4,
    });
  });

  for (const action of ["confirm", "cancel"] as const)
    it(`org.reorganization.${action}: 같은 해시는 저장 결과, 다른 해시는 409`, async () => {
      const plan = ok(
        await change(
          hr,
          draft(`멱등 ${action}`, {
            changes: [
              {
                kind: "CREATE",
                orgId: randomUUID(),
                code: `${PREFIX}-${action === "confirm" ? "K" : "L"}`,
                name: "멱등 예약팀",
                parentId: null,
              },
            ],
          }),
        ),
      );
      const operation = `org.reorganization.${action}`;
      const body = target(action, plan);
      const before = await audits(hrId);
      const first = await change(hr, body);
      expect(ok(first)).toEqual({ id: plan.id, rowVersion: 2 });
      expect(await storedHash(operation, body.requestId)).toEqual([
        digest(body),
      ]);
      expect(
        (
          await change(hr, {
            rowVersion: body.rowVersion,
            id: body.id,
            requestId: body.requestId,
            action,
          })
        ).body,
      ).toEqual(first.body);
      for (const other of [
        { ...body, id: body.id.toUpperCase() },
        { ...body, rowVersion: 2 },
      ])
        expectProblem(
          await change(hr, other),
          409,
          "IDEMPOTENCY_KEY_REUSED",
          REUSED,
        );
      expectInvalid(await change(hr, { ...body, memo: "버림" }));
      // 대문자 요청 ID는 다른 키라 다시 실행하고 이미 바뀐 행 버전이라 409다.
      expectProblem(
        await change(hr, { ...body, requestId: body.requestId.toUpperCase() }),
        409,
        "VERSION_CONFLICT",
        "조직개편안이 변경되었습니다. 다시 조회하세요.",
      );
      expect(delta(before, await audits(hrId))).toEqual({
        [`${operation}:SUCCESS`]: 1,
        [`${operation}:FAILED`]: 3,
      });
    });
});
