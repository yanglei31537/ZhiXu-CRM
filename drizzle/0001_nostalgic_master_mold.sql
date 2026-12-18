ALTER TABLE `orders` ADD `invoice_status` text DEFAULT 'pending' NOT NULL;--> statement-breakpoint
ALTER TABLE `orders` ADD `payment_status` text DEFAULT 'unpaid' NOT NULL;--> statement-breakpoint
ALTER TABLE `review_tasks` ADD `customer_id` integer REFERENCES customers(id);