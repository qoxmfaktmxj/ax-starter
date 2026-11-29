import { z } from "zod";

const employeeIds = z
  .array(z.uuid())
  .min(1)
  .max(100)
  .transform((ids) => [...new Set(ids)].sort());
const roomId = z.uuid();
const requestId = z.uuid();
export const notificationMode = z.enum(["all", "mentions", "off"]);
export const chatCommand = z.discriminatedUnion("action", [
  z
    .object({
      action: z.literal("create"),
      requestId,
      title: z.string().trim().min(1).max(80),
      employeeIds,
    })
    .strict(),
  z
    .object({
      action: z.literal("invite"),
      requestId,
      roomId,
      employeeIds,
      history: z.enum(["sinceInvite", "all"]),
    })
    .strict(),
  z
    .object({
      action: z.literal("send"),
      requestId,
      roomId,
      body: z.string().trim().min(1).max(4000),
    })
    .strict(),
  z
    .object({
      action: z.literal("notifications"),
      roomId,
      requestId,
      mode: notificationMode,
      version: z.number().int().positive(),
    })
    .strict(),
  z
    .object({
      action: z.literal("retention"),
      requestId,
      days: z.union([z.literal(0), z.literal(30)]),
      version: z.number().int().positive(),
    })
    .strict(),
]);
export type ChatCommand = z.infer<typeof chatCommand>;

export const chatSignal = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("message"),
    roomId,
    seq: z.number().int().positive(),
  }),
  z.object({ kind: z.literal("room"), roomId }),
  z.object({
    kind: z.literal("read"),
    roomId: roomId.optional(),
    employeeId: z.uuid(),
  }),
  z.object({ kind: z.literal("notifications"), roomId, employeeId: z.uuid() }),
  z.object({ kind: z.literal("retention") }),
]);
export type ChatSignal = z.infer<typeof chatSignal>;
export const readReceipt = z
  .object({ roomId, through: z.number().int().min(0).max(2147483647) })
  .strict();
export const chatQuery = z.discriminatedUnion("view", [
  z.object({ view: z.literal("rooms") }).strict(),
  z
    .object({ view: z.literal("people"), q: z.string().trim().min(1).max(254) })
    .strict(),
  z
    .object({
      view: z.literal("room"),
      roomId,
      before: z.coerce.number().int().positive().max(2147483647).optional(),
    })
    .strict(),
  z.object({ view: z.literal("retention") }).strict(),
]);
