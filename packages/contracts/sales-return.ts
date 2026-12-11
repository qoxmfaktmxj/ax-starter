import { z } from "zod";

const id = z.uuid();
const quantity = z.string().regex(/^[1-9]\d{0,5}$/);
export const salesReturnCommand = z.object({
  action: z.literal("return"),
  requestId: id,
  sourceId: id,
  orgId: id,
  warehouseId: id,
  reason: z.string().trim().min(1).max(200),
  lines: z
    .array(z.strictObject({ itemId: id, quantity, invoiceId: id.nullable() }))
    .min(1)
    .max(40)
    .refine(
      (rows) =>
        new Set(rows.map((row) => row.itemId + (row.invoiceId ?? ""))).size ===
        rows.length,
    ),
  lotAllocations: z
    .array(
      z.strictObject({
        itemId: id,
        warehouseId: id,
        direction: z.literal("IN"),
        quantity: z
          .string()
          .regex(/^\d{1,18}(\.\d{1,6})?$/)
          .refine((value) => Number(value) > 0),
        lotId: id,
      }),
    )
    .max(300)
    .optional(),
});
export type SalesReturnCommand = z.infer<typeof salesReturnCommand>;
export type SalesReturnWorkspace = {
  lines: {
    itemId: string;
    code: string;
    name: string;
    unit: string;
    delivered: string;
    returned: string;
    returnable: string;
    unbilled: string;
    invoices: { id: string; number: string; returnable: string }[];
    lots: { lotId: string; code: string; quantity: string }[];
  }[];
  returns: {
    id: string;
    number: string;
    warehouseId: string;
    reason: string;
    createdAt: string;
    lines: {
      id: string;
      itemId: string;
      invoiceId: string | null;
      quantity: string;
    }[];
  }[];
};
