import { z } from "zod";
import { lotAllocations } from "./inventory-lot";
import type { ManufacturingMaster } from "./manufacturing";

const id = z.uuid();
const quantity = z
  .string()
  .trim()
  .regex(/^\d{1,12}(\.\d{1,6})?$/)
  .refine((value) => Number(value) > 0);
const base = { orgId: id, requestId: id, quantity };
export const subcontractCommand = z.discriminatedUnion("action", [
  z.object({
    ...base,
    action: z.literal("order"),
    supplierId: id,
    bomId: id,
    sourceId: id,
    targetId: id,
  }),
  z.object({
    ...base,
    action: z.enum(["send", "receive"]),
    orderId: id,
    rowVersion: z.number().int().min(1),
    lotAllocations,
  }),
]);
export const subcontractQuery = z.object({
  orgId: id.optional(),
  page: z.coerce.number().int().min(1).max(10000).default(1),
});

export type SubcontractItem = {
  itemId: string;
  label: string;
  unit: string;
};
export type SubcontractMaterial = SubcontractItem & { perUnit: string };
export type SubcontractOrder = {
  id: string;
  number: string;
  supplier: string;
  bom: string;
  product: SubcontractItem;
  materials: Array<SubcontractMaterial & { custody: string }>;
  source: string;
  custody: string;
  target: string;
  sourceId: string;
  custodyId: string;
  targetId: string;
  quantity: string;
  sent: string;
  received: string;
  unsent: string;
  outstanding: string;
  receivable: string;
  rowVersion: number;
  status: "OPEN" | "IN_PROGRESS" | "COMPLETE";
  movements: Array<{
    id: string;
    entryId: string;
    kind: "send" | "receive";
    quantity: string;
    date: string;
  }>;
};
export type SubcontractWorkspace = {
  orgId: string | null;
  organizations: { id: string; name: string }[];
  suppliers: ManufacturingMaster[];
  warehouses: ManufacturingMaster[];
  boms: Array<{ id: string; code: string; product: string }>;
  orders: SubcontractOrder[];
  hasNext: boolean;
};
