import { sql } from "drizzle-orm";
import {
  check,
  date,
  index,
  numeric,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uuid,
} from "drizzle-orm/pg-core";
import { appUsers, organizations } from "../db/schema";
import { financeAccounts, financeJournals } from "../finance/tables";
import {
  manufacturingItems,
  manufacturingWarehouses,
  stockMovements,
} from "./tables";

export const inventoryValuationSettings = pgTable(
  "inventory_valuation_settings",
  {
    orgId: uuid("org_id")
      .primaryKey()
      .references(() => organizations.id),
    inventoryAccountId: uuid("inventory_account_id")
      .notNull()
      .unique()
      .references(() => financeAccounts.id),
    receivedNotBilledAccountId: uuid("received_not_billed_account_id")
      .notNull()
      .references(() => financeAccounts.id),
    cogsAccountId: uuid("cogs_account_id")
      .notNull()
      .references(() => financeAccounts.id),
    adjustmentAccountId: uuid("adjustment_account_id")
      .notNull()
      .references(() => financeAccounts.id),
    priceVarianceAccountId: uuid("price_variance_account_id")
      .notNull()
      .references(() => financeAccounts.id),
    reference: text("reference").notNull(),
    openingJournalId: uuid("opening_journal_id").references(
      () => financeJournals.id,
    ),
    openedDate: date("opened_date").notNull(),
    openedAt: timestamp("opened_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    openedBy: uuid("opened_by")
      .notNull()
      .references(() => appUsers.id),
  },
);

const balanceFields = () => ({
  orgId: uuid("org_id")
    .notNull()
    .references(() => inventoryValuationSettings.orgId),
  itemId: uuid("item_id")
    .notNull()
    .references(() => manufacturingItems.id),
  warehouseId: uuid("warehouse_id")
    .notNull()
    .references(() => manufacturingWarehouses.id),
  quantity: numeric("quantity", { precision: 30, scale: 6 }).notNull(),
  amount: numeric("amount", { precision: 24, scale: 0 }).notNull(),
});
export const inventoryValuationOpenings = pgTable(
  "inventory_valuation_openings",
  balanceFields(),
  (t) => [
    primaryKey({ columns: [t.orgId, t.itemId, t.warehouseId] }),
    check(
      "inventory_opening_amount_check",
      sql`${t.quantity} > 0 and ${t.amount} >= 0`,
    ),
  ],
);
export const inventoryValuationBalances = pgTable(
  "inventory_valuation_balances",
  balanceFields(),
  (t) => [
    primaryKey({ columns: [t.orgId, t.itemId, t.warehouseId] }),
    check(
      "inventory_valuation_amount_check",
      sql`${t.quantity} >= 0 and ${t.amount} >= 0 and (${t.quantity} <> 0 or ${t.amount} = 0)`,
    ),
  ],
);

export const inventoryValuationMovements = pgTable(
  "inventory_valuation_movements",
  {
    movementId: uuid("movement_id")
      .primaryKey()
      .references(() => stockMovements.id),
    orgId: uuid("org_id")
      .notNull()
      .references(() => inventoryValuationSettings.orgId),
    journalId: uuid("journal_id").references(() => financeJournals.id),
    amount: numeric("amount", { precision: 24, scale: 0 }).notNull(),
    quantityAfter: numeric("quantity_after", {
      precision: 30,
      scale: 6,
    }).notNull(),
    amountAfter: numeric("amount_after", { precision: 24, scale: 0 }).notNull(),
    reference: text("reference"),
    inputUnitCost: numeric("input_unit_cost", { precision: 22, scale: 6 }),
  },
  (t) => [index("inventory_valuation_movement_org").on(t.orgId)],
);
