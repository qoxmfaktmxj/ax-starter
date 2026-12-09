import { z } from "zod";
import { employeeValues } from "./employees";

const id = z.uuid();
const version = z.number().int().positive();
const applicant = { candidateId: id, rowVersion: version, requestId: id };
export const recruitmentStages = [
  "APPLIED",
  "INTERVIEW",
  "PASSED",
  "REJECTED",
  "HIRED",
] as const;
export type RecruitmentStage = (typeof recruitmentStages)[number];
export const recruitmentCommand = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("createPosting"),
    requestId: id,
    orgId: id,
    code: z
      .string()
      .trim()
      .min(1)
      .max(20)
      .regex(/^[A-Za-z0-9_-]+$/)
      .transform((value) => value.toUpperCase()),
    title: z.string().trim().min(1).max(100),
    position: z.string().trim().min(1).max(50),
  }),
  z.strictObject({
    action: z.literal("closePosting"),
    requestId: id,
    postingId: id,
    rowVersion: version,
  }),
  z.strictObject({
    action: z.literal("createCandidate"),
    requestId: id,
    postingId: id,
    name: z.string().trim().min(1).max(80),
    email: z.string().trim().toLowerCase().pipe(z.email().max(254)),
  }),
  z.strictObject({
    action: z.literal("scheduleInterview"),
    ...applicant,
    interviewAt: z.iso
      .datetime({ local: true, precision: -1 })
      .refine((value) => !value.endsWith("Z")),
  }),
  z.strictObject({ action: z.enum(["pass", "reject"]), ...applicant }),
  z.strictObject({
    action: z.literal("hire"),
    ...applicant,
    hireDate: z.iso.date(),
    employeeNo: z
      .string()
      .trim()
      .transform((value) => value.toUpperCase())
      .pipe(employeeValues.shape.employeeNo),
  }),
]);
export type RecruitmentCommand = z.infer<typeof recruitmentCommand>;
export const recruitmentQuery = z.object({
  postingId: id.optional(),
  page: z.coerce.number().int().min(1).max(10000).default(1),
});
export type RecruitmentPosting = {
  id: string;
  code: string;
  title: string;
  position: string;
  orgName: string;
  isOpen: boolean;
  rowVersion: number;
};
export type RecruitmentCandidate = {
  id: string;
  name: string;
  email: string;
  rowVersion: number;
  stage: RecruitmentStage;
  interviewAt: string | null;
  employeeId: string | null;
  employeeNo: string | null;
  hireDate: string | null;
};
export type RecruitmentOverview = {
  postings: RecruitmentPosting[];
  organizations: { id: string; code: string; name: string }[];
  candidates: RecruitmentCandidate[];
  hasNextPage: boolean;
  canHire: boolean;
  today: string;
};
