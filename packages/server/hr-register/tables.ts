import {
  date,
  index,
  jsonb,
  pgEnum,
  pgTable,
  timestamp,
  unique,
  uuid,
  varchar,
} from "drizzle-orm/pg-core";
import { hrBasisKinds, type HrAssignment } from "../../contracts/hr-register";
import { appUsers, employees } from "../db/schema";

export const hrBasisKind = pgEnum("hr_basis_kind", hrBasisKinds);
export const hrBasis = pgTable(
  "hr_basis",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    kind: hrBasisKind("kind").notNull(),
    code: varchar("code", { length: 20 }).notNull(),
    name: varchar("name", { length: 50 }).notNull(),
  },
  (table) => [unique("hr_basis_kind_code_key").on(table.kind, table.code)],
);

export const hrAppointments = pgTable(
  "hr_appointments",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    employeeId: uuid("employee_id")
      .notNull()
      .references(() => employees.id),
    effectiveDate: date("effective_date").notNull(),
    reasonId: uuid("reason_id")
      .notNull()
      .references(() => hrBasis.id),
    reason: varchar("reason", { length: 50 }).notNull(),
    before: jsonb("before_assignment").$type<HrAssignment>().notNull(),
    after: jsonb("after_assignment").$type<HrAssignment>().notNull(),
    actorId: uuid("actor_id")
      .notNull()
      .references(() => appUsers.id),
    appliedAt: timestamp("applied_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index("hr_appointments_employee_date_idx").on(
      table.employeeId,
      table.effectiveDate.desc(),
      table.appliedAt.desc(),
      table.id.desc(),
    ),
  ],
);
