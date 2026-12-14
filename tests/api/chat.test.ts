import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { z } from "zod";
import {
  api,
  type ApiResponse,
  type Client,
  db,
  expectUpstream,
  RawBody,
} from "./harness";

// 채팅(GET|POST|PUT /api/chat). tests/integration/chat.test.ts를 HTTP로 옮기고(원본은 Task 10.4까지 둔다)
// 출처, JSON, 인증, 권한, Zod 422, 요청 ID 멱등(0.6 (1)-(5)), 다른 본문 409, 권한 버전 403을 더한다.
// chatDelivery, pruneExpiredChat 직접 호출은 crates/groupware/tests/{chat_delivery.rs,chat_prune.rs}가,
// 동시 재전송(0.6 (6))은 command-handoff.test.ts가, WebSocket은 e2e(chat-live, shared-chat, group-chat)가 맡는다.
// 로그인은 언제나 Caddy를 거친다. AX_RECORD_SIDE=rust면 채팅 경로만 같은 쿠키로 api:8081에 직접 보낸다.
// 기록을 실행마다 같게 하려고 고정 이름의 시험 조직, 직원, 계정을 먼저 지우고 보관 설정을 고정 값으로 둔다.
//
// 0.6 멱등 사례(operation별)
// - (1) optional 생략과 null: chatCommand에 optional 필드가 없다(없음). 필수 필드 null은 422다.
// - (2) 배열 순서 반전: chat.create, chat.invite의 employeeIds는 정렬하므로 같은 해시(같은 응답)다.
//   send, notifications, retention에는 배열이 없다(없음).
// - (3) .default(): 없음.
// - (4) .transform(): title, body trim과 employeeIds 중복 제거, 정렬은 같은 해시다. 대문자 UUID는 바꾸지 않아 409다.
//   notifications, retention에는 transform이 없다(없음).
// - (5) 중첩 객체 안 배열: 없음.
const rust = process.env.AX_RECORD_SIDE === "rust";
const TAG = "chat36t";
const ORG_CODE = "CHAT36T";
const USERS = [0, 1, 2, 3, 4].map((i) => `api-chat-${i}`);
const NO_CHAT = "api-chat-none";
const CONFLICT_ID = "이미 사용한 요청 ID입니다.";
const NO_PERMISSION = "채팅을 사용할 권한이 없습니다.";

const problem = z
  .object({ code: z.string(), message: z.string(), correlationId: z.uuid() })
  .strict();
const validation = problem
  .extend({
    details: z
      .object({
        formErrors: z.array(z.string()),
        fieldErrors: z.record(z.string(), z.array(z.string())),
      })
      .strict(),
    issues: z.array(
      z
        .object({
          path: z.array(z.union([z.string(), z.number()])),
          message: z.string(),
        })
        .strict(),
    ),
  })
  .strict();
const isoDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
const mode = z.enum(["all", "mentions", "off"]);
const roomSummary = z
  .object({
    id: z.uuid(),
    title: z.string(),
    unread: z.number().int(),
    notificationMode: mode,
    notificationVersion: z.number().int(),
  })
  .strict();
const roomsView = z
  .object({ rooms: z.array(roomSummary), employeeId: z.uuid() })
  .strict();
const peopleView = z
  .object({
    people: z.array(
      z
        .object({
          id: z.uuid(),
          name: z.string(),
          employeeNo: z.string(),
          organization: z.string(),
        })
        .strict(),
    ),
    hasMore: z.boolean(),
  })
  .strict();
const message = z
  .object({
    seq: z.number().int(),
    senderId: z.uuid(),
    sender: z.string(),
    body: z.string(),
    sentAt: isoDate,
  })
  .strict();
const roomView = z
  .object({
    id: z.uuid(),
    title: z.string(),
    people: z.array(
      z
        .object({
          id: z.uuid(),
          name: z.string(),
          employeeNo: z.string(),
          mentionable: z.boolean(),
        })
        .strict(),
    ),
    messages: z.array(message),
    hasOlder: z.boolean(),
  })
  .strict();
const retentionView = z
  .object({ days: z.union([z.literal(0), z.literal(30)]), version: z.number() })
  .strict();
const reply = z
  .object({
    roomId: z.uuid().optional(),
    seq: z.number().int().optional(),
    days: z.number().int().optional(),
    version: z.number().int().optional(),
  })
  .strict();

