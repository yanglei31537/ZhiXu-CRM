DROP INDEX "data_import_batches_active_file_uidx";--> statement-breakpoint
CREATE UNIQUE INDEX "data_import_batches_active_file_uidx" ON "data_import_batches" USING btree ("company_id","target_type","file_hash") WHERE "data_import_batches"."status" IN ('ready','committing','committed');
