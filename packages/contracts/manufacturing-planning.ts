import { z } from "zod";

const id = z.uuid();
const qty = z
  .string()
  .trim()
  .regex(/^\d{1,12}(\.\d{1,6})?$/)
  .refine((value) => Number(value) > 0);
const selection = { bomId: id, routingId: id.optional() };
const subassemblies = z
  .array(z.object({ itemId: id, bomId: id }))
  .max(100)
  .optional();

export const planDemand = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("MANUAL"),
    subassemblies,
    lines: z
      .array(z.object({ ...selection, quantity: qty }))
      .min(1)
      .max(30),
  }),
  z.object({
    kind: z.literal("SALES"),
    subassemblies,
    orderId: id,
    lines: z
      .array(z.object({ ...selection, itemId: id }))
      .min(1)
      .max(30),
  }),
]);

const base = { requestId: id, orgId: id };
const action = { ...base, planId: id, rowVersion: z.int().positive() };
export const planningCommand = z.discriminatedUnion("action", [
  z.object({
    ...base,
    action: z.literal("create"),
    code: z.string().trim().min(1).max(40),
    sourceId: id,
    targetId: id,
    demand: planDemand,
  }),
  z.object({ ...action, action: z.literal("refresh") }),
  z.object({ ...action, action: z.literal("convert") }),
  z.object({ ...action, action: z.literal("cancel") }),
]);

export type PlanDemand = z.infer<typeof planDemand>;
export type SubassemblyChoice = NonNullable<
  PlanDemand["subassemblies"]
>[number];
export type PlanningCommand = z.infer<typeof planningCommand>;
export type PlanningState = "DRAFT" | "CONVERTED" | "CANCELLED";
export type ProductNeed = {
  itemId: string;
  bomId: string;
  routingId?: string;
  demand: string;
  onHand: string;
  incoming: string;
  committed: string;
  toProduce: string;
};
export type MaterialNeed = {
  itemId: string;
  required: string;
  onHand: string;
  incoming: string;
  committed: string;
  shortage: string;
};
export type SubassemblyNeed = MaterialNeed & {
  bomId: string;
  toProduce: string;
};
export type PlanCalculation = {
  products: ProductNeed[];
  materials: MaterialNeed[];
  subassemblies?: SubassemblyNeed[];
};
export type ProductionPlan = {
  id: string;
  code: string;
  salesOrderId: string | null;
  salesOrderNumber: string | null;
  sourceId: string;
  targetId: string;
  demand: PlanDemand;
  calculation: PlanCalculation;
  status: PlanningState;
  rowVersion: number;
  workOrders: { id: string; code: string; targetId: string }[];
};
export type PlanningRegister = {
  salesOrders: {
    id: string;
    number: string;
    lines: { itemId: string; quantity: string }[];
  }[];
  plans: ProductionPlan[];
};
