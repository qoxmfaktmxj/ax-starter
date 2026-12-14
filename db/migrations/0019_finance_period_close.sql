CREATE TABLE "finance_periods" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"month" varchar(7) NOT NULL,
	"evidence" jsonb NOT NULL,
	"reviewed_by" uuid NOT NULL,
	"reviewed_at" timestamp with time zone DEFAULT now() NOT NULL,
	"closed_by" uuid,
	"closed_at" timestamp with time zone,
	"row_version" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "finance_periods_month_unique" UNIQUE("month"),
	CONSTRAINT "finance_period_month" CHECK ("finance_periods"."month" ~ '^[0-9]{4}-(0[1-9]|1[0-2])$' and left("finance_periods"."month", 4) <> '0000'),
	CONSTRAINT "finance_period_closure" CHECK (("finance_periods"."closed_at" is null and "finance_periods"."closed_by" is null) or ("finance_periods"."closed_at" is not null and "finance_periods"."closed_by" is not null and "finance_periods"."closed_by" <> "finance_periods"."reviewed_by"))
);
--> statement-breakpoint
ALTER TABLE "finance_periods" ADD CONSTRAINT "finance_periods_reviewed_by_app_users_id_fk" FOREIGN KEY ("reviewed_by") REFERENCES "public"."app_users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "finance_periods" ADD CONSTRAINT "finance_periods_closed_by_app_users_id_fk" FOREIGN KEY ("closed_by") REFERENCES "public"."app_users"("id") ON DELETE no action ON UPDATE no action;