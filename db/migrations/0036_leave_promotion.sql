CREATE TABLE "leave_promotion_cases" (
	"entitlement_id" uuid PRIMARY KEY NOT NULL,
	"employee_id" uuid NOT NULL,
	"org_id" uuid NOT NULL,
	"row_version" integer DEFAULT 1 NOT NULL,
	"opened_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "leave_promotion_notices" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"entitlement_id" uuid NOT NULL,
	"step" varchar(10) NOT NULL,
	"issued_at" timestamp with time zone DEFAULT now() NOT NULL,
	"issued_on" date NOT NULL,
	"window_start" date NOT NULL,
	"window_end" date NOT NULL,
	"plan_due_on" date,
	"remaining_minutes" integer NOT NULL,
	"required_minutes" integer,
	"designations" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"in_window" boolean NOT NULL,
	"outside_reason" varchar(300),
	"issued_by" uuid NOT NULL,
	CONSTRAINT "leave_promotion_notice_step_key" UNIQUE("entitlement_id","step"),
	CONSTRAINT "leave_promotion_notice_step" CHECK ("leave_promotion_notices"."step" in ('FIRST','SECOND')),
	CONSTRAINT "leave_promotion_notice_reason" CHECK ("leave_promotion_notices"."in_window" or "leave_promotion_notices"."outside_reason" is not null),
	CONSTRAINT "leave_promotion_notice_shape" CHECK (("leave_promotion_notices"."step" = 'FIRST' and "leave_promotion_notices"."plan_due_on" is not null) or ("leave_promotion_notices"."step" = 'SECOND' and "leave_promotion_notices"."required_minutes" is not null)),
	CONSTRAINT "leave_promotion_notice_minutes" CHECK ("leave_promotion_notices"."remaining_minutes" > 0)
);
--> statement-breakpoint
CREATE TABLE "leave_promotion_plans" (
	"entitlement_id" uuid PRIMARY KEY NOT NULL,
	"notice_id" uuid NOT NULL,
	"entries" jsonb NOT NULL,
	"minutes" integer NOT NULL,
	"remaining_minutes" integer NOT NULL,
	"submitted_on" date NOT NULL,
	"on_time" boolean NOT NULL,
	"submitted_by" uuid NOT NULL,
	"submitted_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "leave_promotion_plan_minutes" CHECK ("leave_promotion_plans"."minutes" > 0)
);
--> statement-breakpoint
CREATE TABLE "leave_promotion_reads" (
	"notice_id" uuid PRIMARY KEY NOT NULL,
	"employee_id" uuid NOT NULL,
	"read_by" uuid NOT NULL,
	"read_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "leave_promotion_cases" ADD CONSTRAINT "leave_promotion_cases_entitlement_id_leave_statutory_entitlements_id_fk" FOREIGN KEY ("entitlement_id") REFERENCES "public"."leave_statutory_entitlements"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "leave_promotion_cases" ADD CONSTRAINT "leave_promotion_cases_employee_id_employees_id_fk" FOREIGN KEY ("employee_id") REFERENCES "public"."employees"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "leave_promotion_cases" ADD CONSTRAINT "leave_promotion_cases_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "leave_promotion_notices" ADD CONSTRAINT "leave_promotion_notices_entitlement_id_leave_promotion_cases_entitlement_id_fk" FOREIGN KEY ("entitlement_id") REFERENCES "public"."leave_promotion_cases"("entitlement_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "leave_promotion_notices" ADD CONSTRAINT "leave_promotion_notices_issued_by_app_users_id_fk" FOREIGN KEY ("issued_by") REFERENCES "public"."app_users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "leave_promotion_plans" ADD CONSTRAINT "leave_promotion_plans_entitlement_id_leave_promotion_cases_entitlement_id_fk" FOREIGN KEY ("entitlement_id") REFERENCES "public"."leave_promotion_cases"("entitlement_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "leave_promotion_plans" ADD CONSTRAINT "leave_promotion_plans_notice_id_leave_promotion_notices_id_fk" FOREIGN KEY ("notice_id") REFERENCES "public"."leave_promotion_notices"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "leave_promotion_plans" ADD CONSTRAINT "leave_promotion_plans_submitted_by_app_users_id_fk" FOREIGN KEY ("submitted_by") REFERENCES "public"."app_users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "leave_promotion_reads" ADD CONSTRAINT "leave_promotion_reads_notice_id_leave_promotion_notices_id_fk" FOREIGN KEY ("notice_id") REFERENCES "public"."leave_promotion_notices"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "leave_promotion_reads" ADD CONSTRAINT "leave_promotion_reads_employee_id_employees_id_fk" FOREIGN KEY ("employee_id") REFERENCES "public"."employees"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "leave_promotion_reads" ADD CONSTRAINT "leave_promotion_reads_read_by_app_users_id_fk" FOREIGN KEY ("read_by") REFERENCES "public"."app_users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "leave_promotion_case_employee_idx" ON "leave_promotion_cases" USING btree ("employee_id");