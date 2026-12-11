import { z } from "zod";
import { lotAllocations } from "./inventory-lot";
import type { QualityCheck } from "./manufacturing";

const id = z.uuid();
const code = z.string().trim().min(1).max(40);
const reason = z.string().trim().min(1).max(500);
const quantity = z
  .string()
  .trim()
  .regex(/^\d{1,12}(\.\d{1,6})?$/)
  .refine((value) => Number(value) > 0);
const base = { orgId: id, requestId: id };
const disposition = {
  ...base,
  nonconformanceId: id,
  rowVersion: z.int().positive(),
  quantity,
  reason,
};

export const nonconformanceCommand = z.discriminatedUnion("action", [
  z.object({
    ...base,
    action: z.literal("create"),
    code,
    inspectionId: id,
    lotId: id.optional(),
    warehouseId: id,
    quarantineWarehouseId: id,
    quantity,
    reason,
  }),
  z.object({
    ...disposition,
    action: z.literal("rework"),
    code,
    components: z
      .array(z.object({ itemId: id, warehouseId: id, quantity }))
      .max(20),
    lotAllocations,
  }),
  z.object({
    ...base,
    action: z.literal("reinspect"),
    dispositionId: id,
    rowVersion: z.int().positive(),
    standardId: id,
    readings: z
      .array(
        z.object({
          code,
          value: z.string().trim().min(1).max(30),
          note: z.string().trim().max(500),
        }),
      )
      .min(1)
      .max(30),
  }),
  z.object({
    ...disposition,
    action: z.literal("scrap"),
    lossAccountId: id.optional(),
  }),
  z.object({ ...disposition, action: z.literal("release") }),
]);

export type NonconformanceCommand = z.infer<typeof nonconformanceCommand>;
export type DispositionKind = "REWORK" | "SCRAP" | "RELEASE";
// REWORKED waits for re-inspection. DONE is final for scrap and use-as-is release.
export type DispositionStatus = "REWORKED" | "PASSED" | "FAILED" | "DONE";
export type NonconformanceStatus = "OPEN" | "IN_REWORK" | "CLOSED";
export type NonconformanceDisposition = {
  id: string;
  kind: DispositionKind;
  code: string | null;
  quantity: string;
  reason: string;
  status: DispositionStatus;
  rowVersion: number;
  entryId: string;
  releaseEntryId: string | null;
  outputLotId: string | null;
  inspectionId: string | null;
  lossAccountId: string | null;
  amount: string | null;
  components: { itemId: string; warehouseId: string; quantity: string }[];
  createdAt: string;
};
export type NonconformanceRecord = {
  id: string;
  code: string;
  inspectionId: string;
  parentDispositionId: string | null;
  itemId: string;
  lotId: string | null;
  warehouseId: string;
  quarantineWarehouseId: string;
  quantity: string;
  open: string;
  status: NonconformanceStatus;
  reason: string;
  rowVersion: number;
  createdAt: string;
  dispositions: NonconformanceDisposition[];
};
export type FailedInspection = {
  id: string;
  entryId: string;
  orderId: string | null;
  itemId: string;
  quantity: string;
  remaining: string;
  lots: { lotId: string; quantity: string; remaining: string }[];
  createdAt: string;
};
export type NonconformanceWorkspace = {
  orgId: string | null;
  organizations: { id: string; name: string }[];
  valuationActive: boolean;
  items: { id: string; code: string; name: string; unit: string }[];
  warehouses: { id: string; code: string; name: string; quarantine: boolean }[];
  lots: { id: string; itemId: string; code: string }[];
  standards: {
    id: string;
    code: string;
    itemId: string;
    checks: QualityCheck[];
  }[];
  lossAccounts: { id: string; code: string; name: string }[];
  failedInspections: FailedInspection[];
  nonconformances: NonconformanceRecord[];
};
