-- Historical free-form reasons remain intact. Never infer a category from the text.
ALTER TABLE crm_opportunities ADD COLUMN loss_category text
  CHECK (loss_category IS NULL OR (stage='lost' AND loss_category IN
    ('预算或价格','需求不符','竞品胜出','交付周期','项目暂停','联系中断','其他')));
--> statement-breakpoint
CREATE INDEX crm_forecast_expected_idx ON crm_opportunities(company_id,expected_close_date,stage,id)
  WHERE status='active';
--> statement-breakpoint
CREATE INDEX crm_forecast_conversions_idx ON sales_quotations(company_id,opportunity_id,converted_order_id)
  WHERE status='converted' AND opportunity_id IS NOT NULL;
--> statement-breakpoint
CREATE INDEX crm_forecast_history_idx ON crm_record_versions(company_id, entity_id, (snapshot_json->>'stage'), revision)
  INCLUDE (created_at)
  WHERE entity_type='opportunity' AND action IN ('create','progress');
