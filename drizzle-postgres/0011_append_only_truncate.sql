CREATE TRIGGER "audit_logs_reject_truncate"
BEFORE TRUNCATE ON "audit_logs"
FOR EACH STATEMENT EXECUTE FUNCTION "system_management_reject_append_only_mutation"();
--> statement-breakpoint
CREATE TRIGGER "invoice_delivery_attempts_reject_truncate"
BEFORE TRUNCATE ON "invoice_delivery_attempts"
FOR EACH STATEMENT EXECUTE FUNCTION "system_management_reject_append_only_mutation"();
