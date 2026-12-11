import { z } from "zod";
import type { StockMovementKind } from "./manufacturing";

const id = z.uuid();
const quantity = z
  .string()
  .trim()
  .regex(/^\d{1,18}(\.\d{1,6})?$/)
  .refine((value) => Number(value) > 0);
export const lotMetadata = z
  .object({
    code: z.string().trim().min(1).max(60),
    manufacturedOn: z.iso.date().refine((value) => !value.startsWith("0000-")),
    expiresOn: z.iso
      .date()
      .refine((value) => !value.startsWith("0000-"))
      .optional(),
  })
  .refine((lot) => !lot.expiresOn || lot.expiresOn >= lot.manufacturedOn, {
    message: "유효기한은 제조일 이후여야 합니다.",
  });

export const lotAllocation = z
  .object({
    itemId: id,
    warehouseId: id,
    direction: z.enum(["IN", "OUT"]),
    quantity,
    lotId: id.optional(),
    newLot: lotMetadata.optional(),
  })
  .refine(
    (row) =>
      Boolean(row.lotId) !== Boolean(row.newLot) &&
      (row.direction === "IN" || !row.newLot),
    {
      message: "유효한 기존 로트를 선택하거나 입고에 신규 로트를 등록하세요.",
    },
  );
export const lotAllocations = z.array(lotAllocation).max(300).optional();

export const inventoryLotCommand = z.object({
  action: z.literal("open"),
  orgId: id,
  requestId: id,
  itemId: id,
  reference: z.string().trim().min(1).max(200),
  balances: z
    .array(z.object({ warehouseId: id, quantity, lot: lotMetadata }))
    .max(1000),
});

export type LotMetadata = z.infer<typeof lotMetadata>;
export type LotAllocation = z.infer<typeof lotAllocation>;
export type InventoryLotRecord = {
  id: string;
  itemId: string;
  code: string;
  manufacturedOn: string;
  expiresOn: string | null;
  productionIntakeClosed: boolean;
};
export type LotStock = { lotId: string; warehouseId: string; quantity: string };
export type LotOptions = {
  trackedItemIds: string[];
  lots: InventoryLotRecord[];
  balances: LotStock[];
};
export type LotTrace = {
  rootLotId: string;
  upstreamLotIds: string[];
  downstreamLotIds: string[];
  links: { sourceLotId: string; targetLotId: string; entryId: string }[];
  openings: {
    lotId: string;
    warehouseId: string;
    quantity: string;
    openedAt: string;
    reference: string;
  }[];
  movements: {
    lotId: string;
    entryId: string;
    kind: StockMovementKind;
    itemId: string;
    warehouseId: string;
    quantity: string;
    createdAt: string;
    purchaseReceiptId: string | null;
    salesDeliveryId: string | null;
    orderId: string | null;
    subcontractOrderId: string | null;
    sourceReference: string | null;
  }[];
  quality: {
    lotId: string;
    nonconformanceId: string;
    code: string;
    event:
      | "QUARANTINE"
      | "REWORK"
      | "REINSPECTION_PASS"
      | "REINSPECTION_FAIL"
      | "SCRAP"
      | "RELEASE";
    quantity: string;
    createdAt: string;
  }[];
};
export type InventoryLotWorkspace = LotOptions & {
  orgId: string | null;
  organizations: { id: string; name: string }[];
  items: { id: string; code: string; name: string; unit: string }[];
  warehouses: { id: string; code: string; name: string }[];
  openingBalances: { itemId: string; warehouseId: string; quantity: string }[];
  tracking: { itemId: string; openedAt: string; reference: string }[];
  trace: LotTrace | null;
};
