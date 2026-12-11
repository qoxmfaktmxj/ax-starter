import { sql } from "drizzle-orm";
import {
  bigserial,
  check,
  date,
  foreignKey,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uuid,
  type AnyPgColumn,
} from "drizzle-orm/pg-core";
import type {
  RfqLine,
  RfqQuoteLine,
  RfqStatus,
} from "../../contracts/purchasing-rfq";
import {
  appUsers,
  organizations,
  purchaseOrders,
  purchaseReceipts,
  purchaseSubmissions,
  suppliers,
} from "../db/schema";
import { financeJournals, financeOpenItems } from "../finance/tables";
import {
  manufacturingItems,
  manufacturingWarehouses,
  stockEntries,
} from "../manufacturing/tables";

export const purchaseRfqs = pgTable(
  "purchase_rfqs",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    number: bigserial("number", { mode: "bigint" }).notNull().unique(),
    approvalId: uuid("approval_id")
      .notNull()
      .references(() => purchaseSubmissions.approvalId),
    lines: jsonb("lines").$type<RfqLine[]>().notNull(),
    status: text("status").$type<RfqStatus>().notNull().default("OPEN"),
    selectedQuoteId: uuid("selected_quote_id").references(
      (): AnyPgColumn => purchaseRfqQuotes.id,
    ),
    selectionReason: text("selection_reason"),
    orderId: uuid("order_id")
      .unique()
      .references(() => purchaseOrders.id),
    createdBy: uuid("created_by")
      .notNull()
      .references(() => appUsers.id),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    rowVersion: integer("row_version").notNull().default(1),
  },
  (t) => [
    index("purchase_rfqs_approval_idx").on(t.approvalId),
    check(
      "purchase_rfqs_status",
      sql`(${t.status} = 'OPEN' and ${t.selectedQuoteId} is null and ${t.orderId} is null) or (${t.status} = 'SELECTED' and ${t.selectedQuoteId} is not null and ${t.orderId} is null) or (${t.status} = 'ORDERED' and ${t.selectedQuoteId} is not null and ${t.orderId} is not null)`,
    ),
  ],
);

export const purchaseRfqSuppliers = pgTable(
  "purchase_rfq_suppliers",
  {
    rfqId: uuid("rfq_id")
      .notNull()
      .references(() => purchaseRfqs.id),
    supplierId: uuid("supplier_id")
      .notNull()
      .references(() => suppliers.id),
  },
  (t) => [primaryKey({ columns: [t.rfqId, t.supplierId] })],
);

export const purchaseRfqQuotes = pgTable(
  "purchase_rfq_quotes",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    rfqId: uuid("rfq_id").notNull(),
    supplierId: uuid("supplier_id").notNull(),
    validUntil: date("valid_until").notNull(),
    lines: jsonb("lines").$type<RfqQuoteLine[]>().notNull(),
    total: numeric("total", { precision: 16, scale: 0 }).notNull(),
    recordedBy: uuid("recorded_by")
      .notNull()
      .references(() => appUsers.id),
    recordedAt: timestamp("recorded_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    unique("purchase_rfq_quotes_supplier").on(t.rfqId, t.supplierId),
    foreignKey({
      name: "purchase_rfq_quotes_invited_fk",
      columns: [t.rfqId, t.supplierId],
      foreignColumns: [
        purchaseRfqSuppliers.rfqId,
        purchaseRfqSuppliers.supplierId,
      ],
    }),
    check("purchase_rfq_quotes_total", sql`${t.total} > 0`),
  ],
);

export const purchaseReturns = pgTable(
  "purchase_returns",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    number: bigserial("number", { mode: "bigint" }).notNull().unique(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id),
    receiptId: uuid("receipt_id")
      .notNull()
      .references(() => purchaseReceipts.id),
    itemId: uuid("item_id")
      .notNull()
      .references(() => manufacturingItems.id),
    warehouseId: uuid("warehouse_id")
      .notNull()
      .references(() => manufacturingWarehouses.id),
    stockEntryId: uuid("stock_entry_id")
      .notNull()
      .unique()
      .references(() => stockEntries.id),
    invoiceId: uuid("invoice_id").references(() => financeOpenItems.id),
    quantity: integer("quantity").notNull(),
    cost: numeric("cost", { precision: 24, scale: 0 }),
    reason: text("reason").notNull(),
    createdBy: uuid("created_by")
      .notNull()
      .references(() => appUsers.id),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    index("purchase_returns_receipt_idx").on(t.receiptId),
    check("purchase_returns_quantity", sql`${t.quantity} > 0`),
    check("purchase_returns_cost", sql`${t.cost} is null or ${t.cost} >= 0`),
  ],
);

export const purchaseDebitNotes = pgTable(
  "purchase_debit_notes",
  {
    id: uuid("id")
      .primaryKey()
      .references(() => financeJournals.id),
    returnId: uuid("return_id")
      .notNull()
      .unique()
      .references(() => purchaseReturns.id),
    invoiceId: uuid("invoice_id")
      .notNull()
      .references(() => financeOpenItems.id),
    quantity: integer("quantity").notNull(),
    unitPrice: numeric("unit_price", { precision: 16, scale: 0 }).notNull(),
    amount: numeric("amount", { precision: 16, scale: 0 }).notNull(),
    applied: numeric("applied", { precision: 16, scale: 0 }).notNull(),
  },
  (t) => [
    index("purchase_debit_notes_invoice_idx").on(t.invoiceId),
    check(
      "purchase_debit_notes_amounts",
      sql`${t.quantity} > 0 and ${t.amount} > 0 and ${t.applied} >= 0 and ${t.applied} <= ${t.amount}`,
    ),
  ],
);
