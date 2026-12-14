CREATE TABLE "finance_bank_transactions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"account_id" uuid NOT NULL,
	"transaction_date" date NOT NULL,
	"reference" varchar(100) NOT NULL,
	"direction" varchar(10) NOT NULL,
	"amount" numeric(16, 0) NOT NULL,
	"ledger_id" uuid,
	"matched_by" uuid,
	"matched_at" timestamp with time zone,
	"row_version" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "finance_bank_transactions_ledger_id_unique" UNIQUE("ledger_id"),
	CONSTRAINT "finance_bank_reference_unique" UNIQUE("account_id","transaction_date","reference"),
	CONSTRAINT "finance_bank_direction" CHECK ("finance_bank_transactions"."direction" in ('DEPOSIT', 'WITHDRAWAL')),
	CONSTRAINT "finance_bank_amount" CHECK ("finance_bank_transactions"."amount" > 0),
	CONSTRAINT "finance_bank_match_complete" CHECK (("finance_bank_transactions"."ledger_id" is null and "finance_bank_transactions"."matched_by" is null and "finance_bank_transactions"."matched_at" is null) or ("finance_bank_transactions"."ledger_id" is not null and "finance_bank_transactions"."matched_by" is not null and "finance_bank_transactions"."matched_at" is not null))
);
--> statement-breakpoint
CREATE TABLE "leave_carryovers" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"employee_id" uuid NOT NULL,
	"source_policy_id" uuid NOT NULL,
	"target_policy_id" uuid NOT NULL,
	"minutes" integer NOT NULL,
	"limit_minutes" integer NOT NULL,
	"valid_through" date NOT NULL,
	"actor_id" uuid NOT NULL,
	"executed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "leave_carryover_employee_source_key" UNIQUE("employee_id","source_policy_id"),
	CONSTRAINT "leave_carryover_employee_target_key" UNIQUE("employee_id","target_policy_id"),
	CONSTRAINT "leave_carryover_valid_minutes" CHECK ("leave_carryovers"."minutes" > 0 and "leave_carryovers"."minutes" <= "leave_carryovers"."limit_minutes"),
	CONSTRAINT "leave_carryover_distinct_policies" CHECK ("leave_carryovers"."source_policy_id" <> "leave_carryovers"."target_policy_id")
);
--> statement-breakpoint
CREATE TABLE "training_requirements" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"course_id" uuid NOT NULL,
	"org_id" uuid NOT NULL,
	"year" integer NOT NULL,
	"due_on" date NOT NULL,
	"assigned_on" date NOT NULL,
	CONSTRAINT "training_requirement_org_course_year" UNIQUE("org_id","course_id","year"),
	CONSTRAINT "training_requirement_dates" CHECK ("training_requirements"."assigned_on" <= "training_requirements"."due_on" and extract(year from "training_requirements"."due_on") = "training_requirements"."year")
);
--> statement-breakpoint
CREATE TABLE "training_targets" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"requirement_id" uuid NOT NULL,
	"employee_id" uuid NOT NULL,
	"completed_on" date,
	"evidence" varchar(120),
	"recorded_by" uuid,
	CONSTRAINT "training_target_once" UNIQUE("requirement_id","employee_id"),
	CONSTRAINT "training_target_evidence" CHECK (("training_targets"."completed_on" is null and "training_targets"."evidence" is null and "training_targets"."recorded_by" is null) or ("training_targets"."completed_on" is not null and "training_targets"."evidence" is not null and "training_targets"."recorded_by" is not null))
);
--> statement-breakpoint
CREATE TABLE "work_calendar_days" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"date" date NOT NULL,
	"kind" varchar(8) NOT NULL,
	"name" varchar(120) NOT NULL,
	"row_version" integer DEFAULT 1 NOT NULL,
	"saved_by" uuid NOT NULL,
	CONSTRAINT "work_calendar_org_date_key" UNIQUE("org_id","date"),
	CONSTRAINT "work_calendar_kind_check" CHECK ("work_calendar_days"."kind" in ('HOLIDAY', 'WORKDAY')),
	CONSTRAINT "work_calendar_name_check" CHECK (btrim("work_calendar_days"."name") <> '')
);
--> statement-breakpoint
ALTER TABLE "manufacturing_orders" DROP CONSTRAINT "manufacturing_orders_plan_id_bom_id_unique";--> statement-breakpoint
ALTER TABLE "benefit_requests" DROP CONSTRAINT "benefit_request_decision_valid";--> statement-breakpoint
ALTER TABLE "finance_accounts" ADD COLUMN "is_bank" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "leave_requests" ADD COLUMN "carry_minutes" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "finance_bank_transactions" ADD CONSTRAINT "finance_bank_transactions_account_id_finance_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."finance_accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "finance_bank_transactions" ADD CONSTRAINT "finance_bank_transactions_ledger_id_finance_ledger_entries_id_fk" FOREIGN KEY ("ledger_id") REFERENCES "public"."finance_ledger_entries"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "finance_bank_transactions" ADD CONSTRAINT "finance_bank_transactions_matched_by_app_users_id_fk" FOREIGN KEY ("matched_by") REFERENCES "public"."app_users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "leave_carryovers" ADD CONSTRAINT "leave_carryovers_employee_id_employees_id_fk" FOREIGN KEY ("employee_id") REFERENCES "public"."employees"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "leave_carryovers" ADD CONSTRAINT "leave_carryovers_source_policy_id_leave_policies_id_fk" FOREIGN KEY ("source_policy_id") REFERENCES "public"."leave_policies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "leave_carryovers" ADD CONSTRAINT "leave_carryovers_target_policy_id_leave_policies_id_fk" FOREIGN KEY ("target_policy_id") REFERENCES "public"."leave_policies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "leave_carryovers" ADD CONSTRAINT "leave_carryovers_actor_id_app_users_id_fk" FOREIGN KEY ("actor_id") REFERENCES "public"."app_users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "training_requirements" ADD CONSTRAINT "training_requirements_course_id_training_courses_id_fk" FOREIGN KEY ("course_id") REFERENCES "public"."training_courses"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "training_requirements" ADD CONSTRAINT "training_requirements_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "training_targets" ADD CONSTRAINT "training_targets_requirement_id_training_requirements_id_fk" FOREIGN KEY ("requirement_id") REFERENCES "public"."training_requirements"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "training_targets" ADD CONSTRAINT "training_targets_employee_id_employees_id_fk" FOREIGN KEY ("employee_id") REFERENCES "public"."employees"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "training_targets" ADD CONSTRAINT "training_targets_recorded_by_app_users_id_fk" FOREIGN KEY ("recorded_by") REFERENCES "public"."app_users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "work_calendar_days" ADD CONSTRAINT "work_calendar_days_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "work_calendar_days" ADD CONSTRAINT "work_calendar_days_saved_by_app_users_id_fk" FOREIGN KEY ("saved_by") REFERENCES "public"."app_users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "training_target_self" ON "training_targets" USING btree ("employee_id");--> statement-breakpoint
ALTER TABLE "manufacturing_orders" ADD CONSTRAINT "manufacturing_orders_plan_id_bom_id_target_id_unique" UNIQUE("plan_id","bom_id","target_id");--> statement-breakpoint
ALTER TABLE "finance_accounts" ADD CONSTRAINT "finance_account_bank_type" CHECK (not "finance_accounts"."is_bank" or ("finance_accounts"."type" = 'ASSET' and "finance_accounts"."code" <> '1100'));--> statement-breakpoint
ALTER TABLE "benefit_requests" ADD CONSTRAINT "benefit_request_decision_valid" CHECK (
    ("benefit_requests"."status" = 'PENDING' and "benefit_requests"."approved_amount" is null and "benefit_requests"."reason" is null and "benefit_requests"."decided_at" is null and "benefit_requests"."decided_by" is null)
    or ("benefit_requests"."status" = 'APPROVED' and "benefit_requests"."approved_amount" is not null and "benefit_requests"."approved_amount" between 1 and "benefit_requests"."amount" and "benefit_requests"."reason" is null and "benefit_requests"."decided_at" is not null and "benefit_requests"."decided_by" is not null)
    or ("benefit_requests"."status" = 'REJECTED' and "benefit_requests"."approved_amount" is null and "benefit_requests"."reason" is not null and "benefit_requests"."decided_at" is not null and "benefit_requests"."decided_by" is not null)
    or ("benefit_requests"."status" = 'WITHDRAWN' and "benefit_requests"."approved_amount" is null and "benefit_requests"."reason" is null and "benefit_requests"."decided_at" is not null and "benefit_requests"."decided_by" is not null)
  );--> statement-breakpoint
ALTER TABLE "leave_requests" ADD CONSTRAINT "leave_request_valid_carry" CHECK ("leave_requests"."carry_minutes" between 0 and "leave_requests"."minutes");
--> statement-breakpoint
UPDATE finance_accounts SET is_bank = true WHERE code = '1010' AND type = 'ASSET';
