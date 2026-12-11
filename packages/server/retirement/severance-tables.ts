import { sql } from "drizzle-orm";
import {
  check,
  integer,
  jsonb,
  pgTable,
  timestamp,
  uuid,
} from "drizzle-orm/pg-core";
import type { SeveranceStoredDraft } from "../../contracts/severance-workspace";
import type { SeveranceSettlement } from "../../contracts/severance-tax";
import { appUsers, employees } from "../db/schema";
import { financeJournals } from "../finance/tables";
import { retirementCases } from "./tables";

export const severanceCases = pgTable(
  "severance_cases",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    caseId: uuid("case_id")
      .notNull()
      .unique()
      .references(() => retirementCases.id),
    employeeId: uuid("employee_id")
      .notNull()
      .unique()
      .references(() => employees.id),
    rowVersion: integer("row_version").notNull().default(1),
    snapshot: jsonb("snapshot").$type<SeveranceStoredDraft>().notNull(),
    updatedBy: uuid("updated_by")
      .notNull()
      .references(() => appUsers.id),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    finalizedBy: uuid("finalized_by").references(() => appUsers.id),
    finalizedAt: timestamp("finalized_at", { withTimezone: true }),
    settlement: jsonb("settlement").$type<SeveranceSettlement>(),
    journalId: uuid("journal_id")
      .unique()
      .references(() => financeJournals.id),
    settledBy: uuid("settled_by").references(() => appUsers.id),
    settledAt: timestamp("settled_at", { withTimezone: true }),
  },
  (t) => [
    check(
      "severance_finalization_pair",
      sql`(${t.finalizedAt} is null) = (${t.finalizedBy} is null)`,
    ),
    check(
      "severance_settlement_complete",
      sql`(${t.settledAt} is null) = (${t.settledBy} is null) and (${t.settledAt} is null) = (${t.journalId} is null) and (${t.settledAt} is null) = (${t.settlement} is null) and (${t.settledAt} is null or ${t.finalizedAt} is not null)`,
    ),
  ],
);
