import {
  boolean,
  check,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import type {
  InspectionFinding,
  ManufacturingBom,
  ManufacturingRouting,
  QualityCheck,
  StockMovementKind,
} from "../../contracts/manufacturing";
import type {
  PlanCalculation,
  PlanDemand,
  PlanningState,
} from "../../contracts/manufacturing-planning";
import { organizations, purchaseReceipts, suppliers } from "../db/schema";
import { salesDocuments } from "../sales/tables";

const master = () => ({
  id: uuid("id").primaryKey().defaultRandom(),
  orgId: uuid("org_id")
    .notNull()
    .references(() => organizations.id),
  code: text("code").notNull(),
});

export const manufacturingItems = pgTable(
  "manufacturing_items",
  {
    ...master(),
    name: text("name").notNull(),
    unit: text("unit").notNull(),
  },
  (t) => [unique().on(t.orgId, t.code)],
);

export const manufacturingWarehouses = pgTable(
  "manufacturing_warehouses",
  {
    ...master(),
    name: text("name").notNull(),
    custodySupplierId: uuid("custody_supplier_id").references(
      () => suppliers.id,
    ),
    quarantine: boolean("quarantine").notNull().default(false),
  },
  (t) => [
    unique().on(t.orgId, t.code),
    unique("manufacturing_custody_org_supplier_key").on(
      t.orgId,
      t.custodySupplierId,
    ),
  ],
);

const quantity = (name: string) =>
  numeric(name, { precision: 24, scale: 6 }).notNull();

export const manufacturingBoms = pgTable(
  "manufacturing_boms",
  {
    ...master(),
    productId: uuid("product_id")
      .notNull()
      .references(() => manufacturingItems.id),
    materials: jsonb("materials")
      .$type<ManufacturingBom["materials"]>()
      .notNull(),
  },
  (t) => [unique().on(t.orgId, t.code)],
);

export const manufacturingPlans = pgTable(
  "manufacturing_plans",
  {
    ...master(),
    salesOrderId: uuid("sales_order_id").references(() => salesDocuments.id),
    sourceId: uuid("source_id")
      .notNull()
      .references(() => manufacturingWarehouses.id),
    targetId: uuid("target_id")
      .notNull()
      .references(() => manufacturingWarehouses.id),
    demand: jsonb("demand").$type<PlanDemand>().notNull(),
    calculation: jsonb("calculation").$type<PlanCalculation>().notNull(),
    status: text("status").$type<PlanningState>().notNull().default("DRAFT"),
    rowVersion: integer("row_version").notNull().default(1),
  },
  (t) => [
    unique().on(t.orgId, t.code),
    uniqueIndex("manufacturing_active_sales_plan_key")
      .on(t.salesOrderId)
      .where(sql`${t.status} <> 'CANCELLED'`),
    check(
      "manufacturing_plan_status",
      sql`${t.status} in ('DRAFT', 'CONVERTED', 'CANCELLED')`,
    ),
  ],
);

export const manufacturingOrders = pgTable(
  "manufacturing_orders",
  {
    ...master(),
    planId: uuid("plan_id").references(() => manufacturingPlans.id),
    bomId: uuid("bom_id")
      .notNull()
      .references(() => manufacturingBoms.id),
    sourceId: uuid("source_id")
      .notNull()
      .references(() => manufacturingWarehouses.id),
    targetId: uuid("target_id")
      .notNull()
      .references(() => manufacturingWarehouses.id),
    quantity: quantity("quantity"),
    completed: quantity("completed").default("0"),
    rowVersion: integer("row_version").notNull().default(1),
  },
  (t) => [
    unique().on(t.orgId, t.code),
    unique().on(t.planId, t.bomId, t.targetId),
    check(
      "manufacturing_order_quantities",
      sql`${t.quantity} > 0 and ${t.completed} >= 0 and ${t.completed} <= ${t.quantity}`,
    ),
  ],
);

export const stockEntries = pgTable(
  "stock_entries",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id),
    kind: text("kind").$type<StockMovementKind>().notNull(),
    orderId: uuid("order_id").references(() => manufacturingOrders.id),
    purchaseReceiptId: uuid("purchase_receipt_id")
      .unique()
      .references(() => purchaseReceipts.id),
    salesDeliveryId: uuid("sales_delivery_id").unique(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [index("stock_entry_org_history").on(t.orgId, t.createdAt, t.id)],
);

export const stockMovements = pgTable(
  "stock_movements",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    entryId: uuid("entry_id")
      .notNull()
      .references(() => stockEntries.id),
    itemId: uuid("item_id")
      .notNull()
      .references(() => manufacturingItems.id),
    warehouseId: uuid("warehouse_id")
      .notNull()
      .references(() => manufacturingWarehouses.id),
    quantity: quantity("quantity"),
  },
  (t) => [
    index("stock_movement_balance").on(t.itemId, t.warehouseId),
    index("stock_movement_entry").on(t.entryId),
    check("stock_movement_nonzero", sql`${t.quantity} <> 0`),
  ],
);

export const manufacturingQualityStandards = pgTable(
  "manufacturing_quality_standards",
  {
    ...master(),
    itemId: uuid("item_id")
      .notNull()
      .references(() => manufacturingItems.id),
    checks: jsonb("checks").$type<QualityCheck[]>().notNull(),
  },
  (t) => [unique().on(t.orgId, t.code)],
);

export const manufacturingInspections = pgTable("manufacturing_inspections", {
  id: uuid("id").primaryKey().defaultRandom(),
  entryId: uuid("entry_id")
    .notNull()
    .unique()
    .references(() => stockEntries.id),
  standardId: uuid("standard_id")
    .notNull()
    .references(() => manufacturingQualityStandards.id),
  passed: boolean("passed").notNull(),
  findings: jsonb("findings").$type<InspectionFinding[]>().notNull(),
  createdAt: timestamp("created_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
});

export const manufacturingWorkCenters = pgTable(
  "manufacturing_work_centers",
  {
    ...master(),
    name: text("name").notNull(),
  },
  (t) => [unique().on(t.orgId, t.code)],
);

export const manufacturingRoutings = pgTable(
  "manufacturing_routings",
  {
    ...master(),
    bomId: uuid("bom_id")
      .notNull()
      .references(() => manufacturingBoms.id),
    operations: jsonb("operations")
      .$type<ManufacturingRouting["operations"]>()
      .notNull(),
  },
  (t) => [unique().on(t.orgId, t.code)],
);

export const manufacturingJobCards = pgTable(
  "manufacturing_job_cards",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orderId: uuid("order_id")
      .notNull()
      .references(() => manufacturingOrders.id),
    routingId: uuid("routing_id")
      .notNull()
      .references(() => manufacturingRoutings.id),
    workCenterId: uuid("work_center_id")
      .notNull()
      .references(() => manufacturingWorkCenters.id),
    ordinal: integer("ordinal").notNull(),
    name: text("name").notNull(),
    startedAt: timestamp("started_at", { withTimezone: true }),
    completedAt: timestamp("completed_at", { withTimezone: true }),
  },
  (t) => [
    unique().on(t.orderId, t.ordinal),
    check(
      "manufacturing_job_card_times",
      sql`${t.completedAt} is null or (${t.startedAt} is not null and ${t.completedAt} >= ${t.startedAt})`,
    ),
  ],
);
