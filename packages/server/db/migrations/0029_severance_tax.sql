ALTER TABLE "severance_cases" ADD COLUMN "settlement" jsonb;--> statement-breakpoint
ALTER TABLE "severance_cases" ADD COLUMN "journal_id" uuid;--> statement-breakpoint
ALTER TABLE "severance_cases" ADD COLUMN "settled_by" uuid;--> statement-breakpoint
ALTER TABLE "severance_cases" ADD COLUMN "settled_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "severance_cases" ADD CONSTRAINT "severance_cases_journal_id_finance_journals_id_fk" FOREIGN KEY ("journal_id") REFERENCES "public"."finance_journals"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "severance_cases" ADD CONSTRAINT "severance_cases_settled_by_app_users_id_fk" FOREIGN KEY ("settled_by") REFERENCES "public"."app_users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "severance_cases" ADD CONSTRAINT "severance_cases_journal_id_unique" UNIQUE("journal_id");--> statement-breakpoint
ALTER TABLE "severance_cases" ADD CONSTRAINT "severance_settlement_complete" CHECK (("severance_cases"."settled_at" is null) = ("severance_cases"."settled_by" is null) and ("severance_cases"."settled_at" is null) = ("severance_cases"."journal_id" is null) and ("severance_cases"."settled_at" is null) = ("severance_cases"."settlement" is null) and ("severance_cases"."settled_at" is null or "severance_cases"."finalized_at" is not null));