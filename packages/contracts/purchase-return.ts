import { z } from "zod";

const id = z.uuid();
const lotQuantity = z
  .string()
  .regex(/^\d{1,12}(\.\d{1,6})?$/)
  .refine((value) => Number(value) > 0);

export const purchaseReturnCommand = z.strictObject({
  requestId: id,
  receiptId: id,
  quantity: z.number().int().positive().max(2147483647),
  reason: z.string().trim().min(1).max(200),
  lotAllocations: z
    .array(z.strictObject({ lotId: id, quantity: lotQuantity }))
    .min(1)
    .max(50)
    .refine(
      (rows) => new Set(rows.map((row) => row.lotId)).size === rows.length,
    )
    .optional(),
});
export type PurchaseReturnCommand = z.infer<typeof purchaseReturnCommand>;

export type PurchaseReturnWorkspace = {
  rows: {
    receiptId: string;
    receivedAt: string;
    orderNumber: string;
    supplier: string;
    organization: string;
    code: string;
    name: string;
    unit: string;
    received: number;
    returned: number;
    returnable: number;
    posted: boolean;
    warehouse: string | null;
    valuationAmount: string | null;
    invoice: { id: string; reference: string; unitPrice: string } | null;
    lots: { lotId: string; code: string; returnable: string }[];
  }[];
  hasNext: boolean;
  returns: {
    id: string;
    number: string;
    receiptId: string;
    quantity: number;
    cost: string | null;
    reason: string;
    createdAt: string;
    debitNote: {
      id: string;
      amount: string;
      applied: string;
    } | null;
  }[];
};
