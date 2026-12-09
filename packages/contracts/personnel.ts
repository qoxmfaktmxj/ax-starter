import { z } from "zod";

const id = z.uuid();
const date = z.iso.date();
const title = z
  .string()
  .trim()
  .min(1)
  .max(100)
  .refine(
    (value) => !/(?<!\d)\d{6}[- ]?\d{7}(?!\d)/.test(value),
    "식별번호를 입력할 수 없습니다.",
  );
export const personnelKinds = [
  "CAREER",
  "EDUCATION",
  "CERTIFICATE",
  "REWARD",
  "DISCIPLINE",
  "EMERGENCY_CONTACT",
  "MILITARY",
] as const;
export const personnelStatuses = ["DRAFT", "APPROVED", "DISCARDED"] as const;
export const personnelSources = [
  "EMPLOYEE_STATEMENT",
  "HR_RECORD",
  "ISSUER_CONFIRMATION",
] as const;
export const educationLevels = [
  "SECONDARY",
  "ASSOCIATE",
  "BACHELOR",
  "MASTER",
  "DOCTORATE",
  "OTHER",
] as const;
export const disciplineActions = [
  "WARNING",
  "REPRIMAND",
  "SUSPENSION",
  "OTHER",
] as const;
export const emergencyRelationships = ["FAMILY", "FRIEND", "OTHER"] as const;
export const militaryStatuses = [
  "COMPLETED",
  "IN_SERVICE",
  "NOT_APPLICABLE",
] as const;

export const personnelDetails = z.discriminatedUnion("kind", [
  z
    .strictObject({
      kind: z.literal("CAREER"),
      employer: title,
      position: title,
      from: date,
      to: date.nullable(),
    })
    .refine(
      (part) => part.to === null || part.from <= part.to,
      "종료일은 시작일 이후여야 합니다.",
    ),
  z.strictObject({
    kind: z.literal("EDUCATION"),
    school: title,
    level: z.enum(educationLevels),
    major: title.nullable(),
    year: z.number().int().min(1900).max(2100),
  }),
  z.strictObject({
    kind: z.literal("CERTIFICATE"),
    title,
    issuer: title,
    date,
  }),
  z.strictObject({ kind: z.literal("REWARD"), title, issuer: title, date }),
  z.strictObject({
    kind: z.literal("DISCIPLINE"),
    measure: z.enum(disciplineActions),
    date,
  }),
  z.strictObject({
    kind: z.literal("EMERGENCY_CONTACT"),
    relationship: z.enum(emergencyRelationships),
    phone: z
      .string()
      .trim()
      .transform((value) => value.replace(/[ -]/g, ""))
      .pipe(z.string().regex(/^\+?[0-9]{8,15}$/))
      .refine(
        (value) => !/^\d{13}$/.test(value),
        "식별번호를 입력할 수 없습니다.",
      ),
  }),
  z.strictObject({
    kind: z.literal("MILITARY"),
    status: z.enum(militaryStatuses),
  }),
]);
export type PersonnelKind = (typeof personnelKinds)[number];
export type PersonnelStatus = (typeof personnelStatuses)[number];
export type PersonnelSource = (typeof personnelSources)[number];
export type PersonnelDetails = z.infer<typeof personnelDetails>;
const recordTarget = {
  requestId: id,
  recordId: id,
  rowVersion: z.number().int().positive(),
};

export const personnelCommand = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("create"),
    requestId: id,
    employeeId: id,
    details: personnelDetails,
    source: z.enum(personnelSources),
  }),
  z.strictObject({
    action: z.literal("update"),
    ...recordTarget,
    details: personnelDetails,
    source: z.enum(personnelSources),
  }),
  z.strictObject({ action: z.enum(["approve", "discard"]), ...recordTarget }),
]);
export type PersonnelCommand = z.infer<typeof personnelCommand>;
export const personnelQuery = z.object({
  view: z.enum(["self", "manage"]).default("self"),
  employee: z.string().trim().max(80).default(""),
  employeeId: id.optional(),
  kind: z.enum(personnelKinds).default("CAREER"),
  page: z.coerce.number().int().min(1).max(10000).default(1),
});

export type PersonnelEmployee = {
  id: string;
  employeeNo: string;
  name: string;
  orgName: string;
};
export type PersonnelRecord = {
  id: string;
  kind: PersonnelKind;
  details: PersonnelDetails;
  source: PersonnelSource;
  status: PersonnelStatus;
  rowVersion: number;
  approvedAt: string | null;
};
export type PersonnelOverview = {
  view: "manage" | "self";
  canManage: boolean;
  canSelf: boolean;
  allowedKinds: PersonnelKind[];
  kind: PersonnelKind | null;
  employees: PersonnelEmployee[];
  selected: PersonnelEmployee | null;
  records: PersonnelRecord[];
  hasNextPage: boolean;
  canChange: boolean;
};
