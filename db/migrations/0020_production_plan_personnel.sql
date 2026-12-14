CREATE TYPE "public"."personnel_record_kind" AS ENUM('CAREER', 'EDUCATION', 'CERTIFICATE', 'REWARD', 'DISCIPLINE', 'EMERGENCY_CONTACT', 'MILITARY');--> statement-breakpoint
CREATE TYPE "public"."personnel_record_status" AS ENUM('DRAFT', 'APPROVED', 'DISCARDED');--> statement-breakpoint
CREATE TABLE "manufacturing_plans" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"code" text NOT NULL,
	"sales_order_id" uuid,
	"source_id" uuid NOT NULL,
	"target_id" uuid NOT NULL,
	"demand" jsonb NOT NULL,
	"calculation" jsonb NOT NULL,
	"status" text DEFAULT 'DRAFT' NOT NULL,
	"row_version" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "manufacturing_plans_org_id_code_unique" UNIQUE("org_id","code"),
	CONSTRAINT "manufacturing_plan_status" CHECK ("manufacturing_plans"."status" in ('DRAFT', 'CONVERTED', 'CANCELLED'))
);
--> statement-breakpoint
CREATE TABLE "personnel_records" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"employee_id" uuid NOT NULL,
	"kind" "personnel_record_kind" NOT NULL,
	"details" jsonb NOT NULL,
	"source" varchar(30) NOT NULL,
	"status" "personnel_record_status" DEFAULT 'DRAFT' NOT NULL,
	"row_version" integer DEFAULT 1 NOT NULL,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"approved_by" uuid,
	"approved_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "manufacturing_orders" ADD COLUMN "plan_id" uuid;--> statement-breakpoint
ALTER TABLE "manufacturing_plans" ADD CONSTRAINT "manufacturing_plans_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "manufacturing_plans" ADD CONSTRAINT "manufacturing_plans_sales_order_id_sales_documents_id_fk" FOREIGN KEY ("sales_order_id") REFERENCES "public"."sales_documents"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "manufacturing_plans" ADD CONSTRAINT "manufacturing_plans_source_id_manufacturing_warehouses_id_fk" FOREIGN KEY ("source_id") REFERENCES "public"."manufacturing_warehouses"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "manufacturing_plans" ADD CONSTRAINT "manufacturing_plans_target_id_manufacturing_warehouses_id_fk" FOREIGN KEY ("target_id") REFERENCES "public"."manufacturing_warehouses"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "personnel_records" ADD CONSTRAINT "personnel_records_employee_id_employees_id_fk" FOREIGN KEY ("employee_id") REFERENCES "public"."employees"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "personnel_records" ADD CONSTRAINT "personnel_records_created_by_app_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."app_users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "personnel_records" ADD CONSTRAINT "personnel_records_approved_by_app_users_id_fk" FOREIGN KEY ("approved_by") REFERENCES "public"."app_users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "manufacturing_active_sales_plan_key" ON "manufacturing_plans" USING btree ("sales_order_id") WHERE "manufacturing_plans"."status" <> 'CANCELLED';--> statement-breakpoint
CREATE INDEX "personnel_records_employee_kind_date_idx" ON "personnel_records" USING btree ("employee_id","kind","created_at" DESC NULLS LAST,"id" DESC NULLS LAST);--> statement-breakpoint
ALTER TABLE "manufacturing_orders" ADD CONSTRAINT "manufacturing_orders_plan_id_manufacturing_plans_id_fk" FOREIGN KEY ("plan_id") REFERENCES "public"."manufacturing_plans"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "manufacturing_orders" ADD CONSTRAINT "manufacturing_orders_plan_id_bom_id_unique" UNIQUE("plan_id","bom_id");