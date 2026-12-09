import { z } from "zod";

const id = z.uuid();
const version = z.number().int().min(1);
const caseTarget = { requestId: id, caseId: id, rowVersion: version };
export const retirementStatuses = ["DRAFT", "CONFIRMED", "CANCELLED"] as const;
export type RetirementStatus = (typeof retirementStatuses)[number];
export const retirementCommand = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("createItem"),
    requestId: id,
    code: z
      .string()
      .trim()
      .min(1)
      .max(20)
      .regex(/^[A-Za-z0-9_-]+$/)
      .transform((value) => value.toUpperCase()),
    title: z.string().trim().min(1).max(100),
    required: z.boolean(),
  }),
  z.strictObject({
    action: z.literal("createCase"),
    requestId: id,
    employeeId: id,
    date: z.iso.date(),
    reason: z.string().trim().min(1).max(300),
  }),
  z.strictObject({
    action: z.literal("checkItem"),
    ...caseTarget,
    itemId: id,
    checked: z.boolean(),
  }),
  z.strictObject({ action: z.enum(["confirm", "cancel"]), ...caseTarget }),
]);
export type RetirementCommand = z.infer<typeof retirementCommand>;
export const retirementQuery = z.object({
  employee: z.string().trim().max(80).default(""),
  caseId: id.optional(),
  page: z.coerce.number().int().min(1).max(10000).default(1),
});
export type RetirementItem = {
  id: string;
  code: string;
  title: string;
  required: boolean;
};
export type RetirementCheck = RetirementItem & {
  checkedBy: string | null;
  checkedAt: string | null;
};
export type RetirementEntry = {
  id: string;
  employeeNo: string;
  employeeName: string;
  orgName: string;
  date: string;
  reason: string;
  status: RetirementStatus;
  rowVersion: number;
  items: RetirementCheck[];
  confirmedAt: string | null;
};
export type RetirementOverview = {
  today: string;
  items: RetirementItem[];
  employees: {
    id: string;
    name: string;
    employeeNo: string;
    orgName: string;
  }[];
  cases: Omit<RetirementEntry, "items" | "reason">[];
  selected: RetirementEntry | null;
  hasNextPage: boolean;
};
