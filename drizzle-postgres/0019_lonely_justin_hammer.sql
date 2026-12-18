ALTER TABLE "email_delivery_logs" ADD COLUMN "content_hash" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "email_delivery_logs" ADD CONSTRAINT "email_delivery_logs_content_hash_check" CHECK ("email_delivery_logs"."content_hash" = '' OR "email_delivery_logs"."content_hash" ~ '^[0-9a-f]{64}$');--> statement-breakpoint
CREATE OR REPLACE FUNCTION "system_management_email_delivery_lifecycle"()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
	IF TG_OP = 'DELETE' THEN
		RAISE EXCEPTION 'table % is traceable and cannot be deleted from', TG_TABLE_NAME USING ERRCODE = '55000';
	END IF;
	IF OLD.status <> 'sending' OR NEW.status NOT IN ('sent','failed','unknown') THEN
		RAISE EXCEPTION 'email delivery can only leave sending once' USING ERRCODE = '55000';
	END IF;
	IF NEW.id <> OLD.id
		OR NEW.company_id <> OLD.company_id
		OR NEW.email_config_id <> OLD.email_config_id
		OR NEW.invoice_request_id IS DISTINCT FROM OLD.invoice_request_id
		OR NEW.actor_user_id <> OLD.actor_user_id
		OR NEW.purpose <> OLD.purpose
		OR NEW.recipient_email <> OLD.recipient_email
		OR NEW.subject <> OLD.subject
		OR NEW.content_hash <> OLD.content_hash
		OR NEW.idempotency_key <> OLD.idempotency_key
		OR NEW.config_revision <> OLD.config_revision
		OR NEW.created_at <> OLD.created_at THEN
		RAISE EXCEPTION 'immutable email delivery fields cannot be changed' USING ERRCODE = '55000';
	END IF;
	RETURN NEW;
END;
$$;