let clients: Client[] = [];
let noChat: Client;
let people: string[] = [];
let actors: string[] = [];
let original: { days: number; version: number; expired_through: Date | null };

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
const get = (c: Client, query: string) => call(c, "GET", `/api/chat?${query}`);
const post = (c: Client, body: unknown, headers?: Record<string, string>) =>
  call(c, "POST", "/api/chat", body, headers);
const put = (c: Client, body: unknown, headers?: Record<string, string>) =>
  call(c, "PUT", "/api/chat", body, headers);

function expectProblem(
  res: ApiResponse,
  status: number,
  code: string,
  text: string,
) {
  expect(res.status).toBe(status);
  expect(problem.parse(res.body)).toMatchObject({ code, message: text });
}
function expectIssues(
  res: ApiResponse,
  issues: [(string | number)[], string][],
) {
  expect(res.status).toBe(422);
  const body = validation.parse(res.body);
  expect(body.code).toBe("VALIDATION");
  expect(body.message).toBe("입력값을 확인하세요");
  expect(body.issues.map((i) => [i.path, i.message])).toEqual(issues);
}
async function ok<T>(res: ApiResponse, schema: z.ZodType<T>) {
  expect(res.status).toBe(200);
  return schema.parse(res.body);
}
async function change(i: number, body: Record<string, unknown>) {
  return ok(await post(clients[i], body), reply);
}

async function cleanup() {
  await db.query(
    `delete from chat_rooms where id in (
       select m.room_id from chat_members m join employees e on e.id = m.employee_id
        where e.employee_no like $1)`,
    [`${TAG}%`],
  );
  await db.query(
    `delete from command_results where actor_id in (
       select id from app_users where issuer = 'local-password' and subject = any($1))`,
    [[...USERS, NO_CHAT]],
  );
  await db.query(
    `delete from app_users where issuer = 'local-password' and subject = any($1)`,
    [[...USERS, NO_CHAT]],
  );
  await db.query(`delete from "user" where username = any($1)`, [
    [...USERS, NO_CHAT],
  ]);
  await db.query(`delete from employees where employee_no like $1`, [
    `${TAG}%`,
  ]);
  await db.query(`delete from organizations where code = $1`, [ORG_CODE]);
}

beforeAll(async () => {
  await cleanup();
  const [row] = (
    await db.query(
      `select days, version, expired_through from chat_retention where id = 1`,
    )
  ).rows;
  original = row;
  await db.query(
    `update chat_retention set days = 0, version = 1, expired_through = null where id = 1`,
  );
  const org = randomUUID();
  await db.query(
    `insert into organizations (id, code, name) values ($1, $2, '가상 채팅 조직')`,
    [org, ORG_CODE],
  );
  people = USERS.map(() => randomUUID());
  for (const [i, id] of people.entries())
    await db.query(
      `insert into employees (id, employee_no, name, org_id, hire_date, email)
       values ($1, $2, $3, $4, '2026-01-01', $5)`,
      [
        id,
        `${TAG}${i}`,
        `가상채팅${TAG}${i}`,
        org,
        `${TAG}${i}@example.invalid`,
      ],
    );
  clients = [];
  for (const [i, username] of USERS.entries())
    clients.push(
      await api.createUser({
        username,
        role: i === 0 ? "HR_ADMIN" : "PURCHASER",
        orgId: org,
        dataScope: "SELF",
        employeeId: people[i],
      }),
    );
  noChat = await api.createUser({
    username: NO_CHAT,
    role: "FINANCE_MANAGER",
    orgId: org,
    dataScope: "SELF",
    employeeId: undefined,
  });
  const { rows } = await db.query(
    `select id, subject from app_users where issuer = 'local-password' and subject = any($1)`,
    [USERS],
  );
  actors = USERS.map((u) => rows.find((r) => r.subject === u).id);
});

afterAll(async () => {
  if (original)
    await db.query(
      `update chat_retention set days = $1, version = $2, expired_through = $3 where id = 1`,
      [original.days, original.version, original.expired_through],
    );
  await cleanup();
  await api.cleanup();
});

