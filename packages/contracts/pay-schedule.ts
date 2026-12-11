import { z } from "zod";

export const scheduleMonth = z
  .string()
  .regex(/^(?:19|20)\d{2}-(?:0[1-9]|1[0-2])$/);
export const scheduleAdjustment = z.enum(["NONE", "PREVIOUS", "NEXT"]);
export const payScheduleCommand = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("create"),
    requestId: z.uuid(),
    orgId: z.uuid(),
    previousId: z.uuid().nullable(),
    effectiveMonth: scheduleMonth,
    label: z.string().trim().min(1).max(100),
    monthOffset: z.union([z.literal(0), z.literal(1)]),
    day: z.int().min(1).max(31).nullable(),
    adjustment: scheduleAdjustment,
  }),
  z.strictObject({
    action: z.literal("cancel"),
    requestId: z.uuid(),
    orgId: z.uuid(),
    id: z.uuid(),
  }),
]);
export type PaySchedule = {
  id: string;
  label: string;
  effectiveMonth: string;
  monthOffset: number;
  day: number | null;
  adjustment: z.infer<typeof scheduleAdjustment>;
  cancelled: boolean;
};
export type PayScheduleView = {
  today: string;
  organizations: { id: string; name: string }[];
  orgId: string | null;
  canWrite: boolean;
  rules: PaySchedule[];
  suggestion: {
    ruleId: string;
    label: string;
    baseDate: string;
    payDate: string;
  } | null;
};
