import {
  ImapFlow,
  type FetchMessageObject,
  type MailboxObject,
} from "imapflow";
import { simpleParser } from "mailparser";
import { ApiError } from "../auth/context";
import type { MailAccount } from "./account";
import {
  inboxKey,
  type MailDetail,
  type MailPage,
  type MailRow,
} from "../../contracts/mail";

async function withInbox<T>(
  account: MailAccount,
  run: (client: ImapFlow, box: MailboxObject) => Promise<T>,
) {
  const client = new ImapFlow({
    ...account.imap,
    auth: { user: account.user, pass: account.pass },
    logger: false,
    doSTARTTLS: account.fixture
      ? false
      : !account.imap.secure
        ? true
        : undefined,
    connectionTimeout: 8000,
    greetingTimeout: 8000,
    socketTimeout: 15000,
    disableAutoIdle: true,
  });
  client.on("error", () => {
    /* Connection errors are reported by the active IMAP command. */
  });
  try {
    await client.connect();
    const box = await client.mailboxOpen("INBOX");
    return await run(client, box);
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw new ApiError(
      503,
      "MAIL_UNAVAILABLE",
      "받은편지함에 연결하지 못했습니다. 다시 조회하세요.",
    );
  } finally {
    client.close();
  }
}
function row(message: FetchMessageObject, box: MailboxObject): MailRow {
  const date = new Date(message.internalDate || 0);
  return {
    id: box.uidValidity.toString() + ":" + message.uid,
    address: message.envelope?.from?.[0]?.address ?? "",
    subject: message.envelope?.subject || "(제목 없음)",
    date: date.toISOString(),
    unread: !message.flags?.has("\\Seen"),
  };
}
export function inbox(account: MailAccount, page: number): Promise<MailPage> {
  return withInbox(account, async (client, box) => {
    const end = box.exists - (page - 1) * 25,
      start = Math.max(1, end - 24);
    const messages =
      end > 0
        ? await client.fetchAll(start + ":" + end, {
            uid: true,
            envelope: true,
            flags: true,
            internalDate: true,
          })
        : [];
    return {
      address: account.address,
      rows: messages.reverse().map((msg) => row(msg, box)),
      hasNext: start > 1,
    };
  });
}
export async function openInbox(
  account: MailAccount,
  id: string,
): Promise<MailDetail> {
  const [validity, uid] = inboxKey.parse(id).split(":");
  return withInbox(account, async (client, box) => {
    const missing = () =>
      new ApiError(
        404,
        "NOT_FOUND",
        "메일이 이동되었거나 삭제되었습니다. 목록을 다시 조회하세요.",
      );
    if (box.uidValidity.toString() !== validity) throw missing();
    const msg = await client.fetchOne(
      uid,
      {
        uid: true,
        envelope: true,
        internalDate: true,
        flags: true,
        size: true,
      },
      { uid: true },
    );
    if (!msg) throw missing();
    // Bound MIME parsing, including attachments, before downloading the message.
    if ((msg.size ?? Infinity) > 10 * 1024 * 1024)
      throw new ApiError(
        413,
        "MAIL_TOO_LARGE",
        "10 MiB를 넘는 메일은 연결한 메일 서비스에서 열어 주세요.",
      );
    const source = await client.fetchOne(uid, { source: true }, { uid: true });
    if (!source || !source.source) throw missing();
    const parsed = await simpleParser(source.source, {
      skipTextToHtml: true,
      skipImageLinks: true,
    });
    await client.messageFlagsAdd(uid, ["\\Seen"], { uid: true });
    return {
      ...row(msg, box),
      body: parsed.text || "(텍스트 본문 없음)",
      replyAddress:
        msg.envelope?.replyTo?.[0]?.address || msg.envelope?.from?.[0]?.address,
      messageId:
        parsed.messageId && /^<[^<>\s]{1,498}>$/.test(parsed.messageId)
          ? parsed.messageId
          : undefined,
    };
  });
}