async function room() {
  const cmd = {
    action: "create",
    requestId: randomUUID(),
    title: "그룹 검증",
    employeeIds: [people[1], people[2]],
  };
  const { roomId } = await change(0, cmd);
  expect(await change(0, cmd)).toEqual({ roomId });
  return roomId!;
}
const send = (i: number, id: string, body: string) =>
  change(i, { action: "send", requestId: randomUUID(), roomId: id, body });
const invite = (id: string, i: number, history: string, inviter = 0) =>
  change(inviter, {
    action: "invite",
    requestId: randomUUID(),
    roomId: id,
    employeeIds: [people[i]],
    history,
  });
async function history(i: number, id: string, before?: number) {
  return ok(
    await get(
      clients[i],
      `view=room&roomId=${id}` +
        (before === undefined ? "" : `&before=${before}`),
    ),
    roomView,
  );
}
const rooms = async (i: number) =>
  ok(await get(clients[i], "view=rooms"), roomsView);

it("출처, JSON, 인증, 채팅 권한을 TS 순서로 판정한다", async () => {
  const anonymous = api.anonymous();
  expectProblem(
    await get(anonymous, "view=rooms"),
    401,
    "UNAUTHENTICATED",
    "로그인이 필요합니다",
  );
  expectProblem(
    await post(
      clients[0],
      { action: "create" },
      {
        origin: "http://evil.example.test",
      },
    ),
    403,
    "FORBIDDEN",
    "허용되지 않은 요청 출처입니다",
  );
  expectProblem(
    await put(
      clients[0],
      { roomId: people[0], through: 1 },
      {
        origin: "http://evil.example.test",
      },
    ),
    403,
    "FORBIDDEN",
    "허용되지 않은 요청 출처입니다",
  );
  expectProblem(
    await post(clients[0], new RawBody("{}"), { "content-type": "text/plain" }),
    422,
    "VALIDATION",
    "JSON 요청이 필요합니다",
  );
  expectProblem(
    await put(clients[0], new RawBody("{}"), { "content-type": "text/plain" }),
    422,
    "VALIDATION",
    "JSON 요청이 필요합니다",
  );
  expectProblem(
    await post(anonymous, { action: "create" }),
    401,
    "UNAUTHENTICATED",
    "로그인이 필요합니다",
  );
  expectProblem(
    await put(anonymous, { roomId: people[0], through: 1 }),
    401,
    "UNAUTHENTICATED",
    "로그인이 필요합니다",
  );
  // 채팅 권한이 없는 계정: 입력 검사(422)가 권한(403)보다 먼저다.
  expectIssues(await get(noChat, "view=nope"), [
    [
      ["view"],
      "Invalid discriminator value. Expected 'rooms' | 'people' | 'room' | 'retention'",
    ],
  ]);
  expectProblem(
    await get(noChat, "view=rooms"),
    403,
    "FORBIDDEN",
    NO_PERMISSION,
  );
  expectIssues(await post(noChat, { action: "send" }), [
    [["requestId"], "Invalid input: expected string, received undefined"],
    [["roomId"], "Invalid input: expected string, received undefined"],
    [["body"], "Invalid input: expected string, received undefined"],
  ]);
  expectProblem(
    await post(noChat, {
      action: "send",
      requestId: randomUUID(),
      roomId: randomUUID(),
      body: "x",
    }),
    403,
    "FORBIDDEN",
    NO_PERMISSION,
  );
  expectProblem(
    await put(noChat, { roomId: randomUUID(), through: 1 }),
    403,
    "FORBIDDEN",
    NO_PERMISSION,
  );
  // 보관 설정은 chat.retention.manage가 있어야 본다.
  expectProblem(
    await get(clients[1], "view=retention"),
    403,
    "FORBIDDEN",
    NO_PERMISSION,
  );
  expect(
    await ok(await get(clients[0], "view=retention"), retentionView),
  ).toEqual({ days: 0, version: 1 });
});

