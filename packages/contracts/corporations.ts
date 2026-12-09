import { z } from "zod";

export const corporationCommand = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("save"),
    requestId: z.uuid(),
    id: z.uuid().nullable(),
    rowVersion: z.number().int().positive().nullable(),
    code: z
      .string()
      .trim()
      .regex(/^[A-Z0-9_-]{1,20}$/),
    name: z.string().trim().min(1).max(120),
    businessNumber: z
      .string()
      .regex(/^\d{10}$/)
      .nullable(),
  }),
  z.strictObject({
    action: z.literal("assign"),
    requestId: z.uuid(),
    orgId: z.uuid(),
    corporationId: z.uuid(),
    startsOn: z.iso.date(),
    reason: z.string().trim().min(1).max(200),
    previousId: z.uuid().nullable(),
  }),
  z.strictObject({
    action: z.literal("cancel"),
    requestId: z.uuid(),
    orgId: z.uuid(),
    assignmentId: z.uuid(),
  }),
]);
export type Corporation = {
  id: string;
  code: string;
  name: string;
  businessNumber: string | null;
  rowVersion: number;
};
export type CorporationDirectory = {
  today: string;
  asOf: string;
  corporations: Corporation[];
  departments: {
    id: string;
    code: string;
    name: string;
    corporationId: string | null;
    latestId: string | null;
  }[];
  history: {
    id: string;
    orgId: string;
    corporationId: string;
    startsOn: string;
    reason: string;
    cancelled: boolean;
  }[];
};
