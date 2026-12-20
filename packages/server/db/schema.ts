import {
  boolean,
  check,
  bigserial,
  foreignKey,
  unique,
  index,
  integer,
  jsonb,
  numeric,
  pgEnum,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
  varchar,
  date,
  bigint,
  type AnyPgColumn,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import type { DraftLine } from "../../contracts/purchasing";
import { homeModes } from "../../contracts/home";

export const organizations = pgTable("organizations", {
  id: uuid("id").primaryKey().defaultRandom(),
  code: varchar("code", { length: 20 }).notNull().unique(),
  name: varchar("name", { length: 120 }).notNull(),
  parentId: uuid("parent_id"),
  managerEmployeeId: uuid("manager_employee_id").references(
    (): AnyPgColumn => employees.id,
  ),
  rowVersion: integer("row_version").notNull().default(1),
  closedOn: date("closed_on"),
});

export const homeModeEnum = pgEnum("home_mode", homeModes);

export const appUsers = pgTable(
  "app_users",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    issuer: text("issuer").notNull(),
    subject: text("subject").notNull(),
    employeeId: uuid("employee_id").references((): AnyPgColumn => employees.id),
    orgId: uuid("org_id").references(() => organizations.id),
    active: integer("active").notNull().default(1),
    roleCode: varchar("role_code", { length: 30 }).notNull(),
    dataScope: varchar("data_scope", { length: 20 }).notNull(),
    homeMode: homeModeEnum("home_mode").notNull().default("work"),
    authzVersion: integer("authz_version").notNull().default(1),
    rowVersion: integer("row_version").notNull().default(1),
  },
  (table) => [
    uniqueIndex("app_users_identity_key").on(table.issuer, table.subject),
    index("app_users_issuer_employee_idx").on(table.issuer, table.employeeId),
  ],
);

export const employees = pgTable(
  "employees",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    employeeNo: varchar("employee_no", { length: 20 }).notNull().unique(),
    name: varchar("name", { length: 80 }).notNull(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id),
    position: varchar("position", { length: 50 }).notNull().default(""),
    hireDate: date("hire_date").notNull(),
    retiredOn: date("retired_on"),
    status: varchar("status", { length: 10 }).notNull().default("ACTIVE"),
    email: varchar("email", { length: 254 }).notNull().default(""),
    monthlySalary: numeric("monthly_salary", { precision: 18, scale: 2 }),
    rowVersion: integer("row_version").notNull().default(1),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index("employees_org_status_id_idx").on(
      table.orgId,
      table.status,
      table.id,
    ),
  ],
);

export const educationCourses = pgTable("education_courses", {
  acceptingRequests: boolean("accepting_requests").notNull().default(true),
  id: varchar("id", { length: 20 }).primaryKey(),
  code: varchar("code", { length: 20 }).notNull().unique(),
  name: varchar("name", { length: 120 }).notNull(),
});

export const educationDrafts = pgTable(
  "education_drafts",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    ownerId: uuid("owner_id")
      .notNull()
      .references(() => appUsers.id),
    courseId: varchar("course_id", { length: 20 }).references(
      () => educationCourses.id,
    ),
    reason: text("reason").notNull(),
    rowVersion: integer("row_version").notNull().default(1),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index("education_drafts_owner_updated_idx").on(
      table.ownerId,
      table.updatedAt,
      table.id,
    ),
  ],
);

export const commandResults = pgTable(
  "command_results",
  {
    actorId: uuid("actor_id")
      .notNull()
      .references(() => appUsers.id),
    operation: varchar("operation", { length: 40 }).notNull(),
    idempotencyKey: varchar("idempotency_key", { length: 120 }).notNull(),
    payloadHash: varchar("payload_hash", { length: 64 }).notNull(),
    authzVersion: integer("authz_version").notNull(),
    httpStatus: integer("http_status").notNull(),
    result: jsonb("result").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    primaryKey({
      columns: [table.actorId, table.operation, table.idempotencyKey],
    }),
  ],
);

