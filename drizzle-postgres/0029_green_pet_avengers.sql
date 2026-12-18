ALTER TABLE "custom_field_definitions" ADD COLUMN "searchable" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "custom_field_definitions" ADD COLUMN "ai_aliases_json" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "suppliers" ADD COLUMN "short_name" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "suppliers" ADD COLUMN "address" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "suppliers" ADD COLUMN "bank_name" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "suppliers" ADD COLUMN "bank_account_encrypted" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "suppliers" ADD COLUMN "purchasing_department" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "suppliers" ADD COLUMN "purchaser_name" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "suppliers" ADD COLUMN "settlement_method" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "warehouses" ADD COLUMN "warehouse_group" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "warehouses" ADD COLUMN "warehouse_type" text DEFAULT 'general' NOT NULL;--> statement-breakpoint
ALTER TABLE "warehouses" ADD COLUMN "batch_managed" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "warehouses" ADD COLUMN "shipping_warehouse" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "warehouses" ADD COLUMN "returns_warehouse" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "warehouses" ADD COLUMN "allow_negative_stock" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "warehouses" ADD COLUMN "allow_over_shipment" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "warehouses" ADD COLUMN "manager_name" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "warehouses" ADD COLUMN "shipping_priority" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "warehouses" ADD COLUMN "returns_priority" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "custom_field_definitions" ADD CONSTRAINT "custom_field_definitions_searchable_check" CHECK ("custom_field_definitions"."searchable" IN (0, 1));--> statement-breakpoint
ALTER TABLE "custom_field_definitions" ADD CONSTRAINT "custom_field_definitions_ai_aliases_check" CHECK (jsonb_typeof("custom_field_definitions"."ai_aliases_json") = 'array');--> statement-breakpoint
ALTER TABLE "warehouses" ADD CONSTRAINT "warehouses_type_check" CHECK ("warehouses"."warehouse_type" IN ('shipping','returns','defective','reserve','general'));--> statement-breakpoint
ALTER TABLE "warehouses" ADD CONSTRAINT "warehouses_batch_managed_check" CHECK ("warehouses"."batch_managed" IN (0, 1));--> statement-breakpoint
ALTER TABLE "warehouses" ADD CONSTRAINT "warehouses_shipping_warehouse_check" CHECK ("warehouses"."shipping_warehouse" IN (0, 1));--> statement-breakpoint
ALTER TABLE "warehouses" ADD CONSTRAINT "warehouses_returns_warehouse_check" CHECK ("warehouses"."returns_warehouse" IN (0, 1));--> statement-breakpoint
ALTER TABLE "warehouses" ADD CONSTRAINT "warehouses_allow_negative_stock_check" CHECK ("warehouses"."allow_negative_stock" IN (0, 1));--> statement-breakpoint
ALTER TABLE "warehouses" ADD CONSTRAINT "warehouses_allow_over_shipment_check" CHECK ("warehouses"."allow_over_shipment" IN (0, 1));--> statement-breakpoint
ALTER TABLE "warehouses" ADD CONSTRAINT "warehouses_shipping_priority_check" CHECK ("warehouses"."shipping_priority" >= 0);--> statement-breakpoint
ALTER TABLE "warehouses" ADD CONSTRAINT "warehouses_returns_priority_check" CHECK ("warehouses"."returns_priority" >= 0);