import { randomUUID } from "node:crypto";
import { ImapFlow } from "imapflow";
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

// 메일(GET|POST /api/mail, POST /api/mail/open). tests/integration/mail.test.ts를 HTTP로 옮기고
// (원본은 Task 10.4까지 둔다) 인증, 출처, JSON, 권한, 연결 설정 503, Zod 422, 받은편지함 404,
// 10 MiB 413, 요청 ID 멱등(0.6 (1): inReplyTo 생략과 null), 다른 내용 409를 더한다.
// 동시 재전송(0.6 (6))은 command-handoff.test.ts가 맡는다.
// 로그인은 언제나 Caddy를 거친다. AX_RECORD_SIDE=rust면 메일 경로만 같은 쿠키로 api:8081에 직접 보낸다.
// 기록을 실행마다 같게 하려고 시험 계정의 발신 기록과 두 받은편지함을 먼저 비운다.
// 받은편지함 id(uidValidity:uid)는 실행마다 달라 api-diff가 /api/mail 기록에서만 바꿔 비교한다.
const rust = process.env.AX_RECORD_SIDE === "rust";
const ORG_A = "11111111-1111-4111-8111-111111111111";
const SENDER = "purchase-manager";
const RECEIVER = "purchase-buyer";
const DOMAIN = "ax.example.test";
const SENDER_ADDRESS = `${SENDER}@${DOMAIN}`;
const RECEIVER_ADDRESS = `${RECEIVER}@${DOMAIN}`;
const USERS = { nomail: "api-mail-nomail", unset: "api-mail-unset" };
// greenmail 시험 사서함 비밀번호(compose.yaml GREENMAIL_OPTS, tests/e2e/groupware-mail.spec.ts와 같다).
const MAILBOX_PASS = "fixture-mail";
const TEN_MIB = 10 * 1024 * 1024;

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
const inboxId = z.string().regex(/^[1-9]\d{0,19}:[1-9]\d{0,9}$/);
const inboxRow = z
  .object({
    id: inboxId,
    address: z.string(),
    subject: z.string(),
    date: isoDate,
    unread: z.boolean(),
  })
  .strict();
const sentRow = z
  .object({
    id: z.uuid(),
    subject: z.string(),
    date: isoDate,
    address: z.string(),
    state: z.enum(["submitting", "accepted", "failed", "unknown"]),
  })
  .strict();
const inboxPage = z
  .object({
    address: z.string(),
    rows: z.array(inboxRow),
    hasNext: z.boolean(),
  })
  .strict();
const sentPage = z
  .object({ address: z.string(), rows: z.array(sentRow), hasNext: z.boolean() })
  .strict();
const inboxDetail = inboxRow
  .extend({
    body: z.string(),
    replyAddress: z.string().optional(),
    messageId: z.string().optional(),
  })
  .strict();
const sentDetail = sentRow.extend({ body: z.string() }).strict();

let sender: Client;
let receiver: Client;
let nomail: Client;
let unset: Client;
let senderId: string;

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
const list = (c: Client, query: string) => call(c, "GET", `/api/mail${query}`);
const send = (c: Client, body: unknown, headers?: Record<string, string>) =>
  call(c, "POST", "/api/mail", body, headers);
const open = (c: Client, body: unknown) =>
  call(c, "POST", "/api/mail/open", body);

