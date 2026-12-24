-- MES 기준정보, 배포한 작업과 덧붙이기 전용 현장 기록.
CREATE TABLE "mes_processes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL REFERENCES "organizations"("id"),
	"code" text NOT NULL,
	"name" text NOT NULL,
	"setup_minutes" integer NOT NULL,
	"cycle_seconds" numeric(18, 6) NOT NULL,
	"instruction" text NOT NULL,
	"active" boolean NOT NULL,
	"row_version" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "mes_processes_org_id_code_unique" UNIQUE("org_id","code"),
	CONSTRAINT "mes_process_times" CHECK ("setup_minutes" >= 0 and "cycle_seconds" > 0)
);
--> statement-breakpoint
CREATE TABLE "mes_shifts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL REFERENCES "organizations"("id"),
	"code" text NOT NULL,
	"name" text NOT NULL,
	"starts_at" time NOT NULL,
	"ends_at" time NOT NULL,
	"break_starts_at" time,
	"break_ends_at" time,
	"weekdays" integer[] NOT NULL,
	"active" boolean NOT NULL,
	"row_version" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "mes_shifts_org_id_code_unique" UNIQUE("org_id","code"),
	CONSTRAINT "mes_shift_break" CHECK (("break_starts_at" is null) = ("break_ends_at" is null)),
	CONSTRAINT "mes_shift_weekdays" CHECK (cardinality("weekdays") > 0 and "weekdays" <@ ARRAY[1, 2, 3, 4, 5, 6, 7])
);
--> statement-breakpoint
CREATE TABLE "mes_reasons" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL REFERENCES "organizations"("id"),
	"kind" text NOT NULL,
	"code" text NOT NULL,
	"name" text NOT NULL,
	"loss" text,
	"active" boolean NOT NULL,
	"row_version" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "mes_reasons_org_id_kind_code_unique" UNIQUE("org_id","kind","code"),
	CONSTRAINT "mes_reason_kind" CHECK ("kind" in ('DEFECT', 'STOP') and ("kind" = 'STOP') = ("loss" is not null)),
	CONSTRAINT "mes_reason_loss" CHECK ("loss" in ('PLANNED', 'BREAKDOWN', 'SETUP', 'WAIT'))
);
--> statement-breakpoint
CREATE TABLE "mes_equipment" (
	"equipment_id" uuid PRIMARY KEY NOT NULL REFERENCES "maintenance_equipment"("id"),
	"work_center_id" uuid NOT NULL REFERENCES "manufacturing_work_centers"("id")
);
--> statement-breakpoint
CREATE TABLE "mes_lot_rules" (
	"item_id" uuid PRIMARY KEY NOT NULL REFERENCES "manufacturing_items"("id"),
	"prefix" text NOT NULL,
	"period" text NOT NULL,
	"digits" integer NOT NULL,
	"shelf_life_days" integer,
	"row_version" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "mes_lot_rule_format" CHECK ("period" in ('DAY', 'MONTH', 'YEAR') and "digits" between 2 and 6 and "shelf_life_days" > 0)
);
--> statement-breakpoint
CREATE TABLE "mes_work_standards" (
	"routing_id" uuid PRIMARY KEY NOT NULL REFERENCES "manufacturing_routings"("id"),
	"steps" jsonb NOT NULL,
	"row_version" integer DEFAULT 1 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "mes_orders" (
	"order_id" uuid PRIMARY KEY NOT NULL REFERENCES "manufacturing_orders"("id"),
	"item_id" uuid NOT NULL REFERENCES "manufacturing_items"("id"),
	"lot_code" text NOT NULL,
	"due_on" date,
	"shelf_life_days" integer,
	"row_version" integer DEFAULT 1 NOT NULL,
	"released_by" uuid NOT NULL REFERENCES "app_users"("id"),
	"released_at" timestamp with time zone NOT NULL,
	"closed_at" timestamp with time zone,
	"entry_id" uuid REFERENCES "stock_entries"("id"),
	CONSTRAINT "mes_orders_item_id_lot_code_unique" UNIQUE("item_id","lot_code"),
	CONSTRAINT "mes_order_entry" CHECK ("entry_id" is null or "closed_at" is not null)
);
--> statement-breakpoint
CREATE TABLE "mes_operations" (
	"job_card_id" uuid PRIMARY KEY NOT NULL REFERENCES "manufacturing_job_cards"("id"),
	"order_id" uuid NOT NULL REFERENCES "mes_orders"("order_id"),
	"process_id" uuid NOT NULL REFERENCES "mes_processes"("id"),
	"setup_minutes" integer NOT NULL,
	"cycle_seconds" numeric(18, 6) NOT NULL,
	"instruction" text NOT NULL,
	"material_ids" uuid[] NOT NULL,
	"state" text DEFAULT 'WAITING' NOT NULL,
	"equipment_id" uuid REFERENCES "maintenance_equipment"("id"),
	CONSTRAINT "mes_operation_state" CHECK ("state" in ('WAITING', 'RUNNING', 'STOPPED', 'DONE')),
	CONSTRAINT "mes_operation_times" CHECK ("setup_minutes" >= 0 and "cycle_seconds" > 0)
);
--> statement-breakpoint
CREATE TABLE "mes_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"sequence" bigint GENERATED ALWAYS AS IDENTITY NOT NULL,
	"operation_id" uuid NOT NULL REFERENCES "mes_operations"("job_card_id"),
	"kind" text NOT NULL,
	"at" timestamp with time zone NOT NULL,
	"actor_id" uuid NOT NULL REFERENCES "app_users"("id"),
	"worker_id" uuid REFERENCES "employees"("id"),
	"equipment_id" uuid REFERENCES "maintenance_equipment"("id"),
	"good" numeric(24, 6) DEFAULT 0 NOT NULL,
	"scrap" numeric(24, 6) DEFAULT 0 NOT NULL,
	"reason_id" uuid REFERENCES "mes_reasons"("id"),
	"item_id" uuid REFERENCES "manufacturing_items"("id"),
	"lot_id" uuid REFERENCES "inventory_lots"("id"),
	"quantity" numeric(24, 6) DEFAULT 0 NOT NULL,
	"voids_id" uuid REFERENCES "mes_events"("id"),
	"note" text DEFAULT '' NOT NULL,
	CONSTRAINT "mes_events_voids_id_unique" UNIQUE("voids_id"),
	CONSTRAINT "mes_event_kind" CHECK ("kind" in ('START', 'FEED', 'REPORT', 'STOP', 'RESUME', 'COMPLETE', 'VOID')),
	CONSTRAINT "mes_event_void" CHECK (("kind" = 'VOID') = ("voids_id" is not null)),
	CONSTRAINT "mes_event_feed" CHECK (("kind" = 'FEED') = ("quantity" > 0) and ("kind" = 'FEED') = ("item_id" is not null) and ("item_id" is null) = ("lot_id" is null)),
	CONSTRAINT "mes_event_report" CHECK ("good" >= 0 and "scrap" >= 0 and ("kind" = 'REPORT') = ("good" + "scrap" > 0)),
	CONSTRAINT "mes_event_reason" CHECK (("reason_id" is not null) = ("kind" = 'STOP' or "scrap" > 0))
);
--> statement-breakpoint
CREATE INDEX "mes_order_open" ON "mes_orders" USING btree ("order_id") WHERE "closed_at" is null;--> statement-breakpoint
CREATE INDEX "mes_operation_order" ON "mes_operations" USING btree ("order_id");--> statement-breakpoint
CREATE UNIQUE INDEX "mes_operation_running_equipment" ON "mes_operations" USING btree ("equipment_id") WHERE "state" = 'RUNNING';--> statement-breakpoint
CREATE INDEX "mes_event_operation" ON "mes_events" USING btree ("operation_id","at","sequence");--> statement-breakpoint
CREATE INDEX "mes_event_equipment" ON "mes_events" USING btree ("equipment_id","at");--> statement-breakpoint
CREATE INDEX "mes_event_lot" ON "mes_events" USING btree ("lot_id") WHERE "lot_id" is not null;--> statement-breakpoint
CREATE INDEX "mes_event_defect" ON "mes_events" USING btree ("at") WHERE "scrap" > 0;--> statement-breakpoint
CREATE FUNCTION reject_mes_event_changes() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'mes_events is append-only';
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint
CREATE TRIGGER mes_events_append_only
BEFORE UPDATE OR DELETE ON "mes_events"
FOR EACH ROW EXECUTE FUNCTION reject_mes_event_changes();
--> statement-breakpoint
-- 취소하지 않은 기록. 수량, 투입과 효율은 모두 이 보기에서 계산한다.
CREATE VIEW "mes_live_events" AS
SELECT e.* FROM "mes_events" e
WHERE e."kind" <> 'VOID' AND NOT EXISTS (SELECT 1 FROM "mes_events" v WHERE v."voids_id" = e."id");