export const fileObjects = pgTable(
  "file_objects",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    ownerKind: varchar("owner_kind", { length: 20 }).notNull(),
    ownerId: uuid("owner_id").notNull(),
    originalName: text("original_name").notNull(),
    size: bigint("size", { mode: "number" }).notNull(),
    contentType: varchar("content_type", { length: 80 }).notNull(),
    sha256: varchar("sha256", { length: 64 }).notNull(),
    backendId: varchar("backend_id", { length: 20 }).notNull(),
    objectKey: varchar("object_key", { length: 100 }).notNull().unique(),
    state: varchar("state", { length: 20 }).notNull(),
    scanStatus: varchar("scan_status", { length: 20 }).notNull(),
    rowVersion: integer("row_version").notNull().default(1),
    waiverBy: text("waiver_by"),
    waiverReason: text("waiver_reason"),
    waiverExpiresAt: timestamp("waiver_expires_at", { withTimezone: true }),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index("file_objects_owner_idx").on(table.ownerKind, table.ownerId),
  ],
);

export const exportJobs = pgTable(
  "export_jobs",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    actorId: uuid("actor_id")
      .notNull()
      .references(() => appUsers.id),
    idempotencyKey: varchar("idempotency_key", { length: 120 }).notNull(),
    payloadHash: varchar("payload_hash", { length: 64 }).notNull(),
    format: varchar("format", { length: 10 }).notNull(),
    request: jsonb("request").notNull(),
    status: varchar("status", { length: 20 }).notNull().default("PENDING"),
    dispatchedAt: timestamp("dispatched_at", { withTimezone: true }),
    artifactId: uuid("artifact_id").references(() => fileObjects.id),
    snapshotAt: timestamp("snapshot_at", { withTimezone: true }),
    authzVersion: integer("authz_version").notNull(),
    subjectIds: jsonb("subject_ids").$type<string[]>(),
    projectionVersion: integer("projection_version"),
    errorCode: varchar("error_code", { length: 40 }),
    // Rust Worker 시도 수와 임대(Task 9.1). owner는 INSERT 시점의 export_switch 값이다.
    attempts: integer("attempts").notNull().default(0),
    nextRunAt: timestamp("next_run_at", { withTimezone: true }),
    leaseUntil: timestamp("lease_until", { withTimezone: true }),
    leaseToken: uuid("lease_token"),
    artifactReservedId: uuid("artifact_reserved_id"),
    artifactObjectKey: varchar("artifact_object_key", { length: 100 }),
    owner: varchar("owner", { length: 10 })
      .notNull()
      .default(sql`export_owner()`),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    uniqueIndex("export_jobs_actor_key").on(
      table.actorId,
      table.idempotencyKey,
    ),
  ],
);

// 출력 작업을 처리할 Worker(node 또는 rust). 한 행이며 export-reconcile.mjs가 바꾼다.
export const exportSwitch = pgTable("export_switch", {
  owner: varchar("owner", { length: 10 }).notNull(),
});

export const exportJobItems = pgTable(
  "export_job_items",
  {
    jobId: uuid("job_id")
      .notNull()
      .references(() => exportJobs.id),
    ordinal: integer("ordinal").notNull(),
    employeeId: uuid("employee_id").notNull(),
    projectedJson: jsonb("projected_json").notNull(),
  },
  (table) => [primaryKey({ columns: [table.jobId, table.ordinal] })],
);

export const auditEvents = pgTable(
  "audit_events",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    actorId: uuid("actor_id"),
    occurredAt: timestamp("occurred_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    correlationId: uuid("correlation_id").notNull(),
    action: varchar("action", { length: 50 }).notNull(),
    outcome: varchar("outcome", { length: 20 }).notNull(),
    subjectIds: jsonb("subject_ids").$type<string[]>(),
    source: varchar("source", { length: 30 }).notNull(),
    client: text("client"),
    changedFields: jsonb("changed_fields").$type<string[]>(),
  },
  (table) => [index("audit_events_time_idx").on(table.occurredAt)],
);