it("명령, 읽음, 조회 입력을 Zod와 같게 검사한다", async () => {
  const id = randomUUID();
  const c = clients[0];
  const discriminator =
    "Invalid discriminator value. Expected 'create' | 'invite' | 'send' | 'notifications' | 'retention'";
  expectIssues(await post(c, new RawBody("{bad")), [
    [[], "Invalid input: expected object, received null"],
  ]);
  expectIssues(await post(c, []), [
    [[], "Invalid input: expected object, received array"],
  ]);
  expectIssues(await post(c, {}), [[["action"], discriminator]]);
  expectIssues(await post(c, { action: 1 }), [[["action"], discriminator]]);
  expectIssues(
    await post(c, {
      action: "create",
      requestId: "x",
      title: "  ",
      employeeIds: [],
      extra: 1,
      z: 2,
    }),
    [
      [["requestId"], "Invalid UUID"],
      [["title"], "Too small: expected string to have >=1 characters"],
      [["employeeIds"], "Too small: expected array to have >=1 items"],
      [[], 'Unrecognized keys: "extra", "z"'],
    ],
  );
  expectIssues(
    await post(c, {
      action: "create",
      requestId: id,
      title: "a".repeat(81),
      employeeIds: ["bad", id, 5],
    }),
    [
      [["title"], "Too big: expected string to have <=80 characters"],
      [["employeeIds", 0], "Invalid UUID"],
      [["employeeIds", 2], "Invalid input: expected string, received number"],
    ],
  );
  // 배열 길이가 범위 밖이면 원소 오류는 내지 않는다.
  expectIssues(
    await post(c, {
      action: "create",
      requestId: id,
      title: "t",
      employeeIds: ["bad", ...Array(100).fill(id)],
    }),
    [[["employeeIds"], "Too big: expected array to have <=100 items"]],
  );
  // 0.6 (1): 필수 필드 null.
  expectIssues(
    await post(c, {
      action: "create",
      requestId: id,
      title: "t",
      employeeIds: null,
    }),
    [[["employeeIds"], "Invalid input: expected array, received null"]],
  );
  expectIssues(
    await post(c, {
      action: "invite",
      requestId: id,
      roomId: "r",
      employeeIds: {},
      history: "x",
    }),
    [
      [["roomId"], "Invalid UUID"],
      [["employeeIds"], "Invalid input: expected array, received object"],
      [["history"], 'Invalid option: expected one of "sinceInvite"|"all"'],
    ],
  );
  expectIssues(
    await post(c, { action: "send", requestId: id, roomId: id, body: " \n " }),
    [[["body"], "Too small: expected string to have >=1 characters"]],
  );
  // 길이는 코드 포인트로 센다(이모지 4000개는 통과해 404).
  expectIssues(
    await post(c, {
      action: "send",
      requestId: id,
      roomId: id,
      body: "a".repeat(4001),
    }),
    [[["body"], "Too big: expected string to have <=4000 characters"]],
  );
  expectProblem(
    await post(c, {
      action: "send",
      requestId: randomUUID(),
      roomId: id,
      body: "😀".repeat(4000),
    }),
    404,
    "NOT_FOUND",
    "참여 중인 대화방을 찾을 수 없습니다.",
  );
  expectIssues(
    await post(c, {
      action: "notifications",
      roomId: id,
      requestId: id,
      mode: "x",
      version: 0,
    }),
    [
      [["mode"], 'Invalid option: expected one of "all"|"mentions"|"off"'],
      [["version"], "Too small: expected number to be >0"],
    ],
  );
  expectIssues(
    await post(c, {
      action: "notifications",
      roomId: id,
      requestId: id,
      mode: "all",
      version: "1",
    }),
    [[["version"], "Invalid input: expected number, received string"]],
  );
  expectIssues(
    await post(c, {
      action: "notifications",
      roomId: id,
      requestId: id,
      mode: "all",
      version: 1.5,
    }),
    [[["version"], "Invalid input: expected int, received number"]],
  );
  expectIssues(
    await post(c, { action: "retention", requestId: id, days: 7, version: 1 }),
    [[["days"], "Invalid input"]],
  );
  expectIssues(
    await post(c, {
      action: "retention",
      requestId: id,
      days: 30,
      version: 1e300,
    }),
    [[["version"], "Too big: expected int to be <=9007199254740991"]],
  );

  expectIssues(await put(c, new RawBody("{bad")), [
    [[], "Invalid input: expected object, received null"],
  ]);
  expectIssues(await put(c, {}), [
    [["roomId"], "Invalid input: expected string, received undefined"],
    [["through"], "Invalid input: expected number, received undefined"],
  ]);
  expectIssues(await put(c, { roomId: "x", through: -1, extra: 1 }), [
    [["roomId"], "Invalid UUID"],
    [["through"], "Too small: expected number to be >=0"],
    [[], 'Unrecognized key: "extra"'],
  ]);
  expectIssues(await put(c, { roomId: id, through: 2147483648 }), [
    [["through"], "Too big: expected number to be <=2147483647"],
  ]);

  expectIssues(await get(c, ""), [
    [
      ["view"],
      "Invalid discriminator value. Expected 'rooms' | 'people' | 'room' | 'retention'",
    ],
  ]);
  expectIssues(await get(c, "view=rooms&x=1"), [[[], 'Unrecognized key: "x"']]);
  expectIssues(await get(c, "view=people&q=%20%20"), [
    [["q"], "Too small: expected string to have >=1 characters"],
  ]);
  expectIssues(await get(c, "view=people&q=" + "a".repeat(255)), [
    [["q"], "Too big: expected string to have <=254 characters"],
  ]);
  expectIssues(await get(c, "view=room&roomId=x&before=0"), [
    [["roomId"], "Invalid UUID"],
    [["before"], "Too small: expected number to be >0"],
  ]);
  expectIssues(await get(c, `view=room&roomId=${id}&before=`), [
    [["before"], "Too small: expected number to be >0"],
  ]);
  expectIssues(await get(c, `view=room&roomId=${id}&before=abc`), [
    [["before"], "Invalid input: expected number, received NaN"],
  ]);
  expectIssues(await get(c, `view=room&roomId=${id}&before=1.5`), [
    [["before"], "Invalid input: expected int, received number"],
  ]);
  expectIssues(await get(c, `view=room&roomId=${id}&before=2147483648`), [
    [["before"], "Too big: expected number to be <=2147483647"],
  ]);
  expectIssues(await get(c, "view=retention&extra=1&a=2"), [
    [[], 'Unrecognized keys: "extra", "a"'],
  ]);
  // 같은 이름은 마지막 값, before는 JS Number(공백, 16진수).
  expectProblem(
    await get(c, `view=room&roomId=${id}&before=%200x10%20&before=3`),
    404,
    "NOT_FOUND",
    "참여 중인 대화방을 찾을 수 없습니다.",
  );
  expect(await rooms(0)).toEqual({ rooms: [], employeeId: people[0] });
});

