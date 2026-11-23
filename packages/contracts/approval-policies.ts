import { z } from "zod";
export const policyKind = z.enum(["education", "purchase"]);
export type PolicyKind = z.infer<typeof policyKind>;
export const policyStep = z.discriminatedUnion("source", [
  z
    .object({
      label: z.string().trim().min(1).max(60),
      source: z.literal("ORG_MANAGER_OF_APPLICANT"),
      employeeId: z.null(),
    })
    .strict(),
  z
    .object({
      label: z.string().trim().min(1).max(60),
      source: z.literal("NAMED_EMPLOYEE"),
      employeeId: z.uuid(),
    })
    .strict(),
]);
export const policyEdit = z
  .object({
    kind: policyKind,
    revision: z.number().int().nonnegative(),
    steps: z.array(policyStep).min(1).max(20),
  })
  .strict();
export type PolicyStep = z.infer<typeof policyStep>;
export type PolicyView = {
  kind: PolicyKind;
  revision: number;
  steps: PolicyStep[];
};
export type PolicyDirectory = {
  policies: PolicyView[];
  employees: { id: string; name: string; employeeNo: string }[];
  applicants: { id: string; subject: string; issuer: string }[];
};
