import { and, desc, eq } from "drizzle-orm";
import nodemailer from "nodemailer";
import { z } from "zod";
import {
  mailCompose,
  type Delivery,
  type MailDetail,
  type MailPage,
  type MailRow,
} from "../../contracts/mail";
import type { ExecutionContext } from "../../core/authz";
import { ApiError } from "../auth/context";
import { approvalActor, requireGrant } from "../approvals/service";
import { db } from "../db";
import { auditEvents, sentMail } from "../db/schema";
import { mailAccount } from "./account";
import { inbox, openInbox } from "./imap";
import { notFound } from "../errors";

type Sent = typeof sentMail.$inferSelect;
function sentRow(
  m: Pick<Sent, "id" | "subject" | "recipient" | "createdAt" | "state">,
): MailRow {
  const state =
    m.state === "submitting" && Date.now() - m.createdAt.getTime() > 120000
      ? "unknown"
      : m.state;
  return {
    id: m.id,
    subject: m.subject,
    date: m.createdAt.toISOString(),
    address: m.recipient,
    state,
  };
}
export async function listMail(
  ctx: ExecutionContext,
  box: "inbox" | "sent",
  page: number,
): Promise<MailPage> {
  const account = await mailAccount(ctx);
  if (box === "inbox") return inbox(account, page);
  const rows = await db
    .select({
      id: sentMail.id,
      subject: sentMail.subject,
      recipient: sentMail.recipient,
      createdAt: sentMail.createdAt,
      state: sentMail.state,
    })
    .from(sentMail)
    .where(eq(sentMail.ownerId, ctx.principal.actorId))
    .orderBy(desc(sentMail.createdAt), desc(sentMail.id))
    .offset((page - 1) * 25)
    .limit(26);
  return {
    address: account.address,
    rows: rows.slice(0, 25).map(sentRow),
    hasNext: rows.length > 25,
  };
}
export async function readMail(
  ctx: ExecutionContext,
  box: "inbox" | "sent",
  id: string,
): Promise<MailDetail> {
  const account = await mailAccount(ctx);
  if (box === "inbox") return openInbox(account, id);
  const [message] = await db
    .select()
    .from(sentMail)
    .where(
      and(
        eq(sentMail.id, z.uuid().parse(id)),
        eq(sentMail.ownerId, ctx.principal.actorId),
      ),
    );
  if (!message) throw notFound("메일을 찾을 수 없습니다.");
  return { ...sentRow(message), body: message.body };
}

export async function sendMail(ctx: ExecutionContext, input: unknown) {
  const data = mailCompose.parse(input);
  const account = await mailAccount(ctx);
  const reserved = await db.transaction(async (tx) => {
    const actor = await approvalActor(tx, ctx, true);
    requireGrant(ctx, actor, "mail.use");
    const [previous] = await tx
      .select()
      .from(sentMail)
      .where(
        and(
          eq(sentMail.ownerId, actor.id),
          eq(sentMail.requestId, data.requestId),
        ),
      );
    if (previous) {
      if (
        previous.recipient !== data.recipient ||
        previous.subject !== data.subject ||
        previous.body !== data.body ||
        previous.inReplyTo !== data.inReplyTo
      )
        throw new ApiError(
          409,
          "IDEMPOTENCY_KEY_REUSED",
          "같은 요청 ID의 메일 내용이 다릅니다.",
        );
      return { record: previous, fresh: false };
    }
    const [record] = await tx
      .insert(sentMail)
      .values({
        ...data,
        ownerId: actor.id,
        sender: account.address,
        state: "submitting",
      })
      .returning();
    return { record, fresh: true };
  });
  if (!reserved.fresh) return sentRow(reserved.record);
  // SMTP acceptance cannot share a database transaction. A reserved attempt is never submitted twice.
  const transport = nodemailer.createTransport({
    ...account.smtp,
    auth: { user: account.user, pass: account.pass },
    requireTLS: !account.fixture && !account.smtp.secure,
    ignoreTLS: account.fixture,
    connectionTimeout: 8000,
    greetingTimeout: 8000,
    socketTimeout: 20000,
    disableFileAccess: true,
    disableUrlAccess: true,
  });
  let state: Delivery;
  try {
    await transport.sendMail({
      from: account.address,
      to: data.recipient,
      subject: data.subject,
      text: data.body,
      inReplyTo: data.inReplyTo ?? undefined,
      references: data.inReplyTo ?? undefined,
      messageId:
        "<" + reserved.record.id + "@" + account.address.split("@")[1] + ">",
    });
    state = "accepted";
  } catch (err) {
    const e = err as { responseCode?: number; code?: string };
    state =
      (e.responseCode ?? 0) >= 400 ||
      ["EAUTH", "EDNS", "ECONNREFUSED", "EENVELOPE"].includes(e.code ?? "")
        ? "failed"
        : "unknown";
  } finally {
    transport.close();
  }
  return db.transaction(async (tx) => {
    const [record] = await tx
      .update(sentMail)
      .set({ state })
      .where(eq(sentMail.id, reserved.record.id))
      .returning();
    await tx.insert(auditEvents).values({
      actorId: ctx.principal.actorId,
      correlationId: ctx.correlationId,
      action: "mail.send",
      outcome:
        state === "accepted"
          ? "SUCCESS"
          : state === "failed"
            ? "FAILED"
            : "UNKNOWN",
      source: "web",
      subjectIds: [record.id],
      changedFields: ["state"],
    });
    return sentRow(record);
  });
}
