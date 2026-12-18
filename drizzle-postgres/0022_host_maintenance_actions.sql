CREATE TABLE "maintenance_action_plans" (
	"id" text PRIMARY KEY NOT NULL,
	"company_id" integer NOT NULL,
	"actor_user_id" integer NOT NULL,
	"action" text NOT NULL,
	"status" text DEFAULT 'prepared' NOT NULL,
	"idempotency_key" text NOT NULL,
	"snapshot_hash" text NOT NULL,
	"finding_codes_json" text DEFAULT '[]' NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"broker_job_id" text,
	"result_code" text DEFAULT '' NOT NULL,
	"queued_at" timestamp with time zone,
	"completed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "maintenance_action_plans_id_check" CHECK ("maintenance_action_plans"."id" ~ '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'),
	CONSTRAINT "maintenance_action_plans_action_check" CHECK ("maintenance_action_plans"."action" IN ('diagnostics.export','dns.flush','stack.start','stack.restart')),
	CONSTRAINT "maintenance_action_plans_status_check" CHECK ("maintenance_action_plans"."status" IN ('prepared','queued','dispatch_failed','completed','failed','expired')),
	CONSTRAINT "maintenance_action_plans_idempotency_check" CHECK ("maintenance_action_plans"."idempotency_key" ~ '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'),
	CONSTRAINT "maintenance_action_plans_snapshot_hash_check" CHECK ("maintenance_action_plans"."snapshot_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "maintenance_action_plans_job_id_check" CHECK ("maintenance_action_plans"."broker_job_id" IS NULL OR "maintenance_action_plans"."broker_job_id" ~ '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'),
	CONSTRAINT "maintenance_action_plans_result_code_check" CHECK ("maintenance_action_plans"."result_code" = '' OR "maintenance_action_plans"."result_code" ~ '^[a-z0-9_]{1,64}$'),
	CONSTRAINT "maintenance_action_plans_finding_codes_check" CHECK (char_length("maintenance_action_plans"."finding_codes_json") BETWEEN 2 AND 4000),
	CONSTRAINT "maintenance_action_plans_expiry_check" CHECK ("maintenance_action_plans"."expires_at" > "maintenance_action_plans"."created_at"),
	CONSTRAINT "maintenance_action_plans_state_check" CHECK ((
		"maintenance_action_plans"."status" IN ('prepared','expired')
		AND "maintenance_action_plans"."broker_job_id" IS NULL
		AND "maintenance_action_plans"."queued_at" IS NULL
		AND "maintenance_action_plans"."completed_at" IS NULL
		AND "maintenance_action_plans"."result_code" = ''
	) OR (
		"maintenance_action_plans"."status" = 'queued'
		AND "maintenance_action_plans"."broker_job_id" IS NOT NULL
		AND "maintenance_action_plans"."queued_at" IS NOT NULL
		AND "maintenance_action_plans"."completed_at" IS NULL
		AND "maintenance_action_plans"."result_code" = ''
	) OR (
		"maintenance_action_plans"."status" = 'dispatch_failed'
		AND "maintenance_action_plans"."broker_job_id" IS NOT NULL
		AND "maintenance_action_plans"."queued_at" IS NOT NULL
		AND "maintenance_action_plans"."completed_at" IS NULL
		AND "maintenance_action_plans"."result_code" <> ''
	) OR (
		"maintenance_action_plans"."status" IN ('completed','failed')
		AND "maintenance_action_plans"."broker_job_id" IS NOT NULL
		AND "maintenance_action_plans"."queued_at" IS NOT NULL
		AND "maintenance_action_plans"."completed_at" IS NOT NULL
		AND "maintenance_action_plans"."result_code" <> ''
	))
);
--> statement-breakpoint
ALTER TABLE "maintenance_action_plans" ADD CONSTRAINT "maintenance_action_plans_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "maintenance_action_plans" ADD CONSTRAINT "maintenance_action_plans_actor_user_id_users_id_fk" FOREIGN KEY ("actor_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
CREATE UNIQUE INDEX "maintenance_action_plans_actor_idempotency_uidx" ON "maintenance_action_plans" USING btree ("company_id","actor_user_id","idempotency_key");
--> statement-breakpoint
CREATE INDEX "maintenance_action_plans_company_status_idx" ON "maintenance_action_plans" USING btree ("company_id","status","created_at");
--> statement-breakpoint
CREATE INDEX "maintenance_action_plans_global_restart_idx" ON "maintenance_action_plans" USING btree ("action","status","queued_at");
