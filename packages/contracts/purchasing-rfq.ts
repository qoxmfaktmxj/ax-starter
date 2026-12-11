import { z } from "zod";

const id = z.uuid();
const rowVersion = z.number().int().positive();
const date = z.iso.date().refine((value) => !value.startsWith("0000-"));
const unitPrice = z.string().regex(/^[1-9]\d{0,11}$/);

export const rfqCreate = z.strictObject({
  requestId: id,
  approvalId: id,
  supplierIds: z
    .array(id)
    .min(2)
    .max(10)
    .refine((rows) => new Set(rows).size === rows.length),
});

export const rfqCommand = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("quote"),
    requestId: id,
    rowVersion,
    supplierId: id,
    validUntil: date,
    lines: z
      .array(
        z.strictObject({
          sourceLineId: id,
          unitPrice,
          leadTimeDays: z.number().int().min(0).max(365),
        }),
      )
      .min(1)
      .max(100),
  }),
  z.strictObject({
    action: z.literal("select"),
    requestId: id,
    rowVersion,
    quoteId: id,
    reason: z.string().trim().max(200).optional(),
  }),
  z.strictObject({
    action: z.literal("order"),
    requestId: id,
    rowVersion,
  }),
]);
export type RfqCommand = z.infer<typeof rfqCommand>;

export type RfqStatus = "OPEN" | "SELECTED" | "ORDERED";
export type RfqLine = { sourceLineId: string; quantity: number };
export type RfqQuoteLine = {
  sourceLineId: string;
  unitPrice: string;
  leadTimeDays: number;
};

export type RfqWorkspace = {
  rows: {
    id: string;
    number: string;
    receipt: string;
    title: string;
    organization: string;
    status: RfqStatus;
    suppliers: number;
    quotes: number;
    createdAt: string;
    orderNumber: string | null;
  }[];
  hasNext: boolean;
  requests: {
    id: string;
    receipt: string;
    title: string;
    organization: string;
  }[];
  suppliers: { id: string; code: string; name: string }[];
};

export type RfqDetail = {
  id: string;
  number: string;
  status: RfqStatus;
  rowVersion: number;
  receipt: string;
  title: string;
  organization: string;
  createdAt: string;
  today: string;
  lowestTotal: string | null;
  lines: {
    sourceLineId: string;
    code: string;
    name: string;
    unit: string;
    quantity: number;
    lowestQuoteIds: string[];
  }[];
  suppliers: {
    id: string;
    code: string;
    name: string;
    quoteId: string | null;
  }[];
  quotes: {
    id: string;
    supplierId: string;
    supplier: string;
    validUntil: string;
    expired: boolean;
    lowest: boolean;
    total: string;
    leadTimeDays: number;
    recordedAt: string;
    lines: (RfqQuoteLine & { amount: string })[];
  }[];
  selectedQuoteId: string | null;
  selectionReason: string | null;
  order: { id: string; number: string } | null;
};
