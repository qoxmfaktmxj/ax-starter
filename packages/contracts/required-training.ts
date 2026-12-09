import { z } from "zod";

export const publishTrainingRequirement = z.strictObject({
  requestId: z.uuid(),
  orgId: z.uuid(),
  courseId: z.uuid(),
  dueOn: z.iso.date(),
});
export const completeTrainingTarget = z.strictObject({
  requestId: z.uuid(),
  targetId: z.uuid(),
  completedOn: z.iso.date(),
  evidence: z.string().trim().min(1).max(120),
});
export type RequiredTrainingView = {
  organizations: { id: string; name: string }[];
  rules: { id: string; courseName: string; orgName: string; dueOn: string }[];
  selectedId: string | null;
  targets: {
    id: string;
    employeeNo: string;
    employeeName: string;
    completedOn: string | null;
    evidence: string | null;
  }[];
  total: number;
  completed: number;
  today: string;
};
