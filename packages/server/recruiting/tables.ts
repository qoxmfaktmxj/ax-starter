import { sql } from "drizzle-orm";
import {
  boolean,
  date,
  index,
  integer,
  pgEnum,
  pgTable,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
  varchar,
} from "drizzle-orm/pg-core";
import { recruitmentStages } from "../../contracts/recruiting";
import { employees, organizations } from "../db/schema";

export const recruitmentStage = pgEnum("recruitment_stage", recruitmentStages);
export const recruitmentPostings = pgTable("recruitment_postings", {
  id: uuid("id").defaultRandom().primaryKey(),
  code: varchar("code", { length: 20 }).notNull().unique(),
  title: varchar("title", { length: 100 }).notNull(),
  position: varchar("position", { length: 50 }).notNull(),
  orgId: uuid("org_id")
    .notNull()
    .references(() => organizations.id),
  isOpen: boolean("is_open").notNull().default(true),
  rowVersion: integer("row_version").notNull().default(1),
  createdAt: timestamp("created_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
});

export const recruitmentCandidates = pgTable(
  "recruitment_candidates",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    postingId: uuid("posting_id")
      .notNull()
      .references(() => recruitmentPostings.id),
    name: varchar("name", { length: 80 }).notNull(),
    email: varchar("email", { length: 254 }).notNull(),
    stage: recruitmentStage("stage").notNull().default("APPLIED"),
    interviewAt: timestamp("interview_at", { withTimezone: true }),
    employeeId: uuid("employee_id")
      .references(() => employees.id)
      .unique(),
    hireDate: date("hire_date"),
    rowVersion: integer("row_version").notNull().default(1),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    unique("recruitment_candidate_posting_email_key").on(t.postingId, t.email),
    uniqueIndex("recruitment_candidate_hired_email_key")
      .on(t.email)
      .where(sql`${t.employeeId} is not null`),
    index("recruitment_candidate_posting_date_idx").on(
      t.postingId,
      t.createdAt.desc(),
      t.id.desc(),
    ),
  ],
);