export const approvalStatus = pgEnum("approval_status", [
  "PENDING",
  "APPROVED",
  "REJECTED",
  "WITHDRAWN",
]);
export const stepStatus = pgEnum("approval_step_status", [
  "WAITING",
  "PENDING",
  "APPROVED",
  "REJECTED",
  "SKIPPED",
]);
export const policyVersions = pgTable(
  "approval_policy_versions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    kind: text("kind").notNull(),
    version: integer("version").notNull(),
    publishedBy: uuid("published_by").references(() => appUsers.id),
    publishedAt: timestamp("published_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [unique().on(t.kind, t.version), unique().on(t.kind, t.id)],
);
export const policyHeads = pgTable(
  "approval_policies",
  {
    kind: text("kind").primaryKey(),
    revision: integer("revision").notNull().default(0),
    versionId: uuid("version_id"),
  },
  (t) => [
    foreignKey({
      columns: [t.kind, t.versionId],
      foreignColumns: [policyVersions.kind, policyVersions.id],
    }),
  ],
);
export const policySteps = pgTable(
  "approval_policy_steps",
  {
    versionId: uuid("version_id")
      .notNull()
      .references(() => policyVersions.id),
    ordinal: integer("ordinal").notNull(),
    label: text("label").notNull(),
    source: text("source").notNull(),
    employeeId: uuid("employee_id").references(() => employees.id),
  },
  (t) => [
    primaryKey({ columns: [t.versionId, t.ordinal] }),
    check(
      "policy_step_source",
      sql`(${t.source}='ORG_MANAGER_OF_APPLICANT' and ${t.employeeId} is null) or (${t.source}='NAMED_EMPLOYEE' and ${t.employeeId} is not null)`,
    ),
  ],
);
export const approvalRequests = pgTable(
  "approval_requests",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    policyVersionId: uuid("policy_version_id").references(
      () => policyVersions.id,
    ),
    receipt: bigserial("receipt", { mode: "bigint" }).notNull().unique(),
    kind: text("kind").notNull(),
    title: text("title").notNull(),
    ownerId: uuid("owner_id")
      .notNull()
      .references(() => appUsers.id),
    employeeId: uuid("employee_id")
      .notNull()
      .references(() => employees.id),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id),
    applicant: text("applicant").notNull(),
    organization: text("organization").notNull(),
    status: approvalStatus("status").notNull().default("PENDING"),
    rowVersion: integer("row_version").notNull().default(1),
    submittedAt: timestamp("submitted_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    closedAt: timestamp("closed_at", { withTimezone: true }),
  },
  (t) => [index("approval_owner_idx").on(t.ownerId, t.submittedAt, t.id)],
);
export const approvalSteps = pgTable(
  "approval_steps",
  {
    requestId: uuid("request_id")
      .notNull()
      .references(() => approvalRequests.id),
    ordinal: integer("ordinal").notNull(),
    label: text("label").notNull(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => appUsers.id),
    employeeId: uuid("employee_id")
      .notNull()
      .references(() => employees.id),
    requiredOrgId: uuid("required_org_id").references(() => organizations.id),
    name: text("name").notNull(),
    status: stepStatus("status").notNull(),
    actedBy: uuid("acted_by").references(() => appUsers.id),
    actedAt: timestamp("acted_at", { withTimezone: true }),
    reason: text("reason"),
  },
  (t) => [
    primaryKey({ columns: [t.requestId, t.ordinal] }),
    uniqueIndex("approval_one_pending")
      .on(t.requestId)
      .where(sql`${t.status} = 'PENDING'`),
    index("approval_assignee_idx").on(t.accountId, t.status, t.requestId),
  ],
);
export const educationSubmissions = pgTable("education_submissions", {
  approvalId: uuid("approval_id")
    .primaryKey()
    .references(() => approvalRequests.id),
  draftId: uuid("draft_id")
    .notNull()
    .unique()
    .references(() => educationDrafts.id),
  courseId: text("course_id").notNull(),
  courseCode: text("course_code").notNull(),
  courseName: text("course_name").notNull(),
  reason: text("reason").notNull(),
});
export const educationApprovalSettings = pgTable(
  "education_approval_settings",
  {
    id: integer("id").primaryKey().default(1),
    employeeId: uuid("employee_id")
      .notNull()
      .references(() => employees.id),
    rowVersion: integer("row_version").notNull().default(1),
  },
  (t) => [check("education_approval_singleton", sql`${t.id} = 1`)],
);