it("finds HR identities by name, number and full email, returning only directory fields", async () => {
  for (const q of [
    "가상채팅" + TAG + "2",
    TAG + "2",
    (TAG + "2@EXAMPLE.INVALID").toUpperCase(),
    ` ${TAG}2 `,
  ]) {
    const res = await get(clients[1], `view=people&q=${encodeURIComponent(q)}`);
    expect(await ok(res, peopleView)).toEqual({
      hasMore: false,
      people: [
        {
          id: people[2],
          name: "가상채팅" + TAG + "2",
          employeeNo: TAG + "2",
          organization: "가상 채팅 조직",
        },
      ],
    });
  }
  // 본인은 빠진다.
  expect(
    await ok(await get(clients[2], `view=people&q=${TAG}2`), peopleView),
  ).toEqual({ hasMore: false, people: [] });
});

it("isolates rooms, preserves each invite's history boundary, unread counts and idempotency", async () => {
  const id = await room();
  await send(1, id, "초대 전");
  expectProblem(
    await get(clients[3], `view=room&roomId=${id}`),
    404,
    "NOT_FOUND",
    "참여 중인 대화방을 찾을 수 없습니다.",
  );
  expectProblem(
    await post(clients[3], {
      action: "send",
      requestId: randomUUID(),
      roomId: id,
      body: "unauthorized",
    }),
    404,
    "NOT_FOUND",
    "참여 중인 대화방을 찾을 수 없습니다.",
  );
  await invite(id, 3, "sinceInvite");
  await invite(id, 4, "all", 1);
  const cmd = {
    action: "send",
    roomId: id,
    requestId: randomUUID(),
    body: "초대 후",
  };
  const [first, retry] = await Promise.all([
    post(clients[2], cmd),
    post(clients[2], cmd),
  ]);
  expect(await ok(retry, reply)).toEqual(await ok(first, reply));
  expect(await ok(first, reply)).toEqual({ roomId: id, seq: 2 });
  // 0.6 (4): body trim은 같은 해시다.
  expect(await change(2, { ...cmd, body: "  초대 후\n" })).toEqual({
    roomId: id,
    seq: 2,
  });
  expectProblem(
    await post(clients[2], { ...cmd, body: "다른 원문" }),
    409,
    "CONFLICT",
    CONFLICT_ID,
  );
  await invite(id, 3, "all");
  expect((await history(3, id)).messages.map((m) => m.body)).toEqual([
    "초대 후",
  ]);
  expect((await history(3, id, 2)).messages).toEqual([]);
  expect((await history(4, id)).messages.map((m) => m.body)).toEqual([
    "초대 전",
    "초대 후",
  ]);
  const all = await history(0, id);
  expect(all.people).toHaveLength(5);
  expect(all.people.every((p) => p.mentionable)).toBe(true);
  expect(all.hasOlder).toBe(false);
  expect(await rooms(3)).toMatchObject({ rooms: [{ id, unread: 1 }] });
  expect(
    await ok(
      await put(clients[3], { roomId: id, through: 2 }),
      z.object({ ok: z.literal(true) }).strict(),
    ),
  ).toEqual({ ok: true });
  // 이미 읽은 위치보다 작거나 같으면 바꾸지 않는다. through는 lastSeq를 넘지 않는다.
  expect((await put(clients[3], { roomId: id, through: 99 })).status).toBe(200);
  expect(await rooms(3)).toMatchObject({
    rooms: [{ id, unread: 0 }],
  });
  expectProblem(
    await put(clients[3], { roomId: randomUUID(), through: 1 }),
    404,
    "NOT_FOUND",
    "참여 중인 대화방을 찾을 수 없습니다.",
  );
});

