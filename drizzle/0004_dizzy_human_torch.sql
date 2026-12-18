CREATE TABLE `invoice_requests` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`company_id` integer NOT NULL,
	`order_id` integer NOT NULL,
	`request_number` text NOT NULL,
	`invoice_type` text NOT NULL,
	`buyer_name` text NOT NULL,
	`buyer_tax_number` text NOT NULL,
	`buyer_address_phone` text NOT NULL,
	`buyer_bank_name` text NOT NULL,
	`buyer_bank_account` text NOT NULL,
	`amount_including_tax` real NOT NULL,
	`tax_amount` real NOT NULL,
	`notes` text,
	`status` text DEFAULT 'requested' NOT NULL,
	`invoice_number` text,
	`requested_by` text NOT NULL,
	`requested_at` text DEFAULT CURRENT_TIMESTAMP NOT NULL,
	`issued_at` text,
	FOREIGN KEY (`company_id`) REFERENCES `companies`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`order_id`) REFERENCES `orders`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `invoice_requests_request_number_unique` ON `invoice_requests` (`request_number`);--> statement-breakpoint
CREATE INDEX `invoice_requests_company_status_idx` ON `invoice_requests` (`company_id`,`status`);--> statement-breakpoint
CREATE INDEX `invoice_requests_order_idx` ON `invoice_requests` (`order_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `invoice_requests_invoice_number_uidx` ON `invoice_requests` (`invoice_number`);--> statement-breakpoint
CREATE UNIQUE INDEX `invoice_requests_active_order_uidx` ON `invoice_requests` (`order_id`) WHERE "invoice_requests"."status" IN ('requested','issued');