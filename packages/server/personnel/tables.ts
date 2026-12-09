import {
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  timestamp,
  uuid,
  varchar,
} from "drizzle-orm/pg-core";
import {
  personnelKinds,
  personnelStatuses,
  type PersonnelDetails,
  type PersonnelSource,
} from "../../contracts/personnel";
import { appUsers, employees } from "../db/schema";

export const personnelRecordKind = pgEnum(
  "personnel_record_kind",
  personnelKinds,
);
export const personnelRecordStatus = pgEnum(
  "personnel_record_status",
  personnelStatuses,
);

export const personnelRecords = pgTable(
  "personnel_records",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    employeeId: uuid("employee_id")
      .notNull()
      .references(() => employees.id),
    kind: personnelRecordKind("kind").notNull(),
    details: jsonb("details").$type<PersonnelDetails>().notNull(),
    source: varchar("source", { length: 30 })
      .$type<PersonnelSource>()
      .notNull(),
    status: personnelRecordStatus("status").notNull().default("DRAFT"),
    rowVersion: integer("row_version").notNull().default(1),
    createdBy: uuid("created_by")
      .notNull()
      .references(() => appUsers.id),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    approvedBy: uuid("approved_by").references(() => appUsers.id),
    approvedAt: timestamp("approved_at", { withTimezone: true }),
  },
  (t) => [
    index("personnel_records_employee_kind_date_idx").on(
      t.employeeId,
      t.kind,
      t.createdAt.desc(),
      t.id.desc(),
    ),
  ],
);
