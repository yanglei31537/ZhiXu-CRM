ALTER TABLE "invoice_deliveries" ADD COLUMN "payload_snapshot_encrypted" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "invoice_deliveries" ADD COLUMN "payload_hash" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "invoice_delivery_attempts" ADD COLUMN "payload_hash" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "invoice_deliveries" ADD CONSTRAINT "invoice_deliveries_payload_hash_check" CHECK ("invoice_deliveries"."payload_hash" = '' OR "invoice_deliveries"."payload_hash" ~ '^[0-9a-f]{64}$');--> statement-breakpoint
ALTER TABLE "invoice_delivery_attempts" ADD CONSTRAINT "invoice_delivery_attempts_payload_hash_check" CHECK ("invoice_delivery_attempts"."payload_hash" = '' OR "invoice_delivery_attempts"."payload_hash" ~ '^[0-9a-f]{64}$');