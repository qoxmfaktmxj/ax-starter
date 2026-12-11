CREATE TYPE "public"."payroll_profile_source" AS ENUM('BASELINE', 'HR');--> statement-breakpoint
CREATE TYPE "public"."payroll_profile_status" AS ENUM('ACTIVE', 'CANCELLED');--> statement-breakpoint
CREATE TABLE "finance_credit_applications" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"credit_id" uuid NOT NULL,
	"invoice_id" uuid,
	"refund_journal_id" uuid,
	"posting_date" date NOT NULL,
	"amount" numeric(16, 0) NOT NULL,
	CONSTRAINT "finance_credit_applications_refund_journal_id_unique" UNIQUE("refund_journal_id"),
	CONSTRAINT "finance_credit_application_target" CHECK ("finance_credit_applications"."amount" > 0 and (("finance_credit_applications"."invoice_id" is null) <> ("finance_credit_applications"."refund_journal_id" is null)))
);
--> statement-breakpoint
CREATE TABLE "finance_customer_credits" (
	"id" uuid PRIMARY KEY NOT NULL,
	"return_line_id" uuid NOT NULL,
	"invoice_id" uuid NOT NULL,
	"quantity" numeric(16, 0) NOT NULL,
	"amount" numeric(16, 0) NOT NULL,
	"allocated" numeric(16, 0) DEFAULT '0' NOT NULL,
	"refunded" numeric(16, 0) DEFAULT '0' NOT NULL,
	"row_version" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "finance_credit_amounts" CHECK ("finance_customer_credits"."quantity" > 0 and "finance_customer_credits"."amount" > 0 and "finance_customer_credits"."allocated" >= 0 and "finance_customer_credits"."refunded" >= 0 and "finance_customer_credits"."allocated" + "finance_customer_credits"."refunded" <= "finance_customer_credits"."amount")
);
--> statement-breakpoint
CREATE TABLE "pay_schedules" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"effective_month" varchar(7) NOT NULL,
	"label" varchar(100) NOT NULL,
	"month_offset" integer NOT NULL,
	"day" integer,
	"adjustment" varchar(8) NOT NULL,
	"created_by" uuid NOT NULL,
	"cancelled_at" timestamp with time zone,
	"cancelled_by" uuid,
	CONSTRAINT "pay_schedule_values" CHECK ("pay_schedules"."effective_month" ~ '^[0-9]{4}-(0[1-9]|1[0-2])$' and "pay_schedules"."month_offset" in (0,1) and ("pay_schedules"."day" is null or "pay_schedules"."day" between 1 and 31) and "pay_schedules"."adjustment" in ('NONE','PREVIOUS','NEXT') and ("pay_schedules"."cancelled_at" is null)=("pay_schedules"."cancelled_by" is null))
);
--> statement-breakpoint
CREATE TABLE "payroll_profiles" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"employee_id" uuid NOT NULL,
	"org_id" uuid NOT NULL,
	"effective_from" date NOT NULL,
	"monthly_salary" numeric(18, 2) NOT NULL,
	"evidence_ref" varchar(160) NOT NULL,
	"reason" varchar(300) NOT NULL,
	"status" "payroll_profile_status" DEFAULT 'ACTIVE' NOT NULL,
	"source" "payroll_profile_source" NOT NULL,
	"row_version" integer DEFAULT 1 NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"cancelled_by" uuid,
	"cancelled_at" timestamp with time zone,
	"cancellation_reason" varchar(300),
	CONSTRAINT "payroll_profile_valid_salary" CHECK ("payroll_profiles"."monthly_salary" >= 0),
	CONSTRAINT "payroll_profile_cancellation_metadata" CHECK (("payroll_profiles"."status" = 'ACTIVE' AND "payroll_profiles"."cancelled_at" IS NULL AND "payroll_profiles"."cancelled_by" IS NULL AND "payroll_profiles"."cancellation_reason" IS NULL)
    OR ("payroll_profiles"."status" = 'CANCELLED' AND "payroll_profiles"."cancelled_at" IS NOT NULL AND "payroll_profiles"."cancelled_by" IS NOT NULL AND "payroll_profiles"."cancellation_reason" IS NOT NULL))
);
--> statement-breakpoint
CREATE TABLE "sales_return_lines" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"return_id" uuid NOT NULL,
	"item_id" uuid NOT NULL,
	"original_movement_id" uuid NOT NULL,
	"invoice_id" uuid,
	"quantity" numeric(24, 6) NOT NULL,
	"cost" numeric(24, 0),
	CONSTRAINT "sales_return_lines_quantity_check" CHECK ("sales_return_lines"."quantity" > 0),
	CONSTRAINT "sales_return_lines_cost_check" CHECK ("sales_return_lines"."cost" is null or "sales_return_lines"."cost" >= 0)
);
--> statement-breakpoint
CREATE TABLE "sales_returns" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"delivery_id" uuid NOT NULL,
	"warehouse_id" uuid NOT NULL,
	"stock_entry_id" uuid NOT NULL,
	"number" bigserial NOT NULL,
	"reason" text NOT NULL,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "sales_returns_stock_entry_id_unique" UNIQUE("stock_entry_id"),
	CONSTRAINT "sales_returns_number_unique" UNIQUE("number")
);
--> statement-breakpoint
ALTER TABLE "finance_open_items" DROP CONSTRAINT "finance_open_item_amount";--> statement-breakpoint
ALTER TABLE "finance_open_items" ADD COLUMN "credited" numeric(16, 0) DEFAULT '0' NOT NULL;--> statement-breakpoint
ALTER TABLE "finance_credit_applications" ADD CONSTRAINT "finance_credit_applications_credit_id_finance_customer_credits_id_fk" FOREIGN KEY ("credit_id") REFERENCES "public"."finance_customer_credits"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "finance_credit_applications" ADD CONSTRAINT "finance_credit_applications_invoice_id_finance_open_items_id_fk" FOREIGN KEY ("invoice_id") REFERENCES "public"."finance_open_items"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "finance_credit_applications" ADD CONSTRAINT "finance_credit_applications_refund_journal_id_finance_journals_id_fk" FOREIGN KEY ("refund_journal_id") REFERENCES "public"."finance_journals"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "finance_customer_credits" ADD CONSTRAINT "finance_customer_credits_id_finance_journals_id_fk" FOREIGN KEY ("id") REFERENCES "public"."finance_journals"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "finance_customer_credits" ADD CONSTRAINT "finance_customer_credits_return_line_id_sales_return_lines_id_fk" FOREIGN KEY ("return_line_id") REFERENCES "public"."sales_return_lines"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "finance_customer_credits" ADD CONSTRAINT "finance_customer_credits_invoice_id_finance_open_items_id_fk" FOREIGN KEY ("invoice_id") REFERENCES "public"."finance_open_items"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pay_schedules" ADD CONSTRAINT "pay_schedules_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pay_schedules" ADD CONSTRAINT "pay_schedules_created_by_app_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."app_users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pay_schedules" ADD CONSTRAINT "pay_schedules_cancelled_by_app_users_id_fk" FOREIGN KEY ("cancelled_by") REFERENCES "public"."app_users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payroll_profiles" ADD CONSTRAINT "payroll_profiles_employee_id_employees_id_fk" FOREIGN KEY ("employee_id") REFERENCES "public"."employees"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payroll_profiles" ADD CONSTRAINT "payroll_profiles_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payroll_profiles" ADD CONSTRAINT "payroll_profiles_created_by_app_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."app_users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payroll_profiles" ADD CONSTRAINT "payroll_profiles_cancelled_by_app_users_id_fk" FOREIGN KEY ("cancelled_by") REFERENCES "public"."app_users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sales_return_lines" ADD CONSTRAINT "sales_return_lines_return_id_sales_returns_id_fk" FOREIGN KEY ("return_id") REFERENCES "public"."sales_returns"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sales_return_lines" ADD CONSTRAINT "sales_return_lines_item_id_manufacturing_items_id_fk" FOREIGN KEY ("item_id") REFERENCES "public"."manufacturing_items"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sales_return_lines" ADD CONSTRAINT "sales_return_lines_original_movement_id_stock_movements_id_fk" FOREIGN KEY ("original_movement_id") REFERENCES "public"."stock_movements"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sales_return_lines" ADD CONSTRAINT "sales_return_lines_invoice_id_sales_documents_id_fk" FOREIGN KEY ("invoice_id") REFERENCES "public"."sales_documents"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sales_returns" ADD CONSTRAINT "sales_returns_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sales_returns" ADD CONSTRAINT "sales_returns_warehouse_id_manufacturing_warehouses_id_fk" FOREIGN KEY ("warehouse_id") REFERENCES "public"."manufacturing_warehouses"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sales_returns" ADD CONSTRAINT "sales_returns_stock_entry_id_stock_entries_id_fk" FOREIGN KEY ("stock_entry_id") REFERENCES "public"."stock_entries"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sales_returns" ADD CONSTRAINT "sales_returns_created_by_app_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."app_users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sales_returns" ADD CONSTRAINT "sales_returns_delivery_fk" FOREIGN KEY ("org_id","delivery_id") REFERENCES "public"."sales_documents"("org_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "finance_credit_application_idx" ON "finance_credit_applications" USING btree ("credit_id");--> statement-breakpoint
CREATE INDEX "finance_credit_return_idx" ON "finance_customer_credits" USING btree ("return_line_id");--> statement-breakpoint
CREATE INDEX "finance_credit_invoice_idx" ON "finance_customer_credits" USING btree ("invoice_id");--> statement-breakpoint
CREATE UNIQUE INDEX "pay_schedule_effective_org" ON "pay_schedules" USING btree ("org_id","effective_month") WHERE "pay_schedules"."cancelled_at" is null;--> statement-breakpoint
CREATE UNIQUE INDEX "payroll_profile_employee_effective_active_key" ON "payroll_profiles" USING btree ("employee_id","effective_from") WHERE "payroll_profiles"."status" = 'ACTIVE';--> statement-breakpoint
CREATE INDEX "payroll_profile_employee_history_idx" ON "payroll_profiles" USING btree ("employee_id","effective_from" DESC NULLS LAST,"created_at" DESC NULLS LAST,"id" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "sales_return_lines_return_idx" ON "sales_return_lines" USING btree ("return_id");--> statement-breakpoint
CREATE INDEX "sales_return_lines_movement_idx" ON "sales_return_lines" USING btree ("original_movement_id");--> statement-breakpoint
CREATE INDEX "sales_return_lines_invoice_idx" ON "sales_return_lines" USING btree ("invoice_id");--> statement-breakpoint
CREATE INDEX "sales_returns_delivery_idx" ON "sales_returns" USING btree ("org_id","delivery_id");--> statement-breakpoint
ALTER TABLE "finance_open_items" ADD CONSTRAINT "finance_open_item_amount" CHECK ("finance_open_items"."amount" > 0 and "finance_open_items"."paid" >= 0 and "finance_open_items"."credited" >= 0 and "finance_open_items"."paid" + "finance_open_items"."credited" <= "finance_open_items"."amount" and ("finance_open_items"."side" = 'AR' or "finance_open_items"."credited" = 0));
--> statement-breakpoint
INSERT INTO payroll_profiles
  (employee_id, org_id, effective_from, monthly_salary, evidence_ref, reason, source)
SELECT id, org_id, greatest(hire_date, (statement_timestamp() AT TIME ZONE 'Asia/Seoul')::date),
       monthly_salary, 'employees.monthly_salary', '전환 시점 사원 원장의 기본급', 'BASELINE'
FROM employees
WHERE deleted_at IS NULL AND status IN ('ACTIVE', 'LEAVE') AND monthly_salary >= 0;
