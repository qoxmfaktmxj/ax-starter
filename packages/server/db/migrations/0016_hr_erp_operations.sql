CREATE TYPE "public"."hr_basis_kind" AS ENUM('GRADE', 'POSITION', 'REASON');--> statement-breakpoint
CREATE TYPE "public"."leave_status" AS ENUM('PENDING', 'APPROVED', 'REJECTED', 'CANCELLED');--> statement-breakpoint
CREATE TABLE "finance_accounts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"code" varchar(12) NOT NULL,
	"name" varchar(100) NOT NULL,
	"type" varchar(10) NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	"row_version" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "finance_accounts_code_unique" UNIQUE("code"),
	CONSTRAINT "finance_account_type" CHECK ("finance_accounts"."type" in ('ASSET', 'LIABILITY', 'EQUITY', 'INCOME', 'EXPENSE'))
);
--> statement-breakpoint
CREATE TABLE "finance_journals" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"sequence" bigserial NOT NULL,
	"posting_date" date NOT NULL,
	"description" varchar(200) NOT NULL,
	"lines" jsonb NOT NULL,
	"posted_at" timestamp with time zone,
	"row_version" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "finance_journals_sequence_unique" UNIQUE("sequence")
);
--> statement-breakpoint
CREATE TABLE "finance_ledger_entries" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"journal_id" uuid NOT NULL,
	"ordinal" integer NOT NULL,
	"account_id" uuid NOT NULL,
	"debit" numeric(16, 0) NOT NULL,
	"credit" numeric(16, 0) NOT NULL,
	CONSTRAINT "finance_ledger_journal_ordinal" UNIQUE("journal_id","ordinal"),
	CONSTRAINT "finance_ledger_amounts" CHECK (("finance_ledger_entries"."debit" > 0 and "finance_ledger_entries"."credit" = 0) or ("finance_ledger_entries"."credit" > 0 and "finance_ledger_entries"."debit" = 0))
);
--> statement-breakpoint
CREATE TABLE "finance_open_items" (
	"id" uuid PRIMARY KEY NOT NULL,
	"side" varchar(2) NOT NULL,
	"party_id" uuid NOT NULL,
	"party_name" varchar(200) NOT NULL,
	"reference" varchar(100) NOT NULL,
	"account_id" uuid NOT NULL,
	"receipt_id" uuid,
	"unit_price" numeric(16, 0),
	"amount" numeric(16, 0) NOT NULL,
	"paid" numeric(16, 0) DEFAULT '0' NOT NULL,
	"row_version" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "finance_open_items_receipt_id_unique" UNIQUE("receipt_id"),
	CONSTRAINT "finance_open_item_origin" CHECK (("finance_open_items"."side" = 'AR' and "finance_open_items"."receipt_id" is null and "finance_open_items"."unit_price" is null) or ("finance_open_items"."side" = 'AP' and "finance_open_items"."receipt_id" is not null and "finance_open_items"."unit_price" is not null and "finance_open_items"."unit_price" > 0)),
	CONSTRAINT "finance_open_item_amount" CHECK ("finance_open_items"."amount" > 0 and "finance_open_items"."paid" >= 0 and "finance_open_items"."paid" <= "finance_open_items"."amount")
);
--> statement-breakpoint
CREATE TABLE "finance_settlements" (
	"id" uuid PRIMARY KEY NOT NULL,
	"item_id" uuid NOT NULL,
	"amount" numeric(16, 0) NOT NULL,
	CONSTRAINT "finance_settlement_amount" CHECK ("finance_settlements"."amount" > 0)
);
--> statement-breakpoint
CREATE TABLE "benefit_commands" (
	"request_id" uuid PRIMARY KEY NOT NULL,
	"actor_id" uuid NOT NULL,
	"action" text NOT NULL,
	"signature" text NOT NULL,
	"result_id" uuid NOT NULL
);
--> statement-breakpoint
CREATE TABLE "benefit_policies" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid,
	"code" text NOT NULL,
	"name" text NOT NULL,
	"limit_amount" integer NOT NULL,
	"starts_on" date NOT NULL,
	"ends_on" date NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	"payroll_kind" text,
	"row_version" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "benefit_policy_valid" CHECK ("benefit_policies"."starts_on" <= "benefit_policies"."ends_on" and "benefit_policies"."limit_amount" between 1 and 1000000000),
	CONSTRAINT "benefit_policy_payroll_kind_valid" CHECK ("benefit_policies"."payroll_kind" in ('earning', 'companyDeduction'))
);
--> statement-breakpoint
CREATE TABLE "benefit_requests" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"policy_id" uuid NOT NULL,
	"policy_version" integer NOT NULL,
	"benefit_name" text NOT NULL,
	"employee_id" uuid NOT NULL,
	"org_id" uuid NOT NULL,
	"limit_amount" integer NOT NULL,
	"amount" integer NOT NULL,
	"description" text NOT NULL,
	"status" text DEFAULT 'PENDING' NOT NULL,
	"approved_amount" integer,
	"payroll_kind" text,
	"payroll_month" text,
	"reason" text,
	"row_version" integer DEFAULT 1 NOT NULL,
	"submitted_at" timestamp with time zone DEFAULT now() NOT NULL,
	"decided_at" timestamp with time zone,
	"decided_by" uuid,
	CONSTRAINT "benefit_request_payroll_valid" CHECK (
      ("benefit_requests"."payroll_kind" is null or "benefit_requests"."payroll_kind" in ('earning', 'companyDeduction'))
      and (("benefit_requests"."status" = 'APPROVED' and "benefit_requests"."payroll_kind" is not null) = ("benefit_requests"."payroll_month" is not null))
      and ("benefit_requests"."payroll_month" is null or "benefit_requests"."payroll_month" ~ '^[0-9]{4}-(0[1-9]|1[0-2])$')
    ),
	CONSTRAINT "benefit_request_amount_valid" CHECK ("benefit_requests"."amount" between 1 and "benefit_requests"."limit_amount"),
	CONSTRAINT "benefit_request_decision_valid" CHECK (
    ("benefit_requests"."status" = 'PENDING' and "benefit_requests"."approved_amount" is null and "benefit_requests"."reason" is null and "benefit_requests"."decided_at" is null and "benefit_requests"."decided_by" is null)
    or ("benefit_requests"."status" = 'APPROVED' and "benefit_requests"."approved_amount" is not null and "benefit_requests"."approved_amount" between 1 and "benefit_requests"."amount" and "benefit_requests"."reason" is null and "benefit_requests"."decided_at" is not null and "benefit_requests"."decided_by" is not null)
    or ("benefit_requests"."status" = 'REJECTED' and "benefit_requests"."approved_amount" is null and "benefit_requests"."reason" is not null and "benefit_requests"."decided_at" is not null and "benefit_requests"."decided_by" is not null)
  )
);
--> statement-breakpoint
CREATE TABLE "payroll_items" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"code" text NOT NULL,
	"name" text NOT NULL,
	"kind" text NOT NULL,
	"enabled" boolean NOT NULL,
	"row_version" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "payroll_items_org_id_code_unique" UNIQUE("org_id","code")
);
--> statement-breakpoint
CREATE TABLE "payroll_runs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"employee_id" uuid NOT NULL,
	"month" text NOT NULL,
	"snapshot" jsonb NOT NULL,
	"finalized_at" timestamp with time zone,
	"row_version" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "payroll_runs_employee_id_month_unique" UNIQUE("employee_id","month")
);
--> statement-breakpoint
CREATE TABLE "hr_appointments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"employee_id" uuid NOT NULL,
	"effective_date" date NOT NULL,
	"reason_id" uuid NOT NULL,
	"reason" varchar(50) NOT NULL,
	"before_assignment" jsonb NOT NULL,
	"after_assignment" jsonb NOT NULL,
	"actor_id" uuid NOT NULL,
	"applied_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "hr_basis" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"kind" "hr_basis_kind" NOT NULL,
	"code" varchar(20) NOT NULL,
	"name" varchar(50) NOT NULL,
	CONSTRAINT "hr_basis_kind_code_key" UNIQUE("kind","code")
);
--> statement-breakpoint
CREATE TABLE "manufacturing_boms" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"code" text NOT NULL,
	"product_id" uuid NOT NULL,
	"materials" jsonb NOT NULL,
	CONSTRAINT "manufacturing_boms_org_id_code_unique" UNIQUE("org_id","code")
);
--> statement-breakpoint
CREATE TABLE "manufacturing_inspections" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"entry_id" uuid NOT NULL,
	"standard_id" uuid NOT NULL,
	"passed" boolean NOT NULL,
	"findings" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "manufacturing_inspections_entry_id_unique" UNIQUE("entry_id")
);
--> statement-breakpoint
CREATE TABLE "manufacturing_items" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"code" text NOT NULL,
	"name" text NOT NULL,
	"unit" text NOT NULL,
	CONSTRAINT "manufacturing_items_org_id_code_unique" UNIQUE("org_id","code")
);
--> statement-breakpoint
CREATE TABLE "manufacturing_job_cards" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"order_id" uuid NOT NULL,
	"routing_id" uuid NOT NULL,
	"work_center_id" uuid NOT NULL,
	"ordinal" integer NOT NULL,
	"name" text NOT NULL,
	"started_at" timestamp with time zone,
	"completed_at" timestamp with time zone,
	CONSTRAINT "manufacturing_job_cards_order_id_ordinal_unique" UNIQUE("order_id","ordinal"),
	CONSTRAINT "manufacturing_job_card_times" CHECK ("manufacturing_job_cards"."completed_at" is null or ("manufacturing_job_cards"."started_at" is not null and "manufacturing_job_cards"."completed_at" >= "manufacturing_job_cards"."started_at"))
);
--> statement-breakpoint
CREATE TABLE "manufacturing_orders" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"code" text NOT NULL,
	"bom_id" uuid NOT NULL,
	"source_id" uuid NOT NULL,
	"target_id" uuid NOT NULL,
	"quantity" numeric(24, 6) NOT NULL,
	"completed" numeric(24, 6) DEFAULT '0' NOT NULL,
	"row_version" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "manufacturing_orders_org_id_code_unique" UNIQUE("org_id","code"),
	CONSTRAINT "manufacturing_order_quantities" CHECK ("manufacturing_orders"."quantity" > 0 and "manufacturing_orders"."completed" >= 0 and "manufacturing_orders"."completed" <= "manufacturing_orders"."quantity")
);
--> statement-breakpoint
CREATE TABLE "manufacturing_quality_standards" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"code" text NOT NULL,
	"item_id" uuid NOT NULL,
	"checks" jsonb NOT NULL,
	CONSTRAINT "manufacturing_quality_standards_org_id_code_unique" UNIQUE("org_id","code")
);
--> statement-breakpoint
CREATE TABLE "manufacturing_routings" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"code" text NOT NULL,
	"bom_id" uuid NOT NULL,
	"operations" jsonb NOT NULL,
	CONSTRAINT "manufacturing_routings_org_id_code_unique" UNIQUE("org_id","code")
);
--> statement-breakpoint
CREATE TABLE "manufacturing_warehouses" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"code" text NOT NULL,
	"name" text NOT NULL,
	CONSTRAINT "manufacturing_warehouses_org_id_code_unique" UNIQUE("org_id","code")
);
--> statement-breakpoint
CREATE TABLE "manufacturing_work_centers" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"code" text NOT NULL,
	"name" text NOT NULL,
	CONSTRAINT "manufacturing_work_centers_org_id_code_unique" UNIQUE("org_id","code")
);
--> statement-breakpoint
CREATE TABLE "stock_entries" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"order_id" uuid,
	"purchase_receipt_id" uuid,
	"sales_delivery_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "stock_entries_purchase_receipt_id_unique" UNIQUE("purchase_receipt_id"),
	CONSTRAINT "stock_entries_sales_delivery_id_unique" UNIQUE("sales_delivery_id")
);
--> statement-breakpoint
CREATE TABLE "stock_movements" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"entry_id" uuid NOT NULL,
	"item_id" uuid NOT NULL,
	"warehouse_id" uuid NOT NULL,
	"quantity" numeric(24, 6) NOT NULL,
	CONSTRAINT "stock_movement_nonzero" CHECK ("stock_movements"."quantity" <> 0)
);
--> statement-breakpoint
CREATE TABLE "sales_customers" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"code" varchar(24) NOT NULL,
	"name" varchar(120) NOT NULL,
	"created_by" uuid NOT NULL,
	CONSTRAINT "sales_customers_org_code_key" UNIQUE("org_id","code"),
	CONSTRAINT "sales_customers_org_id_key" UNIQUE("org_id","id")
);
--> statement-breakpoint
CREATE TABLE "sales_documents" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"number" bigserial NOT NULL,
	"kind" varchar(16) NOT NULL,
	"source_id" uuid,
	"customer_id" uuid NOT NULL,
	"customer_name" varchar(120) NOT NULL,
	"title" varchar(120) NOT NULL,
	"lines" jsonb NOT NULL,
	"total" numeric(18, 0) NOT NULL,
	"warehouse_id" uuid,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "sales_documents_number_unique" UNIQUE("number"),
	CONSTRAINT "sales_documents_source_id_unique" UNIQUE("source_id"),
	CONSTRAINT "sales_documents_org_id_key" UNIQUE("org_id","id"),
	CONSTRAINT "sales_documents_kind_check" CHECK ("sales_documents"."kind" in ('opportunity', 'quotation', 'order', 'delivery', 'invoice')),
	CONSTRAINT "sales_documents_source_check" CHECK (("sales_documents"."source_id" is null) = ("sales_documents"."kind" = 'opportunity')),
	CONSTRAINT "sales_documents_warehouse_check" CHECK (("sales_documents"."warehouse_id" is not null) = ("sales_documents"."kind" in ('delivery', 'invoice'))),
	CONSTRAINT "sales_documents_total_check" CHECK ("sales_documents"."total" >= 0)
);
--> statement-breakpoint
CREATE TABLE "sales_opportunities" (
	"document_id" uuid PRIMARY KEY NOT NULL,
	"owner_id" uuid NOT NULL,
	"stage" varchar(8) DEFAULT 'OPEN' NOT NULL,
	"loss_reason" varchar(250) DEFAULT '' NOT NULL,
	"row_version" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "sales_opportunities_stage_check" CHECK (("sales_opportunities"."stage" = 'OPEN' and "sales_opportunities"."loss_reason" = '') or ("sales_opportunities"."stage" = 'LOST' and btrim("sales_opportunities"."loss_reason") <> ''))
);
--> statement-breakpoint
CREATE TABLE "asset_charges" (
	"id" uuid PRIMARY KEY NOT NULL,
	"asset_id" uuid NOT NULL,
	"period" integer NOT NULL,
	"date" date NOT NULL,
	"amount" numeric(16, 0) NOT NULL,
	"journal_id" uuid,
	CONSTRAINT "asset_charge_period" UNIQUE("asset_id","period")
);
--> statement-breakpoint
CREATE TABLE "asset_classes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"code" varchar(24) NOT NULL,
	"name" varchar(100) NOT NULL,
	"months" integer NOT NULL,
	"asset_account" uuid NOT NULL,
	"expense_account" uuid NOT NULL,
	"accumulated_account" uuid NOT NULL,
	CONSTRAINT "asset_classes_code_unique" UNIQUE("code")
);
--> statement-breakpoint
CREATE TABLE "fixed_assets" (
	"id" uuid PRIMARY KEY NOT NULL,
	"code" varchar(32) NOT NULL,
	"name" varchar(120) NOT NULL,
	"class_id" uuid NOT NULL,
	"acquired" date NOT NULL,
	"available" date NOT NULL,
	"cost" numeric(16, 0) NOT NULL,
	"residual" numeric(16, 0) NOT NULL,
	"months" integer NOT NULL,
	"posted" integer DEFAULT 0 NOT NULL,
	"acquisition_journal_id" uuid NOT NULL,
	CONSTRAINT "fixed_assets_code_unique" UNIQUE("code")
);
--> statement-breakpoint
CREATE TABLE "leave_grants" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"policy_id" uuid NOT NULL,
	"employee_id" uuid NOT NULL,
	"actor_id" uuid NOT NULL,
	"minutes" integer NOT NULL,
	"granted_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "leave_grant_positive" CHECK ("leave_grants"."minutes" > 0)
);
--> statement-breakpoint
CREATE TABLE "leave_policies" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"year" integer NOT NULL,
	"code" varchar(20) NOT NULL,
	"name" varchar(50) NOT NULL,
	"unit" integer NOT NULL,
	CONSTRAINT "leave_policy_year_code_key" UNIQUE("year","code"),
	CONSTRAINT "leave_policy_valid_unit" CHECK ("leave_policies"."unit" between 1 and 720)
);
--> statement-breakpoint
CREATE TABLE "leave_requests" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"policy_id" uuid NOT NULL,
	"employee_id" uuid NOT NULL,
	"org_id" uuid NOT NULL,
	"actor_id" uuid NOT NULL,
	"leave_date" date NOT NULL,
	"start" varchar(5) NOT NULL,
	"end" varchar(5) NOT NULL,
	"minutes" integer NOT NULL,
	"segments" jsonb NOT NULL,
	"reason" varchar(300) NOT NULL,
	"status" "leave_status" DEFAULT 'PENDING' NOT NULL,
	"row_version" integer DEFAULT 1 NOT NULL,
	"requested_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "leave_request_positive" CHECK ("leave_requests"."minutes" > 0)
);
--> statement-breakpoint
CREATE TABLE "training_courses" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"code" varchar(20) NOT NULL,
	"name" varchar(100) NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	"row_version" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "training_courses_code_unique" UNIQUE("code")
);
--> statement-breakpoint
CREATE TABLE "training_offerings" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"course_id" uuid NOT NULL,
	"education_course_id" varchar(20) NOT NULL,
	"enroll_from" date NOT NULL,
	"enroll_through" date NOT NULL,
	"starts_on" date NOT NULL,
	"ends_on" date NOT NULL,
	"capacity" integer NOT NULL,
	"open" boolean DEFAULT false NOT NULL,
	"row_version" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "training_offerings_education_course_id_unique" UNIQUE("education_course_id"),
	CONSTRAINT "training_offering_dates_valid" CHECK ("training_offerings"."enroll_from" <= "training_offerings"."enroll_through" and "training_offerings"."enroll_through" <= "training_offerings"."starts_on" and "training_offerings"."starts_on" <= "training_offerings"."ends_on"),
	CONSTRAINT "training_offering_capacity_valid" CHECK ("training_offerings"."capacity" between 1 and 10000)
);
--> statement-breakpoint
CREATE TABLE "project_tasks" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"title" varchar(120) NOT NULL,
	"owner_id" uuid NOT NULL,
	"status" varchar(6) DEFAULT 'TODO' NOT NULL,
	"row_version" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" uuid NOT NULL,
	CONSTRAINT "project_tasks_status_check" CHECK ("project_tasks"."status" in ('TODO', 'DOING', 'DONE'))
);
--> statement-breakpoint
CREATE TABLE "project_time_entries" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"task_id" uuid NOT NULL,
	"employee_id" uuid NOT NULL,
	"date" date NOT NULL,
	"minutes" integer NOT NULL,
	"hourly_rate" numeric(15, 0) NOT NULL,
	"cost" numeric(17, 0) NOT NULL,
	"created_by" uuid NOT NULL,
	CONSTRAINT "project_time_minutes_check" CHECK ("project_time_entries"."minutes" between 1 and 1440),
	CONSTRAINT "project_time_cost_check" CHECK ("project_time_entries"."hourly_rate" >= 0 and "project_time_entries"."cost" = round("project_time_entries"."hourly_rate" * "project_time_entries"."minutes" / 60))
);
--> statement-breakpoint
CREATE TABLE "projects" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"title" varchar(120) NOT NULL,
	"owner_id" uuid NOT NULL,
	"budget" numeric(16, 0) NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" uuid NOT NULL,
	CONSTRAINT "projects_budget_check" CHECK ("projects"."budget" >= 0)
);
--> statement-breakpoint
CREATE TABLE "performance_cycles" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"title" text NOT NULL,
	"begins_on" date NOT NULL,
	"ends_on" date NOT NULL,
	"criteria" jsonb NOT NULL,
	"row_version" integer DEFAULT 1 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "performance_reviews" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"cycle_id" uuid NOT NULL,
	"org_id" uuid NOT NULL,
	"employee_id" uuid NOT NULL,
	"evaluator_id" uuid NOT NULL,
	"snapshot" jsonb NOT NULL,
	"result" jsonb,
	"submitted_at" timestamp with time zone,
	"finalized_at" timestamp with time zone,
	"row_version" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "performance_reviews_cycle_id_employee_id_unique" UNIQUE("cycle_id","employee_id")
);
--> statement-breakpoint
ALTER TABLE "finance_ledger_entries" ADD CONSTRAINT "finance_ledger_entries_journal_id_finance_journals_id_fk" FOREIGN KEY ("journal_id") REFERENCES "public"."finance_journals"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "finance_ledger_entries" ADD CONSTRAINT "finance_ledger_entries_account_id_finance_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."finance_accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "finance_open_items" ADD CONSTRAINT "finance_open_items_id_finance_journals_id_fk" FOREIGN KEY ("id") REFERENCES "public"."finance_journals"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "finance_open_items" ADD CONSTRAINT "finance_open_items_account_id_finance_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."finance_accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "finance_open_items" ADD CONSTRAINT "finance_open_items_receipt_id_purchase_receipts_id_fk" FOREIGN KEY ("receipt_id") REFERENCES "public"."purchase_receipts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "finance_settlements" ADD CONSTRAINT "finance_settlements_id_finance_journals_id_fk" FOREIGN KEY ("id") REFERENCES "public"."finance_journals"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "finance_settlements" ADD CONSTRAINT "finance_settlements_item_id_finance_open_items_id_fk" FOREIGN KEY ("item_id") REFERENCES "public"."finance_open_items"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "benefit_commands" ADD CONSTRAINT "benefit_commands_actor_id_app_users_id_fk" FOREIGN KEY ("actor_id") REFERENCES "public"."app_users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "benefit_policies" ADD CONSTRAINT "benefit_policies_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "benefit_requests" ADD CONSTRAINT "benefit_requests_policy_id_benefit_policies_id_fk" FOREIGN KEY ("policy_id") REFERENCES "public"."benefit_policies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "benefit_requests" ADD CONSTRAINT "benefit_requests_employee_id_employees_id_fk" FOREIGN KEY ("employee_id") REFERENCES "public"."employees"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "benefit_requests" ADD CONSTRAINT "benefit_requests_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "benefit_requests" ADD CONSTRAINT "benefit_requests_decided_by_app_users_id_fk" FOREIGN KEY ("decided_by") REFERENCES "public"."app_users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payroll_items" ADD CONSTRAINT "payroll_items_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payroll_runs" ADD CONSTRAINT "payroll_runs_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payroll_runs" ADD CONSTRAINT "payroll_runs_employee_id_employees_id_fk" FOREIGN KEY ("employee_id") REFERENCES "public"."employees"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hr_appointments" ADD CONSTRAINT "hr_appointments_employee_id_employees_id_fk" FOREIGN KEY ("employee_id") REFERENCES "public"."employees"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hr_appointments" ADD CONSTRAINT "hr_appointments_reason_id_hr_basis_id_fk" FOREIGN KEY ("reason_id") REFERENCES "public"."hr_basis"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hr_appointments" ADD CONSTRAINT "hr_appointments_actor_id_app_users_id_fk" FOREIGN KEY ("actor_id") REFERENCES "public"."app_users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "manufacturing_boms" ADD CONSTRAINT "manufacturing_boms_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "manufacturing_boms" ADD CONSTRAINT "manufacturing_boms_product_id_manufacturing_items_id_fk" FOREIGN KEY ("product_id") REFERENCES "public"."manufacturing_items"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "manufacturing_inspections" ADD CONSTRAINT "manufacturing_inspections_entry_id_stock_entries_id_fk" FOREIGN KEY ("entry_id") REFERENCES "public"."stock_entries"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "manufacturing_inspections" ADD CONSTRAINT "manufacturing_inspections_standard_id_manufacturing_quality_standards_id_fk" FOREIGN KEY ("standard_id") REFERENCES "public"."manufacturing_quality_standards"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "manufacturing_items" ADD CONSTRAINT "manufacturing_items_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "manufacturing_job_cards" ADD CONSTRAINT "manufacturing_job_cards_order_id_manufacturing_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."manufacturing_orders"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "manufacturing_job_cards" ADD CONSTRAINT "manufacturing_job_cards_routing_id_manufacturing_routings_id_fk" FOREIGN KEY ("routing_id") REFERENCES "public"."manufacturing_routings"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "manufacturing_job_cards" ADD CONSTRAINT "manufacturing_job_cards_work_center_id_manufacturing_work_centers_id_fk" FOREIGN KEY ("work_center_id") REFERENCES "public"."manufacturing_work_centers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "manufacturing_orders" ADD CONSTRAINT "manufacturing_orders_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "manufacturing_orders" ADD CONSTRAINT "manufacturing_orders_bom_id_manufacturing_boms_id_fk" FOREIGN KEY ("bom_id") REFERENCES "public"."manufacturing_boms"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "manufacturing_orders" ADD CONSTRAINT "manufacturing_orders_source_id_manufacturing_warehouses_id_fk" FOREIGN KEY ("source_id") REFERENCES "public"."manufacturing_warehouses"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "manufacturing_orders" ADD CONSTRAINT "manufacturing_orders_target_id_manufacturing_warehouses_id_fk" FOREIGN KEY ("target_id") REFERENCES "public"."manufacturing_warehouses"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "manufacturing_quality_standards" ADD CONSTRAINT "manufacturing_quality_standards_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "manufacturing_quality_standards" ADD CONSTRAINT "manufacturing_quality_standards_item_id_manufacturing_items_id_fk" FOREIGN KEY ("item_id") REFERENCES "public"."manufacturing_items"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "manufacturing_routings" ADD CONSTRAINT "manufacturing_routings_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "manufacturing_routings" ADD CONSTRAINT "manufacturing_routings_bom_id_manufacturing_boms_id_fk" FOREIGN KEY ("bom_id") REFERENCES "public"."manufacturing_boms"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "manufacturing_warehouses" ADD CONSTRAINT "manufacturing_warehouses_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "manufacturing_work_centers" ADD CONSTRAINT "manufacturing_work_centers_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stock_entries" ADD CONSTRAINT "stock_entries_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stock_entries" ADD CONSTRAINT "stock_entries_order_id_manufacturing_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."manufacturing_orders"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stock_entries" ADD CONSTRAINT "stock_entries_purchase_receipt_id_purchase_receipts_id_fk" FOREIGN KEY ("purchase_receipt_id") REFERENCES "public"."purchase_receipts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stock_movements" ADD CONSTRAINT "stock_movements_entry_id_stock_entries_id_fk" FOREIGN KEY ("entry_id") REFERENCES "public"."stock_entries"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stock_movements" ADD CONSTRAINT "stock_movements_item_id_manufacturing_items_id_fk" FOREIGN KEY ("item_id") REFERENCES "public"."manufacturing_items"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stock_movements" ADD CONSTRAINT "stock_movements_warehouse_id_manufacturing_warehouses_id_fk" FOREIGN KEY ("warehouse_id") REFERENCES "public"."manufacturing_warehouses"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sales_customers" ADD CONSTRAINT "sales_customers_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sales_customers" ADD CONSTRAINT "sales_customers_created_by_app_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."app_users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sales_documents" ADD CONSTRAINT "sales_documents_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sales_documents" ADD CONSTRAINT "sales_documents_created_by_app_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."app_users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sales_documents" ADD CONSTRAINT "sales_documents_customer_fk" FOREIGN KEY ("org_id","customer_id") REFERENCES "public"."sales_customers"("org_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sales_documents" ADD CONSTRAINT "sales_documents_source_fk" FOREIGN KEY ("org_id","source_id") REFERENCES "public"."sales_documents"("org_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sales_opportunities" ADD CONSTRAINT "sales_opportunities_document_id_sales_documents_id_fk" FOREIGN KEY ("document_id") REFERENCES "public"."sales_documents"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sales_opportunities" ADD CONSTRAINT "sales_opportunities_owner_id_employees_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."employees"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "asset_charges" ADD CONSTRAINT "asset_charges_asset_id_fixed_assets_id_fk" FOREIGN KEY ("asset_id") REFERENCES "public"."fixed_assets"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "asset_charges" ADD CONSTRAINT "asset_charges_journal_id_finance_journals_id_fk" FOREIGN KEY ("journal_id") REFERENCES "public"."finance_journals"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "asset_classes" ADD CONSTRAINT "asset_classes_asset_account_finance_accounts_id_fk" FOREIGN KEY ("asset_account") REFERENCES "public"."finance_accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "asset_classes" ADD CONSTRAINT "asset_classes_expense_account_finance_accounts_id_fk" FOREIGN KEY ("expense_account") REFERENCES "public"."finance_accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "asset_classes" ADD CONSTRAINT "asset_classes_accumulated_account_finance_accounts_id_fk" FOREIGN KEY ("accumulated_account") REFERENCES "public"."finance_accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fixed_assets" ADD CONSTRAINT "fixed_assets_class_id_asset_classes_id_fk" FOREIGN KEY ("class_id") REFERENCES "public"."asset_classes"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fixed_assets" ADD CONSTRAINT "fixed_assets_acquisition_journal_id_finance_journals_id_fk" FOREIGN KEY ("acquisition_journal_id") REFERENCES "public"."finance_journals"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "leave_grants" ADD CONSTRAINT "leave_grants_policy_id_leave_policies_id_fk" FOREIGN KEY ("policy_id") REFERENCES "public"."leave_policies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "leave_grants" ADD CONSTRAINT "leave_grants_employee_id_employees_id_fk" FOREIGN KEY ("employee_id") REFERENCES "public"."employees"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "leave_grants" ADD CONSTRAINT "leave_grants_actor_id_app_users_id_fk" FOREIGN KEY ("actor_id") REFERENCES "public"."app_users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "leave_requests" ADD CONSTRAINT "leave_requests_policy_id_leave_policies_id_fk" FOREIGN KEY ("policy_id") REFERENCES "public"."leave_policies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "leave_requests" ADD CONSTRAINT "leave_requests_employee_id_employees_id_fk" FOREIGN KEY ("employee_id") REFERENCES "public"."employees"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "leave_requests" ADD CONSTRAINT "leave_requests_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "leave_requests" ADD CONSTRAINT "leave_requests_actor_id_app_users_id_fk" FOREIGN KEY ("actor_id") REFERENCES "public"."app_users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "training_offerings" ADD CONSTRAINT "training_offerings_course_id_training_courses_id_fk" FOREIGN KEY ("course_id") REFERENCES "public"."training_courses"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "training_offerings" ADD CONSTRAINT "training_offerings_education_course_id_education_courses_id_fk" FOREIGN KEY ("education_course_id") REFERENCES "public"."education_courses"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_tasks" ADD CONSTRAINT "project_tasks_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_tasks" ADD CONSTRAINT "project_tasks_owner_id_employees_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."employees"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_tasks" ADD CONSTRAINT "project_tasks_created_by_app_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."app_users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_time_entries" ADD CONSTRAINT "project_time_entries_task_id_project_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."project_tasks"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_time_entries" ADD CONSTRAINT "project_time_entries_employee_id_employees_id_fk" FOREIGN KEY ("employee_id") REFERENCES "public"."employees"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_time_entries" ADD CONSTRAINT "project_time_entries_created_by_app_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."app_users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "projects" ADD CONSTRAINT "projects_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "projects" ADD CONSTRAINT "projects_owner_id_employees_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."employees"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "projects" ADD CONSTRAINT "projects_created_by_app_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."app_users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "performance_cycles" ADD CONSTRAINT "performance_cycles_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "performance_reviews" ADD CONSTRAINT "performance_reviews_cycle_id_performance_cycles_id_fk" FOREIGN KEY ("cycle_id") REFERENCES "public"."performance_cycles"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "performance_reviews" ADD CONSTRAINT "performance_reviews_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "performance_reviews" ADD CONSTRAINT "performance_reviews_employee_id_employees_id_fk" FOREIGN KEY ("employee_id") REFERENCES "public"."employees"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "performance_reviews" ADD CONSTRAINT "performance_reviews_evaluator_id_employees_id_fk" FOREIGN KEY ("evaluator_id") REFERENCES "public"."employees"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "finance_ledger_account_idx" ON "finance_ledger_entries" USING btree ("account_id");--> statement-breakpoint
CREATE INDEX "finance_settlement_item_idx" ON "finance_settlements" USING btree ("item_id");--> statement-breakpoint
CREATE UNIQUE INDEX "benefit_policy_global_code" ON "benefit_policies" USING btree ("code") WHERE "benefit_policies"."org_id" is null;--> statement-breakpoint
CREATE UNIQUE INDEX "benefit_policy_org_code" ON "benefit_policies" USING btree ("org_id","code") WHERE "benefit_policies"."org_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "benefit_request_live_policy" ON "benefit_requests" USING btree ("employee_id","policy_id") WHERE "benefit_requests"."status" in ('PENDING', 'APPROVED');--> statement-breakpoint
CREATE INDEX "benefit_request_org_queue" ON "benefit_requests" USING btree ("org_id","status","submitted_at");--> statement-breakpoint
CREATE INDEX "benefit_request_employee_history" ON "benefit_requests" USING btree ("employee_id","submitted_at");--> statement-breakpoint
CREATE INDEX "benefit_request_payroll_month" ON "benefit_requests" USING btree ("org_id","payroll_month","employee_id") WHERE "benefit_requests"."status" = 'APPROVED' and "benefit_requests"."payroll_month" is not null;--> statement-breakpoint
CREATE INDEX "hr_appointments_employee_date_idx" ON "hr_appointments" USING btree ("employee_id","effective_date" DESC NULLS LAST,"applied_at" DESC NULLS LAST,"id" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "stock_entry_org_history" ON "stock_entries" USING btree ("org_id","created_at","id");--> statement-breakpoint
CREATE INDEX "stock_movement_balance" ON "stock_movements" USING btree ("item_id","warehouse_id");--> statement-breakpoint
CREATE INDEX "stock_movement_entry" ON "stock_movements" USING btree ("entry_id");--> statement-breakpoint
CREATE INDEX "sales_documents_org_number_idx" ON "sales_documents" USING btree ("org_id","number");--> statement-breakpoint
CREATE INDEX "leave_grants_employee_policy_idx" ON "leave_grants" USING btree ("employee_id","policy_id");--> statement-breakpoint
CREATE INDEX "leave_requests_employee_date_idx" ON "leave_requests" USING btree ("employee_id","leave_date");--> statement-breakpoint
CREATE INDEX "leave_requests_org_date_idx" ON "leave_requests" USING btree ("org_id","leave_date");--> statement-breakpoint
CREATE INDEX "training_offering_course_idx" ON "training_offerings" USING btree ("course_id");--> statement-breakpoint
CREATE INDEX "project_tasks_project_idx" ON "project_tasks" USING btree ("project_id","created_at","id");--> statement-breakpoint
CREATE INDEX "project_time_entries_task_idx" ON "project_time_entries" USING btree ("task_id","date","id");--> statement-breakpoint
CREATE INDEX "projects_org_created_idx" ON "projects" USING btree ("org_id","created_at","id");