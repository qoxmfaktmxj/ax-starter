import { sql } from "drizzle-orm";
import {
  bigserial,
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
  varchar,
} from "drizzle-orm/pg-core";
import type { SalesKind, SalesLine } from "../../contracts/sales";
import { appUsers, employees, organizations } from "../db/schema";

export const salesCustomers = pgTable(
  "sales_customers",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id),
    code: varchar("code", { length: 24 }).notNull(),
    name: varchar("name", { length: 120 }).notNull(),
    createdBy: uuid("created_by")
      .notNull()
      .references(() => appUsers.id),
  },
  (t) => [
    unique("sales_customers_org_code_key").on(t.orgId, t.code),
    unique("sales_customers_org_id_key").on(t.orgId, t.id),
  ],
);

export const salesDocuments = pgTable(
  "sales_documents",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id),
    number: bigserial("number", { mode: "bigint" }).notNull().unique(),
    kind: varchar("kind", { length: 16 }).notNull().$type<SalesKind>(),
    sourceId: uuid("source_id"),
    customerId: uuid("customer_id").notNull(),
    customerName: varchar("customer_name", { length: 120 }).notNull(),
    title: varchar("title", { length: 120 }).notNull(),
    lines: jsonb("lines").$type<SalesLine[]>().notNull(),
    total: numeric("total", { precision: 18, scale: 0 }).notNull(),
    warehouseId: uuid("warehouse_id"),
    createdBy: uuid("created_by")
      .notNull()
      .references(() => appUsers.id),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [
    unique("sales_documents_org_id_key").on(t.orgId, t.id),
    foreignKey({
      name: "sales_documents_customer_fk",
      columns: [t.orgId, t.customerId],
      foreignColumns: [salesCustomers.orgId, salesCustomers.id],
    }),
    foreignKey({
      name: "sales_documents_source_fk",
      columns: [t.orgId, t.sourceId],
      foreignColumns: [t.orgId, t.id],
    }),
    index("sales_documents_org_number_idx").on(t.orgId, t.number),
    index("sales_documents_source_idx").on(t.orgId, t.sourceId, t.kind),
    uniqueIndex("sales_documents_single_conversion_key")
      .on(t.sourceId)
      .where(sql`${t.kind} in ('quotation', 'order')`),
    check(
      "sales_documents_kind_check",
      sql`${t.kind} in ('opportunity', 'quotation', 'order', 'delivery', 'invoice')`,
    ),
    check(
      "sales_documents_source_check",
      sql`(${t.sourceId} is null) = (${t.kind} = 'opportunity')`,
    ),
    check(
      "sales_documents_warehouse_check",
      sql`(${t.warehouseId} is not null) = (${t.kind} in ('delivery', 'invoice'))`,
    ),
    check("sales_documents_total_check", sql`${t.total} >= 0`),
  ],
);

export const salesOpportunities = pgTable(
  "sales_opportunities",
  {
    documentId: uuid("document_id")
      .primaryKey()
      .references(() => salesDocuments.id),
    ownerId: uuid("owner_id")
      .notNull()
      .references(() => employees.id),
    stage: varchar("stage", { length: 8 })
      .$type<"OPEN" | "LOST">()
      .notNull()
      .default("OPEN"),
    lossReason: varchar("loss_reason", { length: 250 }).notNull().default(""),
    rowVersion: integer("row_version").notNull().default(1),
  },
  (t) => [
    check(
      "sales_opportunities_stage_check",
      sql`(${t.stage} = 'OPEN' and ${t.lossReason} = '') or (${t.stage} = 'LOST' and btrim(${t.lossReason}) <> '')`,
    ),
  ],
);
