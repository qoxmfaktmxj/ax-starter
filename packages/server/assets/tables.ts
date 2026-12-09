import {
  date,
  integer,
  numeric,
  pgTable,
  uuid,
  varchar,
  unique,
} from "drizzle-orm/pg-core";
import { financeAccounts, financeJournals } from "../finance/tables";
export const assetClasses = pgTable("asset_classes", {
  id: uuid("id").defaultRandom().primaryKey(),
  code: varchar("code", { length: 24 }).notNull().unique(),
  name: varchar("name", { length: 100 }).notNull(),
  months: integer("months").notNull(),
  assetAccount: uuid("asset_account")
    .notNull()
    .references(() => financeAccounts.id),
  expenseAccount: uuid("expense_account")
    .notNull()
    .references(() => financeAccounts.id),
  accumulatedAccount: uuid("accumulated_account")
    .notNull()
    .references(() => financeAccounts.id),
});
export const fixedAssets = pgTable("fixed_assets", {
  id: uuid("id").primaryKey(),
  code: varchar("code", { length: 32 }).notNull().unique(),
  name: varchar("name", { length: 120 }).notNull(),
  classId: uuid("class_id")
    .notNull()
    .references(() => assetClasses.id),
  acquired: date("acquired").notNull(),
  available: date("available").notNull(),
  cost: numeric("cost", { precision: 16, scale: 0 }).notNull(),
  residual: numeric("residual", { precision: 16, scale: 0 }).notNull(),
  months: integer("months").notNull(),
  posted: integer("posted").notNull().default(0),
  acquisitionJournalId: uuid("acquisition_journal_id")
    .notNull()
    .references(() => financeJournals.id),
});
export const assetCharges = pgTable(
  "asset_charges",
  {
    id: uuid("id").primaryKey(),
    assetId: uuid("asset_id")
      .notNull()
      .references(() => fixedAssets.id),
    period: integer("period").notNull(),
    date: date("date").notNull(),
    amount: numeric("amount", { precision: 16, scale: 0 }).notNull(),
    journalId: uuid("journal_id").references(() => financeJournals.id),
  },
  (t) => [unique("asset_charge_period").on(t.assetId, t.period)],
);
