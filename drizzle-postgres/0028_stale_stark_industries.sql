CREATE TABLE "company_departments" (
	"id" serial PRIMARY KEY NOT NULL,
	"company_id" integer NOT NULL,
	"parent_id" integer,
	"code" text NOT NULL,
	"name" text NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"sort_order" integer DEFAULT 0 NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"custom_values" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "company_departments_parent_self_check" CHECK ("company_departments"."parent_id" IS NULL OR "company_departments"."parent_id" <> "company_departments"."id"),
	CONSTRAINT "company_departments_status_check" CHECK ("company_departments"."status" IN ('active','archived')),
	CONSTRAINT "company_departments_revision_check" CHECK ("company_departments"."revision" > 0),
	CONSTRAINT "company_departments_custom_values_check" CHECK (jsonb_typeof("company_departments"."custom_values") = 'object')
);
--> statement-breakpoint
CREATE TABLE "custom_field_definitions" (
	"id" serial PRIMARY KEY NOT NULL,
	"company_id" integer NOT NULL,
	"entity_type" text NOT NULL,
	"field_key" text NOT NULL,
	"label" text NOT NULL,
	"data_type" text DEFAULT 'text' NOT NULL,
	"required" integer DEFAULT 0 NOT NULL,
	"options_json" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"validation_json" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"sort_order" integer DEFAULT 0 NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "custom_field_definitions_entity_type_check" CHECK ("custom_field_definitions"."entity_type" IN ('customer_group','customer','customer_org_unit','order','order_item','product_category','product_brand','supplier','product','company_department','employee','warehouse','inventory_document','inventory_document_line')),
	CONSTRAINT "custom_field_definitions_key_check" CHECK ("custom_field_definitions"."field_key" ~ '^[a-z][a-z0-9_]{0,63}$'),
	CONSTRAINT "custom_field_definitions_data_type_check" CHECK ("custom_field_definitions"."data_type" IN ('text','number','date','datetime','boolean','select','multi_select')),
	CONSTRAINT "custom_field_definitions_required_check" CHECK ("custom_field_definitions"."required" IN (0, 1)),
	CONSTRAINT "custom_field_definitions_status_check" CHECK ("custom_field_definitions"."status" IN ('active','archived')),
	CONSTRAINT "custom_field_definitions_options_check" CHECK (jsonb_typeof("custom_field_definitions"."options_json") = 'array'),
	CONSTRAINT "custom_field_definitions_validation_check" CHECK (jsonb_typeof("custom_field_definitions"."validation_json") = 'object'),
	CONSTRAINT "custom_field_definitions_revision_check" CHECK ("custom_field_definitions"."revision" > 0)
);
--> statement-breakpoint
CREATE TABLE "employee_permission_proposals" (
	"id" serial PRIMARY KEY NOT NULL,
	"company_id" integer NOT NULL,
	"employee_id" integer NOT NULL,
	"source_system" text DEFAULT '' NOT NULL,
	"source_role_name" text NOT NULL,
	"proposed_role" text,
	"proposed_permissions_json" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"decision_reason" text,
	"decided_by_user_id" integer,
	"decided_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "employee_permission_proposals_role_check" CHECK ("employee_permission_proposals"."proposed_role" IS NULL OR "employee_permission_proposals"."proposed_role" IN ('finance','operator','auditor','viewer')),
	CONSTRAINT "employee_permission_proposals_permissions_check" CHECK (jsonb_typeof("employee_permission_proposals"."proposed_permissions_json") = 'array'),
	CONSTRAINT "employee_permission_proposals_status_check" CHECK ("employee_permission_proposals"."status" IN ('pending','approved','rejected')),
	CONSTRAINT "employee_permission_proposals_decision_state_check" CHECK ((
    "employee_permission_proposals"."status" = 'pending' AND "employee_permission_proposals"."decision_reason" IS NULL AND "employee_permission_proposals"."decided_by_user_id" IS NULL AND "employee_permission_proposals"."decided_at" IS NULL
  ) OR (
    "employee_permission_proposals"."status" IN ('approved','rejected') AND char_length(btrim("employee_permission_proposals"."decision_reason")) BETWEEN 4 AND 500
      AND "employee_permission_proposals"."decided_by_user_id" IS NOT NULL AND "employee_permission_proposals"."decided_at" IS NOT NULL
  ))
);
--> statement-breakpoint
CREATE TABLE "employees" (
	"id" serial PRIMARY KEY NOT NULL,
	"company_id" integer NOT NULL,
	"user_id" integer,
	"department_id" integer,
	"manager_id" integer,
	"employee_code" text NOT NULL,
	"name" text NOT NULL,
	"job_title" text,
	"email" text,
	"phone" text,
	"employment_status" text DEFAULT 'active' NOT NULL,
	"hire_date" date,
	"leave_date" date,
	"revision" integer DEFAULT 1 NOT NULL,
	"custom_values" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "employees_manager_self_check" CHECK ("employees"."manager_id" IS NULL OR "employees"."manager_id" <> "employees"."id"),
	CONSTRAINT "employees_status_check" CHECK ("employees"."employment_status" IN ('active','probation','leave','terminated')),
	CONSTRAINT "employees_dates_check" CHECK ("employees"."leave_date" IS NULL OR "employees"."hire_date" IS NULL OR "employees"."leave_date" >= "employees"."hire_date"),
	CONSTRAINT "employees_revision_check" CHECK ("employees"."revision" > 0),
	CONSTRAINT "employees_custom_values_check" CHECK (jsonb_typeof("employees"."custom_values") = 'object')
);
--> statement-breakpoint
CREATE TABLE "inventory_balances" (
	"id" serial PRIMARY KEY NOT NULL,
	"company_id" integer NOT NULL,
	"warehouse_id" integer NOT NULL,
	"product_id" integer NOT NULL,
	"quantity_on_hand" numeric(20, 6) DEFAULT '0' NOT NULL,
	"quantity_reserved" numeric(20, 6) DEFAULT '0' NOT NULL,
	"average_cost" numeric(20, 6) DEFAULT '0' NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "inventory_balances_reserved_check" CHECK ("inventory_balances"."quantity_reserved" >= 0),
	CONSTRAINT "inventory_balances_average_cost_check" CHECK ("inventory_balances"."average_cost" >= 0),
	CONSTRAINT "inventory_balances_revision_check" CHECK ("inventory_balances"."revision" > 0)
);
--> statement-breakpoint
CREATE TABLE "inventory_document_lines" (
	"id" serial PRIMARY KEY NOT NULL,
	"company_id" integer NOT NULL,
	"document_id" integer NOT NULL,
	"product_id" integer NOT NULL,
	"line_number" integer NOT NULL,
	"quantity" numeric(20, 6) NOT NULL,
	"unit_cost" numeric(20, 6) DEFAULT '0' NOT NULL,
	"batch_number" text,
	"custom_values" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "inventory_document_lines_line_number_check" CHECK ("inventory_document_lines"."line_number" > 0),
	CONSTRAINT "inventory_document_lines_quantity_check" CHECK ("inventory_document_lines"."quantity" > 0),
	CONSTRAINT "inventory_document_lines_unit_cost_check" CHECK ("inventory_document_lines"."unit_cost" >= 0),
	CONSTRAINT "inventory_document_lines_custom_values_check" CHECK (jsonb_typeof("inventory_document_lines"."custom_values") = 'object')
);
--> statement-breakpoint
CREATE TABLE "inventory_documents" (
	"id" serial PRIMARY KEY NOT NULL,
	"company_id" integer NOT NULL,
	"document_number" text NOT NULL,
	"document_type" text NOT NULL,
	"business_date" date NOT NULL,
	"warehouse_id" integer NOT NULL,
	"target_warehouse_id" integer,
	"status" text DEFAULT 'draft' NOT NULL,
	"reference_entity_type" text,
	"reference_entity_id" text,
	"reason" text,
	"created_by_user_id" integer NOT NULL,
	"approved_by_user_id" integer,
	"approved_at" timestamp with time zone,
	"revision" integer DEFAULT 1 NOT NULL,
	"custom_values" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "inventory_documents_type_check" CHECK ("inventory_documents"."document_type" IN ('opening','purchase_receipt','sales_issue','purchase_return','sales_return','transfer','adjustment','reversal')),
	CONSTRAINT "inventory_documents_status_check" CHECK ("inventory_documents"."status" IN ('draft','posted','cancelled')),
	CONSTRAINT "inventory_documents_transfer_check" CHECK ((
    "inventory_documents"."document_type" = 'transfer' AND "inventory_documents"."target_warehouse_id" IS NOT NULL AND "inventory_documents"."target_warehouse_id" <> "inventory_documents"."warehouse_id"
  ) OR (
    "inventory_documents"."document_type" <> 'transfer' AND "inventory_documents"."target_warehouse_id" IS NULL
  )),
	CONSTRAINT "inventory_documents_approval_state_check" CHECK ((
    "inventory_documents"."status" = 'posted' AND "inventory_documents"."approved_by_user_id" IS NOT NULL AND "inventory_documents"."approved_at" IS NOT NULL
  ) OR (
    "inventory_documents"."status" <> 'posted'
  )),
	CONSTRAINT "inventory_documents_revision_check" CHECK ("inventory_documents"."revision" > 0),
	CONSTRAINT "inventory_documents_custom_values_check" CHECK (jsonb_typeof("inventory_documents"."custom_values") = 'object')
);
--> statement-breakpoint
CREATE TABLE "inventory_movements" (
	"id" serial PRIMARY KEY NOT NULL,
	"company_id" integer NOT NULL,
	"document_id" integer NOT NULL,
	"document_line_id" integer NOT NULL,
	"warehouse_id" integer NOT NULL,
	"product_id" integer NOT NULL,
	"movement_type" text NOT NULL,
	"business_date" date NOT NULL,
	"quantity_delta" numeric(20, 6) NOT NULL,
	"unit_cost" numeric(20, 6) DEFAULT '0' NOT NULL,
	"reversal_of_id" integer,
	"created_by_user_id" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "inventory_movements_type_check" CHECK ("inventory_movements"."movement_type" IN ('opening','purchase_in','sales_out','purchase_return','sales_return','transfer_in','transfer_out','adjustment','reversal')),
	CONSTRAINT "inventory_movements_quantity_check" CHECK ("inventory_movements"."quantity_delta" <> 0),
	CONSTRAINT "inventory_movements_direction_check" CHECK ((
    "inventory_movements"."movement_type" IN ('opening','purchase_in','sales_return','transfer_in') AND "inventory_movements"."quantity_delta" > 0
  ) OR (
    "inventory_movements"."movement_type" IN ('sales_out','purchase_return','transfer_out') AND "inventory_movements"."quantity_delta" < 0
  ) OR (
    "inventory_movements"."movement_type" IN ('adjustment','reversal') AND "inventory_movements"."quantity_delta" <> 0
  )),
	CONSTRAINT "inventory_movements_unit_cost_check" CHECK ("inventory_movements"."unit_cost" >= 0),
	CONSTRAINT "inventory_movements_reversal_self_check" CHECK ("inventory_movements"."reversal_of_id" IS NULL OR "inventory_movements"."reversal_of_id" <> "inventory_movements"."id")
);
--> statement-breakpoint
CREATE TABLE "migration_files" (
	"id" text PRIMARY KEY NOT NULL,
	"company_id" integer NOT NULL,
	"project_id" text NOT NULL,
	"source_document_id" text NOT NULL,
	"module" text NOT NULL,
	"file_format" text NOT NULL,
	"file_hash" text NOT NULL,
	"status" text DEFAULT 'uploaded' NOT NULL,
	"sort_order" integer DEFAULT 0 NOT NULL,
	"mapping_json" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "migration_files_module_check" CHECK ("migration_files"."module" IN ('company_departments','employees','product_categories','product_brands','suppliers','products','warehouses','inventory_opening','inventory_documents','customer_groups','customers','customer_org_units','orders')),
	CONSTRAINT "migration_files_format_check" CHECK ("migration_files"."file_format" IN ('csv','xlsx','json','ndjson')),
	CONSTRAINT "migration_files_hash_check" CHECK ("migration_files"."file_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "migration_files_status_check" CHECK ("migration_files"."status" IN ('uploaded','analyzing','ready','blocked','committed','failed','cancelled')),
	CONSTRAINT "migration_files_mapping_check" CHECK (jsonb_typeof("migration_files"."mapping_json") = 'object')
);
--> statement-breakpoint
CREATE TABLE "migration_issues" (
	"id" serial PRIMARY KEY NOT NULL,
	"company_id" integer NOT NULL,
	"project_id" text NOT NULL,
	"record_id" integer,
	"severity" text DEFAULT 'warning' NOT NULL,
	"code" text NOT NULL,
	"field" text,
	"message" text NOT NULL,
	"status" text DEFAULT 'open' NOT NULL,
	"resolution_json" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"resolved_by_user_id" integer,
	"resolved_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "migration_issues_severity_check" CHECK ("migration_issues"."severity" IN ('info','warning','error','blocking')),
	CONSTRAINT "migration_issues_status_check" CHECK ("migration_issues"."status" IN ('open','resolved','ignored')),
	CONSTRAINT "migration_issues_code_check" CHECK ("migration_issues"."code" ~ '^[a-z0-9_]{2,100}$'),
	CONSTRAINT "migration_issues_message_check" CHECK (char_length(btrim("migration_issues"."message")) BETWEEN 1 AND 1000),
	CONSTRAINT "migration_issues_resolution_check" CHECK (jsonb_typeof("migration_issues"."resolution_json") = 'object'),
	CONSTRAINT "migration_issues_resolution_state_check" CHECK ((
    "migration_issues"."status" = 'open' AND "migration_issues"."resolved_by_user_id" IS NULL AND "migration_issues"."resolved_at" IS NULL
  ) OR (
    "migration_issues"."status" IN ('resolved','ignored') AND "migration_issues"."resolved_by_user_id" IS NOT NULL AND "migration_issues"."resolved_at" IS NOT NULL
  ))
);
--> statement-breakpoint
CREATE TABLE "migration_projects" (
	"id" text PRIMARY KEY NOT NULL,
	"company_id" integer NOT NULL,
	"name" text NOT NULL,
	"source_provider" text DEFAULT '' NOT NULL,
	"status" text DEFAULT 'draft' NOT NULL,
	"created_by_user_id" integer NOT NULL,
	"mapping_schema_version" integer DEFAULT 1 NOT NULL,
	"summary_json" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"committed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "migration_projects_status_check" CHECK ("migration_projects"."status" IN ('draft','uploading','analyzing','ready','committing','committed','failed','cancelled')),
	CONSTRAINT "migration_projects_schema_version_check" CHECK ("migration_projects"."mapping_schema_version" > 0),
	CONSTRAINT "migration_projects_summary_check" CHECK (jsonb_typeof("migration_projects"."summary_json") = 'object'),
	CONSTRAINT "migration_projects_revision_check" CHECK ("migration_projects"."revision" > 0),
	CONSTRAINT "migration_projects_committed_state_check" CHECK ((
    "migration_projects"."status" = 'committed' AND "migration_projects"."committed_at" IS NOT NULL
  ) OR (
    "migration_projects"."status" <> 'committed' AND "migration_projects"."committed_at" IS NULL
  ))
);
--> statement-breakpoint
CREATE TABLE "migration_records" (
	"id" serial PRIMARY KEY NOT NULL,
	"company_id" integer NOT NULL,
	"project_id" text NOT NULL,
	"file_id" text NOT NULL,
	"source_sheet" text DEFAULT '' NOT NULL,
	"source_row_number" integer NOT NULL,
	"entity_type" text NOT NULL,
	"external_key" text,
	"raw_encrypted" text NOT NULL,
	"normalized_json" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"custom_values_json" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"proposed_json" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"confidence" double precision DEFAULT 0 NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "migration_records_source_row_check" CHECK ("migration_records"."source_row_number" > 0),
	CONSTRAINT "migration_records_entity_type_check" CHECK ("migration_records"."entity_type" IN ('company_department','employee','product_category','product_brand','supplier','product','warehouse','inventory_opening','inventory_document','customer_group','customer','customer_org_unit','order','order_item')),
	CONSTRAINT "migration_records_confidence_check" CHECK ("migration_records"."confidence" >= 0 AND "migration_records"."confidence" <= 1),
	CONSTRAINT "migration_records_status_check" CHECK ("migration_records"."status" IN ('pending','ready','blocked','committed','skipped')),
	CONSTRAINT "migration_records_normalized_check" CHECK (jsonb_typeof("migration_records"."normalized_json") = 'object'),
	CONSTRAINT "migration_records_custom_values_check" CHECK (jsonb_typeof("migration_records"."custom_values_json") = 'object'),
	CONSTRAINT "migration_records_proposed_check" CHECK (jsonb_typeof("migration_records"."proposed_json") = 'object'),
	CONSTRAINT "migration_records_revision_check" CHECK ("migration_records"."revision" > 0)
);
--> statement-breakpoint
CREATE TABLE "migration_results" (
	"id" serial PRIMARY KEY NOT NULL,
	"company_id" integer NOT NULL,
	"project_id" text NOT NULL,
	"record_id" integer NOT NULL,
	"local_entity_type" text NOT NULL,
	"local_entity_id" text,
	"action" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "migration_results_entity_type_check" CHECK ("migration_results"."local_entity_type" IN ('company_department','employee','product_category','product_brand','supplier','product','warehouse','inventory_document','inventory_movement','customer_group','customer','customer_org_unit','order','order_item')),
	CONSTRAINT "migration_results_action_check" CHECK ("migration_results"."action" IN ('create','reuse','update','skip')),
	CONSTRAINT "migration_results_entity_id_check" CHECK ("migration_results"."action" = 'skip' OR ("migration_results"."local_entity_id" IS NOT NULL AND char_length(btrim("migration_results"."local_entity_id")) BETWEEN 1 AND 100))
);
--> statement-breakpoint
CREATE TABLE "product_brands" (
	"id" serial PRIMARY KEY NOT NULL,
	"company_id" integer NOT NULL,
	"code" text NOT NULL,
	"name" text NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"custom_values" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "product_brands_status_check" CHECK ("product_brands"."status" IN ('active','archived')),
	CONSTRAINT "product_brands_revision_check" CHECK ("product_brands"."revision" > 0),
	CONSTRAINT "product_brands_custom_values_check" CHECK (jsonb_typeof("product_brands"."custom_values") = 'object')
);
--> statement-breakpoint
CREATE TABLE "product_categories" (
	"id" serial PRIMARY KEY NOT NULL,
	"company_id" integer NOT NULL,
	"parent_id" integer,
	"code" text NOT NULL,
	"name" text NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"sort_order" integer DEFAULT 0 NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"custom_values" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "product_categories_parent_self_check" CHECK ("product_categories"."parent_id" IS NULL OR "product_categories"."parent_id" <> "product_categories"."id"),
	CONSTRAINT "product_categories_status_check" CHECK ("product_categories"."status" IN ('active','archived')),
	CONSTRAINT "product_categories_revision_check" CHECK ("product_categories"."revision" > 0),
	CONSTRAINT "product_categories_custom_values_check" CHECK (jsonb_typeof("product_categories"."custom_values") = 'object')
);
--> statement-breakpoint
CREATE TABLE "product_external_codes" (
	"id" serial PRIMARY KEY NOT NULL,
	"company_id" integer NOT NULL,
	"product_id" integer NOT NULL,
	"source_system" text NOT NULL,
	"external_code" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "products" (
	"id" serial PRIMARY KEY NOT NULL,
	"company_id" integer NOT NULL,
	"category_id" integer,
	"brand_id" integer,
	"primary_supplier_id" integer,
	"code" text NOT NULL,
	"name" text NOT NULL,
	"specification" text,
	"model" text,
	"barcode" text,
	"unit" text,
	"tax_rate" numeric(9, 6),
	"status" text DEFAULT 'active' NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"custom_values" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "products_tax_rate_check" CHECK ("products"."tax_rate" IS NULL OR ("products"."tax_rate" >= 0 AND "products"."tax_rate" <= 1)),
	CONSTRAINT "products_status_check" CHECK ("products"."status" IN ('active','archived')),
	CONSTRAINT "products_revision_check" CHECK ("products"."revision" > 0),
	CONSTRAINT "products_custom_values_check" CHECK (jsonb_typeof("products"."custom_values") = 'object')
);
--> statement-breakpoint
CREATE TABLE "suppliers" (
	"id" serial PRIMARY KEY NOT NULL,
	"company_id" integer NOT NULL,
	"code" text NOT NULL,
	"name" text NOT NULL,
	"tax_number" text,
	"contact_name" text,
	"contact_phone" text,
	"status" text DEFAULT 'active' NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"custom_values" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "suppliers_tax_number_check" CHECK ("suppliers"."tax_number" IS NULL OR btrim("suppliers"."tax_number") = '' OR upper(btrim("suppliers"."tax_number")) ~ '^[0-9A-Z]{15,20}$'),
	CONSTRAINT "suppliers_status_check" CHECK ("suppliers"."status" IN ('active','archived')),
	CONSTRAINT "suppliers_revision_check" CHECK ("suppliers"."revision" > 0),
	CONSTRAINT "suppliers_custom_values_check" CHECK (jsonb_typeof("suppliers"."custom_values") = 'object')
);
--> statement-breakpoint
CREATE TABLE "warehouses" (
	"id" serial PRIMARY KEY NOT NULL,
	"company_id" integer NOT NULL,
	"code" text NOT NULL,
	"name" text NOT NULL,
	"address" text,
	"status" text DEFAULT 'active' NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"custom_values" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "warehouses_status_check" CHECK ("warehouses"."status" IN ('active','archived')),
	CONSTRAINT "warehouses_revision_check" CHECK ("warehouses"."revision" > 0),
	CONSTRAINT "warehouses_custom_values_check" CHECK (jsonb_typeof("warehouses"."custom_values") = 'object')
);
--> statement-breakpoint
ALTER TABLE "customer_groups" ADD COLUMN "custom_values" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "customer_org_units" ADD COLUMN "custom_values" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "customers" ADD COLUMN "custom_values" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "order_items" ADD COLUMN "product_id" integer;--> statement-breakpoint
ALTER TABLE "order_items" ADD COLUMN "custom_values" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "custom_values" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "company_departments_identity_company_uidx" ON "company_departments" USING btree ("id","company_id");--> statement-breakpoint
CREATE UNIQUE INDEX "employees_identity_company_uidx" ON "employees" USING btree ("id","company_id");--> statement-breakpoint
CREATE UNIQUE INDEX "inventory_document_lines_identity_document_company_uidx" ON "inventory_document_lines" USING btree ("id","document_id","company_id");--> statement-breakpoint
CREATE UNIQUE INDEX "inventory_documents_identity_company_uidx" ON "inventory_documents" USING btree ("id","company_id");--> statement-breakpoint
CREATE UNIQUE INDEX "inventory_movements_identity_company_uidx" ON "inventory_movements" USING btree ("id","company_id");--> statement-breakpoint
CREATE UNIQUE INDEX "migration_files_identity_project_company_uidx" ON "migration_files" USING btree ("id","project_id","company_id");--> statement-breakpoint
CREATE UNIQUE INDEX "migration_projects_identity_company_uidx" ON "migration_projects" USING btree ("id","company_id");--> statement-breakpoint
CREATE UNIQUE INDEX "migration_records_identity_project_company_uidx" ON "migration_records" USING btree ("id","project_id","company_id");--> statement-breakpoint
CREATE UNIQUE INDEX "product_brands_identity_company_uidx" ON "product_brands" USING btree ("id","company_id");--> statement-breakpoint
CREATE UNIQUE INDEX "product_categories_identity_company_uidx" ON "product_categories" USING btree ("id","company_id");--> statement-breakpoint
CREATE UNIQUE INDEX "products_identity_company_uidx" ON "products" USING btree ("id","company_id");--> statement-breakpoint
CREATE UNIQUE INDEX "suppliers_identity_company_uidx" ON "suppliers" USING btree ("id","company_id");--> statement-breakpoint
CREATE UNIQUE INDEX "warehouses_identity_company_uidx" ON "warehouses" USING btree ("id","company_id");--> statement-breakpoint
ALTER TABLE "company_departments" ADD CONSTRAINT "company_departments_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "company_departments" ADD CONSTRAINT "company_departments_parent_company_fk" FOREIGN KEY ("parent_id","company_id") REFERENCES "public"."company_departments"("id","company_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "custom_field_definitions" ADD CONSTRAINT "custom_field_definitions_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "employee_permission_proposals" ADD CONSTRAINT "employee_permission_proposals_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "employee_permission_proposals" ADD CONSTRAINT "employee_permission_proposals_employee_id_employees_id_fk" FOREIGN KEY ("employee_id") REFERENCES "public"."employees"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "employee_permission_proposals" ADD CONSTRAINT "employee_permission_proposals_decided_by_user_id_users_id_fk" FOREIGN KEY ("decided_by_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "employee_permission_proposals" ADD CONSTRAINT "employee_permission_proposals_employee_company_fk" FOREIGN KEY ("employee_id","company_id") REFERENCES "public"."employees"("id","company_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "employees" ADD CONSTRAINT "employees_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "employees" ADD CONSTRAINT "employees_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "employees" ADD CONSTRAINT "employees_department_id_company_departments_id_fk" FOREIGN KEY ("department_id") REFERENCES "public"."company_departments"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "employees" ADD CONSTRAINT "employees_membership_company_fk" FOREIGN KEY ("company_id","user_id") REFERENCES "public"."company_members"("company_id","user_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "employees" ADD CONSTRAINT "employees_department_company_fk" FOREIGN KEY ("department_id","company_id") REFERENCES "public"."company_departments"("id","company_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "employees" ADD CONSTRAINT "employees_manager_company_fk" FOREIGN KEY ("manager_id","company_id") REFERENCES "public"."employees"("id","company_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inventory_balances" ADD CONSTRAINT "inventory_balances_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inventory_balances" ADD CONSTRAINT "inventory_balances_warehouse_id_warehouses_id_fk" FOREIGN KEY ("warehouse_id") REFERENCES "public"."warehouses"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inventory_balances" ADD CONSTRAINT "inventory_balances_product_id_products_id_fk" FOREIGN KEY ("product_id") REFERENCES "public"."products"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inventory_balances" ADD CONSTRAINT "inventory_balances_warehouse_company_fk" FOREIGN KEY ("warehouse_id","company_id") REFERENCES "public"."warehouses"("id","company_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inventory_balances" ADD CONSTRAINT "inventory_balances_product_company_fk" FOREIGN KEY ("product_id","company_id") REFERENCES "public"."products"("id","company_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inventory_document_lines" ADD CONSTRAINT "inventory_document_lines_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inventory_document_lines" ADD CONSTRAINT "inventory_document_lines_document_id_inventory_documents_id_fk" FOREIGN KEY ("document_id") REFERENCES "public"."inventory_documents"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inventory_document_lines" ADD CONSTRAINT "inventory_document_lines_product_id_products_id_fk" FOREIGN KEY ("product_id") REFERENCES "public"."products"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inventory_document_lines" ADD CONSTRAINT "inventory_document_lines_document_company_fk" FOREIGN KEY ("document_id","company_id") REFERENCES "public"."inventory_documents"("id","company_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inventory_document_lines" ADD CONSTRAINT "inventory_document_lines_product_company_fk" FOREIGN KEY ("product_id","company_id") REFERENCES "public"."products"("id","company_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inventory_documents" ADD CONSTRAINT "inventory_documents_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inventory_documents" ADD CONSTRAINT "inventory_documents_warehouse_id_warehouses_id_fk" FOREIGN KEY ("warehouse_id") REFERENCES "public"."warehouses"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inventory_documents" ADD CONSTRAINT "inventory_documents_target_warehouse_id_warehouses_id_fk" FOREIGN KEY ("target_warehouse_id") REFERENCES "public"."warehouses"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inventory_documents" ADD CONSTRAINT "inventory_documents_created_by_user_id_users_id_fk" FOREIGN KEY ("created_by_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inventory_documents" ADD CONSTRAINT "inventory_documents_approved_by_user_id_users_id_fk" FOREIGN KEY ("approved_by_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inventory_documents" ADD CONSTRAINT "inventory_documents_warehouse_company_fk" FOREIGN KEY ("warehouse_id","company_id") REFERENCES "public"."warehouses"("id","company_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inventory_documents" ADD CONSTRAINT "inventory_documents_target_warehouse_company_fk" FOREIGN KEY ("target_warehouse_id","company_id") REFERENCES "public"."warehouses"("id","company_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inventory_movements" ADD CONSTRAINT "inventory_movements_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inventory_movements" ADD CONSTRAINT "inventory_movements_document_id_inventory_documents_id_fk" FOREIGN KEY ("document_id") REFERENCES "public"."inventory_documents"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inventory_movements" ADD CONSTRAINT "inventory_movements_document_line_id_inventory_document_lines_id_fk" FOREIGN KEY ("document_line_id") REFERENCES "public"."inventory_document_lines"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inventory_movements" ADD CONSTRAINT "inventory_movements_warehouse_id_warehouses_id_fk" FOREIGN KEY ("warehouse_id") REFERENCES "public"."warehouses"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inventory_movements" ADD CONSTRAINT "inventory_movements_product_id_products_id_fk" FOREIGN KEY ("product_id") REFERENCES "public"."products"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inventory_movements" ADD CONSTRAINT "inventory_movements_created_by_user_id_users_id_fk" FOREIGN KEY ("created_by_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inventory_movements" ADD CONSTRAINT "inventory_movements_document_company_fk" FOREIGN KEY ("document_id","company_id") REFERENCES "public"."inventory_documents"("id","company_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inventory_movements" ADD CONSTRAINT "inventory_movements_line_document_company_fk" FOREIGN KEY ("document_line_id","document_id","company_id") REFERENCES "public"."inventory_document_lines"("id","document_id","company_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inventory_movements" ADD CONSTRAINT "inventory_movements_warehouse_company_fk" FOREIGN KEY ("warehouse_id","company_id") REFERENCES "public"."warehouses"("id","company_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inventory_movements" ADD CONSTRAINT "inventory_movements_product_company_fk" FOREIGN KEY ("product_id","company_id") REFERENCES "public"."products"("id","company_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inventory_movements" ADD CONSTRAINT "inventory_movements_reversal_company_fk" FOREIGN KEY ("reversal_of_id","company_id") REFERENCES "public"."inventory_movements"("id","company_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "migration_files" ADD CONSTRAINT "migration_files_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "migration_files" ADD CONSTRAINT "migration_files_project_id_migration_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."migration_projects"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "migration_files" ADD CONSTRAINT "migration_files_source_document_id_source_documents_id_fk" FOREIGN KEY ("source_document_id") REFERENCES "public"."source_documents"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "migration_files" ADD CONSTRAINT "migration_files_project_company_fk" FOREIGN KEY ("project_id","company_id") REFERENCES "public"."migration_projects"("id","company_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "migration_files" ADD CONSTRAINT "migration_files_document_company_fk" FOREIGN KEY ("source_document_id","company_id") REFERENCES "public"."source_documents"("id","company_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "migration_issues" ADD CONSTRAINT "migration_issues_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "migration_issues" ADD CONSTRAINT "migration_issues_project_id_migration_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."migration_projects"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "migration_issues" ADD CONSTRAINT "migration_issues_record_id_migration_records_id_fk" FOREIGN KEY ("record_id") REFERENCES "public"."migration_records"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "migration_issues" ADD CONSTRAINT "migration_issues_resolved_by_user_id_users_id_fk" FOREIGN KEY ("resolved_by_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "migration_issues" ADD CONSTRAINT "migration_issues_project_company_fk" FOREIGN KEY ("project_id","company_id") REFERENCES "public"."migration_projects"("id","company_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "migration_issues" ADD CONSTRAINT "migration_issues_record_project_company_fk" FOREIGN KEY ("record_id","project_id","company_id") REFERENCES "public"."migration_records"("id","project_id","company_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "migration_projects" ADD CONSTRAINT "migration_projects_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "migration_projects" ADD CONSTRAINT "migration_projects_created_by_user_id_users_id_fk" FOREIGN KEY ("created_by_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "migration_records" ADD CONSTRAINT "migration_records_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "migration_records" ADD CONSTRAINT "migration_records_project_id_migration_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."migration_projects"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "migration_records" ADD CONSTRAINT "migration_records_file_id_migration_files_id_fk" FOREIGN KEY ("file_id") REFERENCES "public"."migration_files"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "migration_records" ADD CONSTRAINT "migration_records_project_company_fk" FOREIGN KEY ("project_id","company_id") REFERENCES "public"."migration_projects"("id","company_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "migration_records" ADD CONSTRAINT "migration_records_file_project_company_fk" FOREIGN KEY ("file_id","project_id","company_id") REFERENCES "public"."migration_files"("id","project_id","company_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "migration_results" ADD CONSTRAINT "migration_results_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "migration_results" ADD CONSTRAINT "migration_results_project_id_migration_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."migration_projects"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "migration_results" ADD CONSTRAINT "migration_results_record_id_migration_records_id_fk" FOREIGN KEY ("record_id") REFERENCES "public"."migration_records"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "migration_results" ADD CONSTRAINT "migration_results_project_company_fk" FOREIGN KEY ("project_id","company_id") REFERENCES "public"."migration_projects"("id","company_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "migration_results" ADD CONSTRAINT "migration_results_record_project_company_fk" FOREIGN KEY ("record_id","project_id","company_id") REFERENCES "public"."migration_records"("id","project_id","company_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "product_brands" ADD CONSTRAINT "product_brands_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "product_categories" ADD CONSTRAINT "product_categories_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "product_categories" ADD CONSTRAINT "product_categories_parent_company_fk" FOREIGN KEY ("parent_id","company_id") REFERENCES "public"."product_categories"("id","company_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "product_external_codes" ADD CONSTRAINT "product_external_codes_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "product_external_codes" ADD CONSTRAINT "product_external_codes_product_id_products_id_fk" FOREIGN KEY ("product_id") REFERENCES "public"."products"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "product_external_codes" ADD CONSTRAINT "product_external_codes_product_company_fk" FOREIGN KEY ("product_id","company_id") REFERENCES "public"."products"("id","company_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "products" ADD CONSTRAINT "products_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "products" ADD CONSTRAINT "products_category_id_product_categories_id_fk" FOREIGN KEY ("category_id") REFERENCES "public"."product_categories"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "products" ADD CONSTRAINT "products_brand_id_product_brands_id_fk" FOREIGN KEY ("brand_id") REFERENCES "public"."product_brands"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "products" ADD CONSTRAINT "products_primary_supplier_id_suppliers_id_fk" FOREIGN KEY ("primary_supplier_id") REFERENCES "public"."suppliers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "products" ADD CONSTRAINT "products_category_company_fk" FOREIGN KEY ("category_id","company_id") REFERENCES "public"."product_categories"("id","company_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "products" ADD CONSTRAINT "products_brand_company_fk" FOREIGN KEY ("brand_id","company_id") REFERENCES "public"."product_brands"("id","company_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "products" ADD CONSTRAINT "products_supplier_company_fk" FOREIGN KEY ("primary_supplier_id","company_id") REFERENCES "public"."suppliers"("id","company_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "suppliers" ADD CONSTRAINT "suppliers_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "warehouses" ADD CONSTRAINT "warehouses_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "company_departments_company_code_uidx" ON "company_departments" USING btree ("company_id",upper(btrim("code")));--> statement-breakpoint
CREATE INDEX "company_departments_parent_idx" ON "company_departments" USING btree ("company_id","parent_id");--> statement-breakpoint
CREATE UNIQUE INDEX "custom_field_definitions_identity_company_uidx" ON "custom_field_definitions" USING btree ("id","company_id");--> statement-breakpoint
CREATE UNIQUE INDEX "custom_field_definitions_company_entity_key_uidx" ON "custom_field_definitions" USING btree ("company_id","entity_type","field_key");--> statement-breakpoint
CREATE INDEX "custom_field_definitions_company_entity_status_idx" ON "custom_field_definitions" USING btree ("company_id","entity_type","status");--> statement-breakpoint
CREATE UNIQUE INDEX "employee_permission_proposals_identity_company_uidx" ON "employee_permission_proposals" USING btree ("id","company_id");--> statement-breakpoint
CREATE UNIQUE INDEX "employee_permission_proposals_pending_uidx" ON "employee_permission_proposals" USING btree ("company_id","employee_id",lower(btrim("source_system")),lower(btrim("source_role_name"))) WHERE "employee_permission_proposals"."status" = 'pending';--> statement-breakpoint
CREATE INDEX "employee_permission_proposals_company_status_idx" ON "employee_permission_proposals" USING btree ("company_id","status","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "employees_company_code_uidx" ON "employees" USING btree ("company_id",upper(btrim("employee_code")));--> statement-breakpoint
CREATE UNIQUE INDEX "employees_company_user_uidx" ON "employees" USING btree ("company_id","user_id") WHERE "employees"."user_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "employees_company_department_idx" ON "employees" USING btree ("company_id","department_id");--> statement-breakpoint
CREATE UNIQUE INDEX "inventory_balances_identity_company_uidx" ON "inventory_balances" USING btree ("id","company_id");--> statement-breakpoint
CREATE UNIQUE INDEX "inventory_balances_scope_uidx" ON "inventory_balances" USING btree ("company_id","warehouse_id","product_id");--> statement-breakpoint
CREATE UNIQUE INDEX "inventory_document_lines_identity_company_uidx" ON "inventory_document_lines" USING btree ("id","company_id");--> statement-breakpoint
CREATE UNIQUE INDEX "inventory_document_lines_document_line_uidx" ON "inventory_document_lines" USING btree ("document_id","line_number");--> statement-breakpoint
CREATE INDEX "inventory_document_lines_company_product_idx" ON "inventory_document_lines" USING btree ("company_id","product_id");--> statement-breakpoint
CREATE UNIQUE INDEX "inventory_documents_company_number_uidx" ON "inventory_documents" USING btree ("company_id","document_number");--> statement-breakpoint
CREATE INDEX "inventory_documents_company_date_status_idx" ON "inventory_documents" USING btree ("company_id","business_date","status");--> statement-breakpoint
CREATE UNIQUE INDEX "inventory_movements_reversal_uidx" ON "inventory_movements" USING btree ("reversal_of_id") WHERE "inventory_movements"."reversal_of_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "inventory_movements_balance_idx" ON "inventory_movements" USING btree ("company_id","warehouse_id","product_id","business_date");--> statement-breakpoint
CREATE INDEX "inventory_movements_document_idx" ON "inventory_movements" USING btree ("company_id","document_id","document_line_id");--> statement-breakpoint
CREATE UNIQUE INDEX "migration_files_identity_company_uidx" ON "migration_files" USING btree ("id","company_id");--> statement-breakpoint
CREATE UNIQUE INDEX "migration_files_project_document_module_uidx" ON "migration_files" USING btree ("company_id","project_id","source_document_id","module");--> statement-breakpoint
CREATE INDEX "migration_files_project_status_idx" ON "migration_files" USING btree ("project_id","status");--> statement-breakpoint
CREATE UNIQUE INDEX "migration_issues_identity_company_uidx" ON "migration_issues" USING btree ("id","company_id");--> statement-breakpoint
CREATE INDEX "migration_issues_project_status_idx" ON "migration_issues" USING btree ("project_id","status","severity","id");--> statement-breakpoint
CREATE INDEX "migration_projects_company_status_created_idx" ON "migration_projects" USING btree ("company_id","status","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "migration_records_identity_company_uidx" ON "migration_records" USING btree ("id","company_id");--> statement-breakpoint
CREATE UNIQUE INDEX "migration_records_file_source_uidx" ON "migration_records" USING btree ("company_id","file_id","source_sheet","source_row_number");--> statement-breakpoint
CREATE INDEX "migration_records_project_status_idx" ON "migration_records" USING btree ("project_id","status","id");--> statement-breakpoint
CREATE INDEX "migration_records_project_entity_idx" ON "migration_records" USING btree ("project_id","entity_type","id");--> statement-breakpoint
CREATE UNIQUE INDEX "migration_results_identity_company_uidx" ON "migration_results" USING btree ("id","company_id");--> statement-breakpoint
CREATE UNIQUE INDEX "migration_results_record_entity_uidx" ON "migration_results" USING btree ("company_id","record_id","local_entity_type");--> statement-breakpoint
CREATE INDEX "migration_results_project_entity_idx" ON "migration_results" USING btree ("project_id","local_entity_type","id");--> statement-breakpoint
CREATE UNIQUE INDEX "product_brands_company_code_uidx" ON "product_brands" USING btree ("company_id",upper(btrim("code")));--> statement-breakpoint
CREATE UNIQUE INDEX "product_categories_company_code_uidx" ON "product_categories" USING btree ("company_id",upper(btrim("code")));--> statement-breakpoint
CREATE INDEX "product_categories_parent_idx" ON "product_categories" USING btree ("company_id","parent_id");--> statement-breakpoint
CREATE UNIQUE INDEX "product_external_codes_identity_company_uidx" ON "product_external_codes" USING btree ("id","company_id");--> statement-breakpoint
CREATE UNIQUE INDEX "product_external_codes_source_code_uidx" ON "product_external_codes" USING btree ("company_id",lower(btrim("source_system")),upper(btrim("external_code")));--> statement-breakpoint
CREATE INDEX "product_external_codes_product_idx" ON "product_external_codes" USING btree ("company_id","product_id");--> statement-breakpoint
CREATE UNIQUE INDEX "products_company_code_uidx" ON "products" USING btree ("company_id",upper(btrim("code")));--> statement-breakpoint
CREATE INDEX "products_company_category_idx" ON "products" USING btree ("company_id","category_id");--> statement-breakpoint
CREATE INDEX "products_company_brand_idx" ON "products" USING btree ("company_id","brand_id");--> statement-breakpoint
CREATE UNIQUE INDEX "suppliers_company_code_uidx" ON "suppliers" USING btree ("company_id",upper(btrim("code")));--> statement-breakpoint
CREATE UNIQUE INDEX "suppliers_company_tax_number_uidx" ON "suppliers" USING btree ("company_id","tax_number") WHERE "suppliers"."tax_number" IS NOT NULL AND btrim("suppliers"."tax_number") <> '';--> statement-breakpoint
CREATE UNIQUE INDEX "warehouses_company_code_uidx" ON "warehouses" USING btree ("company_id",upper(btrim("code")));--> statement-breakpoint
ALTER TABLE "order_items" ADD CONSTRAINT "order_items_product_id_products_id_fk" FOREIGN KEY ("product_id") REFERENCES "public"."products"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "order_items" ADD CONSTRAINT "order_items_product_company_fk" FOREIGN KEY ("product_id","company_id") REFERENCES "public"."products"("id","company_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "customer_groups" ADD CONSTRAINT "customer_groups_custom_values_check" CHECK (jsonb_typeof("customer_groups"."custom_values") = 'object');--> statement-breakpoint
ALTER TABLE "customer_org_units" ADD CONSTRAINT "customer_org_units_custom_values_check" CHECK (jsonb_typeof("customer_org_units"."custom_values") = 'object');--> statement-breakpoint
ALTER TABLE "customers" ADD CONSTRAINT "customers_custom_values_check" CHECK (jsonb_typeof("customers"."custom_values") = 'object');--> statement-breakpoint
ALTER TABLE "order_items" ADD CONSTRAINT "order_items_custom_values_check" CHECK (jsonb_typeof("order_items"."custom_values") = 'object');--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_custom_values_check" CHECK (jsonb_typeof("orders"."custom_values") = 'object');