export const purchaseItems = pgTable("purchase_items", {
  id: uuid("id").primaryKey().defaultRandom(),
  code: text("code").notNull().unique(),
  name: text("name").notNull(),
  unit: text("unit").notNull(),
  active: boolean("active").notNull().default(true),
});
export const suppliers = pgTable("purchase_suppliers", {
  id: uuid("id").primaryKey().defaultRandom(),
  code: text("code").notNull().unique(),
  name: text("name").notNull(),
  active: boolean("active").notNull().default(true),
});
export const purchaseDrafts = pgTable(
  "purchase_drafts",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    ownerId: uuid("owner_id")
      .notNull()
      .references(() => appUsers.id),
    lines: jsonb("lines").$type<DraftLine[]>().notNull(),
    rowVersion: integer("row_version").notNull().default(1),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [index("purchase_draft_owner").on(t.ownerId, t.updatedAt)],
);
export const purchaseSubmissions = pgTable("purchase_submissions", {
  approvalId: uuid("approval_id")
    .primaryKey()
    .references(() => approvalRequests.id),
  draftId: uuid("draft_id")
    .notNull()
    .unique()
    .references(() => purchaseDrafts.id),
});
export const purchaseLines = pgTable(
  "purchase_lines",
  {
    approvalId: uuid("approval_id")
      .notNull()
      .references(() => purchaseSubmissions.approvalId),
    sourceLineId: uuid("source_line_id").notNull(),
    ordinal: integer("ordinal").notNull(),
    id: uuid("item_id")
      .notNull()
      .references(() => purchaseItems.id),
    code: text("code").notNull(),
    name: text("name").notNull(),
    unit: text("unit").notNull(),
    quantity: integer("quantity").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.approvalId, t.sourceLineId] }),
    unique().on(t.approvalId, t.id),
    check("purchase_qty_positive", sql`${t.quantity}>0`),
  ],
);
export const purchaseOrders = pgTable(
  "purchase_orders",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    number: bigserial("number", { mode: "bigint" }).notNull().unique(),
    approvalId: uuid("approval_id")
      .notNull()
      .references(() => purchaseSubmissions.approvalId),
    supplierId: uuid("supplier_id")
      .notNull()
      .references(() => suppliers.id),
    supplier: text("supplier").notNull(),
    createdBy: uuid("created_by")
      .notNull()
      .references(() => appUsers.id),
    confirmedAt: timestamp("confirmed_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [unique().on(t.approvalId, t.id)],
);
export const orderLines = pgTable(
  "purchase_order_lines",
  {
    orderId: uuid("order_id").notNull(),
    approvalId: uuid("approval_id").notNull(),
    sourceLineId: uuid("source_line_id").notNull(),
    quantity: integer("quantity").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.orderId, t.sourceLineId] }),
    foreignKey({
      name: "order_lines_order_fk",
      columns: [t.approvalId, t.orderId],
      foreignColumns: [purchaseOrders.approvalId, purchaseOrders.id],
    }),
    foreignKey({
      name: "order_lines_source_fk",
      columns: [t.approvalId, t.sourceLineId],
      foreignColumns: [purchaseLines.approvalId, purchaseLines.sourceLineId],
    }),
    check("order_qty_positive", sql`${t.quantity}>0`),
  ],
);

