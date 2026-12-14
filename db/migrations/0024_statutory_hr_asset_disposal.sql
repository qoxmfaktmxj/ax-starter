CREATE TABLE "asset_disposals" (
	"asset_id" uuid PRIMARY KEY NOT NULL,
	"kind" varchar(6) NOT NULL,
	"date" date NOT NULL,
	"proceeds" numeric(16, 0) NOT NULL,
	"carrying_value" numeric(16, 0) NOT NULL,
	"gain_loss" numeric(16, 0) NOT NULL,
	"reference" varchar(160) NOT NULL,
	"journal_id" uuid NOT NULL,
	CONSTRAINT "asset_disposals_journal_id_unique" UNIQUE("journal_id"),
	CONSTRAINT "asset_disposal_amounts" CHECK ("asset_disposals"."carrying_value" >= 0 and "asset_disposals"."gain_loss" = "asset_disposals"."proceeds" - "asset_disposals"."carrying_value" and (("asset_disposals"."kind" = 'SALE' and "asset_disposals"."proceeds" > 0) or ("asset_disposals"."kind" = 'SCRAP' and "asset_disposals"."proceeds" = 0)))
);
--> statement-breakpoint
CREATE TABLE "payroll_insurance_notices" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"employee_id" uuid NOT NULL,
	"org_id" uuid NOT NULL,
	"month" text NOT NULL,
	"kind" text NOT NULL,
	"row_version" integer NOT NULL,
	"basis_amount" numeric(14, 0),
	"reference" text NOT NULL,
	"ordinary_amount" numeric(14, 0) NOT NULL,
	"adjustments" jsonb NOT NULL,
	"confirmed_by" uuid NOT NULL,
	"confirmed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "payroll_insurance_notices_employee_id_month_kind_row_version_unique" UNIQUE("employee_id","month","kind","row_version"),
	CONSTRAINT "payroll_insurance_kind" CHECK ("payroll_insurance_notices"."kind" in ('pension','health','longTermCare','employment')),
	CONSTRAINT "payroll_insurance_month" CHECK ("payroll_insurance_notices"."month" ~ '^(19|20)[0-9]{2}-(0[1-9]|1[0-2])$'),
	CONSTRAINT "payroll_insurance_notice_values" CHECK ("payroll_insurance_notices"."row_version" > 0 and "payroll_insurance_notices"."ordinary_amount" >= 0 and ("payroll_insurance_notices"."basis_amount" is null or "payroll_insurance_notices"."basis_amount" >= 0))
);
--> statement-breakpoint
CREATE TABLE "leave_accrual_reviews" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"employee_id" uuid NOT NULL,
	"org_id" uuid NOT NULL,
	"policy_id" uuid NOT NULL,
	"version" text NOT NULL,
	"snapshot" jsonb NOT NULL,
	"reviewed_by" uuid NOT NULL,
	"reviewed_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "leave_statutory_allocations" (
	"entitlement_id" uuid NOT NULL,
	"request_id" uuid NOT NULL,
	"minutes" integer NOT NULL,
	CONSTRAINT "leave_statutory_allocations_entitlement_id_request_id_pk" PRIMARY KEY("entitlement_id","request_id"),
	CONSTRAINT "statutory_allocation_minutes_valid" CHECK ("leave_statutory_allocations"."minutes" > 0)
);
--> statement-breakpoint
CREATE TABLE "leave_statutory_entitlements" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"employee_id" uuid NOT NULL,
	"org_id" uuid NOT NULL,
	"review_id" uuid NOT NULL,
	"policy_code" varchar(20) NOT NULL,
	"kind" text NOT NULL,
	"period_start" date NOT NULL,
	"period_end" date NOT NULL,
	"valid_from" date NOT NULL,
	"valid_through" date NOT NULL,
	"minutes" integer NOT NULL,
	"manual_offset_minutes" integer DEFAULT 0 NOT NULL,
	"posted_by" uuid NOT NULL,
	"posted_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "leave_statutory_entitlements_review_id_unique" UNIQUE("review_id"),
	CONSTRAINT "statutory_entitlement_employee_period" UNIQUE("employee_id","kind","period_start","period_end"),
	CONSTRAINT "statutory_entitlement_kind_valid" CHECK ("leave_statutory_entitlements"."kind" in ('FIRST_YEAR_MONTHLY','ANNUAL')),
	CONSTRAINT "statutory_entitlement_dates_valid" CHECK ("leave_statutory_entitlements"."period_start" <= "leave_statutory_entitlements"."period_end" and "leave_statutory_entitlements"."period_end" < "leave_statutory_entitlements"."valid_from" and "leave_statutory_entitlements"."valid_from" <= "leave_statutory_entitlements"."valid_through"),
	CONSTRAINT "statutory_entitlement_amount_valid" CHECK ("leave_statutory_entitlements"."minutes" > 0 and "leave_statutory_entitlements"."manual_offset_minutes" between 0 and "leave_statutory_entitlements"."minutes")
);
--> statement-breakpoint
CREATE TABLE "leave_statutory_manual_matches" (
	"entitlement_id" uuid NOT NULL,
	"grant_id" uuid NOT NULL,
	"minutes" integer NOT NULL,
	CONSTRAINT "leave_statutory_manual_matches_entitlement_id_grant_id_pk" PRIMARY KEY("entitlement_id","grant_id"),
	CONSTRAINT "statutory_manual_match_minutes_valid" CHECK ("leave_statutory_manual_matches"."minutes" > 0)
);
--> statement-breakpoint
ALTER TABLE "asset_disposals" ADD CONSTRAINT "asset_disposals_asset_id_fixed_assets_id_fk" FOREIGN KEY ("asset_id") REFERENCES "public"."fixed_assets"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "asset_disposals" ADD CONSTRAINT "asset_disposals_journal_id_finance_journals_id_fk" FOREIGN KEY ("journal_id") REFERENCES "public"."finance_journals"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payroll_insurance_notices" ADD CONSTRAINT "payroll_insurance_notices_employee_id_employees_id_fk" FOREIGN KEY ("employee_id") REFERENCES "public"."employees"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payroll_insurance_notices" ADD CONSTRAINT "payroll_insurance_notices_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payroll_insurance_notices" ADD CONSTRAINT "payroll_insurance_notices_confirmed_by_app_users_id_fk" FOREIGN KEY ("confirmed_by") REFERENCES "public"."app_users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "leave_accrual_reviews" ADD CONSTRAINT "leave_accrual_reviews_employee_id_employees_id_fk" FOREIGN KEY ("employee_id") REFERENCES "public"."employees"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "leave_accrual_reviews" ADD CONSTRAINT "leave_accrual_reviews_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "leave_accrual_reviews" ADD CONSTRAINT "leave_accrual_reviews_policy_id_leave_policies_id_fk" FOREIGN KEY ("policy_id") REFERENCES "public"."leave_policies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "leave_accrual_reviews" ADD CONSTRAINT "leave_accrual_reviews_reviewed_by_app_users_id_fk" FOREIGN KEY ("reviewed_by") REFERENCES "public"."app_users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "leave_statutory_allocations" ADD CONSTRAINT "leave_statutory_allocations_entitlement_id_leave_statutory_entitlements_id_fk" FOREIGN KEY ("entitlement_id") REFERENCES "public"."leave_statutory_entitlements"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "leave_statutory_allocations" ADD CONSTRAINT "leave_statutory_allocations_request_id_leave_requests_id_fk" FOREIGN KEY ("request_id") REFERENCES "public"."leave_requests"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "leave_statutory_entitlements" ADD CONSTRAINT "leave_statutory_entitlements_employee_id_employees_id_fk" FOREIGN KEY ("employee_id") REFERENCES "public"."employees"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "leave_statutory_entitlements" ADD CONSTRAINT "leave_statutory_entitlements_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "leave_statutory_entitlements" ADD CONSTRAINT "leave_statutory_entitlements_review_id_leave_accrual_reviews_id_fk" FOREIGN KEY ("review_id") REFERENCES "public"."leave_accrual_reviews"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "leave_statutory_entitlements" ADD CONSTRAINT "leave_statutory_entitlements_posted_by_app_users_id_fk" FOREIGN KEY ("posted_by") REFERENCES "public"."app_users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "leave_statutory_manual_matches" ADD CONSTRAINT "leave_statutory_manual_matches_entitlement_id_leave_statutory_entitlements_id_fk" FOREIGN KEY ("entitlement_id") REFERENCES "public"."leave_statutory_entitlements"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "leave_statutory_manual_matches" ADD CONSTRAINT "leave_statutory_manual_matches_grant_id_leave_grants_id_fk" FOREIGN KEY ("grant_id") REFERENCES "public"."leave_grants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "leave_accrual_review_employee_idx" ON "leave_accrual_reviews" USING btree ("employee_id","reviewed_at");--> statement-breakpoint
CREATE INDEX "statutory_allocation_request_idx" ON "leave_statutory_allocations" USING btree ("request_id");--> statement-breakpoint
CREATE INDEX "statutory_entitlement_available_idx" ON "leave_statutory_entitlements" USING btree ("employee_id","policy_code","valid_from","valid_through");--> statement-breakpoint
CREATE INDEX "statutory_manual_match_grant_idx" ON "leave_statutory_manual_matches" USING btree ("grant_id");