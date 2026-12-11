CREATE TABLE "manufacturing_dispositions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"nonconformance_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"code" text,
	"quantity" numeric(24, 6) NOT NULL,
	"reason" text NOT NULL,
	"status" text NOT NULL,
	"components" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"entry_id" uuid NOT NULL,
	"output_lot_id" uuid,
	"inspection_id" uuid,
	"release_entry_id" uuid,
	"loss_account_id" uuid,
	"row_version" integer DEFAULT 1 NOT NULL,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "manufacturing_dispositions_entry_id_unique" UNIQUE("entry_id"),
	CONSTRAINT "manufacturing_dispositions_inspection_id_unique" UNIQUE("inspection_id"),
	CONSTRAINT "manufacturing_dispositions_release_entry_id_unique" UNIQUE("release_entry_id"),
	CONSTRAINT "manufacturing_dispositions_org_id_code_unique" UNIQUE("org_id","code"),
	CONSTRAINT "manufacturing_disposition_kind" CHECK ("manufacturing_dispositions"."kind" in ('REWORK', 'SCRAP', 'RELEASE')),
	CONSTRAINT "manufacturing_disposition_status" CHECK ("manufacturing_dispositions"."status" in ('REWORKED', 'PASSED', 'FAILED', 'DONE') and ("manufacturing_dispositions"."kind" = 'REWORK') = ("manufacturing_dispositions"."status" <> 'DONE') and ("manufacturing_dispositions"."kind" = 'REWORK') = ("manufacturing_dispositions"."code" is not null)),
	CONSTRAINT "manufacturing_disposition_quantity" CHECK ("manufacturing_dispositions"."quantity" > 0)
);
--> statement-breakpoint
CREATE TABLE "manufacturing_nonconformances" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"code" text NOT NULL,
	"inspection_id" uuid NOT NULL,
	"item_id" uuid NOT NULL,
	"lot_id" uuid,
	"warehouse_id" uuid NOT NULL,
	"quarantine_warehouse_id" uuid NOT NULL,
	"entry_id" uuid NOT NULL,
	"quantity" numeric(24, 6) NOT NULL,
	"allocated" numeric(24, 6) DEFAULT '0' NOT NULL,
	"reason" text NOT NULL,
	"row_version" integer DEFAULT 1 NOT NULL,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "manufacturing_nonconformances_org_id_code_unique" UNIQUE("org_id","code"),
	CONSTRAINT "manufacturing_nonconformance_quantities" CHECK ("manufacturing_nonconformances"."quantity" > 0 and "manufacturing_nonconformances"."allocated" >= 0 and "manufacturing_nonconformances"."allocated" <= "manufacturing_nonconformances"."quantity")
);
--> statement-breakpoint
ALTER TABLE "manufacturing_warehouses" ADD COLUMN "quarantine" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "manufacturing_dispositions" ADD CONSTRAINT "manufacturing_dispositions_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "manufacturing_dispositions" ADD CONSTRAINT "manufacturing_dispositions_nonconformance_id_manufacturing_nonconformances_id_fk" FOREIGN KEY ("nonconformance_id") REFERENCES "public"."manufacturing_nonconformances"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "manufacturing_dispositions" ADD CONSTRAINT "manufacturing_dispositions_entry_id_stock_entries_id_fk" FOREIGN KEY ("entry_id") REFERENCES "public"."stock_entries"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "manufacturing_dispositions" ADD CONSTRAINT "manufacturing_dispositions_output_lot_id_inventory_lots_id_fk" FOREIGN KEY ("output_lot_id") REFERENCES "public"."inventory_lots"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "manufacturing_dispositions" ADD CONSTRAINT "manufacturing_dispositions_inspection_id_manufacturing_inspections_id_fk" FOREIGN KEY ("inspection_id") REFERENCES "public"."manufacturing_inspections"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "manufacturing_dispositions" ADD CONSTRAINT "manufacturing_dispositions_release_entry_id_stock_entries_id_fk" FOREIGN KEY ("release_entry_id") REFERENCES "public"."stock_entries"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "manufacturing_dispositions" ADD CONSTRAINT "manufacturing_dispositions_loss_account_id_finance_accounts_id_fk" FOREIGN KEY ("loss_account_id") REFERENCES "public"."finance_accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "manufacturing_dispositions" ADD CONSTRAINT "manufacturing_dispositions_created_by_app_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."app_users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "manufacturing_nonconformances" ADD CONSTRAINT "manufacturing_nonconformances_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "manufacturing_nonconformances" ADD CONSTRAINT "manufacturing_nonconformances_inspection_id_manufacturing_inspections_id_fk" FOREIGN KEY ("inspection_id") REFERENCES "public"."manufacturing_inspections"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "manufacturing_nonconformances" ADD CONSTRAINT "manufacturing_nonconformances_item_id_manufacturing_items_id_fk" FOREIGN KEY ("item_id") REFERENCES "public"."manufacturing_items"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "manufacturing_nonconformances" ADD CONSTRAINT "manufacturing_nonconformances_lot_id_inventory_lots_id_fk" FOREIGN KEY ("lot_id") REFERENCES "public"."inventory_lots"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "manufacturing_nonconformances" ADD CONSTRAINT "manufacturing_nonconformances_warehouse_id_manufacturing_warehouses_id_fk" FOREIGN KEY ("warehouse_id") REFERENCES "public"."manufacturing_warehouses"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "manufacturing_nonconformances" ADD CONSTRAINT "manufacturing_nonconformances_quarantine_warehouse_id_manufacturing_warehouses_id_fk" FOREIGN KEY ("quarantine_warehouse_id") REFERENCES "public"."manufacturing_warehouses"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "manufacturing_nonconformances" ADD CONSTRAINT "manufacturing_nonconformances_entry_id_stock_entries_id_fk" FOREIGN KEY ("entry_id") REFERENCES "public"."stock_entries"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "manufacturing_nonconformances" ADD CONSTRAINT "manufacturing_nonconformances_created_by_app_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."app_users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "manufacturing_disposition_nonconformance" ON "manufacturing_dispositions" USING btree ("nonconformance_id");--> statement-breakpoint
CREATE INDEX "manufacturing_disposition_output_lot" ON "manufacturing_dispositions" USING btree ("output_lot_id");--> statement-breakpoint
CREATE INDEX "manufacturing_nonconformance_inspection" ON "manufacturing_nonconformances" USING btree ("inspection_id");--> statement-breakpoint
CREATE INDEX "manufacturing_nonconformance_lot" ON "manufacturing_nonconformances" USING btree ("lot_id");