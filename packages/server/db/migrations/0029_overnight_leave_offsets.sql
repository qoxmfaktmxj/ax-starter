ALTER TABLE "leave_requests" ADD COLUMN "start_day_offset" smallint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "leave_requests" ADD COLUMN "end_day_offset" smallint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "leave_requests" ADD CONSTRAINT "leave_request_day_offsets" CHECK ("leave_requests"."start_day_offset" in (0, 1) and "leave_requests"."end_day_offset" in (0, 1));