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
