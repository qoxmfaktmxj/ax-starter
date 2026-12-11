import { sql } from "drizzle-orm";
import {
  bigserial,
  check,
  date,
  foreignKey,
  index,
  integer,
  numeric,
  pgTable,
  timestamp,
  uniqueIndex,
  uuid,
  varchar,
} from "drizzle-orm/pg-core";
import type {
  TaxInvoiceAmendReason,
  TaxInvoiceStatus,
} from "../../contracts/sales-tax-invoice";
import { appUsers, organizations } from "../db/schema";
import { financeCustomerCredits } from "../finance/tables";
import { salesDocuments } from "./tables";

// 국세청 전송 없이 보관하는 로컬 매출 세금계산서 원장이다.
export const salesTaxInvoices = pgTable(
  "sales_tax_invoices",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id),
    number: bigserial("number", { mode: "bigint" }).notNull().unique(),
    invoiceId: uuid("invoice_id").notNull(),
    originalId: uuid("original_id"),
    reason: varchar("reason", { length: 24 }).$type<TaxInvoiceAmendReason>(),
    creditId: uuid("credit_id").references(() => financeCustomerCredits.id),
    status: varchar("status", { length: 16 })
      .$type<TaxInvoiceStatus>()
      .notNull()
      .default("DRAFT"),
    issueDate: date("issue_date").notNull(),
    supplyAmount: numeric("supply_amount", {
      precision: 18,
      scale: 0,
    }).notNull(),
    vatAmount: numeric("vat_amount", { precision: 18, scale: 0 }).notNull(),
    totalAmount: numeric("total_amount", { precision: 18, scale: 0 }).notNull(),
    buyerRegistrationNo: varchar("buyer_registration_no", {
      length: 10,
    }).notNull(),
    buyerName: varchar("buyer_name", { length: 120 }).notNull(),
    buyerRepresentative: varchar("buyer_representative", {
      length: 30,
    }).notNull(),
    buyerAddress: varchar("buyer_address", { length: 150 })
      .notNull()
      .default(""),
    approvalNo: varchar("approval_no", { length: 30 }).notNull().default(""),
    rowVersion: integer("row_version").notNull().default(1),
    createdBy: uuid("created_by")
      .notNull()
      .references(() => appUsers.id),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => [
    foreignKey({
      name: "sales_tax_invoices_invoice_fk",
      columns: [t.orgId, t.invoiceId],
      foreignColumns: [salesDocuments.orgId, salesDocuments.id],
    }),
    foreignKey({
      name: "sales_tax_invoices_original_fk",
      columns: [t.originalId],
      foreignColumns: [t.id],
    }),
    index("sales_tax_invoices_invoice_idx").on(t.orgId, t.invoiceId),
    index("sales_tax_invoices_original_idx").on(t.originalId),
    uniqueIndex("sales_tax_invoices_active_original_key")
      .on(t.invoiceId)
      .where(sql`${t.originalId} is null and ${t.status} <> 'CANCELLED'`),
    uniqueIndex("sales_tax_invoices_active_credit_key")
      .on(t.creditId)
      .where(sql`${t.creditId} is not null and ${t.status} <> 'CANCELLED'`),
    check(
      "sales_tax_invoices_status_check",
      sql`${t.status} in ('DRAFT', 'ISSUED', 'TRANSMITTED', 'CANCELLED')`,
    ),
    check(
      "sales_tax_invoices_reason_check",
      sql`(${t.originalId} is null and ${t.reason} is null and ${t.supplyAmount} > 0) or (${t.originalId} is not null and ${t.reason} in ('RETURN', 'CONTRACT_CANCEL', 'PRICE_CHANGE', 'ERROR_CORRECTION'))`,
    ),
    check(
      "sales_tax_invoices_credit_check",
      sql`(${t.creditId} is not null) = (${t.reason} is not null and ${t.reason} = 'RETURN')`,
    ),
    check(
      "sales_tax_invoices_total_check",
      sql`${t.totalAmount} = ${t.supplyAmount} + ${t.vatAmount}`,
    ),
    check(
      "sales_tax_invoices_approval_check",
      sql`${t.approvalNo} = '' or ${t.status} = 'TRANSMITTED'`,
    ),
  ],
);
