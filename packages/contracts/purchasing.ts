import { z } from "zod";
import type { ApprovalDetail } from "./approvals";
const quantity = z.number().int().positive().max(2147483647);
const draftLine = z
  .object({
    id: z.uuid(),
    itemId: z.uuid().nullable(),
    quantity: quantity.nullable(),
  })
  .strict();
export type DraftLine = z.infer<typeof draftLine>;
const newDraft = z
  .object({ requestId: z.uuid(), lines: z.array(draftLine).max(100) })
  .strict();
export const purchaseSave = z.union([
  newDraft,
  newDraft.extend({ id: z.uuid(), rowVersion: z.number().int().positive() }),
]);
export const orderCommand = z
  .object({
    requestId: z.uuid(),
    supplierId: z.uuid(),
    lines: z
      .array(z.object({ sourceLineId: z.uuid(), quantity }).strict())
      .min(1)
      .max(100),
  })
  .strict();
export type Item = { id: string; code: string; name: string; unit: string };
export type PurchaseDraft = {
  id: string;
  rowVersion: number;
  lines: DraftLine[];
};
export type PurchaseLine = Item & { sourceLineId: string; quantity: number };
export type PurchaseReview = {
  rowVersion: number;
  reviewToken: string;
  steps: { label: string; name: string }[];
  lines: PurchaseLine[];
};
export type OrderView = {
  id: string;
  number: string;
  supplier: string;
  createdAt: string;
  confirmedAt: string | null;
  lines: { sourceLineId: string; quantity: number; received: number }[];
};
export type PurchaseSnapshot = { lines: PurchaseLine[]; orders: OrderView[] };
export type PurchaseApprovalDetail = ApprovalDetail & {
  kind: "purchase";
  purchase: PurchaseSnapshot;
};
export type OrderSource = {
  id: string;
  receipt: string;
  title: string;
  organization: string;
  lines: (PurchaseLine & { remaining: number })[];
  orders: OrderView[];
};

export const fulfillmentCommand = z.discriminatedUnion("action", [
  z
    .object({
      action: z.literal("confirm"),
      orderId: z.uuid(),
      requestId: z.uuid(),
    })
    .strict(),
  z
    .object({
      action: z.literal("receive"),
      orderId: z.uuid(),
      requestId: z.uuid(),
      sourceLineId: z.uuid(),
      quantity,
      location: z.string().trim().min(1).max(80),
    })
    .strict(),
]);

export type ReceiptRegister = {
  rows: {
    id: string;
    receivedAt: string;
    organization: string;
    number: string;
    code: string;
    name: string;
    unit: string;
    quantity: number;
    location: string;
  }[];
  hasNext: boolean;
};
