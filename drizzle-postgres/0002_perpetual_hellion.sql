CREATE TABLE "sessions" (
	"token_hash" text PRIMARY KEY NOT NULL,
	"user_id" integer NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"revoked_at" timestamp with time zone,
	"ip_hash" text,
	"user_agent" text
);
--> statement-breakpoint
DROP INDEX "users_email_uidx";--> statement-breakpoint
ALTER TABLE "company_members" ADD COLUMN "status" text DEFAULT 'active' NOT NULL;--> statement-breakpoint
ALTER TABLE "company_members" ADD COLUMN "updated_at" timestamp with time zone DEFAULT now() NOT NULL;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "password_hash" text;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "must_change_password" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "failed_login_attempts" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "locked_until" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "password_changed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "global_role" text DEFAULT 'user' NOT NULL;--> statement-breakpoint
ALTER TABLE "sessions" ADD CONSTRAINT "sessions_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "sessions_user_idx" ON "sessions" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "sessions_expires_idx" ON "sessions" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "company_members_user_status_idx" ON "company_members" USING btree ("user_id","status");--> statement-breakpoint
CREATE UNIQUE INDEX "users_email_uidx" ON "users" USING btree ("email") WHERE "users"."email" IS NOT NULL AND "users"."email" <> '';--> statement-breakpoint
ALTER TABLE "company_members" ADD CONSTRAINT "company_members_role_check" CHECK ("company_members"."role" IN ('owner','admin','finance','operator','auditor','viewer'));--> statement-breakpoint
ALTER TABLE "company_members" ADD CONSTRAINT "company_members_status_check" CHECK ("company_members"."status" IN ('active','inactive'));--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_must_change_password_check" CHECK ("users"."must_change_password" IN (0, 1));--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_failed_login_attempts_check" CHECK ("users"."failed_login_attempts" >= 0);--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_global_role_check" CHECK ("users"."global_role" IN ('user','platform_admin'));