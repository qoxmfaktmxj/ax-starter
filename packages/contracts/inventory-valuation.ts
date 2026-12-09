import { z } from "zod";
import type { StockMovementKind } from "./manufacturing";

const id = z.uuid();
const reference = z.string().trim().min(1).max(200);
const quantity = z
  .string()
  .trim()
  .regex(/^\d{1,18}(\.\d{1,6})?$/)
  .refine((value) => Number(value) > 0);
const amount = z
  .string()
  .trim()
  .regex(/^(0|[1-9]\d{0,15})$/);

export const receiptValuation = z
  .object({
    unitCost: z
      .string()
      .trim()
      .regex(/^\d{1,16}(\.\d{1,6})?$/),
    reference,
    zeroCost: z.boolean().optional(),
  })
  .refine(
    (value) => (Number(value.unitCost) === 0) === (value.zeroCost === true),
    {
      message: "단가는 0원 초과로 입력하거나 0원 취득 사유를 확인하세요.",
    },
  );

export const inventoryValuationCommand = z.object({
  action: z.literal("open"),
  orgId: id,
  requestId: id,
  openingJournalId: id.optional(),
  reference,
  inventoryAccountId: id,
  receivedNotBilledAccountId: id,
  cogsAccountId: id,
  adjustmentAccountId: id,
  priceVarianceAccountId: id,
  balances: z.array(
    z.object({ itemId: id, warehouseId: id, quantity, amount }),
  ),
});

export type ReceiptValuation = z.infer<typeof receiptValuation>;
export type InventoryValuationSnapshot = {
  organizations: { id: string; name: string }[];
  orgId: string | null;
  items: { id: string; code: string; name: string; unit: string }[];
  warehouses: { id: string; code: string; name: string }[];
  active: boolean;
  canOpen: boolean;
  openedAt: string | null;
  openingJournalId: string | null;
  reference: string | null;
  totalAmount: string;
  accounts: {
    id: string;
    code: string;
    name: string;
    type: string;
    balance: string;
  }[];
  openingJournals: {
    id: string;
    accountId: string;
    number: string;
    postingDate: string;
    amount: string;
  }[];
  balances: {
    itemId: string;
    warehouseId: string;
    quantity: string;
    amount: string | null;
    unitCost: string | null;
  }[];
  entries: {
    movementId: string;
    entryId: string;
    itemId: string;
    warehouseId: string;
    kind: StockMovementKind;
    quantity: string;
    amount: string;
    reference: string | null;
    inputUnitCost: string | null;
    createdAt: string;
    journalId: string | null;
  }[];
  hasNext: boolean;
};
