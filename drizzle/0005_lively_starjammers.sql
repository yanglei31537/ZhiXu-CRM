CREATE TABLE `service_configs` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`company_id` integer NOT NULL,
	`service_type` text DEFAULT 'vision_ai' NOT NULL,
	`name` text NOT NULL,
	`provider` text DEFAULT 'custom' NOT NULL,
	`protocol` text NOT NULL,
	`base_url` text NOT NULL,
	`model` text DEFAULT '' NOT NULL,
	`api_key_encrypted` text DEFAULT '' NOT NULL,
	`enabled` integer DEFAULT false NOT NULL,
	`timeout_seconds` integer DEFAULT 60 NOT NULL,
	`max_retries` integer DEFAULT 1 NOT NULL,
	`status` text DEFAULT 'inactive' NOT NULL,
	`last_tested_at` text,
	`last_test_status` text DEFAULT 'not_tested' NOT NULL,
	`last_test_message` text DEFAULT '' NOT NULL,
	`created_at` text DEFAULT CURRENT_TIMESTAMP NOT NULL,
	`updated_at` text DEFAULT CURRENT_TIMESTAMP NOT NULL,
	FOREIGN KEY (`company_id`) REFERENCES `companies`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `service_configs_company_type_idx` ON `service_configs` (`company_id`,`service_type`);--> statement-breakpoint
CREATE UNIQUE INDEX `service_configs_one_enabled_type_uidx` ON `service_configs` (`company_id`,`service_type`) WHERE "service_configs"."enabled" = 1;