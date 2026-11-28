import { z } from "zod";

export const mailCompose = z.strictObject({
  requestId: z.uuid(),
  recipient: z.email().max(254),
  subject: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .regex(/^[^\r\n]+$/),
  body: z
    .string()
    .max(50000)
    .refine((body) => body.trim().length > 0),
  inReplyTo: z
    .string()
    .max(500)
    .regex(/^<[^<>\s]+>$/)
    .nullable()
    .default(null),
});
export const mailboxQuery = z.object({
  box: z.enum(["inbox", "sent"]).default("inbox"),
  page: z.coerce.number().int().min(1).max(1000000).default(1),
});
export const inboxKey = z.string().regex(/^[1-9]\d{0,19}:[1-9]\d{0,9}$/);
export type MailBox = "inbox" | "sent";
export type Delivery = "submitting" | "accepted" | "failed" | "unknown";
export type MailRow = {
  id: string;
  address: string;
  subject: string;
  date: string;
  unread?: boolean;
  state?: Delivery;
};
export type MailDetail = MailRow & {
  body: string;
  replyAddress?: string;
  messageId?: string;
};
export type MailPage = { address: string; rows: MailRow[]; hasNext: boolean };
