import { z } from "zod";

export const reorganizationStatuses = [
  "DRAFT",
  "CONFIRMED",
  "APPLIED",
  "CANCELLED",
  "FAILED",
] as const;
export type ReorganizationStatus = (typeof reorganizationStatuses)[number];
export const reorganizationChangeKinds = [
  "CREATE",
  "RENAME",
  "MOVE",
  "CLOSE",
  "ASSIGN",
] as const;
export type ReorganizationChangeKind =
  (typeof reorganizationChangeKinds)[number];

const name = z.string().trim().min(1).max(120);
export const reorganizationChange = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("CREATE"),
    orgId: z.uuid(),
    code: z
      .string()
      .trim()
      .regex(/^[A-Z0-9_-]{1,20}$/),
    name,
    parentId: z.uuid().nullable(),
  }),
  z.strictObject({ kind: z.literal("RENAME"), orgId: z.uuid(), name }),
  z.strictObject({
    kind: z.literal("MOVE"),
    orgId: z.uuid(),
    parentId: z.uuid().nullable(),
  }),
  z.strictObject({ kind: z.literal("CLOSE"), orgId: z.uuid() }),
  // orgId는 이동할 부서다.
  z.strictObject({
    kind: z.literal("ASSIGN"),
    employeeId: z.uuid(),
    orgId: z.uuid(),
  }),
]);
export type ReorganizationChange = z.infer<typeof reorganizationChange>;

const target = {
  requestId: z.uuid(),
  id: z.uuid(),
  rowVersion: z.number().int().positive(),
};
export const reorganizationCommand = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("save"),
    requestId: z.uuid(),
    id: z.uuid().nullable(),
    rowVersion: z.number().int().positive().nullable(),
    title: z.string().trim().min(1).max(120),
    effectiveOn: z.iso.date(),
    reasonId: z.uuid().nullable(),
    changes: z.array(reorganizationChange).max(200),
  }),
  z.strictObject({ action: z.literal("confirm"), ...target }),
  z.strictObject({ action: z.literal("cancel"), ...target }),
]);
export type ReorganizationCommand = z.infer<typeof reorganizationCommand>;

export const orgChartQuery = z.strictObject({
  asOf: z.iso.date().optional(),
  orgId: z.uuid().optional(),
});

export type OrgChartNode = {
  id: string;
  code: string;
  name: string;
  parentId: string | null;
  directCount: number;
  totalCount: number;
};
export type OrgChartMember = {
  id: string;
  employeeNo: string;
  name: string;
  orgId: string;
};
export type OrgChart = {
  today: string;
  asOf: string;
  departments: OrgChartNode[];
  members: OrgChartMember[];
};

export type ReorganizationSummary = {
  id: string;
  title: string;
  effectiveOn: string;
  status: ReorganizationStatus;
  changeCount: number;
  failure: string | null;
  rowVersion: number;
};
export type ReorganizationDiffRow = {
  kind: ReorganizationChangeKind;
  target: string;
  before: string;
  after: string;
};
export type ReorganizationDetail = ReorganizationSummary & {
  reasonId: string | null;
  changes: ReorganizationChange[];
  diff: ReorganizationDiffRow[];
  issues: string[];
  before: OrgChartNode[];
  after: OrgChartNode[];
};
export type ReorganizationDirectory = {
  today: string;
  plans: ReorganizationSummary[];
  reasons: { id: string; name: string }[];
  selected: ReorganizationDetail | null;
};