export const purchaseReceipts = pgTable(
  "purchase_receipts",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    orderId: uuid("order_id").notNull(),
    sourceLineId: uuid("source_line_id").notNull(),
    quantity: integer("quantity").notNull(),
    location: text("location").notNull(),
    receivedBy: uuid("received_by")
      .notNull()
      .references(() => appUsers.id),
    receivedAt: timestamp("received_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    foreignKey({
      columns: [t.orderId, t.sourceLineId],
      foreignColumns: [orderLines.orderId, orderLines.sourceLineId],
    }),
    index("purchase_receipts_order_line_idx").on(t.orderId, t.sourceLineId),
    check("receipt_quantity_positive", sql`${t.quantity} > 0`),
  ],
);

export const sentMail = pgTable(
  "sent_mail",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    ownerId: uuid("owner_id")
      .notNull()
      .references(() => appUsers.id),
    requestId: uuid("request_id").notNull(),
    sender: text("sender").notNull(),
    recipient: text("recipient").notNull(),
    subject: text("subject").notNull(),
    body: text("body").notNull(),
    inReplyTo: text("in_reply_to"),
    state: text("state", {
      enum: ["submitting", "accepted", "failed", "unknown"],
    }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    unique("sent_mail_request").on(t.ownerId, t.requestId),
    index("sent_mail_owner_created").on(t.ownerId, t.createdAt, t.id),
  ],
);

export const chatRooms = pgTable("chat_rooms", {
  id: uuid("id").primaryKey().defaultRandom(),
  title: varchar("title", { length: 80 }).notNull(),
  lastSeq: integer("last_seq").notNull().default(0),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
});
export const chatMembers = pgTable(
  "chat_members",
  {
    roomId: uuid("room_id")
      .notNull()
      .references(() => chatRooms.id, { onDelete: "cascade" }),
    employeeId: uuid("employee_id")
      .notNull()
      .references(() => employees.id),
    fromSeq: integer("from_seq").notNull(),
    readSeq: integer("read_seq").notNull().default(0),
    notificationMode: varchar("notification_mode", {
      length: 8,
      enum: ["all", "mentions", "off"],
    })
      .notNull()
      .default("all"),
    notificationVersion: integer("notification_version").notNull().default(1),
  },
  (t) => [
    primaryKey({ columns: [t.roomId, t.employeeId] }),
    check(
      "chat_notification_mode_check",
      sql`${t.notificationMode} IN ('all','mentions','off')`,
    ),
    index("chat_member_rooms_idx").on(t.employeeId, t.roomId),
  ],
);
export const chatMessages = pgTable(
  "chat_messages",
  {
    roomId: uuid("room_id")
      .notNull()
      .references(() => chatRooms.id, { onDelete: "cascade" }),
    seq: integer("seq").notNull(),
    senderId: uuid("sender_id")
      .notNull()
      .references(() => employees.id),
    mentionedEmployeeIds: uuid("mentioned_employee_ids")
      .array()
      .notNull()
      .default(sql`'{}'::uuid[]`),
    body: text("body").notNull(),
    sentAt: timestamp("sent_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.roomId, t.seq] }),
    index("chat_expiration_idx").on(t.sentAt),
  ],
);
export const chatRetention = pgTable(
  "chat_retention",
  {
    id: integer("id").primaryKey(),
    days: integer("days").notNull().default(0),
    expiredThrough: timestamp("expired_through", {
      withTimezone: true,
      mode: "string",
    }),
    version: integer("version").notNull().default(1),
  },
  (t) => [
    check(
      "single_chat_retention_policy",
      sql`${t.id} = 1 AND ${t.days} IN (0, 30)`,
    ),
  ],
);

export const attendancePunches = pgTable(
  "attendance_punches",
  {
    seq: bigserial("seq", { mode: "number" }).primaryKey(),
    requestId: uuid("request_id").notNull(),
    employeeId: uuid("employee_id")
      .notNull()
      .references(() => employees.id),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id),
    actorId: uuid("actor_id")
      .notNull()
      .references(() => appUsers.id),
    kind: text("kind")
      .notNull()
      .$type<import("../../contracts/attendance").PunchKind>(),
    correctionId: uuid("correction_id").references(
      (): AnyPgColumn => punchCorrections.id,
    ),
    previousId: uuid("previous_id"),
    at: timestamp("at", { withTimezone: true, precision: 3 }).notNull(),
  },
  (t) => [
    unique("attendance_employee_request").on(t.employeeId, t.requestId),
    index("attendance_employee_time").on(t.employeeId, t.at, t.seq),
    check("attendance_kind", sql`${t.kind} in ('IN','OUT','BREAK','RESUME')`),
  ],
);

