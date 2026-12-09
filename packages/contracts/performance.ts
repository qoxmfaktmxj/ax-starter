import { z } from "zod";

const version = z.number().int().positive();
const requestId = z.uuid();
const no = z.string().trim().min(1).max(20);
const title = z.string().trim().min(1).max(100);
const criteria = z
  .array(
    z.strictObject({
      name: title,
      description: z.string().trim().min(1).max(300),
    }),
  )
  .min(1)
  .max(10);
export const performanceCommand = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("saveCycle"),
    requestId,
    id: z.uuid().nullable(),
    rowVersion: version.nullable(),
    orgId: z.uuid(),
    title,
    beginsOn: z.iso.date(),
    endsOn: z.iso.date(),
    criteria,
  }),
  z.strictObject({
    action: z.literal("assign"),
    requestId,
    cycleId: z.uuid(),
    rowVersion: version.nullable(),
    employeeNo: no,
    evaluatorNo: no,
  }),
  z.strictObject({
    action: z.literal("submit"),
    requestId,
    id: z.uuid(),
    rowVersion: version,
    scores: z.array(z.number().int().min(1).max(5)).min(1).max(10),
    feedback: z.string().trim().min(1).max(1000),
  }),
  z.strictObject({
    action: z.literal("finalize"),
    requestId,
    id: z.uuid(),
    rowVersion: version,
  }),
]);

export type PerformanceCriterion = z.infer<typeof criteria>[number];
export type PerformanceCycle = {
  id: string;
  orgId: string;
  title: string;
  beginsOn: string;
  endsOn: string;
  criteria: PerformanceCriterion[];
  rowVersion: number;
  hasAssignments: boolean;
};
export type PerformanceSnapshot = {
  title: string;
  beginsOn: string;
  endsOn: string;
  criteria: PerformanceCriterion[];
  employeeNo: string;
  employeeName: string;
  evaluatorNo: string;
  evaluatorName: string;
};
export type PerformanceResult = { scores: number[]; feedback: string };
export type PerformanceReview = {
  id: string;
  cycleId: string;
  rowVersion: number;
  status: "assigned" | "submitted" | "finalized";
  snapshot: PerformanceSnapshot;
  result: PerformanceResult | null;
};
export type PerformanceWorkspace = {
  today: string;
  organizations: { id: string; name: string }[];
  cycles: PerformanceCycle[];
  reviews: PerformanceReview[];
  assignments: PerformanceReview[];
  ownResults: PerformanceReview[];
};
