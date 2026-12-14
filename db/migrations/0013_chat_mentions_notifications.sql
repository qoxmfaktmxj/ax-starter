ALTER TABLE "chat_members" ADD COLUMN "notification_mode" varchar(8) DEFAULT 'all' NOT NULL;--> statement-breakpoint
ALTER TABLE "chat_members" ADD COLUMN "notification_version" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "chat_messages" ADD COLUMN "mentioned_employee_ids" uuid[] DEFAULT '{}'::uuid[] NOT NULL;--> statement-breakpoint
ALTER TABLE "chat_members" ADD CONSTRAINT "chat_notification_mode_check" CHECK ("chat_members"."notification_mode" IN ('all','mentions','off'));