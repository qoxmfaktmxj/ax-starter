CREATE TABLE "severance_cases" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"case_id" uuid NOT NULL,
	"employee_id" uuid NOT NULL,
	"row_version" integer DEFAULT 1 NOT NULL,
	"snapshot" jsonb NOT NULL,
	"updated_by" uuid NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finalized_by" uuid,
	"finalized_at" timestamp with time zone,
	CONSTRAINT "severance_cases_case_id_unique" UNIQUE("case_id"),
	CONSTRAINT "severance_cases_employee_id_unique" UNIQUE("employee_id"),
	CONSTRAINT "severance_finalization_pair" CHECK (("severance_cases"."finalized_at" is null) = ("severance_cases"."finalized_by" is null))
);
--> statement-breakpoint
ALTER TABLE "sales_documents" DROP CONSTRAINT "sales_documents_source_id_unique";--> statement-breakpoint
DROP INDEX "benefit_request_live_policy";--> statement-breakpoint
ALTER TABLE "benefit_policies" ADD COLUMN "budget_cycle" text DEFAULT 'ONCE' NOT NULL;--> statement-breakpoint
ALTER TABLE "benefit_requests" ADD COLUMN "budget_period" text;--> statement-breakpoint
ALTER TABLE "severance_cases" ADD CONSTRAINT "severance_cases_case_id_retirement_cases_id_fk" FOREIGN KEY ("case_id") REFERENCES "public"."retirement_cases"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "severance_cases" ADD CONSTRAINT "severance_cases_employee_id_employees_id_fk" FOREIGN KEY ("employee_id") REFERENCES "public"."employees"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "severance_cases" ADD CONSTRAINT "severance_cases_updated_by_app_users_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."app_users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "severance_cases" ADD CONSTRAINT "severance_cases_finalized_by_app_users_id_fk" FOREIGN KEY ("finalized_by") REFERENCES "public"."app_users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "benefit_request_budget_usage" ON "benefit_requests" USING btree ("employee_id","policy_id","budget_period");--> statement-breakpoint
CREATE INDEX "sales_documents_source_idx" ON "sales_documents" USING btree ("org_id","source_id","kind");--> statement-breakpoint
CREATE UNIQUE INDEX "sales_documents_single_conversion_key" ON "sales_documents" USING btree ("source_id") WHERE "sales_documents"."kind" in ('quotation', 'order');--> statement-breakpoint
CREATE UNIQUE INDEX "benefit_request_live_policy" ON "benefit_requests" USING btree ("employee_id","policy_id") WHERE "benefit_requests"."budget_period" is null and "benefit_requests"."status" in ('PENDING', 'APPROVED');--> statement-breakpoint
ALTER TABLE "benefit_policies" ADD CONSTRAINT "benefit_policy_cycle" CHECK ("benefit_policies"."budget_cycle" in ('ONCE','MONTHLY','ANNUAL'));--> statement-breakpoint
ALTER TABLE "benefit_requests" ADD CONSTRAINT "benefit_request_budget_period" CHECK ("benefit_requests"."budget_period" is null or "benefit_requests"."budget_period" ~ '^[0-9]{4}(-(0[1-9]|1[0-2]))?$');