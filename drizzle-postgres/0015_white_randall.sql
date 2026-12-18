ALTER TABLE "invoice_reconciliations" DROP CONSTRAINT "invoice_reconciliations_resolution_type_check";--> statement-breakpoint
ALTER TABLE "invoice_reconciliations" DROP CONSTRAINT "invoice_reconciliations_resolution_state_check";--> statement-breakpoint
DROP INDEX "invoice_reconciliations_new_invoice_number_uidx";--> statement-breakpoint
ALTER TABLE "invoice_reconciliations" ADD CONSTRAINT "invoice_reconciliations_resolution_type_check" CHECK ("invoice_reconciliations"."resolution_type" IS NULL OR "invoice_reconciliations"."resolution_type" IN ('red_only','no_invoice_change'));--> statement-breakpoint
ALTER TABLE "invoice_reconciliations" ADD CONSTRAINT "invoice_reconciliations_resolution_state_check" CHECK ((
    "invoice_reconciliations"."status" = 'pending'
    AND "invoice_reconciliations"."resolution_type" IS NULL
    AND "invoice_reconciliations"."resolved_by_user_id" IS NULL
    AND "invoice_reconciliations"."resolved_by" IS NULL
    AND "invoice_reconciliations"."resolved_at" IS NULL
    AND "invoice_reconciliations"."resolution_note" IS NULL
    AND "invoice_reconciliations"."new_invoice_number" IS NULL
  ) OR (
    "invoice_reconciliations"."status" = 'resolved'
    AND "invoice_reconciliations"."resolution_type" IS NOT NULL
    AND "invoice_reconciliations"."resolved_by_user_id" IS NOT NULL
    AND "invoice_reconciliations"."resolved_by" IS NOT NULL
    AND "invoice_reconciliations"."resolved_at" IS NOT NULL
    AND char_length(btrim("invoice_reconciliations"."resolution_note")) BETWEEN 4 AND 500
    AND (
      ("invoice_reconciliations"."resolution_type" = 'red_only' AND "invoice_reconciliations"."new_invoice_number" IS NULL)
      OR ("invoice_reconciliations"."resolution_type" = 'no_invoice_change' AND char_length(btrim("invoice_reconciliations"."new_invoice_number")) BETWEEN 1 AND 100)
    )
  ));