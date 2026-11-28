CREATE TABLE "purchase_receipts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"order_id" uuid NOT NULL,
	"source_line_id" uuid NOT NULL,
	"quantity" integer NOT NULL,
	"location" text NOT NULL,
	"received_by" uuid NOT NULL,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "receipt_quantity_positive" CHECK ("purchase_receipts"."quantity" > 0)
);
--> statement-breakpoint
ALTER TABLE "purchase_orders" ADD COLUMN "confirmed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "purchase_receipts" ADD CONSTRAINT "purchase_receipts_received_by_app_users_id_fk" FOREIGN KEY ("received_by") REFERENCES "public"."app_users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "purchase_receipts" ADD CONSTRAINT "purchase_receipts_order_id_source_line_id_purchase_order_lines_order_id_source_line_id_fk" FOREIGN KEY ("order_id","source_line_id") REFERENCES "public"."purchase_order_lines"("order_id","source_line_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "purchase_receipts_order_line_idx" ON "purchase_receipts" USING btree ("order_id","source_line_id");