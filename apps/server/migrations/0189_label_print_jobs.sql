CREATE TABLE "label_print_jobs" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"location_id" uuid NOT NULL,
	"created_by" uuid NOT NULL,
	"token_id" uuid,
	"mfa" boolean DEFAULT false NOT NULL,
	"test" boolean DEFAULT false NOT NULL,
	"copies" integer NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"total" integer NOT NULL,
	"targets" jsonb NOT NULL,
	"error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	CONSTRAINT "label_print_jobs_status_chk" CHECK ("status" IN ('queued', 'running', 'done', 'failed')),
	CONSTRAINT "label_print_jobs_copies_chk" CHECK (copies BETWEEN 1 AND 99),
	CONSTRAINT "label_print_jobs_total_chk" CHECK (total BETWEEN 0 AND 500),
	CONSTRAINT "label_print_jobs_targets_chk" CHECK (jsonb_typeof(targets) = 'array')
);
--> statement-breakpoint
ALTER TABLE "label_print_jobs" ADD CONSTRAINT "label_print_jobs_location_id_locations_id_fk" FOREIGN KEY ("location_id") REFERENCES "public"."locations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "label_print_jobs_location_idx" ON "label_print_jobs" USING btree ("location_id","created_at");