import { createHash, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { chatCommand } from "../../packages/contracts/chat";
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

// 메일 보내기(mail/service.ts sendMail). command_results 대신 sent_mail(owner_id, request_id)가 멱등 키다.
// 다른 내용은 409 IDEMPOTENCY_KEY_REUSED "같은 요청 ID의 메일 내용이 다릅니다."이고, 동시 재전송은 actor
// 잠금으로 직렬화되어 한 건만 SMTP로 보낸다. 늦게 온 쪽은 저장된 행을 돌려주므로 state가 submitting이거나
// accepted일 수 있다(mail/service.ts:122). 받는 사람은 다른 시험이 읽지 않는 시험 사서함이다.
const MAIL_PATH = "/api/mail";
const MAIL_SENDER = "education-reviewer";
const mailRow = z
  .object({
    id: z.uuid(),
    subject: z.string(),
    date: z.string(),
    address: z.string(),
    state: z.enum(["submitting", "accepted", "failed", "unknown"]),
  })
  .strict();
let mailer: Client;
let mailerId: string;
const mailRequests: string[] = [];
const mailStates = new Set<string>();

function mailBody(requestId: string) {
  mailRequests.push(requestId);
  return {
    requestId,
    recipient: "partner@partner.example.test",
    subject: "인계 시험 메일 " + requestId,
    body: "요청 ID 인계 시험",
  };
}
function sendMail(side: Side, body: unknown) {
  return api.via(side, mailer).request("POST", MAIL_PATH, body);
}
// 발신 행 수, 그 행의 성공 감사 수, 최종 상태.
async function mailEffects(requestId: string) {
  const { rows } = await db.query(
    `select m.id, m.state,
            (select count(*) from audit_events a
              where a.action = 'mail.send' and a.outcome = 'SUCCESS'
                and a.subject_ids @> jsonb_build_array(m.id::text))::int as audits
       from sent_mail m where m.owner_id = $1 and m.request_id = $2`,
    [mailerId, requestId],
  );
  return rows.map((r) => ({ state: r.state, audits: r.audits }));
}
const once = [{ state: "accepted", audits: 1 }];
function mailOutcome(res: ApiResponse) {
  if (res.status !== 200) return outcome(res);
  const { state, ...rest } = mailRow.parse(res.body);
  mailStates.add(state);
  return { status: 200, body: rest };
}

describe("mail.send: sent_mail 요청 ID", () => {
  beforeAll(async () => {
    mailer = await api.as(MAIL_SENDER);
    const { rows } = await db.query(
      `select id from app_users where issuer = 'local-password' and subject = $1`,
      [MAIL_SENDER],
    );
    mailerId = rows[0].id;
  });
  afterAll(async () => {
    await db.query(
      `delete from sent_mail where owner_id = $1 and request_id = any($2::uuid[])`,
      [mailerId, mailRequests],
    );
  });

  it("Next 단독: 재전송, 동시 요청, 다른 본문", async () => {
    const body = mailBody(randomUUID());
    const first = await sendMail("next", body);
    expect(first.status).toBe(200);
    expect(mailRow.parse(first.body).state).toBe("accepted");
    const again = await sendMail("next", body);
    expect(mailOutcome(again)).toEqual(mailOutcome(first));
    expect(await mailEffects(body.requestId)).toEqual(once);

    const pair = mailBody(randomUUID());
    const [a, b] = await Promise.all([
      sendMail("next", pair),
      sendMail("next", pair),
    ]);
    expect(mailOutcome(a)).toEqual(mailOutcome(b));
    expect(await mailEffects(pair.requestId)).toEqual(once);

    const reused = await sendMail("next", { ...body, subject: "다른 제목" });
    expect(outcome(reused)).toEqual({
      status: 409,
      body: {
        code: "IDEMPOTENCY_KEY_REUSED",
        message: "같은 요청 ID의 메일 내용이 다릅니다.",
      },
    });
  });

  describe.skipIf(!onRust(MAIL_PATH))(
    "Next와 Rust 인계 (mail이 rust일 때)",
    () => {
      it("Next가 보낸 요청 ID를 Rust에 재전송하면 저장된 행을 돌려준다", async () => {
        const body = mailBody(randomUUID().toUpperCase());
        const first = await sendMail("next", body);
        const replay = await sendMail("rust", body);
        expect(replay.status).toBe(200);
        expect(mailRow.parse(replay.body)).toEqual(mailRow.parse(first.body));
        expect(await mailEffects(body.requestId)).toEqual(once);
        const reused = await sendMail("rust", { ...body, body: "다른 본문" });
        expect(outcome(reused)).toEqual({
          status: 409,
          body: {
            code: "IDEMPOTENCY_KEY_REUSED",
            message: "같은 요청 ID의 메일 내용이 다릅니다.",
          },
        });
      });

      it(`같은 요청을 Next와 Rust에 동시에 ${ROUNDS}회`, async () => {
        for (let round = 0; round < ROUNDS; round++) {
          const body = mailBody(randomUUID());
          const [a, b] = await Promise.all([
            sendMail("next", body),
            sendMail("rust", body),
          ]);
          expect(mailOutcome(a)).toEqual(mailOutcome(b));
          expect(await mailEffects(body.requestId)).toEqual(once);
        }
        expect(
          [...mailStates].every((s) => ["submitting", "accepted"].includes(s)),
        ).toBe(true);
      }, 120_000);
    },
  );
});

// 채팅 명령(chat/service.ts changeChat). command_results 인라인 멱등이다. 해시는 sha256(JSON.stringify(
// [재조회 employeeId, chatCommand.parse(body)]))이고, 다른 본문은 409 CONFLICT "이미 사용한 요청 ID입니다."다.
// 같은 계정의 동시 요청은 app_users FOR UPDATE 행 잠금으로 직렬화되어 늦은 쪽이 저장 결과를 돌려준다.
// 시험 전용 조직, 직원 세 명, 계정 하나(HR_ADMIN, 보관 설정 권한)를 만든다.
const CHAT_PATH = "/api/chat";
const CHAT_TAG = "chat36h";
const CHAT_USER = "api-handoff-chat";
const chatReply = z
  .object({
    roomId: z.uuid().optional(),
    seq: z.number().int().optional(),
    days: z.number().int().optional(),
    version: z.number().int().optional(),
  })
  .strict();
let chatter: Client;
let chatterId: string;
let chatPeople: string[] = [];
let chatRetention: { days: number; version: number; expired_through: Date };

function chatPost(side: Side, body: unknown) {
  return api.via(side, chatter).request("POST", CHAT_PATH, body);
}
function chatOutcome(res: ApiResponse) {
  if (res.status === 200)
    return { status: 200, body: chatReply.parse(res.body) };
  return outcome(res);
}
async function chatEffects(operation: string) {
  const { rows } = await db.query(
    `select
       (select count(*) from chat_members where employee_id = $3)::int as rooms,
       (select count(*) from chat_members m
          where m.room_id in (select room_id from chat_members where employee_id = $3))::int as members,
       (select count(*) from chat_messages where sender_id = $3)::int as messages,
       (select coalesce(sum(notification_version), 0) from chat_members where employee_id = $3)::int as notifications,
       (select version from chat_retention where id = 1)::int as retention,
       (select count(*) from audit_events
          where actor_id = $1 and action = $2 and outcome = 'SUCCESS')::int as audits,
       (select count(*) from command_results
          where actor_id = $1 and operation = $2)::int as results`,
    [chatterId, operation, chatPeople[0]],
  );
  return rows[0] as Record<string, number>;
}
async function chatRoom() {
  const res = await chatPost("next", {
    action: "create",
    requestId: randomUUID(),
    title: "인계 기준 방",
    employeeIds: [chatPeople[1]],
  });
  expect(res.status).toBe(200);
  return chatReply.parse(res.body).roomId!;
}
async function chatCleanup() {
  await db.query(
    `delete from chat_rooms where id in (
       select m.room_id from chat_members m join employees e on e.id = m.employee_id
        where e.employee_no like $1)`,
    [`${CHAT_TAG}%`],
  );
  await db.query(
    `delete from command_results where actor_id in (
       select id from app_users where issuer = 'local-password' and subject = $1)`,
    [CHAT_USER],
  );
  await db.query(
    `delete from app_users where issuer = 'local-password' and subject = $1`,
    [CHAT_USER],
  );
  await db.query(`delete from "user" where username = $1`, [CHAT_USER]);
  await db.query(`delete from employees where employee_no like $1`, [
    `${CHAT_TAG}%`,
  ]);
  await db.query(`delete from organizations where code = $1`, [
    CHAT_TAG.toUpperCase(),
  ]);
}
const chatCases: Case[] = [
  {
    operation: "chat.create",
    prepare: async () => (requestId) => ({
      action: "create",
      requestId,
      title: " 인계 시험 방 ",
      employeeIds: [chatPeople[2], chatPeople[1]],
    }),
    changed: (body) => ({ ...body, title: "다른 방" }),
  },
  {
    operation: "chat.invite",
    prepare: async () => {
      const roomId = await chatRoom();
      return (requestId) => ({
        action: "invite",
        requestId,
        roomId,
        employeeIds: [chatPeople[2]],
        history: "all",
      });
    },
    changed: (body) => ({ ...body, history: "sinceInvite" }),
  },
  {
    operation: "chat.send",
    prepare: async () => {
      const roomId = await chatRoom();
      return (requestId) => ({
        action: "send",
        requestId,
        roomId,
        body: "인계 시험 메시지",
      });
    },
    changed: (body) => ({ ...body, body: "다른 메시지" }),
  },
  {
    operation: "chat.notifications",
    prepare: async () => {
      const roomId = await chatRoom();
      return (requestId) => ({
        action: "notifications",
        roomId,
        requestId,
        mode: "mentions",
        version: 1,
      });
    },
    changed: (body) => ({ ...body, mode: "off" }),
  },
  {
    operation: "chat.retention",
    // 요청마다 현재 보관 설정 버전이 필요하다. 일수는 0으로 두어 다른 시험의 대화를 가리지 않는다.
    prepare: async () => {
      const { rows } = await db.query(
        `select version from chat_retention where id = 1`,
      );
      const version = rows[0].version as number;
      return (requestId) => ({
        action: "retention",
        requestId,
        days: 0,
        version,
      });
    },
    changed: (body) => ({ ...body, days: 30 }),
  },
];
const chatBaseline = new Map<
  string,
  { effect: Record<string, number>; statuses: number[] }
>();

describe("chat: command_results 인라인 요청 ID", () => {
  beforeAll(async () => {
    await chatCleanup();
    chatRetention = (
      await db.query(
        `select days, version, expired_through from chat_retention where id = 1`,
      )
    ).rows[0];
    const org = randomUUID();
    await db.query(
      `insert into organizations (id, code, name) values ($1, $2, '인계 채팅 조직')`,
      [org, CHAT_TAG.toUpperCase()],
    );
    chatPeople = [0, 1, 2].map(() => randomUUID());
    for (const [i, id] of chatPeople.entries())
      await db.query(
        `insert into employees (id, employee_no, name, org_id, hire_date, email)
         values ($1, $2, $3, $4, '2026-01-01', $5)`,
        [
          id,
          `${CHAT_TAG}${i}`,
          `인계채팅${i}`,
          org,
          `${CHAT_TAG}${i}@example.invalid`,
        ],
      );
    chatter = await api.createUser({
      username: CHAT_USER,
      role: "HR_ADMIN",
      orgId: org,
      dataScope: "SELF",
      employeeId: chatPeople[0],
    });
    // 나머지 두 직원도 채팅 계정이 있어야 초대할 수 있다(로그인은 하지 않는다).
    for (const i of [1, 2])
      await db.query(
        `insert into app_users (issuer, subject, employee_id, org_id, role_code, data_scope)
         values ('local-password', $1, $2, $3, 'PURCHASER', 'SELF')`,
        [`${CHAT_USER}-${i}`, chatPeople[i], org],
      );
    const { rows } = await db.query(
      `select id from app_users where issuer = 'local-password' and subject = $1`,
      [CHAT_USER],
    );
    chatterId = rows[0].id;
  });
  afterAll(async () => {
    await db.query(
      `update chat_retention set days = $1, version = $2, expired_through = $3 where id = 1`,
      [
        chatRetention.days,
        chatRetention.version,
        chatRetention.expired_through,
      ],
    );
    await db.query(
      `delete from app_users where issuer = 'local-password' and subject = any($1)`,
      [[1, 2].map((i) => `${CHAT_USER}-${i}`)],
    );
    await chatCleanup();
  });

  for (const c of chatCases)
    it(`Next 단독 ${c.operation}: 재전송, 동시 요청, 다른 본문`, async () => {
      const single = await c.prepare();
      const requestId = randomUUID();
      const before = await chatEffects(c.operation);
      const first = await chatPost("next", single(requestId));
      expect(first.status).toBe(200);
      const effect = delta(before, await chatEffects(c.operation));
      expect(effect.audits).toBe(1);
      expect(effect.results).toBe(1);
      const { rows } = await db.query(
        `select payload_hash from command_results
          where actor_id = $1 and operation = $2 and idempotency_key = $3`,
        [chatterId, c.operation, requestId],
      );
      expect(rows[0]?.payload_hash).toBe(
        createHash("sha256")
          .update(
            JSON.stringify([
              chatPeople[0],
              chatCommand.parse(single(requestId)),
            ]),
          )
          .digest("hex"),
      );
      const again = await chatPost("next", single(requestId));
      expect(chatOutcome(again)).toEqual(chatOutcome(first));
      expect(delta(before, await chatEffects(c.operation))).toEqual(effect);

      const pair = await c.prepare();
      const pairId = randomUUID();
      const pairBefore = await chatEffects(c.operation);
      const [a, b] = await Promise.all([
        chatPost("next", pair(pairId)),
        chatPost("next", pair(pairId)),
      ]);
      expect(chatOutcome(a)).toEqual(chatOutcome(b));
      expect(delta(pairBefore, await chatEffects(c.operation))).toEqual(effect);
      chatBaseline.set(c.operation, { effect, statuses: [a.status, b.status] });

      const reused = await chatPost("next", c.changed(single(requestId)));
      expect(chatOutcome(reused)).toEqual({
        status: 409,
        body: { code: "CONFLICT", message: "이미 사용한 요청 ID입니다." },
      });
    });

  describe.skipIf(!onRust(CHAT_PATH))(
    "Next와 Rust 인계 (chat이 rust일 때)",
    () => {
      it("Caddy가 /api/chat을 rust로 보낸다", async () => {
        const res = await chatter.request("GET", `${CHAT_PATH}?view=rooms`);
        expect(res.status).toBe(200);
        expectUpstream(res, CHAT_PATH);
      });

      it("Next가 저장한 대문자 요청 ID를 Rust가 그대로 찾는다", async () => {
        const { effect } = chatBaseline.get("chat.create") ?? {};
        expect(effect).toBeDefined();
        const body = await chatCases[0].prepare();
        const requestId = randomUUID().toUpperCase();
        const before = await chatEffects("chat.create");
        const first = await chatPost("next", body(requestId));
        const replay = await chatPost("rust", body(requestId));
        expect(chatOutcome(replay)).toEqual(chatOutcome(first));
        expect(delta(before, await chatEffects("chat.create"))).toEqual(effect);
      });

      for (const c of chatCases) {
        it(`${c.operation}: Next가 처리한 요청 ID를 Rust에 재전송`, async () => {
          const { effect } = chatBaseline.get(c.operation) ?? {};
          expect(effect).toBeDefined();
          const body = await c.prepare();
          const requestId = randomUUID();
          const before = await chatEffects(c.operation);
          const first = await chatPost("next", body(requestId));
          const replay = await chatPost("rust", body(requestId));
          expect(chatOutcome(replay)).toEqual(chatOutcome(first));
          expect(delta(before, await chatEffects(c.operation))).toEqual(effect);
          const reused = await chatPost("rust", c.changed(body(requestId)));
          expect(chatOutcome(reused)).toEqual({
            status: 409,
            body: { code: "CONFLICT", message: "이미 사용한 요청 ID입니다." },
          });
        });

        it(`${c.operation}: 같은 요청을 Next와 Rust에 동시에 ${ROUNDS}회`, async () => {
          const recorded = chatBaseline.get(c.operation);
          expect(recorded).toBeDefined();
          for (let round = 0; round < ROUNDS; round++) {
            const body = await c.prepare();
            const requestId = randomUUID();
            const before = await chatEffects(c.operation);
            const [a, b] = await Promise.all([
              chatPost("next", body(requestId)),
              chatPost("rust", body(requestId)),
            ]);
            expect(recorded?.statuses).toContain(a.status);
            expect(recorded?.statuses).toContain(b.status);
            expect(chatOutcome(a)).toEqual(chatOutcome(b));
            expect(delta(before, await chatEffects(c.operation))).toEqual(
              recorded?.effect,
            );
          }
        }, 120_000);
      }
    },
  );
});