it("요청 ID는 정렬, 중복 제거, trim 뒤 같은 명령이면 같은 응답이고 다른 명령은 409다", async () => {
  // chat.create: 0.6 (2) 순서 반전, (4) title trim, 중복 제거.
  const create = {
    action: "create",
    requestId: randomUUID(),
    title: "멱등 방",
    employeeIds: [people[1], people[2]],
  };
  const created = await change(0, create);
  expect(
    await change(0, {
      ...create,
      title: "  멱등 방 ",
      employeeIds: [people[2], people[1], people[2]],
    }),
  ).toEqual(created);
  // 대문자 UUID는 바꾸지 않으므로 다른 해시다.
  expectProblem(
    await post(clients[0], {
      ...create,
      employeeIds: [people[1], people[2].toUpperCase()],
    }),
    409,
    "CONFLICT",
    CONFLICT_ID,
  );
  // 같은 요청 ID라도 operation이 다르면 다른 키다.
  const roomId = created.roomId!;
  const sent = await change(0, {
    action: "send",
    requestId: create.requestId,
    roomId,
    body: "같은 요청 ID",
  });
  expect(sent).toEqual({ roomId, seq: 1 });

  // chat.invite: (2), (4).
  const invited = {
    action: "invite",
    requestId: randomUUID(),
    roomId,
    employeeIds: [people[3], people[4]],
    history: "all",
  };
  expect(await change(0, invited)).toEqual({ roomId });
  expect(
    await change(0, {
      ...invited,
      employeeIds: [people[4], people[3], people[4]],
    }),
  ).toEqual({ roomId });
  expectProblem(
    await post(clients[0], { ...invited, history: "sinceInvite" }),
    409,
    "CONFLICT",
    CONFLICT_ID,
  );
  // 대문자 요청 ID는 원문 그대로 다른 키다.
  expect(
    await change(0, { ...invited, requestId: invited.requestId.toUpperCase() }),
  ).toEqual({ roomId });

  // chat.notifications: 변환 없음. 버전이 맞지 않으면 409.
  const pref = {
    action: "notifications",
    roomId,
    requestId: randomUUID(),
    mode: "mentions",
    version: 1,
  };
  const saved = await change(1, pref);
  expect(saved).toEqual({ roomId, version: 2 });
  expect(await change(1, pref)).toEqual(saved);
  expectProblem(
    await post(clients[1], { ...pref, mode: "off" }),
    409,
    "CONFLICT",
    CONFLICT_ID,
  );
  expectProblem(
    await post(clients[1], { ...pref, mode: "off", requestId: randomUUID() }),
    409,
    "CONFLICT",
    "다른 기기에서 알림 설정을 변경했습니다. 현재 설정을 확인하세요.",
  );

  // 권한 버전이 바뀌면 저장된 요청 ID 재전송은 403이다.
  await db.query(
    `update app_users set authz_version = authz_version + 1 where id = $1`,
    [actors[1]],
  );
  expectProblem(await post(clients[1], pref), 403, "FORBIDDEN", NO_PERMISSION);

  // 초대 대상 중 한 명이라도 채팅 계정이 없으면 422.
  expectProblem(
    await post(clients[0], {
      action: "create",
      requestId: randomUUID(),
      title: "혼자",
      employeeIds: [people[0]],
    }),
    422,
    "INVALID_MEMBER",
    "다른 직원을 한 명 이상 선택하세요.",
  );
  expectProblem(
    await post(clients[0], {
      action: "create",
      requestId: randomUUID(),
      title: "없는 직원",
      employeeIds: [people[1], randomUUID()],
    }),
    422,
    "INVALID_MEMBER",
    "재직 중이며 채팅 계정이 연결된 직원을 선택하세요.",
  );
  // 본인 id를 대문자로 넣으면 본인과 같은 직원이 두 번 들어가 422다(TS 문자열 비교).
  expectProblem(
    await post(clients[0], {
      action: "create",
      requestId: randomUUID(),
      title: "대문자 본인",
      employeeIds: [people[0].toUpperCase(), people[1]],
    }),
    422,
    "INVALID_MEMBER",
    "재직 중이며 채팅 계정이 연결된 직원을 선택하세요.",
  );
  const { rows } = await db.query(
    `select subject_ids, changed_fields, source from audit_events
      where actor_id = $1 and action = 'chat.invite' and subject_ids @> $2::jsonb`,
    [actors[0], JSON.stringify([roomId])],
  );
  expect(rows).toEqual([
    {
      subject_ids: [roomId, ...[people[3], people[4]].sort()],
      changed_fields: ["history=all"],
      source: "groupware",
    },
    {
      subject_ids: [roomId, ...[people[3], people[4]].sort()],
      changed_fields: ["history=all"],
      source: "groupware",
    },
  ]);
});

