import { sql } from "drizzle-orm";
import {
  bigserial,
  boolean,
  check,
  date,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  timestamp,
  unique,
  uuid,
  varchar,
} from "drizzle-orm/pg-core";
import {
  financeAccountTypes,
  type FinanceLine,
  type FinancePeriodEvidence,
} from "../../contracts/finance";
import { appUsers, purchaseReceipts } from "../db/schema";
import { salesReturnLines } from "../sales/return-tables";

export const financePeriods = pgTable(
  "finance_periods",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    month: varchar("month", { length: 7 }).notNull().unique(),
    evidence: jsonb("evidence").$type<FinancePeriodEvidence>().notNull(),
    reviewedBy: uuid("reviewed_by")
      .notNull()
      .references(() => appUsers.id),
    reviewedAt: timestamp("reviewed_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    closedBy: uuid("closed_by").references(() => appUsers.id),
    closedAt: timestamp("closed_at", { withTimezone: true }),
    rowVersion: integer("row_version").notNull().default(1),
  },
  (table) => [
    check(
      "finance_period_month",
      sql`${table.month} ~ '^[0-9]{4}-(0[1-9]|1[0-2])$' and left(${table.month}, 4) <> '0000'`,
    ),
    check(
      "finance_period_closure",
      sql`(${table.closedAt} is null and ${table.closedBy} is null) or (${table.closedAt} is not null and ${table.closedBy} is not null and ${table.closedBy} <> ${table.reviewedBy})`,
    ),
  ],
);

export const financeAccounts = pgTable(
  "finance_accounts",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    code: varchar("code", { length: 12 }).notNull().unique(),
    name: varchar("name", { length: 100 }).notNull(),
    type: varchar("type", { length: 10, enum: financeAccountTypes }).notNull(),
    active: boolean("active").notNull().default(true),
    isBank: boolean("is_bank").notNull().default(false),
    rowVersion: integer("row_version").notNull().default(1),
  },
  (table) => [
    check(
      "finance_account_type",
      sql`${table.type} in ('ASSET', 'LIABILITY', 'EQUITY', 'INCOME', 'EXPENSE')`,
    ),
    check(
      "finance_account_bank_type",
      sql`not ${table.isBank} or (${table.type} = 'ASSET' and ${table.code} <> '1100')`,
    ),
  ],
);

export const financeJournals = pgTable("finance_journals", {
  id: uuid("id").primaryKey().defaultRandom(),
  sequence: bigserial("sequence", { mode: "bigint" }).notNull().unique(),
  postingDate: date("posting_date").notNull(),
  description: varchar("description", { length: 200 }).notNull(),
  lines: jsonb("lines").$type<FinanceLine[]>().notNull(),
  postedAt: timestamp("posted_at", { withTimezone: true }),
  rowVersion: integer("row_version").notNull().default(1),
});

export const financeLedgerEntries = pgTable(
  "finance_ledger_entries",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    journalId: uuid("journal_id")
      .notNull()
      .references(() => financeJournals.id),
    ordinal: integer("ordinal").notNull(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => financeAccounts.id),
    debit: numeric("debit", { precision: 16, scale: 0 }).notNull(),
    credit: numeric("credit", { precision: 16, scale: 0 }).notNull(),
  },
  (table) => [
    unique("finance_ledger_journal_ordinal").on(table.journalId, table.ordinal),
    index("finance_ledger_account_idx").on(table.accountId),
    check(
      "finance_ledger_amounts",
      sql`(${table.debit} > 0 and ${table.credit} = 0) or (${table.credit} > 0 and ${table.debit} = 0)`,
    ),
  ],
);

export const financeBankTransactions = pgTable(
  "finance_bank_transactions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => financeAccounts.id),
    transactionDate: date("transaction_date").notNull(),
    reference: varchar("reference", { length: 100 }).notNull(),
    direction: varchar("direction", {
      length: 10,
      enum: ["DEPOSIT", "WITHDRAWAL"],
    }).notNull(),
    amount: numeric("amount", { precision: 16, scale: 0 }).notNull(),
    ledgerId: uuid("ledger_id")
      .unique()
      .references(() => financeLedgerEntries.id),
    matchedBy: uuid("matched_by").references(() => appUsers.id),
    matchedAt: timestamp("matched_at", { withTimezone: true }),
    rowVersion: integer("row_version").notNull().default(1),
  },
  (table) => [
    unique("finance_bank_reference_unique").on(
      table.accountId,
      table.transactionDate,
      table.reference,
    ),
    check(
      "finance_bank_direction",
      sql`${table.direction} in ('DEPOSIT', 'WITHDRAWAL')`,
    ),
    check("finance_bank_amount", sql`${table.amount} > 0`),
    check(
      "finance_bank_match_complete",
      sql`(${table.ledgerId} is null and ${table.matchedBy} is null and ${table.matchedAt} is null) or (${table.ledgerId} is not null and ${table.matchedBy} is not null and ${table.matchedAt} is not null)`,
    ),
  ],
);

