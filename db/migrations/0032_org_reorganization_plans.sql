CREATE TYPE "public"."hr_reorganization_status" AS ENUM('DRAFT', 'CONFIRMED', 'APPLIED', 'CANCELLED', 'FAILED');--> statement-breakpoint
CREATE TABLE "hr_reorganization_changes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"plan_id" uuid NOT NULL,
	"seq" integer NOT NULL,
	"change" jsonb NOT NULL,
	"before_unit" jsonb,
	CONSTRAINT "hr_reorganization_changes_seq" UNIQUE("plan_id","seq")
);
--> statement-breakpoint
CREATE TABLE "hr_reorganizations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"title" varchar(120) NOT NULL,
	"effective_on" date NOT NULL,
	"reason_id" uuid,
	"status" "hr_reorganization_status" DEFAULT 'DRAFT' NOT NULL,
	"failure" varchar(300),
	"row_version" integer DEFAULT 1 NOT NULL,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"confirmed_by" uuid,
	"confirmed_at" timestamp with time zone,
	"cancelled_by" uuid,
	"cancelled_at" timestamp with time zone,
	"applied_at" timestamp with time zone,
	CONSTRAINT "hr_reorganizations_confirm_actor" CHECK (("hr_reorganizations"."confirmed_at" is null) = ("hr_reorganizations"."confirmed_by" is null)),
	CONSTRAINT "hr_reorganizations_cancel_actor" CHECK (("hr_reorganizations"."cancelled_at" is null) = ("hr_reorganizations"."cancelled_by" is null))
);
--> statement-breakpoint
ALTER TABLE "organizations" ADD COLUMN "closed_on" date;--> statement-breakpoint
ALTER TABLE "hr_reorganization_changes" ADD CONSTRAINT "hr_reorganization_changes_plan_id_hr_reorganizations_id_fk" FOREIGN KEY ("plan_id") REFERENCES "public"."hr_reorganizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hr_reorganizations" ADD CONSTRAINT "hr_reorganizations_reason_id_hr_basis_id_fk" FOREIGN KEY ("reason_id") REFERENCES "public"."hr_basis"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hr_reorganizations" ADD CONSTRAINT "hr_reorganizations_created_by_app_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."app_users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hr_reorganizations" ADD CONSTRAINT "hr_reorganizations_confirmed_by_app_users_id_fk" FOREIGN KEY ("confirmed_by") REFERENCES "public"."app_users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hr_reorganizations" ADD CONSTRAINT "hr_reorganizations_cancelled_by_app_users_id_fk" FOREIGN KEY ("cancelled_by") REFERENCES "public"."app_users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "hr_reorganizations_status_date" ON "hr_reorganizations" USING btree ("status","effective_on");