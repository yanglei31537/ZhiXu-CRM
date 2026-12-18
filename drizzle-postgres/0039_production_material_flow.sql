CREATE TABLE "production_bom_lines" (
	"id" serial PRIMARY KEY NOT NULL,
	"company_id" integer NOT NULL,
	"bom_id" integer NOT NULL,
	"product_id" integer NOT NULL,
	"line_number" integer NOT NULL,
	"product_code" text NOT NULL,
	"product_name" text NOT NULL,
	"unit" text NOT NULL,
	"quantity" numeric(20, 6) NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "production_bom_lines_quantity_check" CHECK ("production_bom_lines"."quantity">0 AND "production_bom_lines"."line_number">0),
	CONSTRAINT "production_bom_lines_unit_check" CHECK (char_length(btrim("production_bom_lines"."unit"))>0)
);

--> statement-breakpoint
CREATE TABLE "production_boms" (
	"id" serial PRIMARY KEY NOT NULL,
	"company_id" integer NOT NULL,
	"product_id" integer NOT NULL,
	"product_code" text NOT NULL,
	"product_name" text NOT NULL,
	"unit" text NOT NULL,
	"version" integer NOT NULL,
	"output_quantity" numeric(20, 6) NOT NULL,
	"notes" text DEFAULT '' NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"created_by_user_id" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"archived_by_user_id" integer,
	"archived_at" timestamp with time zone,
	"archive_reason" text,
	CONSTRAINT "production_boms_quantity_check" CHECK ("production_boms"."output_quantity">0),
	CONSTRAINT "production_boms_version_check" CHECK ("production_boms"."version">0 AND "production_boms"."revision">0),
	CONSTRAINT "production_boms_unit_check" CHECK (char_length(btrim("production_boms"."unit"))>0),
	CONSTRAINT "production_boms_status_check" CHECK (("production_boms"."status"='active' AND "production_boms"."archived_at" IS NULL AND "production_boms"."archived_by_user_id" IS NULL AND "production_boms"."archive_reason" IS NULL) OR ("production_boms"."status"='archived' AND "production_boms"."archived_at" IS NOT NULL AND "production_boms"."archived_by_user_id" IS NOT NULL AND char_length(btrim("production_boms"."archive_reason"))>=4))
);

--> statement-breakpoint
CREATE TABLE "production_completions" (
	"id" serial PRIMARY KEY NOT NULL,
	"company_id" integer NOT NULL,
	"work_order_id" integer NOT NULL,
	"product_id" integer NOT NULL,
	"inventory_document_id" integer NOT NULL,
	"inventory_document_line_id" integer NOT NULL,
	"business_date" date NOT NULL,
	"batch_number" text DEFAULT '' NOT NULL,
	"quantity" numeric(20, 6) NOT NULL,
	"unit_cost" numeric(20, 6) NOT NULL,
	"material_cost" numeric(42, 12) NOT NULL,
	"capitalized_cost" numeric(42, 12) NOT NULL,
	"rounding_difference" numeric(42, 12) NOT NULL,
	"created_by_user_id" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "production_completions_cost_check" CHECK ("production_completions"."quantity">0 AND "production_completions"."unit_cost">=0 AND "production_completions"."material_cost">=0 AND "production_completions"."capitalized_cost"="production_completions"."quantity"*"production_completions"."unit_cost" AND "production_completions"."rounding_difference"="production_completions"."material_cost"-"production_completions"."capitalized_cost")
);

--> statement-breakpoint
CREATE TABLE "production_issue_lines" (
	"id" serial PRIMARY KEY NOT NULL,
	"company_id" integer NOT NULL,
	"issue_id" integer NOT NULL,
	"work_order_id" integer NOT NULL,
	"work_order_line_id" integer NOT NULL,
	"product_id" integer NOT NULL,
	"inventory_document_id" integer NOT NULL,
	"inventory_document_line_id" integer NOT NULL,
	"batch_number" text DEFAULT '' NOT NULL,
	"quantity" numeric(20, 6) NOT NULL,
	"unit_cost" numeric(20, 6) NOT NULL,
	"material_cost" numeric(42, 12) NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "production_issue_lines_cost_check" CHECK ("production_issue_lines"."quantity">0 AND "production_issue_lines"."unit_cost">=0 AND "production_issue_lines"."material_cost"="production_issue_lines"."quantity"*"production_issue_lines"."unit_cost")
);

