import { randomUUID } from "node:crypto";
import { afterAll, expect, it } from "vitest";
import { inArray } from "drizzle-orm";
import { resolveActorContext } from "../../packages/server/auth/context";
import { db } from "../../packages/server/db";
import { sentMail } from "../../packages/server/db/schema";
import {
  readMail,
  sendMail,
  listMail,
} from "../../packages/server/mail/service";
const admin = "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
  other = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
const requestId = randomUUID(),
  subject = "메일 재전송 확인 " + requestId;
afterAll(async () => {
  await db.delete(sentMail).where(inArray(sentMail.requestId, [requestId]));
});
it("재전송 경쟁에서 한 건만 접수하고 다른 계정의 발신 기록과 본문을 보호한다", async () => {
  const sender = await resolveActorContext(admin),
    receiver = await resolveActorContext(other);
  const msg = {
    requestId,
    recipient: "org-manager@ax.example.test",
    subject,
    body: "사내 테스트 편지",
  };
  const [a, b] = await Promise.all([
    sendMail(sender, msg),
    sendMail(sender, msg),
  ]);
  expect(a.id).toBe(b.id);
  expect((await sendMail(sender, msg)).state).toBe("accepted");
  expect((await readMail(sender, "sent", a.id)).body).toBe(msg.body);
  await expect(readMail(receiver, "sent", a.id)).rejects.toMatchObject({
    status: 404,
  });
  await expect(
    sendMail(sender, { ...msg, subject: "변경" }),
  ).rejects.toMatchObject({ status: 409 });
  const rows = (await listMail(receiver, "inbox", 1)).rows.filter(
    (row) => row.subject === subject,
  );
  expect(rows).toHaveLength(1);
  expect((await readMail(receiver, "inbox", rows[0].id)).body.trim()).toBe(
    msg.body,
  );
  expect(
    (await listMail(receiver, "inbox", 1)).rows.find((x) => x.id === rows[0].id)
      ?.unread,
  ).toBe(false);
  expect(
    (await listMail(sender, "inbox", 1)).rows.some(
      (row) => row.subject === subject,
    ),
  ).toBe(false);
  await expect(
    sendMail({ ...sender, permissions: new Set() }, msg),
  ).rejects.toMatchObject({ status: 403 });
  await expect(
    sendMail(sender, { ...msg, recipient: "invalid" }),
  ).rejects.toMatchObject({ name: "ZodError" });
});
