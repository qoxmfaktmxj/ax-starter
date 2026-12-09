import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  date,
  index,
  integer,
  pgTable,
  uuid,
  varchar,
} from "drizzle-orm/pg-core";
import { educationCourses } from "../db/schema";

export const trainingCourses = pgTable("training_courses", {
  id: uuid("id").primaryKey().defaultRandom(),
  code: varchar("code", { length: 20 }).notNull().unique(),
  name: varchar("name", { length: 100 }).notNull(),
  active: boolean("active").notNull().default(true),
  rowVersion: integer("row_version").notNull().default(1),
});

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