--> statement-breakpoint
CREATE TABLE "production_issues" (
	"id" serial PRIMARY KEY NOT NULL,
	"company_id" integer NOT NULL,
	"work_order_id" integer NOT NULL,
	"inventory_document_id" integer NOT NULL,
	"business_date" date NOT NULL,
	"material_cost" numeric(42, 12) NOT NULL,
	"created_by_user_id" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "production_issues_cost_check" CHECK ("production_issues"."material_cost">=0)
);

--> statement-breakpoint
CREATE TABLE "production_requests" (
	"id" serial PRIMARY KEY NOT NULL,
	"company_id" integer NOT NULL,
	"request_id" text NOT NULL,
	"request_hash" text NOT NULL,
	"actor_user_id" integer NOT NULL,
	"response_json" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "production_requests_response_check" CHECK (jsonb_typeof("production_requests"."response_json")='object')
);

--> statement-breakpoint
CREATE TABLE "production_work_order_lines" (
	"id" serial PRIMARY KEY NOT NULL,
	"company_id" integer NOT NULL,
	"work_order_id" integer NOT NULL,
	"bom_id" integer NOT NULL,
	"bom_line_id" integer NOT NULL,
	"product_id" integer NOT NULL,
	"line_number" integer NOT NULL,
	"product_code" text NOT NULL,
	"product_name" text NOT NULL,
	"unit" text NOT NULL,
	"bom_quantity" numeric(20, 6) NOT NULL,
	"required_quantity" numeric(20, 6) NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "production_work_order_lines_quantity_check" CHECK ("production_work_order_lines"."required_quantity">0 AND "production_work_order_lines"."bom_quantity">0 AND "production_work_order_lines"."line_number">0)
);

--> statement-breakpoint
CREATE TABLE "production_work_orders" (
	"id" serial PRIMARY KEY NOT NULL,
	"company_id" integer NOT NULL,
	"work_order_number" text NOT NULL,
	"bom_id" integer NOT NULL,
	"bom_version" integer NOT NULL,
	"product_id" integer NOT NULL,
	"product_code" text NOT NULL,
	"product_name" text NOT NULL,
	"unit" text NOT NULL,
	"quantity" numeric(20, 6) NOT NULL,
	"bom_output_quantity" numeric(20, 6) NOT NULL,
	"source_warehouse_id" integer NOT NULL,
	"target_warehouse_id" integer NOT NULL,
	"planned_date" date NOT NULL,
	"notes" text DEFAULT '' NOT NULL,
	"status" text DEFAULT 'draft' NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"created_by_user_id" integer NOT NULL,
	"approved_by_user_id" integer,
	"approved_at" timestamp with time zone,
	"cancel_reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "production_work_orders_quantity_check" CHECK ("production_work_orders"."quantity">0 AND "production_work_orders"."bom_output_quantity">0),
	CONSTRAINT "production_work_orders_revision_check" CHECK ("production_work_orders"."revision">0 AND "production_work_orders"."bom_version">0),
	CONSTRAINT "production_work_orders_unit_check" CHECK (char_length(btrim("production_work_orders"."unit"))>0),
	CONSTRAINT "production_work_orders_status_check" CHECK ("production_work_orders"."status" IN ('draft','approved','issued','completed','cancelled')),
	CONSTRAINT "production_work_orders_approval_check" CHECK ("production_work_orders"."status" NOT IN ('approved','issued','completed') OR ("production_work_orders"."approved_by_user_id" IS NOT NULL AND "production_work_orders"."approved_at" IS NOT NULL)),
	CONSTRAINT "production_work_orders_cancel_check" CHECK ("production_work_orders"."status"<>'cancelled' OR char_length(btrim("production_work_orders"."cancel_reason"))>=4)
);

