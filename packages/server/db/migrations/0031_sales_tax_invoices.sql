CREATE TABLE "sales_tax_invoices" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"number" bigserial NOT NULL,
	"invoice_id" uuid NOT NULL,
	"original_id" uuid,
	"reason" varchar(24),
	"credit_id" uuid,
	"status" varchar(16) DEFAULT 'DRAFT' NOT NULL,
	"issue_date" date NOT NULL,
	"supply_amount" numeric(18, 0) NOT NULL,
	"vat_amount" numeric(18, 0) NOT NULL,
	"total_amount" numeric(18, 0) NOT NULL,
	"buyer_registration_no" varchar(10) NOT NULL,
	"buyer_name" varchar(120) NOT NULL,
	"buyer_representative" varchar(30) NOT NULL,
	"buyer_address" varchar(150) DEFAULT '' NOT NULL,
	"approval_no" varchar(30) DEFAULT '' NOT NULL,
	"row_version" integer DEFAULT 1 NOT NULL,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "sales_tax_invoices_number_unique" UNIQUE("number"),
	CONSTRAINT "sales_tax_invoices_status_check" CHECK ("sales_tax_invoices"."status" in ('DRAFT', 'ISSUED', 'TRANSMITTED', 'CANCELLED')),
	CONSTRAINT "sales_tax_invoices_reason_check" CHECK (("sales_tax_invoices"."original_id" is null and "sales_tax_invoices"."reason" is null and "sales_tax_invoices"."supply_amount" > 0) or ("sales_tax_invoices"."original_id" is not null and "sales_tax_invoices"."reason" in ('RETURN', 'CONTRACT_CANCEL', 'PRICE_CHANGE', 'ERROR_CORRECTION'))),
	CONSTRAINT "sales_tax_invoices_credit_check" CHECK (("sales_tax_invoices"."credit_id" is not null) = ("sales_tax_invoices"."reason" is not null and "sales_tax_invoices"."reason" = 'RETURN')),
	CONSTRAINT "sales_tax_invoices_total_check" CHECK ("sales_tax_invoices"."total_amount" = "sales_tax_invoices"."supply_amount" + "sales_tax_invoices"."vat_amount"),
	CONSTRAINT "sales_tax_invoices_approval_check" CHECK ("sales_tax_invoices"."approval_no" = '' or "sales_tax_invoices"."status" = 'TRANSMITTED')
);
--> statement-breakpoint
ALTER TABLE "sales_tax_invoices" ADD CONSTRAINT "sales_tax_invoices_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sales_tax_invoices" ADD CONSTRAINT "sales_tax_invoices_credit_id_finance_customer_credits_id_fk" FOREIGN KEY ("credit_id") REFERENCES "public"."finance_customer_credits"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sales_tax_invoices" ADD CONSTRAINT "sales_tax_invoices_created_by_app_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."app_users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sales_tax_invoices" ADD CONSTRAINT "sales_tax_invoices_invoice_fk" FOREIGN KEY ("org_id","invoice_id") REFERENCES "public"."sales_documents"("org_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sales_tax_invoices" ADD CONSTRAINT "sales_tax_invoices_original_fk" FOREIGN KEY ("original_id") REFERENCES "public"."sales_tax_invoices"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "sales_tax_invoices_invoice_idx" ON "sales_tax_invoices" USING btree ("org_id","invoice_id");--> statement-breakpoint
CREATE INDEX "sales_tax_invoices_original_idx" ON "sales_tax_invoices" USING btree ("original_id");--> statement-breakpoint
CREATE UNIQUE INDEX "sales_tax_invoices_active_original_key" ON "sales_tax_invoices" USING btree ("invoice_id") WHERE "sales_tax_invoices"."original_id" is null and "sales_tax_invoices"."status" <> 'CANCELLED';--> statement-breakpoint
CREATE UNIQUE INDEX "sales_tax_invoices_active_credit_key" ON "sales_tax_invoices" USING btree ("credit_id") WHERE "sales_tax_invoices"."credit_id" is not null and "sales_tax_invoices"."status" <> 'CANCELLED';