import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  date,
  index,
  integer,
  pgTable,
  unique,
  uuid,
  varchar,
} from "drizzle-orm/pg-core";
import {
  appUsers,
  educationCourses,
  employees,
  organizations,
} from "../db/schema";

export const trainingCourses = pgTable("training_courses", {
  id: uuid("id").primaryKey().defaultRandom(),
  code: varchar("code", { length: 20 }).notNull().unique(),
  name: varchar("name", { length: 100 }).notNull(),
  active: boolean("active").notNull().default(true),
  rowVersion: integer("row_version").notNull().default(1),
});

export const trainingRequirements = pgTable(
  "training_requirements",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    courseId: uuid("course_id")
      .notNull()
      .references(() => trainingCourses.id),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id),
    year: integer("year").notNull(),
    dueOn: date("due_on").notNull(),
    assignedOn: date("assigned_on").notNull(),
  },
  (t) => [
    unique("training_requirement_org_course_year").on(
      t.orgId,
      t.courseId,
      t.year,
    ),
    check(
      "training_requirement_dates",
      sql`${t.assignedOn} <= ${t.dueOn} and extract(year from ${t.dueOn}) = ${t.year}`,
    ),
  ],
);

export const trainingTargets = pgTable(
  "training_targets",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    requirementId: uuid("requirement_id")
      .notNull()
      .references(() => trainingRequirements.id),
    employeeId: uuid("employee_id")
      .notNull()
      .references(() => employees.id),
    completedOn: date("completed_on"),
    evidence: varchar("evidence", { length: 120 }),
    recordedBy: uuid("recorded_by").references(() => appUsers.id),
  },
  (t) => [
    unique("training_target_once").on(t.requirementId, t.employeeId),
    index("training_target_self").on(t.employeeId),
    check(
      "training_target_evidence",
      sql`(${t.completedOn} is null and ${t.evidence} is null and ${t.recordedBy} is null) or (${t.completedOn} is not null and ${t.evidence} is not null and ${t.recordedBy} is not null)`,
    ),
  ],
);

export const trainingOfferings = pgTable(
  "training_offerings",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    courseId: uuid("course_id")
      .notNull()
      .references(() => trainingCourses.id),
    educationCourseId: varchar("education_course_id", { length: 20 })
      .notNull()
      .unique()
      .references(() => educationCourses.id),
    enrollFrom: date("enroll_from").notNull(),
    enrollThrough: date("enroll_through").notNull(),
    startsOn: date("starts_on").notNull(),
    endsOn: date("ends_on").notNull(),
    capacity: integer("capacity").notNull(),
    open: boolean("open").notNull().default(false),
    rowVersion: integer("row_version").notNull().default(1),
  },
  (t) => [
    index("training_offering_course_idx").on(t.courseId),
    check(
      "training_offering_dates_valid",
      sql`${t.enrollFrom} <= ${t.enrollThrough} and ${t.enrollThrough} <= ${t.startsOn} and ${t.startsOn} <= ${t.endsOn}`,
    ),
    check(
      "training_offering_capacity_valid",
      sql`${t.capacity} between 1 and 10000`,
    ),
  ],
);
