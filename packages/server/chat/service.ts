import { createHash } from "node:crypto";
import {
  and,
  asc,
  desc,
  eq,
  exists,
  gt,
  inArray,
  isNull,
  lt,
  sql,
} from "drizzle-orm";
import {
  chatCommand,
  chatQuery,
  readReceipt,
  type ChatCommand,
  type ChatSignal,
} from "../../contracts/chat";
import {
  can,
  chatRoles,
  policyForRole,
  type ExecutionContext,
} from "../../core/authz";
import { ApiError } from "../auth/context";
import { db } from "../db";
import {
  appUsers,
  employees,
  organizations,
  chatRooms as rooms,
  chatMembers as members,
  chatMessages as messages,
  chatRetention as retention,
  commandResults,
  auditEvents,
} from "../db/schema";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
function forbidden(): never {
  throw new ApiError(403, "FORBIDDEN", "채팅을 사용할 권한이 없습니다.");
}

async function actor(tx: Tx, ctx: ExecutionContext, writing = false) {
  const p = ctx.principal;
  if (p.kind !== "user" || !p.employeeId || !can(ctx, "chat.use"))
    return forbidden();
  const [a] = await tx
    .select({
      id: appUsers.id,
      employeeId: employees.id,
      role: appUsers.roleCode,
    })
    .from(appUsers)
    .innerJoin(employees, eq(employees.id, appUsers.employeeId))
    .where(
      and(
        eq(appUsers.id, p.actorId),
        eq(appUsers.employeeId, p.employeeId),
        eq(appUsers.active, 1),
        eq(appUsers.authzVersion, p.authzVersion),
        eq(employees.status, "ACTIVE"),
        isNull(employees.deletedAt),
      ),
    )
    .for(writing ? "update" : "share", { of: appUsers });
  if (!a || !chatRoles.includes(a.role)) return forbidden();
  return { ...a, version: p.authzVersion };
}
function directory(tx: Tx) {
  return and(
    eq(employees.status, "ACTIVE"),
    isNull(employees.deletedAt),
    exists(
      tx
        .select({ id: appUsers.id })
        .from(appUsers)
        .where(
          and(
            eq(appUsers.employeeId, employees.id),
            eq(appUsers.active, 1),
            inArray(appUsers.roleCode, chatRoles),
          ),
        ),
    ),
  );
}
const person = {
  id: employees.id,
  name: employees.name,
  employeeNo: employees.employeeNo,
};
const messageFields = {
  seq: messages.seq,
  senderId: messages.senderId,
  sender: employees.name,
  body: messages.body,
  sentAt: messages.sentAt,
};
export const chatChannel = "ax_chat_events";
function notifyChat(tx: Tx, event: ChatSignal) {
  return tx.execute(
    sql`select pg_notify(${chatChannel}, ${JSON.stringify(event)})`,
  );
}
export function chatIdentity(ctx: ExecutionContext) {
  return db.transaction((tx) => actor(tx, ctx));
}
export async function liveRecipients(roomId: string, online: string[]) {
  if (!online.length) return [];
  return db
    .select({ id: members.employeeId })
    .from(members)
    .where(
      and(eq(members.roomId, roomId), inArray(members.employeeId, online)),
    );
}
function roomSummaries(
  tx: Tx,
  employeeId: string,
  visible: ReturnType<typeof sql> | undefined,
  roomId?: string,
) {
  const unread = tx
    .select({ n: sql<number>`count(*)::int` })
    .from(messages)
    .where(
      and(
        eq(messages.roomId, rooms.id),
        gt(messages.seq, members.readSeq),
        sql`${messages.seq} >= ${members.fromSeq}`,
        sql`${messages.senderId} <> ${employeeId}`,
        visible,
      ),
    );
  return tx
    .select({
      id: rooms.id,
      title: rooms.title,
      unread: sql<number>`(${unread})`,
      notificationMode: members.notificationMode,
      notificationVersion: members.notificationVersion,
    })
    .from(rooms)
    .innerJoin(members, eq(rooms.id, members.roomId))
    .where(
      and(
        eq(members.employeeId, employeeId),
        roomId ? eq(rooms.id, roomId) : undefined,
      ),
    )
    .orderBy(desc(rooms.updatedAt), asc(rooms.id));
}

