CREATE TABLE "customer_groups" (
	"id" serial PRIMARY KEY NOT NULL,
	"company_id" integer NOT NULL,
	"code" text NOT NULL,
	"name" text NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "customer_groups_status_check" CHECK ("customer_groups"."status" IN ('active','archived')),
	CONSTRAINT "customer_groups_revision_check" CHECK ("customer_groups"."revision" > 0)
);
--> statement-breakpoint
INSERT INTO "customer_groups" ("id","company_id","code","name","status","revision","created_at","updated_at")
SELECT "id","company_id","code","name",
  CASE WHEN "status" = 'archived' THEN 'archived' ELSE 'active' END,
  1,"created_at","updated_at"
FROM "customers";
--> statement-breakpoint
SELECT setval(
  pg_get_serial_sequence('customer_groups','id'),
  COALESCE((SELECT MAX("id") FROM "customer_groups"),1),
  EXISTS (SELECT 1 FROM "customer_groups")
);
--> statement-breakpoint
CREATE TABLE "customer_org_units" (
	"id" serial PRIMARY KEY NOT NULL,
	"company_id" integer NOT NULL,
	"customer_group_id" integer NOT NULL,
	"customer_id" integer NOT NULL,
	"parent_id" integer,
	"code" text NOT NULL,
	"name" text NOT NULL,
	"unit_type" text DEFAULT 'department' NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"sort_order" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "customer_org_units_parent_self_check" CHECK ("customer_org_units"."parent_id" IS NULL OR "customer_org_units"."parent_id" <> "customer_org_units"."id"),
	CONSTRAINT "customer_org_units_type_check" CHECK ("customer_org_units"."unit_type" IN ('division','department','team','cost_center')),
	CONSTRAINT "customer_org_units_status_check" CHECK ("customer_org_units"."status" IN ('active','archived')),
	CONSTRAINT "customer_org_units_revision_check" CHECK ("customer_org_units"."revision" > 0)
);
--> statement-breakpoint
CREATE TABLE "document_extraction_rows" (
	"id" serial PRIMARY KEY NOT NULL,
	"company_id" integer NOT NULL,
	"source_document_id" text NOT NULL,
	"source_row_number" integer NOT NULL,
	"row_key" text NOT NULL,
	"row_type" text NOT NULL,
	"customer_group_id" integer,
	"customer_id" integer,
	"org_unit_id" integer,
	"customer_order_number" text,
	"order_date" date,
	"product_code" text,
	"product_name" text,
	"specification" text,
	"quantity" numeric(18, 4),
	"unit" text,
	"unit_price" numeric(18, 4),
	"amount_excluding_tax" numeric(18, 2),
	"tax_amount" numeric(18, 2),
	"amount_including_tax" numeric(18, 2),
	"tax_rate" numeric(9, 6),
	"raw_json" text DEFAULT '{}' NOT NULL,
	"confidence" double precision,
	"risk_count" integer DEFAULT 0 NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"posted_order_id" integer,
	"posted_order_item_id" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "document_extraction_rows_source_number_check" CHECK ("document_extraction_rows"."source_row_number" > 0),
	CONSTRAINT "document_extraction_rows_type_check" CHECK ("document_extraction_rows"."row_type" IN ('detail','subtotal','grand_total')),
	CONSTRAINT "document_extraction_rows_status_check" CHECK ("document_extraction_rows"."status" IN ('pending','reviewed','posted','rejected')),
	CONSTRAINT "document_extraction_rows_risk_count_check" CHECK ("document_extraction_rows"."risk_count" >= 0),
	CONSTRAINT "document_extraction_rows_customer_scope_check" CHECK ("document_extraction_rows"."customer_id" IS NULL OR "document_extraction_rows"."customer_group_id" IS NOT NULL),
	CONSTRAINT "document_extraction_rows_org_unit_scope_check" CHECK ("document_extraction_rows"."org_unit_id" IS NULL OR ("document_extraction_rows"."customer_id" IS NOT NULL AND "document_extraction_rows"."customer_group_id" IS NOT NULL)),
	CONSTRAINT "document_extraction_rows_posted_link_check" CHECK ("document_extraction_rows"."posted_order_item_id" IS NULL OR "document_extraction_rows"."posted_order_id" IS NOT NULL)
);
--> statement-breakpoint
CREATE TABLE "order_items" (
	"id" serial PRIMARY KEY NOT NULL,
	"company_id" integer NOT NULL,
	"order_id" integer NOT NULL,
	"extraction_row_id" integer,
	"line_number" integer NOT NULL,
	"product_code" text,
	"product_name" text NOT NULL,
	"specification" text,
	"quantity" numeric(18, 4) NOT NULL,
	"unit" text,
	"unit_price" numeric(18, 4) NOT NULL,
	"amount_excluding_tax" numeric(18, 2) NOT NULL,
	"tax_amount" numeric(18, 2) NOT NULL,
	"amount_including_tax" numeric(18, 2) NOT NULL,
	"tax_rate" numeric(9, 6) NOT NULL,
	"source_document_id" text,
	"source_row_number" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "order_items_line_number_check" CHECK ("order_items"."line_number" > 0),
	CONSTRAINT "order_items_quantity_check" CHECK ("order_items"."quantity" > 0),
	CONSTRAINT "order_items_amounts_check" CHECK ("order_items"."amount_excluding_tax" >= 0 AND "order_items"."tax_amount" >= 0 AND "order_items"."amount_including_tax" >= 0),
	CONSTRAINT "order_items_tax_rate_check" CHECK ("order_items"."tax_rate" >= 0 AND "order_items"."tax_rate" <= 1),
	CONSTRAINT "order_items_source_row_check" CHECK (("order_items"."source_document_id" IS NULL AND "order_items"."source_row_number" IS NULL) OR ("order_items"."source_document_id" IS NOT NULL AND "order_items"."source_row_number" IS NOT NULL)),
	CONSTRAINT "order_items_extraction_source_check" CHECK ("order_items"."extraction_row_id" IS NULL OR "order_items"."source_document_id" IS NOT NULL)
);
--> statement-breakpoint
DROP INDEX "orders_company_customer_order_number_uidx";--> statement-breakpoint
ALTER TABLE "customers" ADD COLUMN "customer_group_id" integer;--> statement-breakpoint
ALTER TABLE "customers" ADD COLUMN "is_primary" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
UPDATE "customers" SET "customer_group_id"="id","is_primary"=1;--> statement-breakpoint
ALTER TABLE "customers" ALTER COLUMN "customer_group_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "customer_group_id" integer;--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "org_unit_id" integer;--> statement-breakpoint
UPDATE "orders" AS o SET "customer_group_id"=c."customer_group_id"
FROM "customers" AS c
WHERE c."id"=o."customer_id" AND c."company_id"=o."company_id";--> statement-breakpoint
ALTER TABLE "orders" ALTER COLUMN "customer_group_id" SET NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "customer_groups_identity_company_uidx" ON "customer_groups" USING btree ("id","company_id");--> statement-breakpoint
CREATE UNIQUE INDEX "customers_identity_group_company_uidx" ON "customers" USING btree ("id","customer_group_id","company_id");--> statement-breakpoint
CREATE UNIQUE INDEX "customer_org_units_identity_scope_uidx" ON "customer_org_units" USING btree ("id","customer_id","customer_group_id","company_id");--> statement-breakpoint
CREATE UNIQUE INDEX "document_extraction_rows_identity_company_uidx" ON "document_extraction_rows" USING btree ("id","company_id");--> statement-breakpoint
CREATE UNIQUE INDEX "order_items_identity_order_company_uidx" ON "order_items" USING btree ("id","order_id","company_id");--> statement-breakpoint
ALTER TABLE "customer_groups" ADD CONSTRAINT "customer_groups_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "customer_org_units" ADD CONSTRAINT "customer_org_units_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "customer_org_units" ADD CONSTRAINT "customer_org_units_customer_group_id_customer_groups_id_fk" FOREIGN KEY ("customer_group_id") REFERENCES "public"."customer_groups"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "customer_org_units" ADD CONSTRAINT "customer_org_units_customer_id_customers_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."customers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "customer_org_units" ADD CONSTRAINT "customer_org_units_group_company_fk" FOREIGN KEY ("customer_group_id","company_id") REFERENCES "public"."customer_groups"("id","company_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "customer_org_units" ADD CONSTRAINT "customer_org_units_customer_group_company_fk" FOREIGN KEY ("customer_id","customer_group_id","company_id") REFERENCES "public"."customers"("id","customer_group_id","company_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "customer_org_units" ADD CONSTRAINT "customer_org_units_parent_scope_fk" FOREIGN KEY ("parent_id","customer_id","customer_group_id","company_id") REFERENCES "public"."customer_org_units"("id","customer_id","customer_group_id","company_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "document_extraction_rows" ADD CONSTRAINT "document_extraction_rows_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "document_extraction_rows" ADD CONSTRAINT "document_extraction_rows_source_document_id_source_documents_id_fk" FOREIGN KEY ("source_document_id") REFERENCES "public"."source_documents"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "document_extraction_rows" ADD CONSTRAINT "document_extraction_rows_customer_group_id_customer_groups_id_fk" FOREIGN KEY ("customer_group_id") REFERENCES "public"."customer_groups"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "document_extraction_rows" ADD CONSTRAINT "document_extraction_rows_customer_id_customers_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."customers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "document_extraction_rows" ADD CONSTRAINT "document_extraction_rows_org_unit_id_customer_org_units_id_fk" FOREIGN KEY ("org_unit_id") REFERENCES "public"."customer_org_units"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "document_extraction_rows" ADD CONSTRAINT "document_extraction_rows_posted_order_id_orders_id_fk" FOREIGN KEY ("posted_order_id") REFERENCES "public"."orders"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "document_extraction_rows" ADD CONSTRAINT "document_extraction_rows_document_company_fk" FOREIGN KEY ("source_document_id","company_id") REFERENCES "public"."source_documents"("id","company_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "document_extraction_rows" ADD CONSTRAINT "document_extraction_rows_group_company_fk" FOREIGN KEY ("customer_group_id","company_id") REFERENCES "public"."customer_groups"("id","company_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "document_extraction_rows" ADD CONSTRAINT "document_extraction_rows_customer_scope_fk" FOREIGN KEY ("customer_id","customer_group_id","company_id") REFERENCES "public"."customers"("id","customer_group_id","company_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "document_extraction_rows" ADD CONSTRAINT "document_extraction_rows_org_unit_scope_fk" FOREIGN KEY ("org_unit_id","customer_id","customer_group_id","company_id") REFERENCES "public"."customer_org_units"("id","customer_id","customer_group_id","company_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "document_extraction_rows" ADD CONSTRAINT "document_extraction_rows_posted_order_company_fk" FOREIGN KEY ("posted_order_id","company_id") REFERENCES "public"."orders"("id","company_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "document_extraction_rows" ADD CONSTRAINT "document_extraction_rows_posted_item_scope_fk" FOREIGN KEY ("posted_order_item_id","posted_order_id","company_id") REFERENCES "public"."order_items"("id","order_id","company_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "order_items" ADD CONSTRAINT "order_items_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "order_items" ADD CONSTRAINT "order_items_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "order_items" ADD CONSTRAINT "order_items_extraction_row_id_document_extraction_rows_id_fk" FOREIGN KEY ("extraction_row_id") REFERENCES "public"."document_extraction_rows"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "order_items" ADD CONSTRAINT "order_items_source_document_id_source_documents_id_fk" FOREIGN KEY ("source_document_id") REFERENCES "public"."source_documents"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "order_items" ADD CONSTRAINT "order_items_order_company_fk" FOREIGN KEY ("order_id","company_id") REFERENCES "public"."orders"("id","company_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "order_items" ADD CONSTRAINT "order_items_extraction_row_company_fk" FOREIGN KEY ("extraction_row_id","company_id") REFERENCES "public"."document_extraction_rows"("id","company_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "order_items" ADD CONSTRAINT "order_items_source_document_company_fk" FOREIGN KEY ("source_document_id","company_id") REFERENCES "public"."source_documents"("id","company_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "customer_groups_company_code_uidx" ON "customer_groups" USING btree ("company_id","code");--> statement-breakpoint
CREATE INDEX "customer_groups_company_status_idx" ON "customer_groups" USING btree ("company_id","status");--> statement-breakpoint
CREATE UNIQUE INDEX "customer_org_units_identity_company_uidx" ON "customer_org_units" USING btree ("id","company_id");--> statement-breakpoint
CREATE UNIQUE INDEX "customer_org_units_subject_code_uidx" ON "customer_org_units" USING btree ("company_id","customer_id","code");--> statement-breakpoint
CREATE INDEX "customer_org_units_parent_idx" ON "customer_org_units" USING btree ("company_id","customer_id","parent_id");--> statement-breakpoint
CREATE INDEX "customer_org_units_group_status_idx" ON "customer_org_units" USING btree ("company_id","customer_group_id","status");--> statement-breakpoint
CREATE UNIQUE INDEX "document_extraction_rows_source_key_uidx" ON "document_extraction_rows" USING btree ("company_id","source_document_id","row_key");--> statement-breakpoint
CREATE UNIQUE INDEX "document_extraction_rows_source_number_uidx" ON "document_extraction_rows" USING btree ("company_id","source_document_id","source_row_number");--> statement-breakpoint
CREATE UNIQUE INDEX "document_extraction_rows_posted_item_uidx" ON "document_extraction_rows" USING btree ("posted_order_item_id") WHERE "document_extraction_rows"."posted_order_item_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "document_extraction_rows_document_status_idx" ON "document_extraction_rows" USING btree ("company_id","source_document_id","status");--> statement-breakpoint
CREATE UNIQUE INDEX "order_items_identity_company_uidx" ON "order_items" USING btree ("id","company_id");--> statement-breakpoint
CREATE UNIQUE INDEX "order_items_order_line_uidx" ON "order_items" USING btree ("order_id","line_number");--> statement-breakpoint
CREATE UNIQUE INDEX "order_items_extraction_row_uidx" ON "order_items" USING btree ("extraction_row_id") WHERE "order_items"."extraction_row_id" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "order_items_source_row_uidx" ON "order_items" USING btree ("company_id","source_document_id","source_row_number") WHERE "order_items"."source_document_id" IS NOT NULL AND "order_items"."source_row_number" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "order_items_company_product_idx" ON "order_items" USING btree ("company_id","product_code");--> statement-breakpoint
ALTER TABLE "customers" ADD CONSTRAINT "customers_customer_group_id_customer_groups_id_fk" FOREIGN KEY ("customer_group_id") REFERENCES "public"."customer_groups"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "customers" ADD CONSTRAINT "customers_group_company_fk" FOREIGN KEY ("customer_group_id","company_id") REFERENCES "public"."customer_groups"("id","company_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_customer_group_id_customer_groups_id_fk" FOREIGN KEY ("customer_group_id") REFERENCES "public"."customer_groups"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_org_unit_id_customer_org_units_id_fk" FOREIGN KEY ("org_unit_id") REFERENCES "public"."customer_org_units"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_customer_group_company_fk" FOREIGN KEY ("customer_group_id","company_id") REFERENCES "public"."customer_groups"("id","company_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_customer_group_entity_company_fk" FOREIGN KEY ("customer_id","customer_group_id","company_id") REFERENCES "public"."customers"("id","customer_group_id","company_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_org_unit_scope_fk" FOREIGN KEY ("org_unit_id","customer_id","customer_group_id","company_id") REFERENCES "public"."customer_org_units"("id","customer_id","customer_group_id","company_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "customers_group_status_idx" ON "customers" USING btree ("customer_group_id","status");--> statement-breakpoint
CREATE UNIQUE INDEX "customers_one_primary_group_uidx" ON "customers" USING btree ("customer_group_id") WHERE "customers"."is_primary" = 1 AND "customers"."status" <> 'archived';--> statement-breakpoint
CREATE INDEX "orders_group_idx" ON "orders" USING btree ("customer_group_id");--> statement-breakpoint
CREATE INDEX "orders_org_unit_idx" ON "orders" USING btree ("org_unit_id");--> statement-breakpoint
CREATE UNIQUE INDEX "orders_company_customer_order_number_uidx" ON "orders" USING btree ("company_id","customer_id","customer_order_number") WHERE "orders"."customer_order_number" IS NOT NULL AND btrim("orders"."customer_order_number") <> '';--> statement-breakpoint
ALTER TABLE "customers" ADD CONSTRAINT "customers_is_primary_check" CHECK ("customers"."is_primary" IN (0, 1));
