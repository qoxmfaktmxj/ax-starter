CREATE TABLE "hr_corporation_assignments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"corporation_id" uuid NOT NULL,
	"starts_on" date NOT NULL,
	"reason" varchar(200) NOT NULL,
	"registered_by" uuid NOT NULL,
	"cancelled_at" timestamp with time zone,
	"cancelled_by" uuid,
	CONSTRAINT "hr_corporation_cancel_actor" CHECK (("hr_corporation_assignments"."cancelled_at" is null) = ("hr_corporation_assignments"."cancelled_by" is null))
);
--> statement-breakpoint
CREATE TABLE "hr_corporations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"code" varchar(20) NOT NULL,
	"name" varchar(120) NOT NULL,
	"business_number" varchar(10),
	"row_version" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "hr_corporations_code_unique" UNIQUE("code"),
	CONSTRAINT "hr_corporations_business_number_unique" UNIQUE("business_number")
);
--> statement-breakpoint
CREATE TABLE "inventory_lot_links" (
	"entry_id" uuid NOT NULL,
	"source_lot_id" uuid NOT NULL,
	"target_lot_id" uuid NOT NULL,
	CONSTRAINT "inventory_lot_links_entry_id_source_lot_id_target_lot_id_pk" PRIMARY KEY("entry_id","source_lot_id","target_lot_id"),
	CONSTRAINT "inventory_lot_link_not_self" CHECK ("inventory_lot_links"."source_lot_id" <> "inventory_lot_links"."target_lot_id")
);
--> statement-breakpoint
CREATE TABLE "inventory_lot_movements" (
	"movement_id" uuid NOT NULL,
	"lot_id" uuid NOT NULL,
	"quantity" numeric(30, 6) NOT NULL,
	CONSTRAINT "inventory_lot_movements_movement_id_lot_id_pk" PRIMARY KEY("movement_id","lot_id"),
	CONSTRAINT "inventory_lot_movement_nonzero" CHECK ("inventory_lot_movements"."quantity" <> 0)
);
--> statement-breakpoint
CREATE TABLE "inventory_lot_openings" (
	"lot_id" uuid NOT NULL,
	"warehouse_id" uuid NOT NULL,
	"quantity" numeric(30, 6) NOT NULL,
	CONSTRAINT "inventory_lot_openings_lot_id_warehouse_id_pk" PRIMARY KEY("lot_id","warehouse_id"),
	CONSTRAINT "inventory_lot_opening_positive" CHECK ("inventory_lot_openings"."quantity" > 0)
);
--> statement-breakpoint
CREATE TABLE "inventory_lot_tracking" (
	"org_id" uuid NOT NULL,
	"item_id" uuid NOT NULL,
	"reference" text NOT NULL,
	"opened_by" uuid NOT NULL,
	"opened_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "inventory_lot_tracking_org_id_item_id_pk" PRIMARY KEY("org_id","item_id")
);
--> statement-breakpoint
CREATE TABLE "inventory_lots" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"item_id" uuid NOT NULL,
	"code" text NOT NULL,
	"manufactured_on" date NOT NULL,
	"expires_on" date,
	CONSTRAINT "inventory_lots_org_id_item_id_code_unique" UNIQUE("org_id","item_id","code"),
	CONSTRAINT "inventory_lot_dates_check" CHECK ("inventory_lots"."expires_on" is null or "inventory_lots"."expires_on" >= "inventory_lots"."manufactured_on")
);
--> statement-breakpoint
CREATE TABLE "work_regime_assignments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"employee_id" uuid NOT NULL,
	"org_id" uuid NOT NULL,
	"starts_on" date NOT NULL,
	"ends_on" date NOT NULL,
	"assignment" jsonb NOT NULL,
	"assigned_by" uuid NOT NULL,
	"assigned_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "work_regime_assignment_period" CHECK ("work_regime_assignments"."starts_on" <= "work_regime_assignments"."ends_on" and "work_regime_assignments"."assignment"->>'from' = "work_regime_assignments"."starts_on"::text and "work_regime_assignments"."assignment"->>'to' = "work_regime_assignments"."ends_on"::text)
);
--> statement-breakpoint
CREATE TABLE "work_regime_settlements" (
	"assignment_id" uuid PRIMARY KEY NOT NULL,
	"employee_id" uuid NOT NULL,
	"org_id" uuid NOT NULL,
	"starts_on" date NOT NULL,
	"ends_on" date NOT NULL,
	"snapshot" jsonb NOT NULL,
	"closed_by" uuid NOT NULL,
	"closed_at" timestamp with time zone NOT NULL,
	CONSTRAINT "work_regime_settlement_period" CHECK ("work_regime_settlements"."starts_on" <= "work_regime_settlements"."ends_on")
);
--> statement-breakpoint
ALTER TABLE "hr_corporation_assignments" ADD CONSTRAINT "hr_corporation_assignments_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hr_corporation_assignments" ADD CONSTRAINT "hr_corporation_assignments_corporation_id_hr_corporations_id_fk" FOREIGN KEY ("corporation_id") REFERENCES "public"."hr_corporations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hr_corporation_assignments" ADD CONSTRAINT "hr_corporation_assignments_registered_by_app_users_id_fk" FOREIGN KEY ("registered_by") REFERENCES "public"."app_users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hr_corporation_assignments" ADD CONSTRAINT "hr_corporation_assignments_cancelled_by_app_users_id_fk" FOREIGN KEY ("cancelled_by") REFERENCES "public"."app_users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inventory_lot_links" ADD CONSTRAINT "inventory_lot_links_entry_id_stock_entries_id_fk" FOREIGN KEY ("entry_id") REFERENCES "public"."stock_entries"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inventory_lot_links" ADD CONSTRAINT "inventory_lot_links_source_lot_id_inventory_lots_id_fk" FOREIGN KEY ("source_lot_id") REFERENCES "public"."inventory_lots"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inventory_lot_links" ADD CONSTRAINT "inventory_lot_links_target_lot_id_inventory_lots_id_fk" FOREIGN KEY ("target_lot_id") REFERENCES "public"."inventory_lots"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inventory_lot_movements" ADD CONSTRAINT "inventory_lot_movements_movement_id_stock_movements_id_fk" FOREIGN KEY ("movement_id") REFERENCES "public"."stock_movements"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inventory_lot_movements" ADD CONSTRAINT "inventory_lot_movements_lot_id_inventory_lots_id_fk" FOREIGN KEY ("lot_id") REFERENCES "public"."inventory_lots"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inventory_lot_openings" ADD CONSTRAINT "inventory_lot_openings_lot_id_inventory_lots_id_fk" FOREIGN KEY ("lot_id") REFERENCES "public"."inventory_lots"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inventory_lot_openings" ADD CONSTRAINT "inventory_lot_openings_warehouse_id_manufacturing_warehouses_id_fk" FOREIGN KEY ("warehouse_id") REFERENCES "public"."manufacturing_warehouses"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inventory_lot_tracking" ADD CONSTRAINT "inventory_lot_tracking_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inventory_lot_tracking" ADD CONSTRAINT "inventory_lot_tracking_item_id_manufacturing_items_id_fk" FOREIGN KEY ("item_id") REFERENCES "public"."manufacturing_items"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inventory_lot_tracking" ADD CONSTRAINT "inventory_lot_tracking_opened_by_app_users_id_fk" FOREIGN KEY ("opened_by") REFERENCES "public"."app_users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inventory_lots" ADD CONSTRAINT "inventory_lot_tracking_fk" FOREIGN KEY ("org_id","item_id") REFERENCES "public"."inventory_lot_tracking"("org_id","item_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "work_regime_assignments" ADD CONSTRAINT "work_regime_assignments_employee_id_employees_id_fk" FOREIGN KEY ("employee_id") REFERENCES "public"."employees"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "work_regime_assignments" ADD CONSTRAINT "work_regime_assignments_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "work_regime_assignments" ADD CONSTRAINT "work_regime_assignments_assigned_by_app_users_id_fk" FOREIGN KEY ("assigned_by") REFERENCES "public"."app_users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "work_regime_settlements" ADD CONSTRAINT "work_regime_settlements_assignment_id_work_regime_assignments_id_fk" FOREIGN KEY ("assignment_id") REFERENCES "public"."work_regime_assignments"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "work_regime_settlements" ADD CONSTRAINT "work_regime_settlements_employee_id_employees_id_fk" FOREIGN KEY ("employee_id") REFERENCES "public"."employees"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "work_regime_settlements" ADD CONSTRAINT "work_regime_settlements_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "work_regime_settlements" ADD CONSTRAINT "work_regime_settlements_closed_by_app_users_id_fk" FOREIGN KEY ("closed_by") REFERENCES "public"."app_users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "hr_corporation_assignment_date" ON "hr_corporation_assignments" USING btree ("org_id","starts_on") WHERE "hr_corporation_assignments"."cancelled_at" is null;--> statement-breakpoint
CREATE INDEX "hr_corporation_assignment_history" ON "hr_corporation_assignments" USING btree ("org_id","starts_on");--> statement-breakpoint
CREATE INDEX "inventory_lot_link_source_idx" ON "inventory_lot_links" USING btree ("source_lot_id");--> statement-breakpoint
CREATE INDEX "inventory_lot_link_target_idx" ON "inventory_lot_links" USING btree ("target_lot_id");--> statement-breakpoint
CREATE INDEX "inventory_lot_movement_lot_idx" ON "inventory_lot_movements" USING btree ("lot_id");--> statement-breakpoint
CREATE INDEX "work_regime_employee_dates" ON "work_regime_assignments" USING btree ("employee_id","starts_on","ends_on");--> statement-breakpoint
CREATE INDEX "work_regime_settlement_employee_dates" ON "work_regime_settlements" USING btree ("employee_id","starts_on","ends_on");