export const dayWorkPlans = pgTable(
  "day_work_plans",
  {
    id: uuid("id").primaryKey(),
    employeeId: uuid("employee_id")
      .notNull()
      .references(() => employees.id),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id),
    startDate: date("start_date").notNull(),
    endDate: date("end_date").notNull(),
    plan: jsonb("plan")
      .notNull()
      .$type<import("../../contracts/day-work").Plan>(),
    assignedBy: uuid("assigned_by")
      .notNull()
      .references(() => appUsers.id),
  },
  (t) => [
    index("day_work_plan_period").on(t.employeeId, t.startDate, t.endDate),
    check("day_work_plan_range", sql`${t.startDate} <= ${t.endDate}`),
  ],
);
export const punchCorrections = pgTable(
  "punch_corrections",
  {
    id: uuid("id").primaryKey(),
    employeeId: uuid("employee_id")
      .notNull()
      .references(() => employees.id),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id),
    day: date("day").notNull(),
    reason: text("reason").notNull(),
    entries: jsonb("entries")
      .notNull()
      .$type<import("../../contracts/day-work").ExtraPunch[]>(),
    status: text("status")
      .notNull()
      .$type<"pending" | "approved" | "rejected">()
      .default("pending"),
    requestedBy: uuid("requested_by")
      .notNull()
      .references(() => appUsers.id),
    requestedAt: timestamp("requested_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    decidedBy: uuid("decided_by").references(() => appUsers.id),
    decidedAt: timestamp("decided_at", { withTimezone: true }),
  },
  (t) => [
    index("correction_period").on(t.employeeId, t.day),
    uniqueIndex("correction_one_pending_day")
      .on(t.employeeId, t.day)
      .where(sql`${t.status}='pending'`),
    check(
      "correction_status",
      sql`${t.status} in ('pending','approved','rejected')`,
    ),
  ],
);
export const dayWorkClosures = pgTable(
  "day_work_closures",
  {
    orgId: uuid("org_id")
      .notNull()
      .references(() => organizations.id),
    employeeId: uuid("employee_id")
      .notNull()
      .references(() => employees.id),
    month: text("month").notNull(),
    days: jsonb("days")
      .notNull()
      .$type<import("../../contracts/day-work").WorkDay[]>(),
    version: text("version").notNull(),
    closedBy: uuid("closed_by")
      .notNull()
      .references(() => appUsers.id),
    closedAt: timestamp("closed_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.orgId, t.employeeId, t.month] })],
);
export * from "../finance/tables";
export * from "../benefits/tables";
export * from "../payroll/tables";
export * from "../hr-register/tables";
export * from "../manufacturing/tables";
export * from "../sales/tables";
export * from "../assets/tables";
export * from "../leave/tables";
export * from "../training/tables";
export * from "../projects/tables";
export * from "../performance/tables";
export * from "../recruiting/tables";
export * from "../maintenance/tables";
export * from "../retirement/tables";
export * from "../subcontract/tables";
export * from "../personnel/tables";
export * from "../attendance/calendar-tables";
export * from "../manufacturing/valuation-tables";
export * from "../org-master/tables";
export * from "../manufacturing/lot-tables";
export * from "../attendance/regime-tables";
export * from "../payroll/insurance-tables";
export * from "../leave/accrual-tables";
export * from "../retirement/severance-tables";
export * from "../payroll/pay-schedule-tables";
export * from "../payroll-profiles/tables";
export * from "../payroll-tax-profiles/tables";
export * from "../sales/return-tables";
export * from "../sales/tax-invoice-tables";
export * from "../org-master/reorganization-tables";
export * from "../manufacturing/nonconformance-tables";
export * from "../leave/promotion-tables";
export * from "../purchasing/tables";
