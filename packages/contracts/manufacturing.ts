import { z } from "zod";
import { receiptValuation } from "./inventory-valuation";
import { lotAllocations } from "./inventory-lot";

const id = z.uuid();
const code = z.string().trim().min(1).max(40);
const name = z.string().trim().min(1).max(120);
const quantity = z
  .string()
  .trim()
  .regex(/^\d{1,12}(\.\d{1,6})?$/)
  .refine((value) => Number(value) > 0);
const base = { orgId: id, requestId: id };
const measurement = z
  .string()
  .trim()
  .regex(/^-?\d{1,12}(\.\d{1,6})?$/);
const qualityCheck = z.discriminatedUnion("kind", [
  z.object({ code, name, kind: z.literal("VISUAL") }),
  z.object({
    code,
    name,
    kind: z.literal("MEASURED"),
    min: measurement,
    max: measurement,
  }),
]);

export const manufacturingCommand = z.discriminatedUnion("action", [
  z.object({
    ...base,
    action: z.literal("item"),
    code,
    name,
    unit: z.string().trim().min(1).max(20),
  }),
  z.object({
    ...base,
    action: z.literal("warehouse"),
    code,
    name,
    quarantine: z.boolean().optional(),
  }),
  z.object({
    ...base,
    action: z.literal("movement"),
    kind: z.enum(["RECEIPT", "ISSUE", "TRANSFER"]),
    itemId: id,
    quantity,
    sourceId: id.optional(),
    targetId: id.optional(),
    valuation: receiptValuation.optional(),
    lotAllocations,
  }),
  z.object({
    ...base,
    action: z.literal("purchaseReceipt"),
    receiptId: id,
    targetId: id,
    valuation: receiptValuation.optional(),
    lotAllocations,
  }),
  z.object({
    ...base,
    action: z.literal("bom"),
    code,
    productId: id,
    materials: z
      .array(z.object({ itemId: id, quantity }))
      .min(1)
      .max(50),
  }),
  z.object({
    ...base,
    action: z.literal("workOrder"),
    code,
    bomId: id,
    routingId: id.optional(),
    sourceId: id,
    targetId: id,
    quantity,
  }),
  z.object({
    ...base,
    action: z.literal("production"),
    orderId: id,
    quantity,
    rowVersion: z.int().positive(),
    lotAllocations,
  }),
  z.object({
    ...base,
    action: z.literal("qualityStandard"),
    code,
    itemId: id,
    checks: z.array(qualityCheck).min(1).max(30),
  }),
  z.object({
    ...base,
    action: z.literal("inspection"),
    entryId: id,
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
  z.object({ ...base, action: z.literal("workCenter"), code, name }),
  z.object({
    ...base,
    action: z.literal("routing"),
    code,
    bomId: id,
    operations: z
      .array(z.object({ workCenterId: id, name }))
      .min(1)
      .max(30),
  }),
  z.object({
    ...base,
    action: z.literal("jobCard"),
    cardId: id,
    transition: z.enum(["START", "COMPLETE"]),
  }),
]);

export type QualityCheck = z.infer<typeof qualityCheck>;
export type InspectionFinding = {
  code: string;
  value: string;
  note: string;
  passed: boolean;
};
export type QualityStandard = {
  id: string;
  code: string;
  itemId: string;
  checks: QualityCheck[];
};
export type ProductionRecord = {
  id: string;
  orderId: string;
  itemId: string;
  quantity: string;
  createdAt: string;
};
export type QualityInspection = {
  id: string;
  entryId: string;
  standardId: string;
  passed: boolean;
  findings: InspectionFinding[];
  createdAt: string;
};
export type ManufacturingCommand = z.infer<typeof manufacturingCommand>;
export type ManufacturingMaster = { id: string; code: string; name: string };
export type ManufacturingItem = ManufacturingMaster & { unit: string };
export type ManufacturingBom = {
  id: string;
  code: string;
  productId: string;
  materials: { itemId: string; quantity: string }[];
};
export type WorkOrder = {
  id: string;
  code: string;
  planId: string | null;
  bomId: string;
  sourceId: string;
  targetId: string;
  quantity: string;
  completed: string;
  rowVersion: number;
  // MES에 배포한 작업지시만 값이 있다. 작업카드와 생산 실적은 현장 기록이 대신한다.
  mes: "RELEASED" | "CLOSED" | null;
};
export type ManufacturingRouting = {
  id: string;
  code: string;
  bomId: string;
  operations: { workCenterId: string; name: string }[];
};
export type ManufacturingJobCard = {
  id: string;
  orderId: string;
  workCenterId: string;
  ordinal: number;
  name: string;
  startedAt: string | null;
  completedAt: string | null;
};
export type StockMovementKind =
  | "RECEIPT"
  | "ISSUE"
  | "TRANSFER"
  | "PURCHASE_RECEIPT"
  | "SALES_ISSUE"
  | "SALES_RETURN"
  | "PURCHASE_RETURN"
  | "SUBCONTRACT_SEND"
  | "SUBCONTRACT_RECEIPT"
  | "PRODUCTION"
  | "QUARANTINE"
  | "QUARANTINE_RELEASE"
  | "REWORK"
  | "SCRAP";
export type ManufacturingSnapshot = {
  valuationActive: boolean;
  orgId: string | null;
  organizations: { id: string; name: string }[];
  items: ManufacturingItem[];
  warehouses: Array<
    ManufacturingMaster & {
      custodySupplierId: string | null;
      quarantine: boolean;
    }
  >;
  boms: ManufacturingBom[];
  orders: WorkOrder[];
  balances: { itemId: string; warehouseId: string; quantity: string }[];
  movements: {
    id: string;
    entryId: string;
    itemId: string;
    warehouseId: string;
    quantity: string;
    kind: StockMovementKind;
    orderId: string | null;
    purchaseReceiptId: string | null;
    salesDeliveryId: string | null;
    createdAt: string;
  }[];
  purchaseReceipts: {
    id: string;
    itemId: string | null;
    code: string;
    name: string;
    unit: string;
    quantity: number;
    location: string;
  }[];
  standards: QualityStandard[];
  productionRecords: ProductionRecord[];
  inspections: QualityInspection[];
  workCenters: ManufacturingMaster[];
  routings: ManufacturingRouting[];
  jobCards: ManufacturingJobCard[];
  hasNext: boolean;
};
