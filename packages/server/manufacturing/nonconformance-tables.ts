import { sql } from "drizzle-orm";
import {
  check,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  text,
  timestamp,
  unique,
  uuid,
} from "drizzle-orm/pg-core";
import type {
  DispositionKind,
  DispositionStatus,
  NonconformanceDisposition,
} from "../../contracts/nonconformance";
import { appUsers, organizations } from "../db/schema";
import { financeAccounts } from "../finance/tables";
import { inventoryLots } from "./lot-tables";
import {
  manufacturingInspections,
  manufacturingItems,
  manufacturingWarehouses,
  stockEntries,
} from "./tables";

const quantity = (name: string) =>
  numeric(name, { precision: 24, scale: 6 }).notNull();

// A nonconformance holds a failed quantity in a quarantine warehouse until dispositions use it up.
export const manufacturingNonconformances = pgTable(
  "manufacturing_nonconformances",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id),
    code: text("code").notNull(),
    inspectionId: uuid("inspection_id")
      .notNull()
      .references(() => manufacturingInspections.id),
    itemId: uuid("item_id")
      .notNull()
      .references(() => manufacturingItems.id),
    lotId: uuid("lot_id").references(() => inventoryLots.id),
    warehouseId: uuid("warehouse_id")
      .notNull()
      .references(() => manufacturingWarehouses.id),
    quarantineWarehouseId: uuid("quarantine_warehouse_id")
      .notNull()
      .references(() => manufacturingWarehouses.id),
    entryId: uuid("entry_id")
      .notNull()
      .references(() => stockEntries.id),
    quantity: quantity("quantity"),
    allocated: quantity("allocated").default("0"),
    reason: text("reason").notNull(),
    rowVersion: integer("row_version").notNull().default(1),
    createdBy: uuid("created_by")
      .notNull()
      .references(() => appUsers.id),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    unique().on(t.orgId, t.code),
    index("manufacturing_nonconformance_inspection").on(t.inspectionId),
    index("manufacturing_nonconformance_lot").on(t.lotId),
    check(
      "manufacturing_nonconformance_quantities",
      sql`${t.quantity} > 0 and ${t.allocated} >= 0 and ${t.allocated} <= ${t.quantity}`,
    ),
  ],
);

export const manufacturingDispositions = pgTable(
  "manufacturing_dispositions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id),
    nonconformanceId: uuid("nonconformance_id")
      .notNull()
      .references(() => manufacturingNonconformances.id),
    kind: text("kind").$type<DispositionKind>().notNull(),
    code: text("code"),
    quantity: quantity("quantity"),
    reason: text("reason").notNull(),
    status: text("status").$type<DispositionStatus>().notNull(),
    components: jsonb("components")
      .$type<NonconformanceDisposition["components"]>()
      .notNull()
      .default([]),
    entryId: uuid("entry_id")
      .notNull()
      .unique()
      .references(() => stockEntries.id),
    outputLotId: uuid("output_lot_id").references(() => inventoryLots.id),
    inspectionId: uuid("inspection_id")
      .unique()
      .references(() => manufacturingInspections.id),
    releaseEntryId: uuid("release_entry_id")
      .unique()
      .references(() => stockEntries.id),
    lossAccountId: uuid("loss_account_id").references(() => financeAccounts.id),
    rowVersion: integer("row_version").notNull().default(1),
    createdBy: uuid("created_by")
      .notNull()
      .references(() => appUsers.id),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    unique().on(t.orgId, t.code),
    index("manufacturing_disposition_nonconformance").on(t.nonconformanceId),
    index("manufacturing_disposition_output_lot").on(t.outputLotId),
    check(
      "manufacturing_disposition_kind",
      sql`${t.kind} in ('REWORK', 'SCRAP', 'RELEASE')`,
    ),
    check(
      "manufacturing_disposition_status",
      sql`${t.status} in ('REWORKED', 'PASSED', 'FAILED', 'DONE') and (${t.kind} = 'REWORK') = (${t.status} <> 'DONE') and (${t.kind} = 'REWORK') = (${t.code} is not null)`,
    ),
    check("manufacturing_disposition_quantity", sql`${t.quantity} > 0`),
  ],
);