--> statement-breakpoint
CREATE UNIQUE INDEX "production_bom_lines_identity_company_uidx" ON "production_bom_lines" USING btree ("id","company_id");
--> statement-breakpoint
CREATE UNIQUE INDEX "production_bom_lines_source_uidx" ON "production_bom_lines" USING btree ("id","bom_id","company_id","product_id");
--> statement-breakpoint
CREATE UNIQUE INDEX "production_bom_lines_product_uidx" ON "production_bom_lines" USING btree ("bom_id","product_id");
--> statement-breakpoint
CREATE UNIQUE INDEX "production_bom_lines_number_uidx" ON "production_bom_lines" USING btree ("bom_id","line_number");
--> statement-breakpoint
CREATE UNIQUE INDEX "production_boms_identity_company_uidx" ON "production_boms" USING btree ("id","company_id");
--> statement-breakpoint
CREATE UNIQUE INDEX "production_boms_product_version_uidx" ON "production_boms" USING btree ("company_id","product_id","version");
--> statement-breakpoint
CREATE UNIQUE INDEX "production_boms_active_product_uidx" ON "production_boms" USING btree ("company_id","product_id") WHERE "production_boms"."status"='active';
--> statement-breakpoint
CREATE UNIQUE INDEX "production_boms_source_product_uidx" ON "production_boms" USING btree ("id","company_id","product_id");
--> statement-breakpoint
CREATE UNIQUE INDEX "production_completions_work_order_uidx" ON "production_completions" USING btree ("work_order_id");
--> statement-breakpoint
CREATE UNIQUE INDEX "production_completions_document_uidx" ON "production_completions" USING btree ("inventory_document_id");
--> statement-breakpoint
CREATE UNIQUE INDEX "production_completions_inventory_uidx" ON "production_completions" USING btree ("inventory_document_line_id");
--> statement-breakpoint
CREATE UNIQUE INDEX "production_issue_lines_work_line_uidx" ON "production_issue_lines" USING btree ("work_order_line_id");
--> statement-breakpoint
CREATE UNIQUE INDEX "production_issue_lines_inventory_uidx" ON "production_issue_lines" USING btree ("inventory_document_line_id");
--> statement-breakpoint
CREATE UNIQUE INDEX "production_issues_identity_company_uidx" ON "production_issues" USING btree ("id","company_id");
--> statement-breakpoint
CREATE UNIQUE INDEX "production_issues_work_order_uidx" ON "production_issues" USING btree ("work_order_id");
--> statement-breakpoint
CREATE UNIQUE INDEX "production_issues_document_uidx" ON "production_issues" USING btree ("inventory_document_id");
--> statement-breakpoint
CREATE UNIQUE INDEX "production_issues_source_uidx" ON "production_issues" USING btree ("id","work_order_id","inventory_document_id","company_id");
--> statement-breakpoint
CREATE UNIQUE INDEX "production_requests_company_key_uidx" ON "production_requests" USING btree ("company_id","request_id");
--> statement-breakpoint
CREATE UNIQUE INDEX "production_work_order_lines_identity_company_uidx" ON "production_work_order_lines" USING btree ("id","company_id");
--> statement-breakpoint
CREATE UNIQUE INDEX "production_work_order_lines_source_uidx" ON "production_work_order_lines" USING btree ("id","work_order_id","company_id","product_id");
--> statement-breakpoint
CREATE UNIQUE INDEX "production_work_order_lines_product_uidx" ON "production_work_order_lines" USING btree ("work_order_id","product_id");
--> statement-breakpoint
CREATE UNIQUE INDEX "production_work_order_lines_number_uidx" ON "production_work_order_lines" USING btree ("work_order_id","line_number");
--> statement-breakpoint
CREATE UNIQUE INDEX "production_work_orders_identity_company_uidx" ON "production_work_orders" USING btree ("id","company_id");
--> statement-breakpoint
CREATE UNIQUE INDEX "production_work_orders_number_uidx" ON "production_work_orders" USING btree ("company_id","work_order_number");
--> statement-breakpoint
CREATE UNIQUE INDEX "production_work_orders_source_bom_uidx" ON "production_work_orders" USING btree ("id","bom_id","company_id");
--> statement-breakpoint
CREATE UNIQUE INDEX "production_work_orders_source_product_uidx" ON "production_work_orders" USING btree ("id","company_id","product_id");
--> statement-breakpoint
ALTER TABLE "inventory_documents" DROP CONSTRAINT "inventory_documents_type_check";
--> statement-breakpoint
ALTER TABLE "inventory_movements" DROP CONSTRAINT "inventory_movements_type_check";
--> statement-breakpoint
ALTER TABLE "inventory_movements" DROP CONSTRAINT "inventory_movements_direction_check";
--> statement-breakpoint
ALTER TABLE "production_bom_lines" ADD CONSTRAINT "production_bom_lines_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "production_bom_lines" ADD CONSTRAINT "production_bom_lines_bom_company_fk" FOREIGN KEY ("bom_id","company_id") REFERENCES "public"."production_boms"("id","company_id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "production_bom_lines" ADD CONSTRAINT "production_bom_lines_product_company_fk" FOREIGN KEY ("product_id","company_id") REFERENCES "public"."products"("id","company_id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "production_boms" ADD CONSTRAINT "production_boms_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "production_boms" ADD CONSTRAINT "production_boms_created_by_user_id_users_id_fk" FOREIGN KEY ("created_by_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "production_boms" ADD CONSTRAINT "production_boms_archived_by_user_id_users_id_fk" FOREIGN KEY ("archived_by_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "production_boms" ADD CONSTRAINT "production_boms_product_company_fk" FOREIGN KEY ("product_id","company_id") REFERENCES "public"."products"("id","company_id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "production_completions" ADD CONSTRAINT "production_completions_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "production_completions" ADD CONSTRAINT "production_completions_created_by_user_id_users_id_fk" FOREIGN KEY ("created_by_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "production_completions" ADD CONSTRAINT "production_completions_source_fk" FOREIGN KEY ("work_order_id","company_id","product_id") REFERENCES "public"."production_work_orders"("id","company_id","product_id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "production_completions" ADD CONSTRAINT "production_completions_inventory_fk" FOREIGN KEY ("inventory_document_line_id","inventory_document_id","company_id","product_id") REFERENCES "public"."inventory_document_lines"("id","document_id","company_id","product_id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "production_issue_lines" ADD CONSTRAINT "production_issue_lines_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "production_issue_lines" ADD CONSTRAINT "production_issue_lines_header_fk" FOREIGN KEY ("issue_id","work_order_id","inventory_document_id","company_id") REFERENCES "public"."production_issues"("id","work_order_id","inventory_document_id","company_id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "production_issue_lines" ADD CONSTRAINT "production_issue_lines_source_fk" FOREIGN KEY ("work_order_line_id","work_order_id","company_id","product_id") REFERENCES "public"."production_work_order_lines"("id","work_order_id","company_id","product_id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "production_issue_lines" ADD CONSTRAINT "production_issue_lines_inventory_fk" FOREIGN KEY ("inventory_document_line_id","inventory_document_id","company_id","product_id") REFERENCES "public"."inventory_document_lines"("id","document_id","company_id","product_id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "production_issues" ADD CONSTRAINT "production_issues_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "production_issues" ADD CONSTRAINT "production_issues_created_by_user_id_users_id_fk" FOREIGN KEY ("created_by_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "production_issues" ADD CONSTRAINT "production_issues_work_order_fk" FOREIGN KEY ("work_order_id","company_id") REFERENCES "public"."production_work_orders"("id","company_id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "production_issues" ADD CONSTRAINT "production_issues_document_fk" FOREIGN KEY ("inventory_document_id","company_id") REFERENCES "public"."inventory_documents"("id","company_id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "production_requests" ADD CONSTRAINT "production_requests_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "production_requests" ADD CONSTRAINT "production_requests_actor_user_id_users_id_fk" FOREIGN KEY ("actor_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "production_work_order_lines" ADD CONSTRAINT "production_work_order_lines_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "production_work_order_lines" ADD CONSTRAINT "production_work_order_lines_header_bom_fk" FOREIGN KEY ("work_order_id","bom_id","company_id") REFERENCES "public"."production_work_orders"("id","bom_id","company_id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "production_work_order_lines" ADD CONSTRAINT "production_work_order_lines_bom_source_fk" FOREIGN KEY ("bom_line_id","bom_id","company_id","product_id") REFERENCES "public"."production_bom_lines"("id","bom_id","company_id","product_id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "production_work_orders" ADD CONSTRAINT "production_work_orders_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "production_work_orders" ADD CONSTRAINT "production_work_orders_created_by_user_id_users_id_fk" FOREIGN KEY ("created_by_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "production_work_orders" ADD CONSTRAINT "production_work_orders_approved_by_user_id_users_id_fk" FOREIGN KEY ("approved_by_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "production_work_orders" ADD CONSTRAINT "production_work_orders_bom_product_fk" FOREIGN KEY ("bom_id","company_id","product_id") REFERENCES "public"."production_boms"("id","company_id","product_id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "production_work_orders" ADD CONSTRAINT "production_work_orders_source_warehouse_fk" FOREIGN KEY ("source_warehouse_id","company_id") REFERENCES "public"."warehouses"("id","company_id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "production_work_orders" ADD CONSTRAINT "production_work_orders_target_warehouse_fk" FOREIGN KEY ("target_warehouse_id","company_id") REFERENCES "public"."warehouses"("id","company_id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX "production_work_orders_company_status_idx" ON "production_work_orders" USING btree ("company_id","status","planned_date");
--> statement-breakpoint
ALTER TABLE "inventory_documents" ADD CONSTRAINT "inventory_documents_type_check" CHECK ("inventory_documents"."document_type" IN ('opening','purchase_receipt','sales_issue','purchase_return','sales_return','transfer','adjustment','reversal','production_issue','production_receipt'));
--> statement-breakpoint
ALTER TABLE "inventory_movements" ADD CONSTRAINT "inventory_movements_type_check" CHECK ("inventory_movements"."movement_type" IN ('opening','purchase_in','sales_out','purchase_return','sales_return','transfer_in','transfer_out','adjustment','reversal','production_out','production_in'));
--> statement-breakpoint
ALTER TABLE "inventory_movements" ADD CONSTRAINT "inventory_movements_direction_check" CHECK ((
    "inventory_movements"."movement_type" IN ('opening','purchase_in','sales_return','transfer_in','production_in') AND "inventory_movements"."quantity_delta" > 0
  ) OR (
    "inventory_movements"."movement_type" IN ('sales_out','purchase_return','transfer_out','production_out') AND "inventory_movements"."quantity_delta" < 0
  ) OR (
    "inventory_movements"."movement_type" IN ('adjustment','reversal') AND "inventory_movements"."quantity_delta" <> 0
  ));
--> statement-breakpoint
CREATE FUNCTION zhixu_guard_production_bom() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='DELETE' THEN RAISE EXCEPTION 'BOM versions cannot be deleted' USING ERRCODE='55000'; END IF;
  IF OLD.status<>'active' OR NEW.status<>'archived' OR NEW.revision<>OLD.revision+1
    OR (to_jsonb(NEW)-ARRAY['status','revision','archived_by_user_id','archived_at','archive_reason']) IS DISTINCT FROM
       (to_jsonb(OLD)-ARRAY['status','revision','archived_by_user_id','archived_at','archive_reason'])
  THEN RAISE EXCEPTION 'BOM snapshot is immutable; create a new version' USING ERRCODE='55000'; END IF;
  RETURN NEW;
END; $$;
CREATE TRIGGER production_boms_guard BEFORE UPDATE OR DELETE ON production_boms FOR EACH ROW EXECUTE FUNCTION zhixu_guard_production_bom();
CREATE TRIGGER production_boms_no_truncate BEFORE TRUNCATE ON production_boms FOR EACH STATEMENT EXECUTE FUNCTION system_management_reject_append_only_mutation();
CREATE TRIGGER production_bom_lines_immutable BEFORE UPDATE OR DELETE ON production_bom_lines FOR EACH ROW EXECUTE FUNCTION system_management_reject_append_only_mutation();
CREATE TRIGGER production_bom_lines_no_truncate BEFORE TRUNCATE ON production_bom_lines FOR EACH STATEMENT EXECUTE FUNCTION system_management_reject_append_only_mutation();
--> statement-breakpoint
CREATE FUNCTION zhixu_validate_production_bom() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE b production_boms%ROWTYPE; target_id integer; line_count integer; cyclic boolean;
BEGIN
  target_id:=CASE WHEN TG_TABLE_NAME='production_boms' THEN (to_jsonb(NEW)->>'id')::integer ELSE (to_jsonb(NEW)->>'bom_id')::integer END;
  SELECT * INTO b FROM production_boms WHERE id=target_id;
  SELECT COUNT(*) INTO line_count FROM production_bom_lines WHERE bom_id=b.id AND company_id=b.company_id;
  IF line_count<1 OR line_count>100 OR EXISTS(SELECT 1 FROM production_bom_lines WHERE bom_id=b.id AND product_id=b.product_id)
  THEN RAISE EXCEPTION 'BOM needs 1-100 distinct non-self material lines' USING ERRCODE='23514'; END IF;
  IF b.status='active' THEN
    WITH RECURSIVE reach(id) AS (
      SELECT product_id FROM production_bom_lines WHERE bom_id=b.id AND company_id=b.company_id
      UNION SELECT l.product_id FROM reach r JOIN production_boms x ON x.product_id=r.id AND x.company_id=b.company_id AND x.status='active'
        JOIN production_bom_lines l ON l.bom_id=x.id AND l.company_id=x.company_id
    ) SELECT EXISTS(SELECT 1 FROM reach WHERE id=b.product_id) INTO cyclic;
    IF cyclic THEN RAISE EXCEPTION 'Active BOM graph is cyclic' USING ERRCODE='23514'; END IF;
  END IF;
  RETURN NEW;
END; $$;
CREATE CONSTRAINT TRIGGER production_bom_shape AFTER INSERT OR UPDATE ON production_boms DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION zhixu_validate_production_bom();
CREATE CONSTRAINT TRIGGER production_bom_line_shape AFTER INSERT ON production_bom_lines DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION zhixu_validate_production_bom();
--> statement-breakpoint
CREATE FUNCTION zhixu_guard_production_work_order() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='DELETE' THEN RAISE EXCEPTION 'Production work orders cannot be deleted' USING ERRCODE='55000'; END IF;
  IF NEW.revision<>OLD.revision+1 OR NOT (
    OLD.status='draft' AND NEW.status IN ('approved','cancelled') OR
    OLD.status='approved' AND NEW.status IN ('issued','cancelled') OR
    OLD.status='issued' AND NEW.status='completed')
    OR (to_jsonb(NEW)-ARRAY['status','revision','approved_by_user_id','approved_at','cancel_reason','updated_at']) IS DISTINCT FROM
       (to_jsonb(OLD)-ARRAY['status','revision','approved_by_user_id','approved_at','cancel_reason','updated_at'])
    OR (OLD.approved_by_user_id IS NOT NULL AND (NEW.approved_by_user_id IS DISTINCT FROM OLD.approved_by_user_id OR NEW.approved_at IS DISTINCT FROM OLD.approved_at))
  THEN RAISE EXCEPTION 'Production snapshot or state transition is invalid' USING ERRCODE='55000'; END IF;
  RETURN NEW;
END; $$;
CREATE TRIGGER production_work_order_guard BEFORE UPDATE OR DELETE ON production_work_orders FOR EACH ROW EXECUTE FUNCTION zhixu_guard_production_work_order();
CREATE TRIGGER production_work_order_no_truncate BEFORE TRUNCATE ON production_work_orders FOR EACH STATEMENT EXECUTE FUNCTION system_management_reject_append_only_mutation();
CREATE TRIGGER production_work_lines_immutable BEFORE UPDATE OR DELETE ON production_work_order_lines FOR EACH ROW EXECUTE FUNCTION system_management_reject_append_only_mutation();
CREATE TRIGGER production_work_lines_no_truncate BEFORE TRUNCATE ON production_work_order_lines FOR EACH STATEMENT EXECUTE FUNCTION system_management_reject_append_only_mutation();
CREATE TRIGGER production_issues_immutable BEFORE UPDATE OR DELETE ON production_issues FOR EACH ROW EXECUTE FUNCTION system_management_reject_append_only_mutation();
CREATE TRIGGER production_issues_no_truncate BEFORE TRUNCATE ON production_issues FOR EACH STATEMENT EXECUTE FUNCTION system_management_reject_append_only_mutation();
CREATE TRIGGER production_issue_lines_immutable BEFORE UPDATE OR DELETE ON production_issue_lines FOR EACH ROW EXECUTE FUNCTION system_management_reject_append_only_mutation();
CREATE TRIGGER production_issue_lines_no_truncate BEFORE TRUNCATE ON production_issue_lines FOR EACH STATEMENT EXECUTE FUNCTION system_management_reject_append_only_mutation();
CREATE TRIGGER production_completions_immutable BEFORE UPDATE OR DELETE ON production_completions FOR EACH ROW EXECUTE FUNCTION system_management_reject_append_only_mutation();
CREATE TRIGGER production_completions_no_truncate BEFORE TRUNCATE ON production_completions FOR EACH STATEMENT EXECUTE FUNCTION system_management_reject_append_only_mutation();
--> statement-breakpoint
CREATE FUNCTION zhixu_validate_production_work_order() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE w production_work_orders%ROWTYPE; i production_issues%ROWTYPE; c production_completions%ROWTYPE;
  target_id integer; material_count integer; issued_count integer; material_total numeric;
BEGIN
  target_id:=CASE WHEN TG_TABLE_NAME='production_work_orders' THEN (to_jsonb(NEW)->>'id')::integer ELSE (to_jsonb(NEW)->>'work_order_id')::integer END;
  SELECT * INTO w FROM production_work_orders WHERE id=target_id;
  SELECT * INTO i FROM production_issues WHERE work_order_id=w.id AND company_id=w.company_id;
  SELECT * INTO c FROM production_completions WHERE work_order_id=w.id AND company_id=w.company_id;
  SELECT COUNT(*) INTO material_count FROM production_work_order_lines WHERE work_order_id=w.id AND company_id=w.company_id;
  IF material_count<1 OR material_count>100 OR EXISTS(SELECT 1 FROM production_work_order_lines l JOIN production_bom_lines b ON b.id=l.bom_line_id AND b.company_id=l.company_id
      WHERE l.work_order_id=w.id AND (l.required_quantity*w.bom_output_quantity<>w.quantity*l.bom_quantity OR l.bom_quantity<>b.quantity OR l.unit<>b.unit OR l.product_id=w.product_id))
  THEN RAISE EXCEPTION 'Production requirements differ from immutable BOM snapshot' USING ERRCODE='23514'; END IF;
  IF (w.status IN ('draft','approved','cancelled') AND (i.id IS NOT NULL OR c.id IS NOT NULL)) OR
     (w.status='issued' AND (i.id IS NULL OR c.id IS NOT NULL)) OR
     (w.status='completed' AND (i.id IS NULL OR c.id IS NULL))
  THEN RAISE EXCEPTION 'Production state must match actual posted inventory' USING ERRCODE='23514'; END IF;
  IF i.id IS NOT NULL THEN
    SELECT COUNT(*),COALESCE(SUM(material_cost),0) INTO issued_count,material_total FROM production_issue_lines WHERE issue_id=i.id AND company_id=i.company_id;
    IF issued_count<>material_count OR material_total<>i.material_cost OR EXISTS(
      SELECT 1 FROM production_issue_lines x JOIN production_work_order_lines l ON l.id=x.work_order_line_id AND l.company_id=x.company_id
      JOIN inventory_document_lines d ON d.id=x.inventory_document_line_id AND d.company_id=x.company_id
      WHERE x.issue_id=i.id AND (x.quantity<>l.required_quantity OR x.quantity<>d.quantity OR x.unit_cost<>d.unit_cost OR x.batch_number<>d.batch_number))
      OR NOT EXISTS(SELECT 1 FROM inventory_documents d WHERE d.id=i.inventory_document_id AND d.company_id=w.company_id AND d.status='posted' AND d.document_type='production_issue' AND d.warehouse_id=w.source_warehouse_id AND d.business_date=i.business_date)
    THEN RAISE EXCEPTION 'Production issue requires all materials with exact posted cost' USING ERRCODE='23514'; END IF;
  END IF;
  IF c.id IS NOT NULL AND (c.quantity<>w.quantity OR c.material_cost<>i.material_cost OR c.unit_cost<>ROUND(i.material_cost/w.quantity,6) OR c.business_date<i.business_date
      OR NOT EXISTS(SELECT 1 FROM inventory_documents d JOIN inventory_document_lines l ON l.document_id=d.id AND l.company_id=d.company_id
       WHERE d.id=c.inventory_document_id AND d.company_id=w.company_id AND d.status='posted' AND d.document_type='production_receipt' AND d.warehouse_id=w.target_warehouse_id
       AND d.business_date=c.business_date AND l.id=c.inventory_document_line_id AND l.quantity=c.quantity AND l.unit_cost=c.unit_cost AND l.batch_number=c.batch_number))
  THEN RAISE EXCEPTION 'Production completion must capitalize actual issued material cost' USING ERRCODE='23514'; END IF;
  RETURN NEW;
END; $$;
CREATE CONSTRAINT TRIGGER production_work_order_consistency AFTER INSERT OR UPDATE ON production_work_orders DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION zhixu_validate_production_work_order();
CREATE CONSTRAINT TRIGGER production_work_line_consistency AFTER INSERT ON production_work_order_lines DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION zhixu_validate_production_work_order();
CREATE CONSTRAINT TRIGGER production_issue_consistency AFTER INSERT ON production_issues DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION zhixu_validate_production_work_order();
CREATE CONSTRAINT TRIGGER production_issue_line_consistency AFTER INSERT ON production_issue_lines DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION zhixu_validate_production_work_order();
CREATE CONSTRAINT TRIGGER production_completion_consistency AFTER INSERT ON production_completions DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION zhixu_validate_production_work_order();
