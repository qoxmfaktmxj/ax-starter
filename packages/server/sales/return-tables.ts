import { sql } from "drizzle-orm";
import {
  bigserial,
  check,
  foreignKey,
  index,
  numeric,
  pgTable,
  text,
  timestamp,
  uuid,
} from "drizzle-orm/pg-core";
import { appUsers, organizations } from "../db/schema";
import {
  manufacturingItems,
  manufacturingWarehouses,
  stockEntries,
  stockMovements,
} from "../manufacturing/tables";
import { salesDocuments } from "./tables";

export const salesReturns = pgTable(
  "sales_returns",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id),
    deliveryId: uuid("delivery_id").notNull(),
    warehouseId: uuid("warehouse_id")
      .notNull()
      .references(() => manufacturingWarehouses.id),
    stockEntryId: uuid("stock_entry_id")
      .notNull()
      .unique()
      .references(() => stockEntries.id),
    number: bigserial("number", { mode: "bigint" }).notNull().unique(),
    reason: text("reason").notNull(),
    createdBy: uuid("created_by")
      .notNull()
      .references(() => appUsers.id),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [
    index("sales_returns_delivery_idx").on(t.orgId, t.deliveryId),
    foreignKey({
      name: "sales_returns_delivery_fk",
      columns: [t.orgId, t.deliveryId],
      foreignColumns: [salesDocuments.orgId, salesDocuments.id],
    }),
  ],
);

export const salesReturnLines = pgTable(
  "sales_return_lines",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    returnId: uuid("return_id")
      .notNull()
      .references(() => salesReturns.id),
    itemId: uuid("item_id")
      .notNull()
      .references(() => manufacturingItems.id),
    originalMovementId: uuid("original_movement_id")
      .notNull()
      .references(() => stockMovements.id),
    invoiceId: uuid("invoice_id").references(() => salesDocuments.id),
    quantity: numeric("quantity", { precision: 24, scale: 6 }).notNull(),
    cost: numeric("cost", { precision: 24, scale: 0 }),
  },
  (t) => [
    index("sales_return_lines_return_idx").on(t.returnId),
    index("sales_return_lines_movement_idx").on(t.originalMovementId),
    index("sales_return_lines_invoice_idx").on(t.invoiceId),
    check("sales_return_lines_quantity_check", sql`${t.quantity} > 0`),
    check(
      "sales_return_lines_cost_check",
      sql`${t.cost} is null or ${t.cost} >= 0`,
    ),
  ],
);
