CREATE TABLE "day_work_closures" (
	"org_id" uuid NOT NULL,
	"employee_id" uuid NOT NULL,
	"month" text NOT NULL,
	"days" jsonb NOT NULL,
	"version" text NOT NULL,
	"closed_by" uuid NOT NULL,
	"closed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "day_work_closures_org_id_employee_id_month_pk" PRIMARY KEY("org_id","employee_id","month")
);
--> statement-breakpoint
CREATE TABLE "day_work_plans" (
	"id" uuid PRIMARY KEY NOT NULL,
	"employee_id" uuid NOT NULL,
	"org_id" uuid NOT NULL,
	"start_date" date NOT NULL,
	"end_date" date NOT NULL,
	"plan" jsonb NOT NULL,
	"assigned_by" uuid NOT NULL,
	CONSTRAINT "day_work_plan_range" CHECK ("day_work_plans"."start_date" <= "day_work_plans"."end_date")
);
--> statement-breakpoint
CREATE TABLE "punch_corrections" (
	"id" uuid PRIMARY KEY NOT NULL,
	"employee_id" uuid NOT NULL,
	"org_id" uuid NOT NULL,
	"day" date NOT NULL,
	"reason" text NOT NULL,
	"entries" jsonb NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"requested_by" uuid NOT NULL,
	"requested_at" timestamp with time zone DEFAULT now() NOT NULL,
	"decided_by" uuid,
	"decided_at" timestamp with time zone,
	CONSTRAINT "correction_status" CHECK ("punch_corrections"."status" in ('pending','approved','rejected'))
);
--> statement-breakpoint
ALTER TABLE "attendance_punches" ADD COLUMN "correction_id" uuid;--> statement-breakpoint
ALTER TABLE "day_work_closures" ADD CONSTRAINT "day_work_closures_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "day_work_closures" ADD CONSTRAINT "day_work_closures_employee_id_employees_id_fk" FOREIGN KEY ("employee_id") REFERENCES "public"."employees"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "day_work_closures" ADD CONSTRAINT "day_work_closures_closed_by_app_users_id_fk" FOREIGN KEY ("closed_by") REFERENCES "public"."app_users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "day_work_plans" ADD CONSTRAINT "day_work_plans_employee_id_employees_id_fk" FOREIGN KEY ("employee_id") REFERENCES "public"."employees"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "day_work_plans" ADD CONSTRAINT "day_work_plans_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "day_work_plans" ADD CONSTRAINT "day_work_plans_assigned_by_app_users_id_fk" FOREIGN KEY ("assigned_by") REFERENCES "public"."app_users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "punch_corrections" ADD CONSTRAINT "punch_corrections_employee_id_employees_id_fk" FOREIGN KEY ("employee_id") REFERENCES "public"."employees"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "punch_corrections" ADD CONSTRAINT "punch_corrections_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "punch_corrections" ADD CONSTRAINT "punch_corrections_requested_by_app_users_id_fk" FOREIGN KEY ("requested_by") REFERENCES "public"."app_users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "punch_corrections" ADD CONSTRAINT "punch_corrections_decided_by_app_users_id_fk" FOREIGN KEY ("decided_by") REFERENCES "public"."app_users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "day_work_plan_period" ON "day_work_plans" USING btree ("employee_id","start_date","end_date");--> statement-breakpoint
CREATE INDEX "correction_period" ON "punch_corrections" USING btree ("employee_id","day");--> statement-breakpoint
CREATE UNIQUE INDEX "correction_one_pending_day" ON "punch_corrections" USING btree ("employee_id","day") WHERE "punch_corrections"."status"='pending';--> statement-breakpoint
ALTER TABLE "attendance_punches" ADD CONSTRAINT "attendance_punches_correction_id_punch_corrections_id_fk" FOREIGN KEY ("correction_id") REFERENCES "public"."punch_corrections"("id") ON DELETE no action ON UPDATE no action;