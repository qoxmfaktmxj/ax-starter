CREATE TABLE "purchase_debit_notes" (
	"id" uuid PRIMARY KEY NOT NULL,
	"return_id" uuid NOT NULL,
	"invoice_id" uuid NOT NULL,
	"quantity" integer NOT NULL,
	"unit_price" numeric(16, 0) NOT NULL,
	"amount" numeric(16, 0) NOT NULL,
	"applied" numeric(16, 0) NOT NULL,
	CONSTRAINT "purchase_debit_notes_return_id_unique" UNIQUE("return_id"),
	CONSTRAINT "purchase_debit_notes_amounts" CHECK ("purchase_debit_notes"."quantity" > 0 and "purchase_debit_notes"."amount" > 0 and "purchase_debit_notes"."applied" >= 0 and "purchase_debit_notes"."applied" <= "purchase_debit_notes"."amount")
);
--> statement-breakpoint
CREATE TABLE "purchase_returns" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"number" bigserial NOT NULL,
	"org_id" uuid NOT NULL,
	"receipt_id" uuid NOT NULL,
	"item_id" uuid NOT NULL,
	"warehouse_id" uuid NOT NULL,
	"stock_entry_id" uuid NOT NULL,
	"invoice_id" uuid,
	"quantity" integer NOT NULL,
	"cost" numeric(24, 0),
	"reason" text NOT NULL,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "purchase_returns_number_unique" UNIQUE("number"),
	CONSTRAINT "purchase_returns_stock_entry_id_unique" UNIQUE("stock_entry_id"),
	CONSTRAINT "purchase_returns_quantity" CHECK ("purchase_returns"."quantity" > 0),
	CONSTRAINT "purchase_returns_cost" CHECK ("purchase_returns"."cost" is null or "purchase_returns"."cost" >= 0)
);
--> statement-breakpoint
CREATE TABLE "purchase_rfq_quotes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"rfq_id" uuid NOT NULL,
	"supplier_id" uuid NOT NULL,
	"valid_until" date NOT NULL,
	"lines" jsonb NOT NULL,
	"total" numeric(16, 0) NOT NULL,
	"recorded_by" uuid NOT NULL,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "purchase_rfq_quotes_supplier" UNIQUE("rfq_id","supplier_id"),
	CONSTRAINT "purchase_rfq_quotes_total" CHECK ("purchase_rfq_quotes"."total" > 0)
);
--> statement-breakpoint
CREATE TABLE "purchase_rfq_suppliers" (
	"rfq_id" uuid NOT NULL,
	"supplier_id" uuid NOT NULL,
	CONSTRAINT "purchase_rfq_suppliers_rfq_id_supplier_id_pk" PRIMARY KEY("rfq_id","supplier_id")
);
--> statement-breakpoint
CREATE TABLE "purchase_rfqs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"number" bigserial NOT NULL,
	"approval_id" uuid NOT NULL,
	"lines" jsonb NOT NULL,
	"status" text DEFAULT 'OPEN' NOT NULL,
	"selected_quote_id" uuid,
	"selection_reason" text,
	"order_id" uuid,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"row_version" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "purchase_rfqs_number_unique" UNIQUE("number"),
	CONSTRAINT "purchase_rfqs_order_id_unique" UNIQUE("order_id"),
	CONSTRAINT "purchase_rfqs_status" CHECK (("purchase_rfqs"."status" = 'OPEN' and "purchase_rfqs"."selected_quote_id" is null and "purchase_rfqs"."order_id" is null) or ("purchase_rfqs"."status" = 'SELECTED' and "purchase_rfqs"."selected_quote_id" is not null and "purchase_rfqs"."order_id" is null) or ("purchase_rfqs"."status" = 'ORDERED' and "purchase_rfqs"."selected_quote_id" is not null and "purchase_rfqs"."order_id" is not null))
);
--> statement-breakpoint
ALTER TABLE "finance_open_items" DROP CONSTRAINT "finance_open_item_amount";--> statement-breakpoint
ALTER TABLE "purchase_debit_notes" ADD CONSTRAINT "purchase_debit_notes_id_finance_journals_id_fk" FOREIGN KEY ("id") REFERENCES "public"."finance_journals"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "purchase_debit_notes" ADD CONSTRAINT "purchase_debit_notes_return_id_purchase_returns_id_fk" FOREIGN KEY ("return_id") REFERENCES "public"."purchase_returns"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "purchase_debit_notes" ADD CONSTRAINT "purchase_debit_notes_invoice_id_finance_open_items_id_fk" FOREIGN KEY ("invoice_id") REFERENCES "public"."finance_open_items"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "purchase_returns" ADD CONSTRAINT "purchase_returns_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "purchase_returns" ADD CONSTRAINT "purchase_returns_receipt_id_purchase_receipts_id_fk" FOREIGN KEY ("receipt_id") REFERENCES "public"."purchase_receipts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "purchase_returns" ADD CONSTRAINT "purchase_returns_item_id_manufacturing_items_id_fk" FOREIGN KEY ("item_id") REFERENCES "public"."manufacturing_items"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "purchase_returns" ADD CONSTRAINT "purchase_returns_warehouse_id_manufacturing_warehouses_id_fk" FOREIGN KEY ("warehouse_id") REFERENCES "public"."manufacturing_warehouses"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "purchase_returns" ADD CONSTRAINT "purchase_returns_stock_entry_id_stock_entries_id_fk" FOREIGN KEY ("stock_entry_id") REFERENCES "public"."stock_entries"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "purchase_returns" ADD CONSTRAINT "purchase_returns_invoice_id_finance_open_items_id_fk" FOREIGN KEY ("invoice_id") REFERENCES "public"."finance_open_items"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "purchase_returns" ADD CONSTRAINT "purchase_returns_created_by_app_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."app_users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "purchase_rfq_quotes" ADD CONSTRAINT "purchase_rfq_quotes_recorded_by_app_users_id_fk" FOREIGN KEY ("recorded_by") REFERENCES "public"."app_users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "purchase_rfq_quotes" ADD CONSTRAINT "purchase_rfq_quotes_invited_fk" FOREIGN KEY ("rfq_id","supplier_id") REFERENCES "public"."purchase_rfq_suppliers"("rfq_id","supplier_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "purchase_rfq_suppliers" ADD CONSTRAINT "purchase_rfq_suppliers_rfq_id_purchase_rfqs_id_fk" FOREIGN KEY ("rfq_id") REFERENCES "public"."purchase_rfqs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "purchase_rfq_suppliers" ADD CONSTRAINT "purchase_rfq_suppliers_supplier_id_purchase_suppliers_id_fk" FOREIGN KEY ("supplier_id") REFERENCES "public"."purchase_suppliers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "purchase_rfqs" ADD CONSTRAINT "purchase_rfqs_approval_id_purchase_submissions_approval_id_fk" FOREIGN KEY ("approval_id") REFERENCES "public"."purchase_submissions"("approval_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "purchase_rfqs" ADD CONSTRAINT "purchase_rfqs_selected_quote_id_purchase_rfq_quotes_id_fk" FOREIGN KEY ("selected_quote_id") REFERENCES "public"."purchase_rfq_quotes"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "purchase_rfqs" ADD CONSTRAINT "purchase_rfqs_order_id_purchase_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."purchase_orders"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "purchase_rfqs" ADD CONSTRAINT "purchase_rfqs_created_by_app_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."app_users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "purchase_debit_notes_invoice_idx" ON "purchase_debit_notes" USING btree ("invoice_id");--> statement-breakpoint
CREATE INDEX "purchase_returns_receipt_idx" ON "purchase_returns" USING btree ("receipt_id");--> statement-breakpoint
CREATE INDEX "purchase_rfqs_approval_idx" ON "purchase_rfqs" USING btree ("approval_id");--> statement-breakpoint
ALTER TABLE "finance_open_items" ADD CONSTRAINT "finance_open_item_amount" CHECK ("finance_open_items"."amount" > 0 and "finance_open_items"."paid" >= 0 and "finance_open_items"."credited" >= 0 and "finance_open_items"."paid" + "finance_open_items"."credited" <= "finance_open_items"."amount");