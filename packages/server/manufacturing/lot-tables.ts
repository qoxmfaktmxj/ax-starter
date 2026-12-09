import { sql } from "drizzle-orm";
import {
  check,
  date,
  foreignKey,
  index,
  numeric,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uuid,
} from "drizzle-orm/pg-core";
import { appUsers, organizations } from "../db/schema";
import {
  manufacturingItems,
  manufacturingWarehouses,
  stockEntries,
  stockMovements,
} from "./tables";

export const inventoryLotTracking = pgTable(
  "inventory_lot_tracking",
  {
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id),
    itemId: uuid("item_id")
      .notNull()
      .references(() => manufacturingItems.id),
    reference: text("reference").notNull(),
    openedBy: uuid("opened_by")
      .notNull()
      .references(() => appUsers.id),
    openedAt: timestamp("opened_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.orgId, t.itemId] })],
);

export const inventoryLots = pgTable(
  "inventory_lots",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orgId: uuid("org_id").notNull(),
    itemId: uuid("item_id").notNull(),
    code: text("code").notNull(),
    manufacturedOn: date("manufactured_on").notNull(),
    expiresOn: date("expires_on"),
  },
  (t) => [
    unique().on(t.orgId, t.itemId, t.code),
    foreignKey({
      name: "inventory_lot_tracking_fk",
      columns: [t.orgId, t.itemId],
      foreignColumns: [inventoryLotTracking.orgId, inventoryLotTracking.itemId],
    }),
    check(
      "inventory_lot_dates_check",
      sql`${t.expiresOn} is null or ${t.expiresOn} >= ${t.manufacturedOn}`,
    ),
  ],
);

const quantity = () =>
  numeric("quantity", { precision: 30, scale: 6 }).notNull();
export const inventoryLotOpenings = pgTable(
  "inventory_lot_openings",
  {
    lotId: uuid("lot_id")
      .notNull()
      .references(() => inventoryLots.id),
    warehouseId: uuid("warehouse_id")
      .notNull()
      .references(() => manufacturingWarehouses.id),
    quantity: quantity(),
  },
  (t) => [
    primaryKey({ columns: [t.lotId, t.warehouseId] }),
    check("inventory_lot_opening_positive", sql`${t.quantity} > 0`),
  ],
);

export const inventoryLotMovements = pgTable(
  "inventory_lot_movements",
  {
    movementId: uuid("movement_id")
      .notNull()
      .references(() => stockMovements.id),
    lotId: uuid("lot_id")
      .notNull()
      .references(() => inventoryLots.id),
    quantity: quantity(),
  },
  (t) => [
    primaryKey({ columns: [t.movementId, t.lotId] }),
    index("inventory_lot_movement_lot_idx").on(t.lotId),
    check("inventory_lot_movement_nonzero", sql`${t.quantity} <> 0`),
  ],
);

export const inventoryLotLinks = pgTable(
  "inventory_lot_links",
  {
    entryId: uuid("entry_id")
      .notNull()
      .references(() => stockEntries.id),
    sourceLotId: uuid("source_lot_id")
      .notNull()
      .references(() => inventoryLots.id),
    targetLotId: uuid("target_lot_id")
      .notNull()
      .references(() => inventoryLots.id),
  },
  (t) => [
    primaryKey({ columns: [t.entryId, t.sourceLotId, t.targetLotId] }),
    index("inventory_lot_link_source_idx").on(t.sourceLotId),
    index("inventory_lot_link_target_idx").on(t.targetLotId),
    check(
      "inventory_lot_link_not_self",
      sql`${t.sourceLotId} <> ${t.targetLotId}`,
    ),
  ],
);
