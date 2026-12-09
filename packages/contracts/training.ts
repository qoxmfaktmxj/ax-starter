import { z } from "zod";

const command = {
  requestId: z.uuid(),
  id: z.uuid().nullable(),
  rowVersion: z.number().int().positive().nullable(),
};
const code = z
  .string()
  .trim()
  .regex(/^[A-Z0-9_-]{1,20}$/);
const versionValid = (v: { id: string | null; rowVersion: number | null }) =>
  (v.id === null) === (v.rowVersion === null);

export const trainingCourseCommand = z
  .strictObject({
    ...command,
    code,
    name: z.string().trim().min(1).max(100),
    active: z.boolean(),
  })
  .refine(versionValid);

export const trainingOfferingCommand = z
  .strictObject({
    ...command,
    courseId: z.uuid(),
    code,
    enrollFrom: z.iso.date(),
    enrollThrough: z.iso.date(),
    startsOn: z.iso.date(),
    endsOn: z.iso.date(),
    capacity: z.number().int().min(1).max(10000),
    open: z.boolean(),
  })
  .refine(
    (v) =>
      versionValid(v) &&
      v.enrollFrom <= v.enrollThrough &&
      v.enrollThrough <= v.startsOn &&
      v.startsOn <= v.endsOn,
  );

export type TrainingCourse = Omit<
  z.output<typeof trainingCourseCommand>,
  "requestId" | "id" | "rowVersion"
> & {
  id: string;
  rowVersion: number;
};
export type TrainingOffering = Omit<
  z.output<typeof trainingOfferingCommand>,
  "requestId" | "id" | "rowVersion"
> & {
  id: string;
  rowVersion: number;
  educationCourseId: string;
  courseName: string;
  reserved: number;
  available: boolean;
};
export type TrainingHistory = {
  id: string;
  courseCode: string;
  courseName: string;
  approvedAt: string;
};
export type TrainingWorkspace = {
  today: string;
  canManage: boolean;
  canApply: boolean;
  courses: TrainingCourse[];
  offerings: TrainingOffering[];
  history: TrainingHistory[];
};
