CREATE TABLE "inventory_valuation_balances" (
	"org_id" uuid NOT NULL,
	"item_id" uuid NOT NULL,
	"warehouse_id" uuid NOT NULL,
	"quantity" numeric(30, 6) NOT NULL,
	"amount" numeric(24, 0) NOT NULL,
	CONSTRAINT "inventory_valuation_balances_org_id_item_id_warehouse_id_pk" PRIMARY KEY("org_id","item_id","warehouse_id"),
	CONSTRAINT "inventory_valuation_amount_check" CHECK ("inventory_valuation_balances"."quantity" >= 0 and "inventory_valuation_balances"."amount" >= 0 and ("inventory_valuation_balances"."quantity" <> 0 or "inventory_valuation_balances"."amount" = 0))
);
--> statement-breakpoint
CREATE TABLE "inventory_valuation_movements" (
	"movement_id" uuid PRIMARY KEY NOT NULL,
	"org_id" uuid NOT NULL,
	"journal_id" uuid,
	"amount" numeric(24, 0) NOT NULL,
	"quantity_after" numeric(30, 6) NOT NULL,
	"amount_after" numeric(24, 0) NOT NULL,
	"reference" text,
	"input_unit_cost" numeric(22, 6)
);
--> statement-breakpoint
CREATE TABLE "inventory_valuation_openings" (
	"org_id" uuid NOT NULL,
	"item_id" uuid NOT NULL,
	"warehouse_id" uuid NOT NULL,
	"quantity" numeric(30, 6) NOT NULL,
	"amount" numeric(24, 0) NOT NULL,
	CONSTRAINT "inventory_valuation_openings_org_id_item_id_warehouse_id_pk" PRIMARY KEY("org_id","item_id","warehouse_id"),
	CONSTRAINT "inventory_opening_amount_check" CHECK ("inventory_valuation_openings"."quantity" > 0 and "inventory_valuation_openings"."amount" >= 0)
);
--> statement-breakpoint
CREATE TABLE "inventory_valuation_settings" (
	"org_id" uuid PRIMARY KEY NOT NULL,
	"inventory_account_id" uuid NOT NULL,
	"received_not_billed_account_id" uuid NOT NULL,
	"cogs_account_id" uuid NOT NULL,
	"adjustment_account_id" uuid NOT NULL,
	"price_variance_account_id" uuid NOT NULL,
	"reference" text NOT NULL,
	"opening_journal_id" uuid,
	"opened_date" date NOT NULL,
	"opened_at" timestamp with time zone DEFAULT now() NOT NULL,
	"opened_by" uuid NOT NULL,
	CONSTRAINT "inventory_valuation_settings_inventory_account_id_unique" UNIQUE("inventory_account_id")
);
--> statement-breakpoint
ALTER TABLE "inventory_valuation_balances" ADD CONSTRAINT "inventory_valuation_balances_org_id_inventory_valuation_settings_org_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."inventory_valuation_settings"("org_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inventory_valuation_balances" ADD CONSTRAINT "inventory_valuation_balances_item_id_manufacturing_items_id_fk" FOREIGN KEY ("item_id") REFERENCES "public"."manufacturing_items"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inventory_valuation_balances" ADD CONSTRAINT "inventory_valuation_balances_warehouse_id_manufacturing_warehouses_id_fk" FOREIGN KEY ("warehouse_id") REFERENCES "public"."manufacturing_warehouses"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inventory_valuation_movements" ADD CONSTRAINT "inventory_valuation_movements_movement_id_stock_movements_id_fk" FOREIGN KEY ("movement_id") REFERENCES "public"."stock_movements"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inventory_valuation_movements" ADD CONSTRAINT "inventory_valuation_movements_org_id_inventory_valuation_settings_org_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."inventory_valuation_settings"("org_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inventory_valuation_movements" ADD CONSTRAINT "inventory_valuation_movements_journal_id_finance_journals_id_fk" FOREIGN KEY ("journal_id") REFERENCES "public"."finance_journals"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inventory_valuation_openings" ADD CONSTRAINT "inventory_valuation_openings_org_id_inventory_valuation_settings_org_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."inventory_valuation_settings"("org_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inventory_valuation_openings" ADD CONSTRAINT "inventory_valuation_openings_item_id_manufacturing_items_id_fk" FOREIGN KEY ("item_id") REFERENCES "public"."manufacturing_items"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inventory_valuation_openings" ADD CONSTRAINT "inventory_valuation_openings_warehouse_id_manufacturing_warehouses_id_fk" FOREIGN KEY ("warehouse_id") REFERENCES "public"."manufacturing_warehouses"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inventory_valuation_settings" ADD CONSTRAINT "inventory_valuation_settings_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inventory_valuation_settings" ADD CONSTRAINT "inventory_valuation_settings_inventory_account_id_finance_accounts_id_fk" FOREIGN KEY ("inventory_account_id") REFERENCES "public"."finance_accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inventory_valuation_settings" ADD CONSTRAINT "inventory_valuation_settings_received_not_billed_account_id_finance_accounts_id_fk" FOREIGN KEY ("received_not_billed_account_id") REFERENCES "public"."finance_accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inventory_valuation_settings" ADD CONSTRAINT "inventory_valuation_settings_cogs_account_id_finance_accounts_id_fk" FOREIGN KEY ("cogs_account_id") REFERENCES "public"."finance_accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inventory_valuation_settings" ADD CONSTRAINT "inventory_valuation_settings_adjustment_account_id_finance_accounts_id_fk" FOREIGN KEY ("adjustment_account_id") REFERENCES "public"."finance_accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inventory_valuation_settings" ADD CONSTRAINT "inventory_valuation_settings_price_variance_account_id_finance_accounts_id_fk" FOREIGN KEY ("price_variance_account_id") REFERENCES "public"."finance_accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inventory_valuation_settings" ADD CONSTRAINT "inventory_valuation_settings_opening_journal_id_finance_journals_id_fk" FOREIGN KEY ("opening_journal_id") REFERENCES "public"."finance_journals"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inventory_valuation_settings" ADD CONSTRAINT "inventory_valuation_settings_opened_by_app_users_id_fk" FOREIGN KEY ("opened_by") REFERENCES "public"."app_users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "inventory_valuation_movement_org" ON "inventory_valuation_movements" USING btree ("org_id");