it("persists each member's room mode and resolves mentions only from eligible room participants", async () => {
  const id = await room(),
    another = await room();
  const pref = {
    action: "notifications",
    roomId: id,
    mode: "mentions",
    version: 1,
    requestId: randomUUID(),
  };
  const token = (i: number) => `@가상채팅${TAG}${i}[${TAG}${i}]`;
  await send(0, id, "일반 메시지");
  const saved = await change(2, pref);
  expect(saved.version).toBe(2);
  expect(await change(2, pref)).toEqual(saved);
  expectProblem(
    await post(clients[3], pref),
    404,
    "NOT_FOUND",
    "참여 중인 대화방을 찾을 수 없습니다.",
  );
  await send(0, id, "일반 메시지");
  await send(0, id, token(2));
  await send(0, id, "mail" + token(1));
  expect(
    await send(0, id, [token(1), token(1), token(2), token(3)].join(" ")),
  ).toEqual({ roomId: id, seq: 5 });
  const mentioned = async (seq: number) => {
    const { rows } = await db.query(
      `select mentioned_employee_ids::text[] as ids from chat_messages where room_id = $1 and seq = $2`,
      [id, seq],
    );
    return (rows[0].ids as string[]).sort();
  };
  expect(await mentioned(5)).toEqual([people[1], people[2]].sort());
  expect(await mentioned(4)).toEqual([]);
  expect(await mentioned(3)).toEqual([people[2]]);
  expect(await mentioned(1)).toEqual([]);
  await send(0, another, "다른 방");
  await change(2, {
    ...pref,
    mode: "off",
    version: 2,
    requestId: randomUUID(),
  });
  await send(0, id, token(2));
  expect(await rooms(2)).toMatchObject({
    rooms: expect.arrayContaining([
      expect.objectContaining({
        id,
        unread: 6,
        notificationMode: "off",
        notificationVersion: 3,
      }),
      expect.objectContaining({
        id: another,
        unread: 1,
        notificationMode: "all",
        notificationVersion: 1,
      }),
    ]),
  });
  // 최근에 바뀐 방이 먼저다.
  const view = await rooms(1);
  expect(
    view.rooms.map((r) => r.id).filter((r) => r === id || r === another),
  ).toEqual([id, another]);
});

