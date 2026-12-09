CREATE TYPE "public"."recruitment_stage" AS ENUM('APPLIED', 'INTERVIEW', 'PASSED', 'REJECTED', 'HIRED');--> statement-breakpoint
CREATE TABLE "recruitment_candidates" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"posting_id" uuid NOT NULL,
	"name" varchar(80) NOT NULL,
	"email" varchar(254) NOT NULL,
	"stage" "recruitment_stage" DEFAULT 'APPLIED' NOT NULL,
	"interview_at" timestamp with time zone,
	"employee_id" uuid,
	"hire_date" date,
	"row_version" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "recruitment_candidates_employee_id_unique" UNIQUE("employee_id"),
	CONSTRAINT "recruitment_candidate_posting_email_key" UNIQUE("posting_id","email")
);
--> statement-breakpoint
CREATE TABLE "recruitment_postings" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"code" varchar(20) NOT NULL,
	"title" varchar(100) NOT NULL,
	"position" varchar(50) NOT NULL,
	"org_id" uuid NOT NULL,
	"is_open" boolean DEFAULT true NOT NULL,
	"row_version" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "recruitment_postings_code_unique" UNIQUE("code")
);
--> statement-breakpoint
ALTER TABLE "recruitment_candidates" ADD CONSTRAINT "recruitment_candidates_posting_id_recruitment_postings_id_fk" FOREIGN KEY ("posting_id") REFERENCES "public"."recruitment_postings"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "recruitment_candidates" ADD CONSTRAINT "recruitment_candidates_employee_id_employees_id_fk" FOREIGN KEY ("employee_id") REFERENCES "public"."employees"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "recruitment_postings" ADD CONSTRAINT "recruitment_postings_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "recruitment_candidate_hired_email_key" ON "recruitment_candidates" USING btree ("email") WHERE "recruitment_candidates"."employee_id" is not null;--> statement-breakpoint
CREATE INDEX "recruitment_candidate_posting_date_idx" ON "recruitment_candidates" USING btree ("posting_id","created_at" DESC NULLS LAST,"id" DESC NULLS LAST);