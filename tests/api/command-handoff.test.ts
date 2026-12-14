import { createHash, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { projectCommand } from "../../packages/contracts/projects";
import {
  api,
  type ApiResponse,
  type Client,
  db,
  expectUpstream,
} from "./harness";
import upstreams from "./upstreams.json";

// 멱등 명령 인계(모듈 계획 0.6절 (6)). 전환 중에는 같은 요청 ID가 Next와 Rust를 오갈 수 있다.
// Next가 처리한 요청을 Rust에 다시 보내면 저장 결과를 그대로 돌려주고, 같은 요청을 동시에 보내도
// 업무 행 변경과 성공 감사는 Next 단독 실행에서 기록한 건수와 같아야 한다.
// 쓰기 모듈 Task마다 operation 사례를 이 파일에 더한다. Rust 쪽 사례는 그 모듈 경로가
// upstreams.json에서 rust일 때만 실행한다(파일럿 projects는 Task 3.1에서 전환).

const ORG_A = "11111111-1111-4111-8111-111111111111";
const OWNER = "00000000-0000-4000-8000-000000000001";
const WORKER = "00000000-0000-4000-8000-000000000002";
const PATH = "/api/projects";
const ROUNDS = 20;
type Side = "next" | "rust";

const routes: Record<string, string> = upstreams.routes;
const onRust = (path: string) => routes[path] === "rust";

const created = z.object({ id: z.uuid() }).strict();
const problem = z
  .object({ code: z.string(), message: z.string(), correlationId: z.uuid() })
  .strict();

let manager: Client;
let actorId: string;

function post(side: Side, body: unknown) {
  return api.via(side, manager).request("POST", PATH, body);
}

// operation 하나의 업무 효과. 행 수와 행 버전 합, 성공 감사, 저장 결과 수.
async function effects(operation: string) {
  const { rows } = await db.query(
    `select
       (select count(*) from projects where created_by = $1)::int as projects,
       (select count(*) from project_tasks where created_by = $1)::int as tasks,
       (select coalesce(sum(row_version), 0) from project_tasks where created_by = $1)::int as versions,
       (select count(*) from project_time_entries where created_by = $1)::int as times,
       (select count(*) from audit_events
          where actor_id = $1 and action = $2 and outcome = 'SUCCESS')::int as audits,
       (select count(*) from command_results
          where actor_id = $1 and operation = $2)::int as results`,
    [actorId, operation],
  );
  return rows[0] as Record<string, number>;
}
function delta(before: Record<string, number>, after: Record<string, number>) {
  return Object.fromEntries(
    Object.entries(after).map(([k, v]) => [k, v - (before[k] ?? 0)]),
  );
}

async function storedHash(operation: string, requestId: string) {
  const { rows } = await db.query(
    `select payload_hash from command_results
      where actor_id = $1 and operation = $2 and idempotency_key = $3`,
    [actorId, operation, requestId],
  );
  return rows[0]?.payload_hash as string | undefined;
}

// 응답의 상태와 본문만 비교한다(correlationId는 요청마다 다르다).
function outcome(res: ApiResponse) {
  if (res.status === 200) return { status: 200, body: created.parse(res.body) };
  const { code, message } = problem.parse(res.body);
  return { status: res.status, body: { code, message } };
}

async function create(body: Record<string, unknown>) {
  const res = await post("next", body);
  expect(res.status).toBe(200);
  return created.parse(res.body).id;
}

let projectId: string;
async function newTask() {
  return create({
    action: "task",
    requestId: randomUUID(),
    orgId: ORG_A,
    projectId,
    title: "인계 시험 작업",
    ownerId: OWNER,
  });
}
async function doingTask() {
  const taskId = await newTask();
  await create({
    action: "status",
    requestId: randomUUID(),
    orgId: ORG_A,
    taskId,
    rowVersion: 1,
    status: "DOING",
  });
  return taskId;
}

// operation마다 요청 ID를 받아 본문을 만드는 준비 함수와, 같은 요청 ID로 보낼 다른 본문.
type Case = {
  operation: string;
  prepare: () => Promise<(requestId: string) => Record<string, unknown>>;
  changed: (body: Record<string, unknown>) => Record<string, unknown>;
};
const today = new Date().toISOString().slice(0, 10);
const cases: Case[] = [
  {
    operation: "projects.project",
    prepare: async () => (requestId) => ({
      action: "project",
      requestId,
      orgId: ORG_A,
      title: "  인계 시험 프로젝트  ",
      ownerId: OWNER,
      budget: "100000",
    }),
    changed: (body) => ({ ...body, budget: "200000" }),
  },
  {
    operation: "projects.task",
    prepare: async () => (requestId) => ({
      action: "task",
      requestId,
      orgId: ORG_A,
      projectId,
      title: "인계 시험 작업",
      ownerId: OWNER,
    }),
    changed: (body) => ({ ...body, title: "다른 작업" }),
  },
  {
    operation: "projects.status",
    // 요청마다 TODO 상태의 새 작업이 필요하다.
    prepare: async () => {
      const taskId = await newTask();
      return (requestId) => ({
        action: "status",
        requestId,
        orgId: ORG_A,
        taskId,
        rowVersion: 1,
        status: "DOING",
      });
    },
    changed: (body) => ({ ...body, status: "DONE" }),
  },
  {
    operation: "projects.time",
    prepare: async () => {
      const taskId = await doingTask();
      return (requestId) => ({
        action: "time",
        requestId,
        orgId: ORG_A,
        taskId,
        employeeId: WORKER,
        date: today,
        minutes: 45,
        hourlyRate: "40001",
      });
    },
    changed: (body) => ({ ...body, minutes: 30 }),
  },
];

// Next 단독 실행에서 기록한 operation별 업무 효과와 동시 요청 응답 상태.
const baseline = new Map<
  string,
  { effect: Record<string, number>; statuses: number[] }
>();

beforeAll(async () => {
  const username = `handoff-${randomUUID().slice(0, 8)}`;
  manager = await api.createUser({
    username,
    role: "SALES_MANAGER",
    orgId: ORG_A,
    dataScope: "ORG",
  });
  const { rows } = await db.query(
    `select id from app_users where issuer = 'local-password' and subject = $1`,
    [username],
  );
  actorId = rows[0].id;
  projectId = await create({
    action: "project",
    requestId: randomUUID(),
    orgId: ORG_A,
    title: "인계 시험 기준 프로젝트",
    ownerId: OWNER,
    budget: "1000",
  });
});

afterAll(async () => {
  if (actorId) {
    await db.query(`delete from project_time_entries where created_by = $1`, [
      actorId,
    ]);
    await db.query(`delete from project_tasks where created_by = $1`, [
      actorId,
    ]);
    await db.query(`delete from projects where created_by = $1`, [actorId]);
    await db.query(`delete from command_results where actor_id = $1`, [
      actorId,
    ]);
  }
  await api.cleanup();
});

describe("Next 단독 기준", () => {
  for (const c of cases)
    it(`${c.operation}: 재전송, 동시 요청, 다른 본문`, async () => {
      // 1회 실행의 업무 효과와 TS가 저장한 해시(= sha256(JSON.stringify(Zod 파싱 결과))).
      const single = await c.prepare();
      const requestId = randomUUID();
      const before = await effects(c.operation);
      const first = await post("next", single(requestId));
      expect(first.status).toBe(200);
      const effect = delta(before, await effects(c.operation));
      expect(effect.audits).toBe(1);
      expect(effect.results).toBe(1);
      expect(await storedHash(c.operation, requestId)).toBe(
        createHash("sha256")
          .update(JSON.stringify(projectCommand.parse(single(requestId))))
          .digest("hex"),
      );
      const again = await post("next", single(requestId));
      expect(outcome(again)).toEqual(outcome(first));
      expect(delta(before, await effects(c.operation))).toEqual(effect);

      // Next끼리 동시 요청: actor 잠금으로 직렬화되어 둘 다 같은 성공 응답이다.
      const pair = await c.prepare();
      const pairId = randomUUID();
      const pairBefore = await effects(c.operation);
      const [a, b] = await Promise.all([
        post("next", pair(pairId)),
        post("next", pair(pairId)),
      ]);
      expect(outcome(a)).toEqual(outcome(b));
      expect(delta(pairBefore, await effects(c.operation))).toEqual(effect);
      baseline.set(c.operation, { effect, statuses: [a.status, b.status] });

      const reused = await post("next", c.changed(single(requestId)));
      expect(reused.status).toBe(409);
      expect(outcome(reused).body).toEqual({
        code: "IDEMPOTENCY_KEY_REUSED",
        message: "같은 요청 ID의 내용이 다릅니다.",
      });
    });

  // TS는 z.uuid()가 받는 대문자 요청 ID를 원문 그대로 키에 저장한다.
  it("대문자 요청 ID는 원문 그대로 키가 된다", async () => {
    const body = await cases[0].prepare();
    const requestId = randomUUID().toUpperCase();
    const first = await post("next", body(requestId));
    expect(first.status).toBe(200);
    const { rows } = await db.query(
      `select idempotency_key from command_results
        where actor_id = $1 and operation = 'projects.project' and upper(idempotency_key) = $2`,
      [actorId, requestId],
    );
    expect(rows.map((r) => r.idempotency_key)).toEqual([requestId]);
    expect(outcome(await post("next", body(requestId)))).toEqual(
      outcome(first),
    );
  });
});

describe.skipIf(!onRust(PATH))(
  "Next와 Rust 인계 (projects가 rust일 때)",
  () => {
    it("Caddy가 /api/projects를 rust로 보낸다", async () => {
      const res = await manager.request("GET", `${PATH}?orgId=${ORG_A}`);
      expect(res.status).toBe(200);
      expectUpstream(res, PATH);
    });

    it("Next가 저장한 대문자 요청 ID를 Rust가 그대로 찾는다", async () => {
      const { effect } = baseline.get("projects.project") ?? {};
      expect(effect).toBeDefined();
      const body = await cases[0].prepare();
      const requestId = randomUUID().toUpperCase();
      const before = await effects("projects.project");
      const first = await post("next", body(requestId));
      const replay = await post("rust", body(requestId));
      expect(outcome(replay)).toEqual(outcome(first));
      expect(delta(before, await effects("projects.project"))).toEqual(effect);
    });

    for (const c of cases) {
      it(`${c.operation}: Next가 처리한 요청 ID를 Rust에 재전송`, async () => {
        const { effect } = baseline.get(c.operation) ?? {};
        expect(effect).toBeDefined();
        const body = await c.prepare();
        const requestId = randomUUID();
        const before = await effects(c.operation);
        const first = await post("next", body(requestId));
        const replay = await post("rust", body(requestId));
        expect(outcome(replay)).toEqual(outcome(first));
        expect(delta(before, await effects(c.operation))).toEqual(effect);

        const reused = await post("rust", c.changed(body(requestId)));
        expect(reused.status).toBe(409);
        expect(outcome(reused).body).toEqual({
          code: "IDEMPOTENCY_KEY_REUSED",
          message: "같은 요청 ID의 내용이 다릅니다.",
        });
      });

      it(`${c.operation}: 같은 요청을 Next와 Rust에 동시에 ${ROUNDS}회`, async () => {
        const recorded = baseline.get(c.operation);
        expect(recorded).toBeDefined();
        for (let round = 0; round < ROUNDS; round++) {
          const body = await c.prepare();
          const requestId = randomUUID();
          const before = await effects(c.operation);
          const [a, b] = await Promise.all([
            post("next", body(requestId)),
            post("rust", body(requestId)),
          ]);
          expect(recorded?.statuses).toContain(a.status);
          expect(recorded?.statuses).toContain(b.status);
          expect(outcome(a)).toEqual(outcome(b));
          expect(delta(before, await effects(c.operation))).toEqual(
            recorded?.effect,
          );
        }
      }, 120_000);
    }
  },
);
