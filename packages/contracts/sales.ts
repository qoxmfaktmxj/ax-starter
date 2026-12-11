import { z } from "zod";
import { lotAllocations } from "./inventory-lot";
import { salesReturnCommand } from "./sales-return";

export const salesKinds = [
  "opportunity",
  "quotation",
  "order",
  "delivery",
  "invoice",
] as const;
export type SalesKind = (typeof salesKinds)[number];

const id = z.uuid();
const requestId = id;
const sourceId = id;
const orgId = id;
const money = z.string().regex(/^[1-9]\d{0,8}$/);
const quantity = z.string().regex(/^[1-9]\d{0,5}$/);
const source = { requestId, sourceId, orgId };
const fulfillmentLines = z
  .array(z.strictObject({ itemId: id, quantity }))
  .min(1)
  .max(20)
  .refine(
    (lines) => new Set(lines.map((line) => line.itemId)).size === lines.length,
  )
  .optional();

export const salesCommand = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("customer"),
    requestId,
    orgId,
    code: z
      .string()
      .trim()
      .min(1)
      .max(24)
      .transform((value) => value.toUpperCase())
      .pipe(z.string().regex(/^[A-Z0-9][A-Z0-9_-]*$/)),
    name: z.string().trim().min(1).max(120),
  }),
  z.object({
    action: z.literal("opportunity"),
    requestId,
    orgId,
    customerId: id,
    ownerId: id,
    title: z.string().trim().min(1).max(120),
  }),
  z
    .object({
      action: z.literal("opportunity.update"),
      ...source,
      ownerId: id,
      rowVersion: z.number().int().min(1),
      stage: z.enum(["OPEN", "LOST"]),
      lossReason: z.string().trim().max(250).default(""),
    })
    .refine((input) =>
      input.stage === "LOST" ? Boolean(input.lossReason) : !input.lossReason,
    ),
  z.object({
    action: z.literal("quotation"),
    ...source,
    lines: z
      .array(z.object({ itemId: id, quantity, unitPrice: money }))
      .min(1)
      .max(20)
      .refine(
        (lines) =>
          new Set(lines.map((line) => line.itemId)).size === lines.length,
      ),
  }),
  z.object({ action: z.literal("order"), ...source }),
  z.object({
    action: z.literal("delivery"),
    ...source,
    warehouseId: id,
    lotAllocations,
    lines: fulfillmentLines,
  }),
  z.object({
    action: z.literal("invoice"),
    ...source,
    lines: fulfillmentLines,
  }),
  salesReturnCommand,
]);

export const salesQuery = z.object({
  orgId: id.optional(),
  page: z.coerce.number().int().min(1).max(10000).default(1),
  opportunity: z.enum(["ALL", "OPEN", "LOST", "QUOTED"]).optional(),
});

export type SalesLine = {
  itemId: string;
  code: string;
  name: string;
  unit: string;
  quantity: string;
  unitPrice: string;
};

export type SalesCustomer = {
  id: string;
  code: string;
  name: string;
};

export type SalesDocument = {
  id: string;
  number: string;
  kind: SalesKind;
  customerId: string;
  customerName: string;
  title: string;
  sourceNumber: string | null;
  nextNumber: string | null;
  nextNumbers: string[];
  lines: SalesLine[];
  remainingLines: SalesLine[];
  total: string;
  warehouseId: string | null;
  createdAt: string;
  pipeline: {
    ownerId: string;
    owner: string;
    stage: "OPEN" | "LOST" | "QUOTED";
    lossReason: string;
    rowVersion: number;
  } | null;
};

export type SalesWorkspace = {
  orgId: string | null;
  organizations: { id: string; name: string }[];
  customers: SalesCustomer[];
  employees: { id: string; name: string; employeeNo: string }[];
  items: { id: string; code: string; name: string; unit: string }[];
  warehouses: { id: string; code: string; name: string }[];
  documents: SalesDocument[];
  hasNext: boolean;
};
