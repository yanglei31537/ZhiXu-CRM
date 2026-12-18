CREATE TABLE `companies` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`name` text NOT NULL,
	`short_name` text,
	`tax_number` text NOT NULL,
	`invoice_address` text,
	`bank_name` text,
	`bank_address` text,
	`bank_account_encrypted` text,
	`bank_routing_number` text,
	`phone` text,
	`status` text DEFAULT 'active' NOT NULL,
	`created_at` text DEFAULT CURRENT_TIMESTAMP NOT NULL,
	`updated_at` text DEFAULT CURRENT_TIMESTAMP NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `companies_tax_number_unique` ON `companies` (`tax_number`);--> statement-breakpoint
CREATE TABLE `company_members` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`company_id` integer NOT NULL,
	`user_id` integer NOT NULL,
	`role` text DEFAULT 'admin' NOT NULL,
	`created_at` text DEFAULT CURRENT_TIMESTAMP NOT NULL,
	FOREIGN KEY (`company_id`) REFERENCES `companies`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE TABLE `system_settings` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`company_id` integer NOT NULL,
	`timezone` text DEFAULT 'Asia/Shanghai' NOT NULL,
	`currency` text DEFAULT 'CNY' NOT NULL,
	`review_threshold` real DEFAULT 0.8 NOT NULL,
	`auto_customer_match` integer DEFAULT true NOT NULL,
	`duplicate_order_check` integer DEFAULT true NOT NULL,
	`email_notifications` integer DEFAULT false NOT NULL,
	`updated_at` text DEFAULT CURRENT_TIMESTAMP NOT NULL,
	FOREIGN KEY (`company_id`) REFERENCES `companies`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `system_settings_company_id_unique` ON `system_settings` (`company_id`);--> statement-breakpoint
CREATE TABLE `users` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`username` text NOT NULL,
	`display_name` text NOT NULL,
	`email` text,
	`phone` text,
	`role` text DEFAULT 'admin' NOT NULL,
	`status` text DEFAULT 'active' NOT NULL,
	`last_login_at` text,
	`created_at` text DEFAULT CURRENT_TIMESTAMP NOT NULL,
	`updated_at` text DEFAULT CURRENT_TIMESTAMP NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `users_username_unique` ON `users` (`username`);--> statement-breakpoint
ALTER TABLE `customers` ADD `company_id` integer DEFAULT 1 NOT NULL REFERENCES companies(id);--> statement-breakpoint
CREATE INDEX `customers_company_idx` ON `customers` (`company_id`);--> statement-breakpoint
ALTER TABLE `orders` ADD `company_id` integer DEFAULT 1 NOT NULL REFERENCES companies(id);--> statement-breakpoint
CREATE INDEX `orders_company_idx` ON `orders` (`company_id`);--> statement-breakpoint
ALTER TABLE `review_tasks` ADD `company_id` integer DEFAULT 1 NOT NULL REFERENCES companies(id);--> statement-breakpoint
ALTER TABLE `source_documents` ADD `company_id` integer DEFAULT 1 NOT NULL REFERENCES companies(id);--> statement-breakpoint
CREATE INDEX `documents_company_idx` ON `source_documents` (`company_id`);