export const financeOpenItems = pgTable(
  "finance_open_items",
  {
    id: uuid("id")
      .primaryKey()
      .references(() => financeJournals.id),
    side: varchar("side", { length: 2, enum: ["AR", "AP"] }).notNull(),
    partyId: uuid("party_id").notNull(),
    partyName: varchar("party_name", { length: 200 }).notNull(),
    reference: varchar("reference", { length: 100 }).notNull(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => financeAccounts.id),
    receiptId: uuid("receipt_id")
      .unique()
      .references(() => purchaseReceipts.id),
    unitPrice: numeric("unit_price", { precision: 16, scale: 0 }),
    amount: numeric("amount", { precision: 16, scale: 0 }).notNull(),
    paid: numeric("paid", { precision: 16, scale: 0 }).notNull().default("0"),
    credited: numeric("credited", { precision: 16, scale: 0 })
      .notNull()
      .default("0"),
    rowVersion: integer("row_version").notNull().default(1),
  },
  (table) => [
    check(
      "finance_open_item_origin",
      sql`(${table.side} = 'AR' and ${table.receiptId} is null and ${table.unitPrice} is null) or (${table.side} = 'AP' and ${table.receiptId} is not null and ${table.unitPrice} is not null and ${table.unitPrice} > 0)`,
    ),
    check(
      "finance_open_item_amount",
      sql`${table.amount} > 0 and ${table.paid} >= 0 and ${table.credited} >= 0 and ${table.paid} + ${table.credited} <= ${table.amount} and (${table.side} = 'AR' or ${table.credited} = 0)`,
    ),
  ],
);

export const financeCustomerCredits = pgTable(
  "finance_customer_credits",
  {
    id: uuid("id")
      .primaryKey()
      .references(() => financeJournals.id),
    returnLineId: uuid("return_line_id")
      .notNull()
      .references(() => salesReturnLines.id),
    invoiceId: uuid("invoice_id")
      .notNull()
      .references(() => financeOpenItems.id),
    quantity: numeric("quantity", { precision: 16, scale: 0 }).notNull(),
    amount: numeric("amount", { precision: 16, scale: 0 }).notNull(),
    allocated: numeric("allocated", { precision: 16, scale: 0 })
      .notNull()
      .default("0"),
    refunded: numeric("refunded", { precision: 16, scale: 0 })
      .notNull()
      .default("0"),
    rowVersion: integer("row_version").notNull().default(1),
  },
  (table) => [
    index("finance_credit_return_idx").on(table.returnLineId),
    index("finance_credit_invoice_idx").on(table.invoiceId),
    check(
      "finance_credit_amounts",
      sql`${table.quantity} > 0 and ${table.amount} > 0 and ${table.allocated} >= 0 and ${table.refunded} >= 0 and ${table.allocated} + ${table.refunded} <= ${table.amount}`,
    ),
  ],
);

export const financeCreditApplications = pgTable(
  "finance_credit_applications",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    creditId: uuid("credit_id")
      .notNull()
      .references(() => financeCustomerCredits.id),
    invoiceId: uuid("invoice_id").references(() => financeOpenItems.id),
    refundJournalId: uuid("refund_journal_id")
      .unique()
      .references(() => financeJournals.id),
    postingDate: date("posting_date").notNull(),
    amount: numeric("amount", { precision: 16, scale: 0 }).notNull(),
  },
  (table) => [
    index("finance_credit_application_idx").on(table.creditId),
    check(
      "finance_credit_application_target",
      sql`${table.amount} > 0 and ((${table.invoiceId} is null) <> (${table.refundJournalId} is null))`,
    ),
  ],
);

export const financeSettlements = pgTable(
  "finance_settlements",
  {
    id: uuid("id")
      .primaryKey()
      .references(() => financeJournals.id),
    itemId: uuid("item_id")
      .notNull()
      .references(() => financeOpenItems.id),
    amount: numeric("amount", { precision: 16, scale: 0 }).notNull(),
  },
  (table) => [
    index("finance_settlement_item_idx").on(table.itemId),
    check("finance_settlement_amount", sql`${table.amount} > 0`),
  ],
);
