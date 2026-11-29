import { randomUUID } from "node:crypto";
import { and, eq, inArray, sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { resolveActorContext } from "../../packages/server/auth/context";
import {
  changeChat,
  chatDelivery,
  markChatRead,
  pruneExpiredChat,
  queryChat,
} from "../../packages/server/chat/service";
import { db } from "../../packages/server/db";
import {
  appUsers,
  chatMessages,
  chatRetention,
  chatRooms,
  commandResults,
  employees,
  organizations,
} from "../../packages/server/db/schema";
import type { ExecutionContext } from "../../packages/core/authz";

const users = Array.from({ length: 5 }, () => randomUUID());
const people = users.map(() => randomUUID());
const org = randomUUID(),
  tag = randomUUID().slice(0, 8);
const ctx: ExecutionContext[] = [];
const created: string[] = [];
let original: typeof chatRetention.$inferSelect;
beforeAll(async () => {
  [original] = await db.select().from(chatRetention);
  await db
    .update(chatRetention)
    .set({ days: 0, expiredThrough: null })
    .where(eq(chatRetention.id, 1));
  await db
    .insert(organizations)
    .values({ id: org, code: tag, name: "가상 채팅 조직" });
  await db.insert(employees).values(
    people.map((id, i) => ({
      id,
      employeeNo: tag + i,
      name: "가상채팅" + tag + i,
      orgId: org,
      hireDate: "2026-01-01",
      email: `${tag}${i}@example.invalid`,
    })),
  );
  await db.insert(appUsers).values(
    users.map((id, i) => ({
      id,
      issuer: "chat-test",
      subject: id,
      employeeId: people[i],
      orgId: org,
      roleCode: i === 0 ? "HR_ADMIN" : "PURCHASER",
      dataScope: "SELF",
    })),
  );
  for (const id of users) ctx.push(await resolveActorContext(id));
});
afterAll(async () => {
  await db
    .update(chatRetention)
    .set({
      days: original.days,
      version: original.version,
      expiredThrough: original.expiredThrough,
    })
    .where(eq(chatRetention.id, 1));
  if (created.length)
    await db.delete(chatRooms).where(inArray(chatRooms.id, created));
  await db.delete(commandResults).where(inArray(commandResults.actorId, users));
  await db.delete(appUsers).where(inArray(appUsers.id, users));
  await db.delete(employees).where(inArray(employees.id, people));
  await db.delete(organizations).where(eq(organizations.id, org));
});
async function room() {
  const cmd = {
    action: "create",
    requestId: randomUUID(),
    title: "그룹 검증",
    employeeIds: [people[1], people[2]],
  };
  const { roomId } = await changeChat(ctx[0], cmd);
  created.push(roomId!);
  expect(await changeChat(ctx[0], cmd)).toEqual({ roomId });
  return roomId!;
}
const send = (i: number, id: string, body: string) =>
  changeChat(ctx[i], {
    action: "send",
    requestId: randomUUID(),
    roomId: id,
    body,
  });
const invite = (id: string, i: number, history: string, inviter = 0) =>
  changeChat(ctx[inviter], {
    action: "invite",
    requestId: randomUUID(),
    roomId: id,
    employeeIds: [people[i]],
    history,
  });
async function history(i: number, id: string, before?: number) {
  const result = await queryChat(ctx[i], { view: "room", roomId: id, before });
  if (!("messages" in result) || !result.messages)
    throw Error("Expected conversation");
  return { ...result, messages: result.messages };
}
it("finds HR identities by name, number and full email, returning only directory fields", async () => {
  for (const q of [
    "가상채팅" + tag + "2",
    tag + "2",
    tag + "2@EXAMPLE.INVALID",
  ]) {
    const result = await queryChat(ctx[1], { view: "people", q });
    expect(result).toEqual({
      hasMore: false,
      people: [
        {
          id: people[2],
          name: "가상채팅" + tag + "2",
          employeeNo: tag + "2",
          organization: "가상 채팅 조직",
        },
      ],
    });
  }
});
it("isolates rooms, preserves each invite's history boundary, unread counts and idempotency", async () => {
  const id = await room();
  await send(1, id, "초대 전");
  await expect(history(3, id)).rejects.toMatchObject({ status: 404 });
  await expect(send(3, id, "unauthorized")).rejects.toMatchObject({
    status: 404,
  });
  await invite(id, 3, "sinceInvite");
  await invite(id, 4, "all", 1);
  expect(
    await chatDelivery(ctx[3], { kind: "message", roomId: id, seq: 1 }),
  ).toBeNull();
  expect(
    await chatDelivery(ctx[4], { kind: "message", roomId: id, seq: 1 }),
  ).toMatchObject({ message: { body: "초대 전" } });
  const cmd = {
    action: "send",
    roomId: id,
    requestId: randomUUID(),
    body: "초대 후",
  };
  const [first, retry] = await Promise.all([
    changeChat(ctx[2], cmd),
    changeChat(ctx[2], cmd),
  ]);
  expect(retry).toEqual(first);
  await expect(
    changeChat(ctx[2], { ...cmd, body: "다른 원문" }),
  ).rejects.toMatchObject({ status: 409 });
  await invite(id, 3, "all");
  expect((await history(3, id)).messages.map((m) => m.body)).toEqual([
    "초대 후",
  ]);
  expect((await history(3, id, 2)).messages).toEqual([]);
  expect((await history(4, id)).messages.map((m) => m.body)).toEqual([
    "초대 전",
    "초대 후",
  ]);
  expect((await history(0, id)).people).toHaveLength(5);
  expect(await queryChat(ctx[3], { view: "rooms" })).toMatchObject({
    rooms: [{ id, unread: 1 }],
  });
  expect(
    await chatDelivery(ctx[3], { kind: "message", roomId: id, seq: 2 }),
  ).toMatchObject({ room: { id, unread: 1 } });
  await markChatRead(ctx[3], { roomId: id, through: 2 });
  const read = { kind: "read", roomId: id, employeeId: people[3] } as const;
  expect(await chatDelivery(ctx[3], read)).toMatchObject({
    type: "rooms",
    room: { id, unread: 0 },
  });
  expect(await chatDelivery(ctx[4], read)).toBeNull();
  expect(await queryChat(ctx[3], { view: "rooms" })).toMatchObject({
    rooms: [{ id, unread: 0 }],
  });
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
  const notify = async (i: number, body: string, roomId = id) => {
    const { seq } = await send(0, roomId, body);
    return chatDelivery(ctx[i], { kind: "message", roomId, seq: seq! });
  };
  const token = (i: number) => `@가상채팅${tag}${i}[${tag}${i}]`;
  expect(await notify(1, "일반 메시지")).toMatchObject({
    notify: true,
    room: { notificationMode: "all" },
  });
  const saved = await changeChat(ctx[1], pref);
  expect(saved.version).toBe(2);
  expect(await changeChat(ctx[1], pref)).toEqual(saved);
  await expect(
    changeChat(ctx[1], { ...pref, mode: "off", requestId: randomUUID() }),
  ).rejects.toMatchObject({ status: 409 });
  await expect(changeChat(ctx[3], pref)).rejects.toMatchObject({ status: 404 });
  expect(await notify(1, "일반 메시지")).toMatchObject({
    notify: false,
    message: { mentioned: false },
  });
  expect(await notify(1, token(2))).toMatchObject({ notify: false });
  expect(await notify(1, "mail" + token(1))).toMatchObject({ notify: false });
  expect(
    await notify(1, [token(1), token(1), token(2), token(3)].join(" ")),
  ).toMatchObject({ notify: true, message: { mentioned: true } });
  const [last] = await db
    .select({ ids: chatMessages.mentionedEmployeeIds })
    .from(chatMessages)
    .where(and(eq(chatMessages.roomId, id), eq(chatMessages.seq, 5)));
  expect(last.ids.sort()).toEqual([people[1], people[2]].sort());
  expect(await notify(1, "다른 방", another)).toMatchObject({
    notify: true,
    room: { notificationMode: "all" },
  });
  expect(await notify(2, "다른 수신자")).toMatchObject({ notify: true });
  await changeChat(ctx[1], {
    ...pref,
    mode: "off",
    version: 2,
    requestId: randomUUID(),
  });
  expect(await notify(1, token(1))).toMatchObject({
    notify: false,
    message: { mentioned: true },
    room: { notificationVersion: 3, notificationMode: "off" },
  });
  expect(await notify(1, "일반")).toMatchObject({ notify: false });
  expect(await queryChat(ctx[1], { view: "rooms" })).toMatchObject({
    rooms: expect.arrayContaining([
      expect.objectContaining({ id, unread: 8, notificationMode: "off" }),
    ]),
  });
});
it("rechecks active HR status and rolls back the entire invitation if one target is unavailable", async () => {
  const id = await room();
  await db
    .update(employees)
    .set({ status: "LEAVE" })
    .where(eq(employees.id, people[4]));
  try {
    expect(
      await queryChat(ctx[0], { view: "people", q: tag + "4" }),
    ).toMatchObject({ people: [] });
    await expect(
      changeChat(ctx[1], {
        action: "invite",
        roomId: id,
        requestId: randomUUID(),
        employeeIds: [people[3], people[4]],
        history: "all",
      }),
    ).rejects.toMatchObject({ status: 422 });
    await expect(history(3, id)).rejects.toMatchObject({ status: 404 });
    await expect(queryChat(ctx[4], { view: "rooms" })).rejects.toMatchObject({
      status: 403,
    });
  } finally {
    await db
      .update(employees)
      .set({ status: "ACTIVE" })
      .where(eq(employees.id, people[4]));
  }
});
it("keeps all pages permanently by default, restricts policy changes and purges only expired bodies", async () => {
  const id = await room();
  const first = {
    action: "send",
    roomId: id,
    requestId: randomUUID(),
    body: "오래된 대화",
  };
  await changeChat(ctx[1], first);
  await db
    .update(chatMessages)
    .set({ sentAt: sql`now()-interval '31 days'` })
    .where(eq(chatMessages.roomId, id));
  for (let i = 0; i < 52; i++) await send(2, id, `recent-${i}`);
  const latest = await history(0, id);
  expect(latest.messages).toHaveLength(50);
  expect(latest.hasOlder).toBe(true);
  expect(
    (await history(1, id, latest.messages[0].seq)).messages.map((m) => m.seq),
  ).toEqual([1, 2, 3]);
  expect(await pruneExpiredChat()).toBe(0);
  const policy = await queryChat(ctx[0], { view: "retention" });
  if (typeof policy.version !== "number") throw Error("Expected policy");
  const config = {
    action: "retention",
    days: 30,
    version: policy.version,
    requestId: randomUUID(),
  };
  await expect(changeChat(ctx[1], config)).rejects.toMatchObject({
    status: 403,
  });
  await changeChat(ctx[0], config);
  expect(
    await chatDelivery(ctx[1], { kind: "message", roomId: id, seq: 1 }),
  ).toBeNull();
  await expect(
    changeChat(ctx[0], { ...config, requestId: randomUUID() }),
  ).rejects.toMatchObject({ status: 409 });
  expect((await history(1, id, 2)).messages).toEqual([]);
  await changeChat(ctx[0], {
    ...config,
    days: 0,
    version: policy.version + 1,
    requestId: randomUUID(),
  });
  expect((await history(1, id, 2)).messages).toEqual([]);
  expect(await pruneExpiredChat()).toBe(1);
  expect(await changeChat(ctx[1], first)).toEqual({ roomId: id, seq: 1 });
  expect((await history(1, id, 2)).messages).toEqual([]);
});
