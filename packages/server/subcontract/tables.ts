import { sql } from "drizzle-orm";
import {
  bigserial,
  check,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  timestamp,
  uuid,
  varchar,
} from "drizzle-orm/pg-core";
import type {
  SubcontractItem,
  SubcontractMaterial,
} from "../../contracts/subcontract";
import { appUsers, organizations, suppliers } from "../db/schema";
import {
  manufacturingBoms,
  manufacturingWarehouses,
  stockEntries,
} from "../manufacturing/tables";

const quantity = (name: string) =>
  numeric(name, { precision: 18, scale: 6 }).notNull();

export const subcontractOrders = pgTable(
  "subcontract_orders",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    number: bigserial("number", { mode: "bigint" }).notNull().unique(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id),
    supplierId: uuid("supplier_id")
      .notNull()
      .references(() => suppliers.id),
    bomId: uuid("bom_id")
      .notNull()
      .references(() => manufacturingBoms.id),
    product: jsonb("product").$type<SubcontractItem>().notNull(),
    materials: jsonb("materials").$type<SubcontractMaterial[]>().notNull(),
    sourceId: uuid("source_id")
      .notNull()
      .references(() => manufacturingWarehouses.id),
    custodyId: uuid("custody_id")
      .notNull()
      .references(() => manufacturingWarehouses.id),
    targetId: uuid("target_id")
      .notNull()
      .references(() => manufacturingWarehouses.id),
    quantity: quantity("quantity"),
    sent: quantity("sent").default("0"),
    received: quantity("received").default("0"),
    rowVersion: integer("row_version").notNull().default(1),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    createdBy: uuid("created_by")
      .notNull()
      .references(() => appUsers.id),
  },
  (t) => [
    index("subcontract_orders_org_number_idx").on(t.orgId, t.number),
    check(
      "subcontract_orders_quantities_check",
      sql`${t.quantity} > 0 and ${t.received} >= 0 and ${t.received} <= ${t.sent} and ${t.sent} <= ${t.quantity}`,
    ),
    check(
      "subcontract_orders_warehouses_check",
      sql`${t.sourceId} <> ${t.custodyId} and ${t.targetId} <> ${t.custodyId}`,
    ),
  ],
);

export const subcontractOperations = pgTable(
  "subcontract_operations",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    orderId: uuid("order_id")
      .notNull()
      .references(() => subcontractOrders.id),
    kind: varchar("kind", { length: 7 }).$type<"send" | "receive">().notNull(),
    quantity: quantity("quantity"),
    entryId: uuid("entry_id")
      .notNull()
      .unique()
      .references(() => stockEntries.id),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    createdBy: uuid("created_by")
      .notNull()
      .references(() => appUsers.id),
  },
  (t) => [
    index("subcontract_operations_order_idx").on(t.orderId, t.createdAt, t.id),
    check(
      "subcontract_operation_kind_check",
      sql`${t.kind} in ('send', 'receive')`,
    ),
    check("subcontract_operation_quantity_check", sql`${t.quantity} > 0`),
  ],
);
