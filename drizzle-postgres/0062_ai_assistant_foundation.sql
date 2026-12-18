CREATE TABLE "ai_conversations" (
	"id" text PRIMARY KEY NOT NULL,
	"company_id" integer NOT NULL,
	"user_id" integer NOT NULL,
	"title" text NOT NULL,
	"pending_json" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ai_conversations_title_check" CHECK (char_length("ai_conversations"."title") BETWEEN 1 AND 80),
	CONSTRAINT "ai_conversations_pending_check" CHECK ("ai_conversations"."pending_json" IS NULL OR jsonb_typeof("ai_conversations"."pending_json") = 'object')
);
--> statement-breakpoint
CREATE TABLE "ai_tasks" (
	"id" text PRIMARY KEY NOT NULL,
	"conversation_id" text NOT NULL,
	"company_id" integer NOT NULL,
	"user_id" integer NOT NULL,
	"request_id" text NOT NULL,
	"fingerprint" text NOT NULL,
	"input" text NOT NULL,
	"module" text DEFAULT '' NOT NULL,
	"status" text DEFAULT 'running' NOT NULL,
	"result_json" jsonb,
	"lease_until" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ai_tasks_status_check" CHECK ("ai_tasks"."status" IN ('running','completed','needs_input','unsupported','failed')),
	CONSTRAINT "ai_tasks_input_check" CHECK (char_length("ai_tasks"."input") <= 2000 AND char_length("ai_tasks"."module") <= 80),
	CONSTRAINT "ai_tasks_result_check" CHECK (("ai_tasks"."status" = 'running' AND "ai_tasks"."result_json" IS NULL) OR ("ai_tasks"."status" <> 'running' AND jsonb_typeof("ai_tasks"."result_json") = 'object' AND "ai_tasks"."result_json" IS NOT NULL))
);
--> statement-breakpoint
ALTER TABLE "ai_conversations" ADD CONSTRAINT "ai_conversations_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai_conversations" ADD CONSTRAINT "ai_conversations_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai_conversations" ADD CONSTRAINT "ai_conversations_member_fk" FOREIGN KEY ("company_id","user_id") REFERENCES "public"."company_members"("company_id","user_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "ai_conversations_scope_uidx" ON "ai_conversations" USING btree ("id","company_id","user_id");--> statement-breakpoint
ALTER TABLE "ai_tasks" ADD CONSTRAINT "ai_tasks_conversation_scope_fk" FOREIGN KEY ("conversation_id","company_id","user_id") REFERENCES "public"."ai_conversations"("id","company_id","user_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "ai_conversations_list_idx" ON "ai_conversations" USING btree ("company_id","user_id","updated_at" DESC NULLS LAST);--> statement-breakpoint
CREATE UNIQUE INDEX "ai_tasks_request_uidx" ON "ai_tasks" USING btree ("conversation_id","request_id");--> statement-breakpoint
CREATE UNIQUE INDEX "ai_tasks_one_running_uidx" ON "ai_tasks" USING btree ("conversation_id") WHERE "ai_tasks"."status" = 'running';--> statement-breakpoint
CREATE INDEX "ai_tasks_history_idx" ON "ai_tasks" USING btree ("conversation_id","created_at","id");