it("rechecks active HR status and rolls back the entire invitation if one target is unavailable", async () => {
  const id = await room();
  await db.query(`update employees set status = 'LEAVE' where id = $1`, [
    people[4],
  ]);
  try {
    expect(
      await ok(await get(clients[0], `view=people&q=${TAG}4`), peopleView),
    ).toEqual({ people: [], hasMore: false });
    const all = await history(0, id);
    expect(all.people.map((p) => p.mentionable)).toEqual([true, true, true]);
    expectProblem(
      await post(clients[1], {
        action: "invite",
        roomId: id,
        requestId: randomUUID(),
        employeeIds: [people[3], people[4]],
        history: "all",
      }),
      422,
      "INVALID_MEMBER",
      "재직 중이며 채팅 계정이 연결된 직원을 선택하세요.",
    );
    expectProblem(
      await get(clients[3], `view=room&roomId=${id}`),
      404,
      "NOT_FOUND",
      "참여 중인 대화방을 찾을 수 없습니다.",
    );
    expectProblem(
      await get(clients[4], "view=rooms"),
      403,
      "FORBIDDEN",
      NO_PERMISSION,
    );
  } finally {
    await db.query(`update employees set status = 'ACTIVE' where id = $1`, [
      people[4],
    ]);
  }
});

it("keeps all pages permanently by default, restricts policy changes and hides expired bodies", async () => {
  const id = await room();
  const first = {
    action: "send",
    roomId: id,
    requestId: randomUUID(),
    body: "오래된 대화",
  };
  await change(1, first);
  await db.query(
    `update chat_messages set sent_at = now() - interval '31 days' where room_id = $1`,
    [id],
  );
  for (let i = 0; i < 52; i++) await send(2, id, `recent-${i}`);
  const latest = await history(0, id);
  expect(latest.messages).toHaveLength(50);
  expect(latest.hasOlder).toBe(true);
  expect(latest.messages.map((m) => m.seq)).toEqual(
    Array.from({ length: 50 }, (_, i) => i + 4),
  );
  expect(
    (await history(1, id, latest.messages[0].seq)).messages.map((m) => m.seq),
  ).toEqual([1, 2, 3]);
  const policy = await ok(
    await get(clients[0], "view=retention"),
    retentionView,
  );
  const config = {
    action: "retention",
    days: 30,
    version: policy.version,
    requestId: randomUUID(),
  };
  expectProblem(
    await post(clients[1], config),
    403,
    "FORBIDDEN",
    NO_PERMISSION,
  );
  expect(await change(0, config)).toEqual({
    days: 30,
    version: policy.version + 1,
  });
  expect(await change(0, config)).toEqual({
    days: 30,
    version: policy.version + 1,
  });
  expectProblem(
    await post(clients[0], { ...config, requestId: randomUUID() }),
    409,
    "CONFLICT",
    "보관 설정이 변경됐습니다. 다시 조회하세요.",
  );
  expectProblem(
    await post(clients[0], { ...config, days: 0 }),
    409,
    "CONFLICT",
    CONFLICT_ID,
  );
  expect((await history(1, id, 2)).messages).toEqual([]);
  expect(await rooms(1)).toMatchObject({
    rooms: expect.arrayContaining([
      expect.objectContaining({ id, unread: 52 }),
    ]),
  });
  await change(0, {
    ...config,
    days: 0,
    version: policy.version + 1,
    requestId: randomUUID(),
  });
  expect(
    await ok(await get(clients[0], "view=retention"), retentionView),
  ).toEqual({ days: 0, version: policy.version + 2 });
  expect((await history(1, id, 2)).messages).toEqual([]);
  expect(await change(1, first)).toEqual({ roomId: id, seq: 1 });
  const { rows } = await db.query(
    `select changed_fields from audit_events
      where actor_id = $1 and action = 'chat.retention' and outcome = 'SUCCESS'
      order by occurred_at`,
    [actors[0]],
  );
  expect(rows.slice(-2).map((r) => r.changed_fields)).toEqual([
    ["days=30"],
    ["days=0"],
  ]);
});
