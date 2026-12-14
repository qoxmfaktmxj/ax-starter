CREATE TABLE "purchase_order_lines" (
	"order_id" uuid NOT NULL,
	"approval_id" uuid NOT NULL,
	"source_line_id" uuid NOT NULL,
	"quantity" integer NOT NULL,
	CONSTRAINT "purchase_order_lines_order_id_source_line_id_pk" PRIMARY KEY("order_id","source_line_id"),
	CONSTRAINT "order_qty_positive" CHECK ("purchase_order_lines"."quantity">0)
);
--> statement-breakpoint
CREATE TABLE "approval_policies" (
	"kind" text PRIMARY KEY NOT NULL,
	"revision" integer DEFAULT 0 NOT NULL,
	"version_id" uuid
);
--> statement-breakpoint
CREATE TABLE "approval_policy_steps" (
	"version_id" uuid NOT NULL,
	"ordinal" integer NOT NULL,
	"label" text NOT NULL,
	"source" text NOT NULL,
	"employee_id" uuid,
	CONSTRAINT "approval_policy_steps_version_id_ordinal_pk" PRIMARY KEY("version_id","ordinal"),
	CONSTRAINT "policy_step_source" CHECK (("approval_policy_steps"."source"='ORG_MANAGER_OF_APPLICANT' and "approval_policy_steps"."employee_id" is null) or ("approval_policy_steps"."source"='NAMED_EMPLOYEE' and "approval_policy_steps"."employee_id" is not null))
);
--> statement-breakpoint
CREATE TABLE "approval_policy_versions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"kind" text NOT NULL,
	"version" integer NOT NULL,
	"published_by" uuid,
	"published_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "approval_policy_versions_kind_version_unique" UNIQUE("kind","version"),
	CONSTRAINT "approval_policy_versions_kind_id_unique" UNIQUE("kind","id")
);
--> statement-breakpoint
CREATE TABLE "purchase_drafts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"owner_id" uuid NOT NULL,
	"lines" jsonb NOT NULL,
	"row_version" integer DEFAULT 1 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "purchase_items" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"code" text NOT NULL,
	"name" text NOT NULL,
	"unit" text NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	CONSTRAINT "purchase_items_code_unique" UNIQUE("code")
);
--> statement-breakpoint
CREATE TABLE "purchase_lines" (
	"approval_id" uuid NOT NULL,
	"source_line_id" uuid NOT NULL,
	"ordinal" integer NOT NULL,
	"item_id" uuid NOT NULL,
	"code" text NOT NULL,
	"name" text NOT NULL,
	"unit" text NOT NULL,
	"quantity" integer NOT NULL,
	CONSTRAINT "purchase_lines_approval_id_source_line_id_pk" PRIMARY KEY("approval_id","source_line_id"),
	CONSTRAINT "purchase_lines_approval_id_item_id_unique" UNIQUE("approval_id","item_id"),
	CONSTRAINT "purchase_qty_positive" CHECK ("purchase_lines"."quantity">0)
);
--> statement-breakpoint
CREATE TABLE "purchase_orders" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"number" bigserial NOT NULL,
	"approval_id" uuid NOT NULL,
	"supplier_id" uuid NOT NULL,
	"supplier" text NOT NULL,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "purchase_orders_number_unique" UNIQUE("number"),
	CONSTRAINT "purchase_orders_approval_id_id_unique" UNIQUE("approval_id","id")
);
--> statement-breakpoint
CREATE TABLE "purchase_submissions" (
	"approval_id" uuid PRIMARY KEY NOT NULL,
	"draft_id" uuid NOT NULL,
	CONSTRAINT "purchase_submissions_draft_id_unique" UNIQUE("draft_id")
);
--> statement-breakpoint
CREATE TABLE "purchase_suppliers" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"code" text NOT NULL,
	"name" text NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	CONSTRAINT "purchase_suppliers_code_unique" UNIQUE("code")
);
--> statement-breakpoint
ALTER TABLE "approval_requests" ADD COLUMN "policy_version_id" uuid;--> statement-breakpoint
ALTER TABLE "purchase_order_lines" ADD CONSTRAINT "order_lines_order_fk" FOREIGN KEY ("approval_id","order_id") REFERENCES "public"."purchase_orders"("approval_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "purchase_order_lines" ADD CONSTRAINT "order_lines_source_fk" FOREIGN KEY ("approval_id","source_line_id") REFERENCES "public"."purchase_lines"("approval_id","source_line_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "approval_policies" ADD CONSTRAINT "approval_policies_kind_version_id_approval_policy_versions_kind_id_fk" FOREIGN KEY ("kind","version_id") REFERENCES "public"."approval_policy_versions"("kind","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "approval_policy_steps" ADD CONSTRAINT "approval_policy_steps_version_id_approval_policy_versions_id_fk" FOREIGN KEY ("version_id") REFERENCES "public"."approval_policy_versions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "approval_policy_steps" ADD CONSTRAINT "approval_policy_steps_employee_id_employees_id_fk" FOREIGN KEY ("employee_id") REFERENCES "public"."employees"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "approval_policy_versions" ADD CONSTRAINT "approval_policy_versions_published_by_app_users_id_fk" FOREIGN KEY ("published_by") REFERENCES "public"."app_users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "purchase_drafts" ADD CONSTRAINT "purchase_drafts_owner_id_app_users_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."app_users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "purchase_lines" ADD CONSTRAINT "purchase_lines_approval_id_purchase_submissions_approval_id_fk" FOREIGN KEY ("approval_id") REFERENCES "public"."purchase_submissions"("approval_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "purchase_lines" ADD CONSTRAINT "purchase_lines_item_id_purchase_items_id_fk" FOREIGN KEY ("item_id") REFERENCES "public"."purchase_items"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "purchase_orders" ADD CONSTRAINT "purchase_orders_approval_id_purchase_submissions_approval_id_fk" FOREIGN KEY ("approval_id") REFERENCES "public"."purchase_submissions"("approval_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "purchase_orders" ADD CONSTRAINT "purchase_orders_supplier_id_purchase_suppliers_id_fk" FOREIGN KEY ("supplier_id") REFERENCES "public"."purchase_suppliers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "purchase_orders" ADD CONSTRAINT "purchase_orders_created_by_app_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."app_users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "purchase_submissions" ADD CONSTRAINT "purchase_submissions_approval_id_approval_requests_id_fk" FOREIGN KEY ("approval_id") REFERENCES "public"."approval_requests"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "purchase_submissions" ADD CONSTRAINT "purchase_submissions_draft_id_purchase_drafts_id_fk" FOREIGN KEY ("draft_id") REFERENCES "public"."purchase_drafts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "purchase_draft_owner" ON "purchase_drafts" USING btree ("owner_id","updated_at");--> statement-breakpoint
ALTER TABLE "approval_requests" ADD CONSTRAINT "approval_requests_policy_version_id_approval_policy_versions_id_fk" FOREIGN KEY ("policy_version_id") REFERENCES "public"."approval_policy_versions"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
INSERT INTO approval_policy_versions (kind,version)
SELECT 'education',1 FROM education_approval_settings WHERE id=1;
--> statement-breakpoint
INSERT INTO approval_policy_steps (version_id,ordinal,label,source,employee_id)
SELECT v.id,1,'조직 책임자','ORG_MANAGER_OF_APPLICANT',NULL FROM approval_policy_versions v WHERE v.kind='education'
UNION ALL
SELECT v.id,2,'교육 담당자','NAMED_EMPLOYEE',s.employee_id FROM approval_policy_versions v CROSS JOIN education_approval_settings s WHERE v.kind='education' AND s.id=1;
--> statement-breakpoint
INSERT INTO approval_policies (kind,revision,version_id)
SELECT 'education',coalesce(v.version,0),v.id FROM (SELECT 1) seed LEFT JOIN approval_policy_versions v ON v.kind='education'
WHERE EXISTS (SELECT 1 FROM app_users) OR v.id IS NOT NULL;