export async function chatDelivery(ctx: ExecutionContext, event: ChatSignal) {
  return db.transaction(async (tx) => {
    const a = await actor(tx, ctx);
    if (
      (event.kind === "read" || event.kind === "notifications") &&
      event.employeeId !== a.employeeId
    )
      return null;
    if (event.kind === "read" && !event.roomId) return { type: "rooms" };
    if (event.kind === "retention") return { type: "sync" };
    const roomId = event.roomId!;
    const boundary = expiration(await policy(tx));
    const visible = boundary
      ? sql`${messages.sentAt} > ${boundary}`
      : undefined;
    const [room] = await roomSummaries(tx, a.employeeId, visible, roomId);
    if (!room) return null;
    if (event.kind === "read" || event.kind === "notifications")
      return { type: "rooms", room };
    const [member] = await tx
      .select({ fromSeq: members.fromSeq, readSeq: members.readSeq })
      .from(members)
      .where(
        and(
          eq(members.roomId, event.roomId),
          eq(members.employeeId, a.employeeId),
        ),
      )
      .for("share");
    if (!member) return null;
    if (event.kind === "room")
      return { type: "room", roomId: event.roomId, room };
    if (event.seq < member.fromSeq) return null;
    const [message] = await tx
      .select({
        ...messageFields,
        mentioned: sql<boolean>`${a.employeeId}::uuid = ANY(${messages.mentionedEmployeeIds})`,
      })
      .from(messages)
      .innerJoin(employees, eq(employees.id, messages.senderId))
      .where(
        and(
          eq(messages.roomId, event.roomId),
          eq(messages.seq, event.seq),
          boundary ? sql`${messages.sentAt} > ${boundary}` : undefined,
        ),
      );
    return message
      ? {
          type: "message",
          roomId: event.roomId,
          message,
          room,
          notify:
            message.senderId !== a.employeeId &&
            message.seq > member.readSeq &&
            (room.notificationMode === "all" ||
              (room.notificationMode === "mentions" && message.mentioned)),
        }
      : null;
  });
}
async function membership(
  tx: Tx,
  employeeId: string,
  id: string,
  writing = false,
) {
  const [room] = await tx
    .select({
      id: rooms.id,
      title: rooms.title,
      lastSeq: rooms.lastSeq,
      fromSeq: members.fromSeq,
    })
    .from(rooms)
    .innerJoin(members, eq(rooms.id, members.roomId))
    .where(and(eq(rooms.id, id), eq(members.employeeId, employeeId)))
    .for(writing ? "update" : "share", { of: rooms });
  if (!room)
    throw new ApiError(
      404,
      "NOT_FOUND",
      "참여 중인 대화방을 찾을 수 없습니다.",
    );
  return room;
}
async function policy(tx: Tx) {
  const [row] = await tx
    .select({
      days: retention.days,
      version: retention.version,
      expiredThrough: retention.expiredThrough,
    })
    .from(retention)
    .where(eq(retention.id, 1))
    .for("share");
  if (!row) throw new Error("Missing chat retention policy");
  return row;
}
const cutoff = sql`statement_timestamp() - interval '30 days'`;
function expiration(settings: Awaited<ReturnType<typeof policy>>) {
  if (settings.days === 30)
    return sql`greatest(${cutoff}, ${settings.expiredThrough}::timestamptz)`;
  return settings.expiredThrough
    ? sql`${settings.expiredThrough}::timestamptz`
    : undefined;
}

export async function queryChat(ctx: ExecutionContext, input: unknown) {
  const q = chatQuery.parse(input);
  return db.transaction(async (tx) => {
    const a = await actor(tx, ctx);
    if (q.view === "people") {
      const rows = await tx
        .select({ ...person, organization: organizations.name })
        .from(employees)
        .innerJoin(organizations, eq(organizations.id, employees.orgId))
        .where(
          and(
            directory(tx),
            sql`${employees.id} <> ${a.employeeId}`,
            sql`(strpos(lower(${employees.name}), lower(${q.q})) > 0 or strpos(lower(${employees.employeeNo}),lower(${q.q})) > 0 or lower(${employees.email}) = lower(${q.q}))`,
          ),
        )
        .orderBy(asc(employees.name), asc(employees.employeeNo))
        .limit(31);
      return { people: rows.slice(0, 30), hasMore: rows.length > 30 };
    }
    const settings = await policy(tx);
    if (q.view === "retention") {
      if (!policyForRole(a.role).permissions.has("chat.retention.manage"))
        return forbidden();
      return { days: settings.days, version: settings.version };
    }
    const boundary = expiration(settings);
    const visible = boundary
      ? sql`${messages.sentAt} > ${boundary}`
      : undefined;
    if (q.view === "rooms") {
      const rows = await roomSummaries(tx, a.employeeId, visible);
      return { rooms: rows, employeeId: a.employeeId };
    }
    const room = await membership(tx, a.employeeId, q.roomId);
    const people = await tx
      .select({ ...person, mentionable: sql<boolean>`(${directory(tx)})` })
      .from(members)
      .innerJoin(employees, eq(employees.id, members.employeeId))
      .where(eq(members.roomId, room.id))
      .orderBy(asc(employees.name), asc(employees.employeeNo));
    const rows = await tx
      .select(messageFields)
      .from(messages)
      .innerJoin(employees, eq(employees.id, messages.senderId))
      .where(
        and(
          eq(messages.roomId, room.id),
          sql`${messages.seq} >= ${room.fromSeq}`,
          q.before === undefined ? undefined : lt(messages.seq, q.before),
          visible,
        ),
      )
      .orderBy(desc(messages.seq))
      .limit(51);
    return {
      id: room.id,
      title: room.title,
      people,
      messages: rows.slice(0, 50).reverse(),
      hasOlder: rows.length > 50,
    };
  });
}