function expectProblem(
  res: ApiResponse,
  status: number,
  code: string,
  message: string,
) {
  expect(res.status).toBe(status);
  expect(problem.parse(res.body)).toMatchObject({ code, message });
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

async function mailbox<T>(user: string, run: (client: ImapFlow) => Promise<T>) {
  const client = new ImapFlow({
    host: "groupware-mail",
    port: 3143,
    secure: false,
    doSTARTTLS: false,
    auth: { user: `${user}@${DOMAIN}`, pass: MAILBOX_PASS },
    logger: false,
  });
  await client.connect();
  try {
    await client.mailboxOpen("INBOX");
    return await run(client);
  } finally {
    await client.logout();
  }
}
async function clearInbox(user: string) {
  await mailbox(user, async (client) => {
    if ((client.mailbox && client.mailbox.exists) || 0)
      await client.messageDelete("1:*");
  });
}
async function rawMessage(user: string, subject: string) {
  return mailbox(user, async (client) => {
    const uids = (await client.search({ subject }, { uid: true })) || [];
    expect(uids).toHaveLength(1);
    const msg = await client.fetchOne(
      String(uids[0]),
      { source: true },
      { uid: true },
    );
    return msg && msg.source ? msg.source.toString("utf8") : "";
  });
}
// 한 줄로 접힌 머리글 값.
function header(raw: string, name: string) {
  const head = raw.split("\r\n\r\n")[0].replace(/\r\n[ \t]+/g, " ");
  const line = head
    .split("\r\n")
    .find((l) => l.toLowerCase().startsWith(name.toLowerCase() + ":"));
  return line?.slice(name.length + 1).trim();
}
async function audits(subjectId: string) {
  const { rows } = await db.query(
    `select outcome, changed_fields, actor_id from audit_events
      where action = 'mail.send' and subject_ids @> $1::jsonb`,
    [JSON.stringify([subjectId])],
  );
  return rows;
}

beforeAll(async () => {
  for (const name of Object.values(USERS))
    await db.query(
      `delete from app_users where issuer = 'local-password' and subject = $1`,
      [name],
    );
  await db.query(`delete from "user" where username = any($1)`, [
    Object.values(USERS),
  ]);
  sender = await api.as(SENDER);
  receiver = await api.as(RECEIVER);
  nomail = await api.createUser({
    username: USERS.nomail,
    role: "FINANCE_MANAGER",
    orgId: ORG_A,
    dataScope: "ALL",
  });
  unset = await api.createUser({
    username: USERS.unset,
    role: "PURCHASER",
    orgId: ORG_A,
    dataScope: "ALL",
  });
  const { rows } = await db.query(
    `select id, subject from app_users where issuer = 'local-password' and subject = any($1)`,
    [[SENDER, RECEIVER]],
  );
  senderId = rows.find((r) => r.subject === SENDER).id;
  await db.query(`delete from sent_mail where owner_id = any($1)`, [
    rows.map((r) => r.id),
  ]);
  await clearInbox(SENDER);
  await clearInbox(RECEIVER);
});

afterAll(() => api.cleanup());

const draft = (overrides: Record<string, unknown> = {}) => ({
  requestId: randomUUID(),
  recipient: RECEIVER_ADDRESS,
  subject: "시험 메일 " + randomUUID(),
  body: "본문",
  ...overrides,
});

it("출처, JSON, 인증, 권한, 연결 설정을 TS 순서로 판정한다", async () => {
  const anonymous = api.anonymous();
  expectProblem(
    await list(anonymous, "?box=inbox&page=1"),
    401,
    "UNAUTHENTICATED",
    "로그인이 필요합니다",
  );
  expectProblem(
    await send(anonymous, draft(), { origin: "http://evil.example.test" }),
    403,
    "FORBIDDEN",
    "허용되지 않은 요청 출처입니다",
  );
  expectProblem(
    await send(sender, new RawBody(JSON.stringify(draft())), {
      "content-type": "text/plain",
    }),
    422,
    "VALIDATION",
    "JSON 요청이 필요합니다",
  );
  expectProblem(
    await send(anonymous, draft()),
    401,
    "UNAUTHENTICATED",
    "로그인이 필요합니다",
  );
  expectProblem(
    await call(
      sender,
      "POST",
      "/api/mail/open",
      { box: "sent", id: randomUUID() },
      {
        origin: "http://evil.example.test",
      },
    ),
    403,
    "FORBIDDEN",
    "허용되지 않은 요청 출처입니다",
  );
  expectProblem(
    await call(sender, "POST", "/api/mail/open", new RawBody("{}"), {
      "content-type": "text/plain",
    }),
    422,
    "VALIDATION",
    "JSON 요청이 필요합니다",
  );
  expectProblem(
    await open(anonymous, { box: "sent", id: randomUUID() }),
    401,
    "UNAUTHENTICATED",
    "로그인이 필요합니다",
  );

  // 메일 권한이 없는 역할: 입력 검사(422)가 권한(403)보다 먼저다.
  expectIssues(await list(nomail, "?box=trash"), [
    [["box"], 'Invalid option: expected one of "inbox"|"sent"'],
  ]);
  expectProblem(
    await list(nomail, "?box=inbox&page=1"),
    403,
    "FORBIDDEN",
    "메일 사용 권한이 없습니다.",
  );
  expectIssues(await send(nomail, { ...draft(), recipient: "invalid" }), [
    [["recipient"], "Invalid email address"],
  ]);
  expectProblem(
    await send(nomail, draft()),
    403,
    "FORBIDDEN",
    "메일 사용 권한이 없습니다.",
  );
  expectProblem(
    await open(nomail, { box: "sent", id: randomUUID() }),
    403,
    "FORBIDDEN",
    "메일 사용 권한이 없습니다.",
  );
  expectProblem(
    await open(nomail, { box: "inbox", id: "bad" }),
    403,
    "FORBIDDEN",
    "메일 사용 권한이 없습니다.",
  );

  // 메일 권한은 있지만 fixture 사서함이 없는 계정.
  const config = "이 계정의 메일 연결 설정을 확인하세요.";
  expectProblem(
    await list(unset, "?box=sent&page=1"),
    503,
    "MAIL_CONFIG",
    config,
  );
  expectProblem(await send(unset, draft()), 503, "MAIL_CONFIG", config);
  expectProblem(
    await open(unset, { box: "inbox", id: "1:1" }),
    503,
    "MAIL_CONFIG",
    config,
  );
  const { rows } = await db.query(
    `select count(*)::int as n from audit_events a join app_users u on u.id = a.actor_id
      where u.subject = any($1) and a.action = 'mail.send'`,
    [Object.values(USERS)],
  );
  expect(rows[0].n).toBe(0);
});

it("목록 쿼리와 보내기, 열기 본문을 Zod와 같게 검사한다", async () => {
  expectIssues(await list(sender, "?box=trash&page=0"), [
    [["box"], 'Invalid option: expected one of "inbox"|"sent"'],
    [["page"], "Too small: expected number to be >=1"],
  ]);
  expectIssues(await list(sender, "?page=abc"), [
    [["page"], "Invalid input: expected number, received NaN"],
  ]);
  expectIssues(await list(sender, "?page=1.5"), [
    [["page"], "Invalid input: expected int, received number"],
  ]);
  expectIssues(await list(sender, "?box=sent&page=1000001"), [
    [["page"], "Too big: expected number to be <=1000000"],
  ]);
  expectIssues(await list(sender, "?page=&page=0"), [
    [["page"], "Too small: expected number to be >=1"],
  ]);
  // 같은 키가 여러 번이면 Object.fromEntries처럼 마지막 값이다. 정의 밖 키는 버린다.
  const coerced = await list(
    sender,
    "?page=0&page=%200x1%20&extra=1&box=inbox&box=sent",
  );
  expect(coerced.status).toBe(200);
  expect(sentPage.parse(coerced.body).address).toBe(SENDER_ADDRESS);

  expectIssues(await send(sender, new RawBody("{")), [
    [[], "Invalid input: expected object, received null"],
  ]);
  expectIssues(await send(sender, new RawBody("﻿[]")), [
    [[], "Invalid input: expected object, received array"],
  ]);
  expectIssues(await send(sender, {}), [
    [["requestId"], "Invalid input: expected string, received undefined"],
    [["recipient"], "Invalid input: expected string, received undefined"],
    [["subject"], "Invalid input: expected string, received undefined"],
    [["body"], "Invalid input: expected string, received undefined"],
  ]);
  expectIssues(
    await send(sender, {
      requestId: "x",
      recipient: "invalid",
      subject: "  ",
      body: "   ",
      inReplyTo: "bad",
      extra: 1,
    }),
    [
      [["requestId"], "Invalid UUID"],
      [["recipient"], "Invalid email address"],
      [["subject"], "Too small: expected string to have >=1 characters"],
      [["subject"], "Invalid string: must match pattern /^[^\\r\\n]+$/"],
      [["body"], "Invalid input"],
      [["inReplyTo"], "Invalid string: must match pattern /^<[^<>\\s]+>$/"],
      [[], 'Unrecognized key: "extra"'],
    ],
  );
  expectIssues(
    await send(sender, {
      requestId: 1,
      recipient: null,
      subject: 3,
      body: [],
      inReplyTo: 5,
    }),
    [
      [["requestId"], "Invalid input: expected string, received number"],
      [["recipient"], "Invalid input: expected string, received null"],
      [["subject"], "Invalid input: expected string, received number"],
      [["body"], "Invalid input: expected string, received array"],
      [["inReplyTo"], "Invalid input: expected string, received number"],
    ],
  );
  expectIssues(
    await send(
      sender,
      draft({
        recipient: "x".repeat(260),
        subject: "a\rb",
        body: " ".repeat(50001),
        inReplyTo: "x".repeat(501),
      }),
    ),
    [
      [["recipient"], "Invalid email address"],
      [["recipient"], "Too big: expected string to have <=254 characters"],
      [["subject"], "Invalid string: must match pattern /^[^\\r\\n]+$/"],
      [["body"], "Too big: expected string to have <=50000 characters"],
      [["body"], "Invalid input"],
      [["inReplyTo"], "Too big: expected string to have <=500 characters"],
      [["inReplyTo"], "Invalid string: must match pattern /^<[^<>\\s]+>$/"],
    ],
  );
  // 길이는 코드 포인트 단위(Zod 4.6): 이모지 200개 제목은 받고 201개는 거절한다.
  expectIssues(await send(sender, draft({ subject: "😀".repeat(201) })), [
    [["subject"], "Too big: expected string to have <=200 characters"],
  ]);
  expectIssues(
    await send(
      sender,
      draft({
        recipient: "a..b@ax.example.test",
        subject: "\n" + "a".repeat(201),
        body: "　﻿ ",
      }),
    ),
    [
      [["recipient"], "Invalid email address"],
      [["subject"], "Too big: expected string to have <=200 characters"],
      [["body"], "Invalid input"],
    ],
  );

  expectIssues(await open(sender, null), [
    [[], "Invalid input: expected object, received null"],
  ]);
  expectIssues(await open(sender, { box: "trash", id: 1, x: 2 }), [
    [["box"], 'Invalid option: expected one of "inbox"|"sent"'],
    [["id"], "Invalid input: expected string, received number"],
    [[], 'Unrecognized key: "x"'],
  ]);
  expectIssues(await open(sender, { box: "inbox", id: "1".repeat(65) }), [
    [["id"], "Too big: expected string to have <=64 characters"],
  ]);
  expectIssues(await open(sender, { box: "inbox", id: "0:1" }), [
    [[], "Invalid string: must match pattern /^[1-9]\\d{0,19}:[1-9]\\d{0,9}$/"],
  ]);
  expectIssues(await open(sender, { box: "sent", id: "not-a-uuid" }), [
    [[], "Invalid UUID"],
  ]);
});

it("한 요청 ID는 한 번만 보내고 다른 계정의 발신 기록과 본문을 보호한다", async () => {
  const requestId = randomUUID();
  const subject = "메일 재전송 확인 " + requestId;
  const msg = {
    requestId,
    recipient: RECEIVER_ADDRESS,
    subject: `  ${subject}  `,
    body: "사내 테스트 편지\n둘째 줄 😀",
  };
  const first = await send(sender, msg);
  expect(first.status).toBe(200);
  const row = sentRow.parse(first.body);
  expect(row).toMatchObject({
    subject,
    address: RECEIVER_ADDRESS,
    state: "accepted",
  });
  const { rows: stored } = await db.query(
    `select sender, recipient, subject, body, in_reply_to, state, request_id from sent_mail where id = $1`,
    [row.id],
  );
  expect(stored).toEqual([
    {
      sender: SENDER_ADDRESS,
      recipient: RECEIVER_ADDRESS,
      subject,
      body: msg.body,
      in_reply_to: null,
      state: "accepted",
      request_id: requestId,
    },
  ]);
  expect(await audits(row.id)).toEqual([
    { outcome: "SUCCESS", changed_fields: ["state"], actor_id: senderId },
  ]);

  // 0.6 (1): inReplyTo 생략과 null은 같은 요청이다. 재전송은 저장한 행을 그대로 돌려준다.
  const again = await send(sender, msg);
  expect(again.status).toBe(200);
  expect(sentRow.parse(again.body)).toEqual(row);
  expect(
    sentRow.parse((await send(sender, { ...msg, inReplyTo: null })).body),
  ).toEqual(row);
  // 제목은 trim 뒤 값으로 비교한다.
  expect(sentRow.parse((await send(sender, { ...msg, subject })).body)).toEqual(
    row,
  );
  const reused = "같은 요청 ID의 메일 내용이 다릅니다.";
  expectProblem(
    await send(sender, { ...msg, subject: "변경" }),
    409,
    "IDEMPOTENCY_KEY_REUSED",
    reused,
  );
  expectProblem(
    await send(sender, { ...msg, inReplyTo: "<x@y>" }),
    409,
    "IDEMPOTENCY_KEY_REUSED",
    reused,
  );
  expectProblem(
    await send(sender, { ...msg, body: msg.body + " " }),
    409,
    "IDEMPOTENCY_KEY_REUSED",
    reused,
  );
  // 요청 ID 대소문자는 uuid 열이 같게 본다.
  expect(
    sentRow.parse(
      (await send(sender, { ...msg, requestId: requestId.toUpperCase() })).body,
    ),
  ).toEqual(row);
  const { rows: count } = await db.query(
    `select count(*)::int as n from sent_mail where owner_id = $1 and request_id = $2`,
    [senderId, requestId],
  );
  expect(count[0].n).toBe(1);
  expect(await audits(row.id)).toHaveLength(1);

  const mine = await open(sender, { box: "sent", id: row.id });
  expect(mine.status).toBe(200);
  expect(sentDetail.parse(mine.body)).toEqual({ ...row, body: msg.body });
  // 발신 id도 z.uuid()가 받는 대문자를 uuid 열이 같게 본다.
  expect(
    sentDetail.parse(
      (await open(sender, { box: "sent", id: row.id.toUpperCase() })).body,
    ),
  ).toEqual({
    ...row,
    body: msg.body,
  });
  expectProblem(
    await open(receiver, { box: "sent", id: row.id }),
    404,
    "NOT_FOUND",
    "메일을 찾을 수 없습니다.",
  );

  const sent = await list(sender, "?box=sent&page=1");
  expect(sent.status).toBe(200);
  expect(sentPage.parse(sent.body)).toEqual({
    address: SENDER_ADDRESS,
    rows: [row],
    hasNext: false,
  });
  expect(sentPage.parse((await list(sender, "?box=sent&page=2")).body)).toEqual(
    {
      address: SENDER_ADDRESS,
      rows: [],
      hasNext: false,
    },
  );

  // 받는 사람 받은편지함: 한 건, 처음 열 때 unread true, 연 뒤 목록은 false.
  const inbox = inboxPage.parse(
    (await list(receiver, "?box=inbox&page=1")).body,
  );
  expect(inbox.address).toBe(RECEIVER_ADDRESS);
  const received = inbox.rows.filter((r) => r.subject === subject);
  expect(received).toHaveLength(1);
  expect(received[0]).toMatchObject({ address: SENDER_ADDRESS, unread: true });
  const opened = await open(receiver, { box: "inbox", id: received[0].id });
  expect(opened.status).toBe(200);
  const detail = inboxDetail.parse(opened.body);
  expect(detail).toEqual({
    ...received[0],
    body: detail.body,
    replyAddress: SENDER_ADDRESS,
    messageId: `<${row.id}@${DOMAIN}>`,
  });
  expect(detail.body.trim()).toBe(msg.body);
  expect(
    inboxPage
      .parse((await list(receiver, "?box=inbox&page=1")).body)
      .rows.find((r) => r.id === received[0].id)?.unread,
  ).toBe(false);
  expect(
    inboxPage.parse((await list(receiver, "?box=inbox&page=2")).body),
  ).toEqual({
    address: RECEIVER_ADDRESS,
    rows: [],
    hasNext: false,
  });
  expect(
    inboxPage
      .parse((await list(sender, "?box=inbox&page=1")).body)
      .rows.some((r) => r.subject === subject),
  ).toBe(false);

  // 실제 SMTP 메시지 머리글: Message-ID `<{id}@{domain}>`, 보낸 사람, 받는 사람.
  const raw = await rawMessage(RECEIVER, subject);
  expect(header(raw, "Message-ID")).toBe(`<${row.id}@${DOMAIN}>`);
  expect(header(raw, "From")).toContain(SENDER_ADDRESS);
  expect(header(raw, "To")).toContain(RECEIVER_ADDRESS);
  expect(header(raw, "In-Reply-To")).toBeUndefined();

  // 답장: inReplyTo가 In-Reply-To와 References 머리글이 된다.
  const replySubject = "회신 " + subject + " 😀";
  const reply = await send(receiver, {
    requestId: randomUUID(),
    recipient: SENDER_ADDRESS,
    subject: replySubject,
    body: "확인했습니다.",
    inReplyTo: detail.messageId,
  });
  expect(reply.status).toBe(200);
  const replyRow = sentRow.parse(reply.body);
  const replyRaw = await rawMessage(SENDER, replySubject);
  expect(header(replyRaw, "In-Reply-To")).toBe(detail.messageId);
  expect(header(replyRaw, "References")).toBe(detail.messageId);
  expect(header(replyRaw, "Message-ID")).toBe(`<${replyRow.id}@${DOMAIN}>`);
  const senderInbox = inboxPage.parse(
    (await list(sender, "?box=inbox&page=1")).body,
  );
  const back = senderInbox.rows.find((r) => r.subject === replySubject);
  expect(back).toMatchObject({ address: RECEIVER_ADDRESS, unread: true });
  const backDetail = inboxDetail.parse(
    (await open(sender, { box: "inbox", id: back!.id })).body,
  );
  expect(backDetail.body.trim()).toBe("확인했습니다.");
  expect(backDetail.messageId).toBe(`<${replyRow.id}@${DOMAIN}>`);
});

it("받은편지함에서 사라진 메일은 404, 10 MiB를 넘는 메일은 413이다", async () => {
  const subject = "large message " + randomUUID();
  await mailbox(RECEIVER, async (client) => {
    const head =
      `From: Partner <partner@partner.example.test>\r\nTo: ${RECEIVER_ADDRESS}\r\n` +
      `Subject: ${subject}\r\nMessage-ID: <large-${randomUUID()}@partner.example.test>\r\n` +
      `Date: Mon, 01 Jan 2024 00:00:00 +0000\r\nContent-Type: text/plain; charset=us-ascii\r\n\r\n`;
    const line = "x".repeat(998) + "\r\n";
    await client.append(
      "INBOX",
      head + line.repeat(Math.ceil(TEN_MIB / line.length) + 1),
      [],
      new Date("2024-01-01T00:00:00Z"),
    );
  });
  const rows = inboxPage.parse(
    (await list(receiver, "?box=inbox&page=1")).body,
  ).rows;
  const large = rows.find((r) => r.subject === subject);
  expect(large).toMatchObject({
    address: "partner@partner.example.test",
    unread: true,
    date: "2024-01-01T00:00:00.000Z",
  });
  expectProblem(
    await open(receiver, { box: "inbox", id: large!.id }),
    413,
    "MAIL_TOO_LARGE",
    "10 MiB를 넘는 메일은 연결한 메일 서비스에서 열어 주세요.",
  );
  const [validity] = large!.id.split(":");
  const missing = "메일이 이동되었거나 삭제되었습니다. 목록을 다시 조회하세요.";
  expectProblem(
    await open(receiver, { box: "inbox", id: `${validity}:999999` }),
    404,
    "NOT_FOUND",
    missing,
  );
  expectProblem(
    await open(receiver, { box: "inbox", id: `${BigInt(validity) + 1n}:1` }),
    404,
    "NOT_FOUND",
    missing,
  );
});
