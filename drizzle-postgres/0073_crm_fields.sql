ALTER TABLE crm_contacts ADD COLUMN custom_values_json jsonb NOT NULL DEFAULT '{}'::jsonb;
--> statement-breakpoint
ALTER TABLE crm_opportunities ADD COLUMN custom_values_json jsonb NOT NULL DEFAULT '{}'::jsonb;
--> statement-breakpoint
ALTER TABLE crm_activities ADD COLUMN custom_values_json jsonb NOT NULL DEFAULT '{}'::jsonb;
