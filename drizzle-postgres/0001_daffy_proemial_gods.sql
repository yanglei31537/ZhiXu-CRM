ALTER TABLE "invoice_requests" ALTER COLUMN "amount_including_tax" SET DATA TYPE numeric(18, 2);--> statement-breakpoint
ALTER TABLE "invoice_requests" ALTER COLUMN "tax_amount" SET DATA TYPE numeric(18, 2);--> statement-breakpoint
ALTER TABLE "orders" ALTER COLUMN "amount_excluding_tax" SET DATA TYPE numeric(18, 2);--> statement-breakpoint
ALTER TABLE "orders" ALTER COLUMN "tax_amount" SET DATA TYPE numeric(18, 2);--> statement-breakpoint
ALTER TABLE "orders" ALTER COLUMN "amount_including_tax" SET DATA TYPE numeric(18, 2);--> statement-breakpoint
ALTER TABLE "orders" ALTER COLUMN "tax_rate" SET DATA TYPE numeric(9, 6);--> statement-breakpoint
ALTER TABLE "invoice_requests" ADD CONSTRAINT "invoice_requests_amounts_check" CHECK ("invoice_requests"."amount_including_tax" >= 0 AND "invoice_requests"."tax_amount" >= 0);--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_amounts_check" CHECK ("orders"."amount_excluding_tax" >= 0 AND "orders"."tax_amount" >= 0 AND "orders"."amount_including_tax" >= 0);--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_tax_rate_check" CHECK ("orders"."tax_rate" >= 0 AND "orders"."tax_rate" <= 1);