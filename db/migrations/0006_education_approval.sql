CREATE TYPE "public"."approval_status" AS ENUM('PENDING', 'APPROVED', 'REJECTED', 'WITHDRAWN');--> statement-breakpoint
CREATE TYPE "public"."approval_step_status" AS ENUM('WAITING', 'PENDING', 'APPROVED', 'REJECTED', 'SKIPPED');--> statement-breakpoint
CREATE TABLE "approval_requests" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"receipt" bigserial NOT NULL,
	"kind" text NOT NULL,
	"title" text NOT NULL,
	"owner_id" uuid NOT NULL,
	"employee_id" uuid NOT NULL,
	"org_id" uuid NOT NULL,
	"applicant" text NOT NULL,
	"organization" text NOT NULL,
	"status" "approval_status" DEFAULT 'PENDING' NOT NULL,
	"row_version" integer DEFAULT 1 NOT NULL,
	"submitted_at" timestamp with time zone DEFAULT now() NOT NULL,
	"closed_at" timestamp with time zone,
	CONSTRAINT "approval_requests_receipt_unique" UNIQUE("receipt")
);
--> statement-breakpoint
CREATE TABLE "approval_steps" (
	"request_id" uuid NOT NULL,
	"ordinal" integer NOT NULL,
	"label" text NOT NULL,
	"account_id" uuid NOT NULL,
	"employee_id" uuid NOT NULL,
	"required_org_id" uuid,
	"name" text NOT NULL,
	"status" "approval_step_status" NOT NULL,
	"acted_by" uuid,
	"acted_at" timestamp with time zone,
	"reason" text,
	CONSTRAINT "approval_steps_request_id_ordinal_pk" PRIMARY KEY("request_id","ordinal")
);
--> statement-breakpoint
CREATE TABLE "education_approval_settings" (
	"id" integer PRIMARY KEY DEFAULT 1 NOT NULL,
	"employee_id" uuid NOT NULL,
	"row_version" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "education_approval_singleton" CHECK ("education_approval_settings"."id" = 1)
);
--> statement-breakpoint
CREATE TABLE "education_submissions" (
	"approval_id" uuid PRIMARY KEY NOT NULL,
	"draft_id" uuid NOT NULL,
	"course_id" text NOT NULL,
	"course_code" text NOT NULL,
	"course_name" text NOT NULL,
	"reason" text NOT NULL,
	CONSTRAINT "education_submissions_draft_id_unique" UNIQUE("draft_id")
);
--> statement-breakpoint
ALTER TABLE "education_courses" ADD COLUMN "accepting_requests" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "approval_requests" ADD CONSTRAINT "approval_requests_owner_id_app_users_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."app_users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "approval_requests" ADD CONSTRAINT "approval_requests_employee_id_employees_id_fk" FOREIGN KEY ("employee_id") REFERENCES "public"."employees"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "approval_requests" ADD CONSTRAINT "approval_requests_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "approval_steps" ADD CONSTRAINT "approval_steps_request_id_approval_requests_id_fk" FOREIGN KEY ("request_id") REFERENCES "public"."approval_requests"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "approval_steps" ADD CONSTRAINT "approval_steps_account_id_app_users_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."app_users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "approval_steps" ADD CONSTRAINT "approval_steps_employee_id_employees_id_fk" FOREIGN KEY ("employee_id") REFERENCES "public"."employees"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "approval_steps" ADD CONSTRAINT "approval_steps_required_org_id_organizations_id_fk" FOREIGN KEY ("required_org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "approval_steps" ADD CONSTRAINT "approval_steps_acted_by_app_users_id_fk" FOREIGN KEY ("acted_by") REFERENCES "public"."app_users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "education_approval_settings" ADD CONSTRAINT "education_approval_settings_employee_id_employees_id_fk" FOREIGN KEY ("employee_id") REFERENCES "public"."employees"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "education_submissions" ADD CONSTRAINT "education_submissions_approval_id_approval_requests_id_fk" FOREIGN KEY ("approval_id") REFERENCES "public"."approval_requests"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "education_submissions" ADD CONSTRAINT "education_submissions_draft_id_education_drafts_id_fk" FOREIGN KEY ("draft_id") REFERENCES "public"."education_drafts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "approval_owner_idx" ON "approval_requests" USING btree ("owner_id","submitted_at","id");--> statement-breakpoint
CREATE UNIQUE INDEX "approval_one_pending" ON "approval_steps" USING btree ("request_id") WHERE "approval_steps"."status" = 'PENDING';--> statement-breakpoint
CREATE INDEX "approval_assignee_idx" ON "approval_steps" USING btree ("account_id","status","request_id");