-- Keep legacy file receivers scoped to intake. Preserve encrypted credentials in place.
CREATE UNIQUE INDEX "service_configs_company_identity_uidx" ON "service_configs" ("company_id","id");
--> statement-breakpoint
CREATE TABLE "ai_service_routes" (
  "company_id" integer PRIMARY KEY REFERENCES "companies" ("id"),
  "default_id" integer,
  "intake_id" integer,
  "assistant_id" integer,
  "revision" integer NOT NULL DEFAULT 1,
  "updated_at" timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT "ai_routes_default_fk" FOREIGN KEY ("company_id","default_id") REFERENCES "service_configs" ("company_id","id"),
  CONSTRAINT "ai_routes_intake_fk" FOREIGN KEY ("company_id","intake_id") REFERENCES "service_configs" ("company_id","id"),
  CONSTRAINT "ai_routes_assistant_fk" FOREIGN KEY ("company_id","assistant_id") REFERENCES "service_configs" ("company_id","id")
);
--> statement-breakpoint
INSERT INTO "ai_service_routes" ("company_id","default_id","intake_id")
SELECT "company_id", CASE WHEN "protocol"='openai_compatible' THEN "id" END, CASE WHEN "protocol"='multipart_json' THEN "id" END
FROM "service_configs" WHERE "service_type" = 'vision_ai' AND "enabled" = 1 AND "status" <> 'archived';
--> statement-breakpoint
DROP INDEX "service_configs_one_enabled_type_uidx";
--> statement-breakpoint
-- Old consent named a specific desktop provider. Keep inbox sync, ask before sending to a different service.
UPDATE company_inbox_configs SET summary_enabled=0, revision=revision+1, updated_at=now()
WHERE summary_enabled=1;
