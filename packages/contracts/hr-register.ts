import { z } from "zod";

export const hrBasisKinds = ["GRADE", "POSITION", "REASON"] as const;
export type HrBasisKind = (typeof hrBasisKinds)[number];

export const hrRegisterCommand = z.discriminatedUnion("action", [
  z
    .object({
      action: z.literal("createBasis"),
      requestId: z.uuid(),
      kind: z.enum(hrBasisKinds),
      code: z
        .string()
        .trim()
        .min(1)
        .max(20)
        .regex(/^[A-Za-z0-9_-]+$/)
        .transform((value) => value.toUpperCase()),
      name: z.string().trim().min(1).max(50),
    })
    .strict(),
  z
    .object({
      action: z.literal("applyAppointment"),
      requestId: z.uuid(),
      employeeId: z.uuid(),
      rowVersion: z.number().int().positive(),
      effectiveDate: z.iso.date(),
      orgId: z.uuid(),
      gradeId: z.uuid().nullable(),
      positionId: z.uuid().nullable(),
      reasonId: z.uuid(),
    })
    .strict(),
]);
export type HrRegisterCommand = z.infer<typeof hrRegisterCommand>;

export const hrRegisterQuery = z.object({
  employee: z.string().trim().max(80).default(""),
  employeeId: z.uuid().optional(),
  historyPage: z.coerce.number().int().positive().max(100000).default(1),
});

export type HrBasis = {
  id: string;
  kind: HrBasisKind;
  code: string;
  name: string;
};
export type HrAssignment = {
  orgId: string;
  orgName: string;
  grade: string;
  position: string;
};
export type HrEmployee = {
  id: string;
  employeeNo: string;
  name: string;
  rowVersion: number;
  assignment: HrAssignment;
};
export type HrAppointment = {
  id: string;
  effectiveDate: string;
  reason: string;
  before: HrAssignment;
  after: HrAssignment;
};
export type HrRegister = {
  effectiveDate: string;
  basis: HrBasis[];
  organizations: { id: string; code: string; name: string }[];
  employees: HrEmployee[];
  selected: HrEmployee | null;
  history: HrAppointment[];
  hasNextHistoryPage: boolean;
};
