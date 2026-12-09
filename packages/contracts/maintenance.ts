import { z } from "zod";

const id = z.uuid();
const code = z.string().trim().min(1).max(40);
const name = z.string().trim().min(1).max(120);
const detail = z.string().trim().min(1).max(500);
const base = { orgId: id, requestId: id };
const transition = { ...base, ticketId: id, rowVersion: z.int().positive() };
export const maintenanceCommand = z.discriminatedUnion("action", [
  z.object({
    ...base,
    action: z.literal("equipment"),
    code,
    name,
    location: name,
    assetId: id.optional(),
  }),
  z.object({
    ...base,
    action: z.literal("plan"),
    code,
    equipmentId: id,
    title: name,
    dueDate: z.iso.date(),
    intervalDays: z.int().min(1).max(3650),
  }),
  z.object({
    ...base,
    action: z.literal("schedule"),
    planId: id,
    dueDate: z.iso.date(),
  }),
  z.object({
    ...base,
    action: z.literal("request"),
    code,
    equipmentId: id,
    source: z.enum(["INTERNAL", "CUSTOMER"]),
    requester: name,
    title: name,
    description: detail,
  }),
  z.object({ ...transition, action: z.literal("assign"), assigneeId: id }),
  z.object({ ...transition, action: z.literal("start") }),
  z.object({
    ...transition,
    action: z.literal("log"),
    note: detail,
    minutes: z.int().min(1).max(1440),
  }),
  z.object({ ...transition, action: z.literal("close"), note: detail }),
]);

export type MaintenanceCommand = z.infer<typeof maintenanceCommand>;
export type MaintenanceSource = "INTERNAL" | "CUSTOMER" | "PREVENTIVE";
export type MaintenanceStatus = "OPEN" | "ASSIGNED" | "IN_PROGRESS" | "CLOSED";
export type MaintenanceAction = MaintenanceCommand["action"];
export type MaintenanceOption = { id: string; code: string; name: string };
export type MaintenanceEquipment = MaintenanceOption & {
  location: string;
  assetId: string | null;
  assetCode: string | null;
};
export type MaintenancePlan = {
  id: string;
  code: string;
  equipmentId: string;
  title: string;
  dueDate: string;
  intervalDays: number;
  scheduled: boolean;
};
export type MaintenanceTicket = {
  id: string;
  code: string;
  equipmentId: string;
  source: MaintenanceSource;
  requester: string;
  title: string;
  description: string;
  status: MaintenanceStatus;
  assigneeId: string | null;
  rowVersion: number;
  dueDate: string | null;
};
export type MaintenanceLog = {
  id: string;
  ticketId: string;
  event: MaintenanceAction;
  note: string;
  minutes: number;
  createdAt: string;
};
export type MaintenanceWorkspace = {
  organizations: { id: string; name: string }[];
  orgId: string | null;
  assets: MaintenanceOption[];
  assignees: MaintenanceOption[];
  equipment: MaintenanceEquipment[];
  plans: MaintenancePlan[];
  tickets: MaintenanceTicket[];
  logs: MaintenanceLog[];
};
