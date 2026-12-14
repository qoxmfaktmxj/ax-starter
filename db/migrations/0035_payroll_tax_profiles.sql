CREATE TABLE "payroll_tax_profiles" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"employee_id" uuid NOT NULL,
	"org_id" uuid NOT NULL,
	"effective_from" date NOT NULL,
	"family_count" integer NOT NULL,
	"eligible_children" integer NOT NULL,
	"withholding_rate" integer NOT NULL,
	"meal_exempt" boolean NOT NULL,
	"reason" varchar(300) NOT NULL,
	"status" "payroll_profile_status" DEFAULT 'ACTIVE' NOT NULL,
	"row_version" integer DEFAULT 1 NOT NULL,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"cancelled_by" uuid,
	"cancelled_at" timestamp with time zone,
	"cancellation_reason" varchar(300),
	CONSTRAINT "payroll_tax_profile_counts" CHECK ("payroll_tax_profiles"."family_count" >= 1 AND "payroll_tax_profiles"."eligible_children" >= 0 AND "payroll_tax_profiles"."eligible_children" < "payroll_tax_profiles"."family_count"),
	CONSTRAINT "payroll_tax_profile_rate" CHECK ("payroll_tax_profiles"."withholding_rate" IN (80, 100, 120)),
	CONSTRAINT "payroll_tax_profile_cancellation_metadata" CHECK (("payroll_tax_profiles"."status" = 'ACTIVE' AND "payroll_tax_profiles"."cancelled_at" IS NULL AND "payroll_tax_profiles"."cancelled_by" IS NULL AND "payroll_tax_profiles"."cancellation_reason" IS NULL)
    OR ("payroll_tax_profiles"."status" = 'CANCELLED' AND "payroll_tax_profiles"."cancelled_at" IS NOT NULL AND "payroll_tax_profiles"."cancelled_by" IS NOT NULL AND "payroll_tax_profiles"."cancellation_reason" IS NOT NULL))
);
--> statement-breakpoint
ALTER TABLE "payroll_items" ADD COLUMN "account_code" text;--> statement-breakpoint
ALTER TABLE "payroll_items" ADD COLUMN "non_taxable" text;--> statement-breakpoint
ALTER TABLE "payroll_tax_profiles" ADD CONSTRAINT "payroll_tax_profiles_employee_id_employees_id_fk" FOREIGN KEY ("employee_id") REFERENCES "public"."employees"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payroll_tax_profiles" ADD CONSTRAINT "payroll_tax_profiles_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payroll_tax_profiles" ADD CONSTRAINT "payroll_tax_profiles_created_by_app_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."app_users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payroll_tax_profiles" ADD CONSTRAINT "payroll_tax_profiles_cancelled_by_app_users_id_fk" FOREIGN KEY ("cancelled_by") REFERENCES "public"."app_users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "payroll_tax_profile_employee_effective_active_key" ON "payroll_tax_profiles" USING btree ("employee_id","effective_from") WHERE "payroll_tax_profiles"."status" = 'ACTIVE';--> statement-breakpoint
CREATE INDEX "payroll_tax_profile_employee_history_idx" ON "payroll_tax_profiles" USING btree ("employee_id","effective_from" DESC NULLS LAST,"created_at" DESC NULLS LAST);