async function invite(
  tx: Tx,
  id: string,
  ids: string[],
  fromSeq: number,
  lastSeq: number,
) {
  const targets = await tx
    .select({ id: employees.id })
    .from(employees)
    .where(and(directory(tx), inArray(employees.id, ids)))
    .for("share", { of: employees });
  if (targets.length !== ids.length)
    throw new ApiError(
      422,
      "INVALID_MEMBER",
      "재직 중이며 채팅 계정이 연결된 직원을 선택하세요.",
    );
  await tx
    .insert(members)
    .values(
      ids.map((employeeId) => ({
        roomId: id,
        employeeId,
        fromSeq,
        readSeq: lastSeq,
      })),
    )
    .onConflictDoNothing();
}
// 보낸 시점의 방 참여자를 확인한다. 같은 이름이어도 사번이 다르면 별개의 멘션이다.
// 한 메시지에서 조회하는 멘션 후보 수의 상한.
const maxMentions = 50;

async function resolveMentions(tx: Tx, id: string, body: string) {
  if (!body.includes("@")) return [];
  const numbers = [
    ...new Set(
      Array.from(body.matchAll(/\[([A-Za-z0-9-]{1,20})\]/g), (m) => m[1]),
    ),
  ].slice(0, maxMentions);
  if (!numbers.length) return [];
  const candidates = await tx
    .select(person)
    .from(members)
    .innerJoin(employees, eq(employees.id, members.employeeId))
    .where(
      and(
        eq(members.roomId, id),
        inArray(employees.employeeNo, numbers),
        directory(tx),
      ),
    );
  const starts = Array.from(
    body.matchAll(/(?<![\p{L}\p{N}_@])@/gu),
    (m) => m.index,
  );
  return candidates
    .filter((p) =>
      starts.some((at) => body.startsWith(`@${p.name}[${p.employeeNo}]`, at)),
    )
    .map((p) => p.id);
}
type Reply = { roomId?: string; seq?: number; days?: number; version?: number };
async function apply(
  tx: Tx,
  employeeId: string,
  cmd: ChatCommand,
): Promise<Reply> {
  if (cmd.action === "retention") {
    const [row] = await tx
      .update(retention)
      .set({
        days: cmd.days,
        version: sql`${retention.version}+1`,
        expiredThrough: sql`case when ${retention.days}=30 or ${cmd.days}::int=30 then greatest(${retention.expiredThrough}, ${cutoff}) else ${retention.expiredThrough} end`,
      })
      .where(and(eq(retention.id, 1), eq(retention.version, cmd.version)))
      .returning({ days: retention.days, version: retention.version });
    if (!row)
      throw new ApiError(
        409,
        "CONFLICT",
        "보관 설정이 변경됐습니다. 다시 조회하세요.",
      );
    return row;
  }
  if (cmd.action === "create") {
    const others = cmd.employeeIds.filter((id) => id !== employeeId);
    if (!others.length)
      throw new ApiError(
        422,
        "INVALID_MEMBER",
        "다른 직원을 한 명 이상 선택하세요.",
      );
    const [room] = await tx
      .insert(rooms)
      .values({ title: cmd.title })
      .returning({ id: rooms.id });
    await invite(tx, room.id, [employeeId, ...others], 1, 0);
    return { roomId: room.id };
  }
  const room = await membership(tx, employeeId, cmd.roomId, true);
  if (cmd.action === "notifications") {
    const [saved] = await tx
      .update(members)
      .set({
        notificationMode: cmd.mode,
        notificationVersion: sql`${members.notificationVersion} + 1`,
      })
      .where(
        and(
          eq(members.roomId, room.id),
          eq(members.employeeId, employeeId),
          eq(members.notificationVersion, cmd.version),
        ),
      )
      .returning({ version: members.notificationVersion });
    if (!saved)
      throw new ApiError(
        409,
        "CONFLICT",
        "다른 기기에서 알림 설정을 변경했습니다. 현재 설정을 확인하세요.",
      );
    return { roomId: room.id, version: saved.version };
  }
  if (cmd.action === "invite") {
    await invite(
      tx,
      room.id,
      cmd.employeeIds,
      cmd.history === "all" ? 1 : room.lastSeq + 1,
      room.lastSeq,
    );
    return { roomId: room.id };
  }
  const mentionedEmployeeIds = await resolveMentions(tx, room.id, cmd.body);
  const seq = room.lastSeq + 1;
  await tx.insert(messages).values({
    roomId: room.id,
    senderId: employeeId,
    seq,
    body: cmd.body,
    mentionedEmployeeIds,
  });
  await tx
    .update(rooms)
    .set({ lastSeq: seq, updatedAt: sql`clock_timestamp()` })
    .where(eq(rooms.id, room.id));
  return { roomId: room.id, seq };
}
export async function changeChat(ctx: ExecutionContext, input: unknown) {
  const cmd = chatCommand.parse(input);
  return db.transaction(async (tx) => {
    const a = await actor(tx, ctx, true);
    if (
      cmd.action === "retention" &&
      !policyForRole(a.role).permissions.has("chat.retention.manage")
    )
      return forbidden();
    const operation = `chat.${cmd.action}`;
    const hash = createHash("sha256")
      .update(JSON.stringify([a.employeeId, cmd]))
      .digest("hex");
    const [prior] = await tx
      .select()
      .from(commandResults)
      .where(
        and(
          eq(commandResults.actorId, a.id),
          eq(commandResults.operation, operation),
          eq(commandResults.idempotencyKey, cmd.requestId),
        ),
      );
    if (prior) {
      if (prior.authzVersion !== a.version) return forbidden();
      if (prior.payloadHash !== hash)
        throw new ApiError(409, "CONFLICT", "이미 사용한 요청 ID입니다.");
      const reply = prior.result as Reply;
      if (reply.roomId) await membership(tx, a.employeeId, reply.roomId);
      return reply;
    }
    const result = await apply(tx, a.employeeId, cmd);
    await tx.insert(commandResults).values({
      actorId: a.id,
      operation,
      idempotencyKey: cmd.requestId,
      payloadHash: hash,
      authzVersion: a.version,
      httpStatus: 200,
      result,
    });
    await tx.insert(auditEvents).values({
      actorId: a.id,
      correlationId: ctx.correlationId,
      action: operation,
      outcome: "SUCCESS",
      subjectIds: [
        ...(result.roomId ? [result.roomId] : []),
        ...("employeeIds" in cmd ? cmd.employeeIds : []),
      ],
      changedFields:
        cmd.action === "retention"
          ? [`days=${cmd.days}`]
          : cmd.action === "invite"
            ? [`history=${cmd.history}`]
            : [],
      source: "groupware",
    });
    if (cmd.action === "retention") await notifyChat(tx, { kind: "retention" });
    else if (cmd.action === "notifications")
      await notifyChat(tx, {
        kind: "notifications",
        employeeId: a.employeeId,
        roomId: cmd.roomId,
      });
    else if (result.roomId) {
      if (cmd.action === "send" && result.seq)
        await notifyChat(tx, {
          kind: "message",
          roomId: result.roomId,
          seq: result.seq,
        });
      else await notifyChat(tx, { kind: "room", roomId: result.roomId });
    }
    return result;
  });
}
export async function markChatRead(ctx: ExecutionContext, input: unknown) {
  const { roomId, through } = readReceipt.parse(input);
  return db.transaction(async (tx) => {
    const a = await actor(tx, ctx);
    const room = await membership(tx, a.employeeId, roomId);
    const next = Math.min(through, room.lastSeq);
    const advanced = await tx
      .update(members)
      .set({ readSeq: next })
      .where(
        and(
          eq(members.roomId, roomId),
          eq(members.employeeId, a.employeeId),
          lt(members.readSeq, next),
        ),
      )
      .returning({ id: members.employeeId });
    if (advanced.length)
      await notifyChat(tx, { kind: "read", roomId, employeeId: a.employeeId });
    return { ok: true };
  });
}
export async function pruneExpiredChat() {
  return db.transaction(async (tx) => {
    const boundary = expiration(await policy(tx));
    if (!boundary) return 0;
    const result = await tx.execute(sql`delete from chat_messages m using
     (select room_id,seq from chat_messages where sent_at <= ${boundary} order by sent_at limit 1000 for update skip locked) old
     where m.room_id=old.room_id and m.seq=old.seq`);
    if (result.rowCount) await notifyChat(tx, { kind: "retention" });
    return result.rowCount ?? 0;
  });
}
