CREATE TYPE "public"."retirement_status" AS ENUM('DRAFT', 'CONFIRMED', 'CANCELLED');--> statement-breakpoint
CREATE TABLE "maintenance_equipment" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"code" text NOT NULL,
	"name" text NOT NULL,
	"location" text NOT NULL,
	"asset_id" uuid,
	CONSTRAINT "maintenance_equipment_asset_id_unique" UNIQUE("asset_id"),
	CONSTRAINT "maintenance_equipment_org_id_code_unique" UNIQUE("org_id","code")
);
--> statement-breakpoint
CREATE TABLE "maintenance_logs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"ticket_id" uuid NOT NULL,
	"actor_id" uuid NOT NULL,
	"event" text NOT NULL,
	"note" text DEFAULT '' NOT NULL,
	"minutes" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "maintenance_log_minutes" CHECK (("maintenance_logs"."event" = 'log' and "maintenance_logs"."minutes" between 1 and 1440) or ("maintenance_logs"."event" <> 'log' and "maintenance_logs"."minutes" = 0))
);
--> statement-breakpoint
CREATE TABLE "maintenance_plans" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"code" text NOT NULL,
	"equipment_id" uuid NOT NULL,
	"title" text NOT NULL,
	"due_date" date NOT NULL,
	"interval_days" integer NOT NULL,
	CONSTRAINT "maintenance_plans_org_id_code_unique" UNIQUE("org_id","code"),
	CONSTRAINT "maintenance_plan_interval" CHECK ("maintenance_plans"."interval_days" between 1 and 3650)
);
--> statement-breakpoint
CREATE TABLE "maintenance_tickets" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"code" text NOT NULL,
	"equipment_id" uuid NOT NULL,
	"plan_id" uuid,
	"due_date" date,
	"source" text NOT NULL,
	"requester" text NOT NULL,
	"title" text NOT NULL,
	"description" text NOT NULL,
	"status" text DEFAULT 'OPEN' NOT NULL,
	"assignee_id" uuid,
	"row_version" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "maintenance_tickets_org_id_code_unique" UNIQUE("org_id","code"),
	CONSTRAINT "maintenance_tickets_plan_id_due_date_unique" UNIQUE("plan_id","due_date"),
	CONSTRAINT "maintenance_ticket_status" CHECK ("maintenance_tickets"."status" in ('OPEN', 'ASSIGNED', 'IN_PROGRESS', 'CLOSED')),
	CONSTRAINT "maintenance_ticket_assignee" CHECK (("maintenance_tickets"."status" = 'OPEN') = ("maintenance_tickets"."assignee_id" is null)),
	CONSTRAINT "maintenance_ticket_source" CHECK (("maintenance_tickets"."source" = 'PREVENTIVE' and "maintenance_tickets"."plan_id" is not null and "maintenance_tickets"."due_date" is not null) or ("maintenance_tickets"."source" in ('INTERNAL', 'CUSTOMER') and "maintenance_tickets"."plan_id" is null and "maintenance_tickets"."due_date" is null))
);
--> statement-breakpoint
CREATE TABLE "retirement_cases" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"employee_id" uuid NOT NULL,
	"employee_no" varchar(20) NOT NULL,
	"employee_name" varchar(80) NOT NULL,
	"org_name" varchar(120) NOT NULL,
	"retirement_date" date NOT NULL,
	"reason" varchar(300) NOT NULL,
	"status" "retirement_status" DEFAULT 'DRAFT' NOT NULL,
	"row_version" integer DEFAULT 1 NOT NULL,
	"items" jsonb NOT NULL,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"confirmed_by" uuid,
	"confirmed_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "retirement_items" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"code" varchar(20) NOT NULL,
	"title" varchar(100) NOT NULL,
	"required" boolean DEFAULT true NOT NULL,
	CONSTRAINT "retirement_items_code_unique" UNIQUE("code")
);
--> statement-breakpoint
CREATE TABLE "subcontract_operations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"order_id" uuid NOT NULL,
	"kind" varchar(7) NOT NULL,
	"quantity" numeric(18, 6) NOT NULL,
	"entry_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" uuid NOT NULL,
	CONSTRAINT "subcontract_operations_entry_id_unique" UNIQUE("entry_id"),
	CONSTRAINT "subcontract_operation_kind_check" CHECK ("subcontract_operations"."kind" in ('send', 'receive')),
	CONSTRAINT "subcontract_operation_quantity_check" CHECK ("subcontract_operations"."quantity" > 0)
);
--> statement-breakpoint
CREATE TABLE "subcontract_orders" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"number" bigserial NOT NULL,
	"org_id" uuid NOT NULL,
	"supplier_id" uuid NOT NULL,
	"bom_id" uuid NOT NULL,
	"product" jsonb NOT NULL,
	"materials" jsonb NOT NULL,
	"source_id" uuid NOT NULL,
	"custody_id" uuid NOT NULL,
	"target_id" uuid NOT NULL,
	"quantity" numeric(18, 6) NOT NULL,
	"sent" numeric(18, 6) DEFAULT '0' NOT NULL,
	"received" numeric(18, 6) DEFAULT '0' NOT NULL,
	"row_version" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" uuid NOT NULL,
	CONSTRAINT "subcontract_orders_number_unique" UNIQUE("number"),
	CONSTRAINT "subcontract_orders_quantities_check" CHECK ("subcontract_orders"."quantity" > 0 and "subcontract_orders"."received" >= 0 and "subcontract_orders"."received" <= "subcontract_orders"."sent" and "subcontract_orders"."sent" <= "subcontract_orders"."quantity"),
	CONSTRAINT "subcontract_orders_warehouses_check" CHECK ("subcontract_orders"."source_id" <> "subcontract_orders"."custody_id" and "subcontract_orders"."target_id" <> "subcontract_orders"."custody_id")
);
--> statement-breakpoint
ALTER TABLE "employees" ADD COLUMN "retired_on" date;--> statement-breakpoint
ALTER TABLE "manufacturing_warehouses" ADD COLUMN "custody_supplier_id" uuid;--> statement-breakpoint
ALTER TABLE "maintenance_equipment" ADD CONSTRAINT "maintenance_equipment_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "maintenance_equipment" ADD CONSTRAINT "maintenance_equipment_asset_id_fixed_assets_id_fk" FOREIGN KEY ("asset_id") REFERENCES "public"."fixed_assets"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "maintenance_logs" ADD CONSTRAINT "maintenance_logs_ticket_id_maintenance_tickets_id_fk" FOREIGN KEY ("ticket_id") REFERENCES "public"."maintenance_tickets"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "maintenance_logs" ADD CONSTRAINT "maintenance_logs_actor_id_app_users_id_fk" FOREIGN KEY ("actor_id") REFERENCES "public"."app_users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "maintenance_plans" ADD CONSTRAINT "maintenance_plans_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "maintenance_plans" ADD CONSTRAINT "maintenance_plans_equipment_id_maintenance_equipment_id_fk" FOREIGN KEY ("equipment_id") REFERENCES "public"."maintenance_equipment"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "maintenance_tickets" ADD CONSTRAINT "maintenance_tickets_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "maintenance_tickets" ADD CONSTRAINT "maintenance_tickets_equipment_id_maintenance_equipment_id_fk" FOREIGN KEY ("equipment_id") REFERENCES "public"."maintenance_equipment"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "maintenance_tickets" ADD CONSTRAINT "maintenance_tickets_plan_id_maintenance_plans_id_fk" FOREIGN KEY ("plan_id") REFERENCES "public"."maintenance_plans"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "maintenance_tickets" ADD CONSTRAINT "maintenance_tickets_assignee_id_employees_id_fk" FOREIGN KEY ("assignee_id") REFERENCES "public"."employees"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "retirement_cases" ADD CONSTRAINT "retirement_cases_employee_id_employees_id_fk" FOREIGN KEY ("employee_id") REFERENCES "public"."employees"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "retirement_cases" ADD CONSTRAINT "retirement_cases_created_by_app_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."app_users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "retirement_cases" ADD CONSTRAINT "retirement_cases_confirmed_by_app_users_id_fk" FOREIGN KEY ("confirmed_by") REFERENCES "public"."app_users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "subcontract_operations" ADD CONSTRAINT "subcontract_operations_order_id_subcontract_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."subcontract_orders"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "subcontract_operations" ADD CONSTRAINT "subcontract_operations_entry_id_stock_entries_id_fk" FOREIGN KEY ("entry_id") REFERENCES "public"."stock_entries"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "subcontract_operations" ADD CONSTRAINT "subcontract_operations_created_by_app_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."app_users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "subcontract_orders" ADD CONSTRAINT "subcontract_orders_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "subcontract_orders" ADD CONSTRAINT "subcontract_orders_supplier_id_purchase_suppliers_id_fk" FOREIGN KEY ("supplier_id") REFERENCES "public"."purchase_suppliers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "subcontract_orders" ADD CONSTRAINT "subcontract_orders_bom_id_manufacturing_boms_id_fk" FOREIGN KEY ("bom_id") REFERENCES "public"."manufacturing_boms"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "subcontract_orders" ADD CONSTRAINT "subcontract_orders_source_id_manufacturing_warehouses_id_fk" FOREIGN KEY ("source_id") REFERENCES "public"."manufacturing_warehouses"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "subcontract_orders" ADD CONSTRAINT "subcontract_orders_custody_id_manufacturing_warehouses_id_fk" FOREIGN KEY ("custody_id") REFERENCES "public"."manufacturing_warehouses"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "subcontract_orders" ADD CONSTRAINT "subcontract_orders_target_id_manufacturing_warehouses_id_fk" FOREIGN KEY ("target_id") REFERENCES "public"."manufacturing_warehouses"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "subcontract_orders" ADD CONSTRAINT "subcontract_orders_created_by_app_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."app_users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "maintenance_ticket_logs" ON "maintenance_logs" USING btree ("ticket_id","created_at");--> statement-breakpoint
CREATE INDEX "maintenance_equipment_tickets" ON "maintenance_tickets" USING btree ("equipment_id");--> statement-breakpoint
CREATE UNIQUE INDEX "retirement_cases_employee_non_cancelled_key" ON "retirement_cases" USING btree ("employee_id") WHERE "retirement_cases"."status" <> 'CANCELLED';--> statement-breakpoint
CREATE INDEX "retirement_cases_date_idx" ON "retirement_cases" USING btree ("created_at" DESC NULLS LAST,"id" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "subcontract_operations_order_idx" ON "subcontract_operations" USING btree ("order_id","created_at","id");--> statement-breakpoint
CREATE INDEX "subcontract_orders_org_number_idx" ON "subcontract_orders" USING btree ("org_id","number");--> statement-breakpoint
ALTER TABLE "manufacturing_warehouses" ADD CONSTRAINT "manufacturing_warehouses_custody_supplier_id_purchase_suppliers_id_fk" FOREIGN KEY ("custody_supplier_id") REFERENCES "public"."purchase_suppliers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "manufacturing_warehouses" ADD CONSTRAINT "manufacturing_custody_org_supplier_key" UNIQUE("org_id","custody_supplier_id");