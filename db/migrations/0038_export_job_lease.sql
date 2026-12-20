CREATE TABLE "export_switch" (
	"owner" varchar(10) NOT NULL
);
--> statement-breakpoint
INSERT INTO "export_switch" ("owner") VALUES ('node');--> statement-breakpoint
CREATE FUNCTION export_owner() RETURNS varchar(10) LANGUAGE sql VOLATILE AS $$ SELECT "owner" FROM "export_switch" LIMIT 1 $$;--> statement-breakpoint
ALTER TABLE "export_jobs" ADD COLUMN "attempts" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "export_jobs" ADD COLUMN "next_run_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "export_jobs" ADD COLUMN "lease_until" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "export_jobs" ADD COLUMN "lease_token" uuid;--> statement-breakpoint
ALTER TABLE "export_jobs" ADD COLUMN "artifact_reserved_id" uuid;--> statement-breakpoint
ALTER TABLE "export_jobs" ADD COLUMN "artifact_object_key" varchar(100);--> statement-breakpoint
ALTER TABLE "export_jobs" ADD COLUMN "owner" varchar(10) DEFAULT export_owner() NOT NULL;--> statement-breakpoint
UPDATE "export_jobs" SET "attempts" = 4 WHERE "status" IN ('SUCCEEDED', 'DENIED');--> statement-breakpoint
DO $$
BEGIN
  IF to_regclass('pgboss.job') IS NULL THEN
    UPDATE "export_jobs" SET "attempts" = 4 WHERE "status" = 'FAILED';
  ELSE
    EXECUTE $q$
      UPDATE "export_jobs" e SET "attempts" = 4
      WHERE e."status" = 'FAILED'
        AND NOT EXISTS (
          SELECT 1 FROM pgboss.job j
          WHERE j.name = 'employee-export'
            AND j.state::text IN ('created', 'retry', 'active')
            AND j.data->>'exportJobId' = e.id::text
        )
    $q$;
  END IF;
END $$;
