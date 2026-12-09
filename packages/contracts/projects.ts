import { z } from "zod";

const id = z.uuid();
const common = { orgId: id, requestId: id };
const title = z.string().trim().min(1).max(120);
const budget = z.string().regex(/^(0|[1-9]\d{0,14})$/);
export const projectTaskStatuses = ["TODO", "DOING", "DONE"] as const;
export type ProjectTaskStatus = (typeof projectTaskStatuses)[number];

export const projectCommand = z.discriminatedUnion("action", [
  z.object({
    ...common,
    action: z.literal("project"),
    title,
    ownerId: id,
    budget,
  }),
  z.object({
    ...common,
    action: z.literal("task"),
    projectId: id,
    title,
    ownerId: id,
  }),
  z.object({
    ...common,
    action: z.literal("status"),
    taskId: id,
    rowVersion: z.number().int().min(1),
    status: z.enum(["DOING", "DONE"]),
  }),
  z.object({
    ...common,
    action: z.literal("time"),
    taskId: id,
    employeeId: id,
    date: z.iso.date(),
    minutes: z.number().int().min(1).max(1440),
    hourlyRate: budget,
  }),
]);
export const projectQuery = z.object({
  orgId: id.optional(),
  projectId: id.optional(),
  page: z.coerce.number().int().min(1).max(10000).default(1),
});
export type ProjectSummary = {
  id: string;
  title: string;
  owner: string;
  budget: string;
  actualCost: string;
  minutes: number;
  tasks: number;
  completed: number;
};
export type ProjectTask = {
  id: string;
  title: string;
  owner: string;
  status: ProjectTaskStatus;
  rowVersion: number;
  actualCost: string;
  minutes: number;
};
export type ProjectTime = {
  id: string;
  taskId: string;
  date: string;
  employee: string;
  minutes: number;
  hourlyRate: string;
  cost: string;
};
export type ProjectsWorkspace = {
  orgId: string | null;
  organizations: { id: string; name: string }[];
  employees: { id: string; name: string; employeeNo: string }[];
  projects: ProjectSummary[];
  hasNext: boolean;
  detail: {
    project: ProjectSummary;
    tasks: ProjectTask[];
    time: ProjectTime[];
  } | null;
};
