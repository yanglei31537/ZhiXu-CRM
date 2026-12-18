-- Additive compatibility for the deployed 0032 with SHA256 dc83dab70c9b2c83b800f6e7b2693b64bc2ff45babfd37a29d8d3aba6b9eb0e9.
-- Do not rewrite 0032 or historical receipt amounts, inventory, bills, requests or version snapshots.
-- A single DO statement is atomic even when a maintenance client executes this file without an outer BEGIN.
DO $migration$
DECLARE
  had_quantity_before boolean;
BEGIN
  -- Exclude concurrent receiving while deriving the posting sequence. Receipts use generated IDs after
  -- locking their purchase order; business_date can be backdated across batches and is NOT that sequence.
  -- Do not wait while holding a partial set of table locks: existing writers can read parent tables
  -- through foreign keys / 0052 guards in the opposite order. Fail safely instead of deadlocking them.
  BEGIN
    LOCK TABLE purchase_orders, purchase_order_lines, purchase_receipts, purchase_receipt_lines IN ACCESS EXCLUSIVE MODE NOWAIT;
  EXCEPTION WHEN lock_not_available THEN
    RAISE EXCEPTION '采购记录正在使用，兼容升级未执行。请暂停采购相关录入及查询后重试升级，历史数据未修改。'
      USING ERRCODE='P0054', DETAIL='legacy_purchase_upgrade_busy';
  END;

  SELECT EXISTS (
    SELECT 1 FROM pg_attribute
    WHERE attrelid='purchase_receipt_lines'::regclass AND attname='quantity_before' AND NOT attisdropped
  ) INTO had_quantity_before;

  IF EXISTS (SELECT 1 FROM purchase_orders
    WHERE status='cancelled' AND (cancel_reason IS NULL OR char_length(btrim(cancel_reason)) NOT BETWEEN 4 AND 500)) THEN
    RAISE EXCEPTION '旧采购取消记录缺少有效原因；兼容升级已回滚，请先人工核对，未改写历史记录。'
      USING ERRCODE='P0054', DETAIL='legacy_purchase_cancel_reason_invalid';
  END IF;

  IF EXISTS (
    SELECT 1 FROM purchase_order_lines p
    LEFT JOIN (SELECT company_id,purchase_order_line_id,SUM(quantity) AS received_quantity
      FROM purchase_receipt_lines GROUP BY company_id,purchase_order_line_id) r
      ON r.company_id=p.company_id AND r.purchase_order_line_id=p.id
    WHERE p.received_quantity IS DISTINCT FROM COALESCE(r.received_quantity,0)
  ) THEN
    RAISE EXCEPTION '旧采购累计收货数量与来源明细不一致；兼容升级已回滚，请先人工核对，未改写库存或数量。'
      USING ERRCODE='P0054', DETAIL='legacy_purchase_received_quantity_mismatch';
  END IF;

  IF EXISTS (
    WITH receipt_sequence AS (
      SELECT r.*,COALESCE(SUM(r.quantity) OVER (
        PARTITION BY r.company_id,r.purchase_order_line_id ORDER BY r.receipt_id,r.id
        ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING),0) AS expected_before
      FROM purchase_receipt_lines r
    )
    SELECT 1 FROM receipt_sequence r
    JOIN purchase_order_lines p ON p.id=r.purchase_order_line_id AND p.company_id=r.company_id
    WHERE r.unit_price IS DISTINCT FROM p.unit_price OR r.tax_rate IS DISTINCT FROM p.tax_rate
      OR r.amount_excluding_tax IS DISTINCT FROM
        ROUND((r.expected_before+r.quantity)*r.unit_price,2)-ROUND(r.expected_before*r.unit_price,2)
      OR r.tax_amount IS DISTINCT FROM
        ROUND(ROUND((r.expected_before+r.quantity)*r.unit_price,2)*r.tax_rate,2)-ROUND(ROUND(r.expected_before*r.unit_price,2)*r.tax_rate,2)
      OR r.amount_including_tax IS DISTINCT FROM r.amount_excluding_tax+r.tax_amount
  ) THEN
    RAISE EXCEPTION '旧采购分次收货金额与累计差额口径不一致；兼容升级已回滚。请人工核对原收货、库存及往来账款，系统不会改写历史钱数。'
      USING ERRCODE='P0054', DETAIL='legacy_purchase_amount_mismatch';
  END IF;

  IF NOT had_quantity_before THEN
    ALTER TABLE purchase_receipt_lines ADD COLUMN quantity_before numeric(20,6);
    -- Only newly introduced metadata is populated. Existing business columns are never updated.
    WITH receipt_sequence AS (
      SELECT id,COALESCE(SUM(quantity) OVER (
        PARTITION BY company_id,purchase_order_line_id ORDER BY receipt_id,id
        ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING),0) AS expected_before
      FROM purchase_receipt_lines
    )
    UPDATE purchase_receipt_lines r SET quantity_before=s.expected_before
    FROM receipt_sequence s WHERE r.id=s.id;
  ELSE
    -- An already-upgraded database is checked, never silently "repaired" by overwriting its metadata.
    IF EXISTS (
      WITH receipt_sequence AS (
        SELECT quantity_before,COALESCE(SUM(quantity) OVER (
          PARTITION BY company_id,purchase_order_line_id ORDER BY receipt_id,id
          ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING),0) AS expected_before
        FROM purchase_receipt_lines
      ) SELECT 1 FROM receipt_sequence WHERE quantity_before IS DISTINCT FROM expected_before
    ) THEN
      RAISE EXCEPTION '采购收货既有累计数量元数据不一致；兼容升级已回滚，请先人工核对，未覆盖既有数据。'
        USING ERRCODE='P0054', DETAIL='legacy_purchase_quantity_before_mismatch';
    END IF;
  END IF;

  ALTER TABLE purchase_receipt_lines ALTER COLUMN quantity_before SET NOT NULL;
  ALTER TABLE purchase_receipt_lines DROP CONSTRAINT purchase_receipt_lines_quantity_check;
  ALTER TABLE purchase_receipt_lines ADD CONSTRAINT purchase_receipt_lines_quantity_check
    CHECK (quantity>0 AND quantity_before>=0);
  ALTER TABLE purchase_receipt_lines DROP CONSTRAINT purchase_receipt_lines_amount_check;
  ALTER TABLE purchase_receipt_lines ADD CONSTRAINT purchase_receipt_lines_amount_check CHECK (
    amount_excluding_tax=ROUND((quantity_before+quantity)*unit_price,2)-ROUND(quantity_before*unit_price,2)
    AND tax_amount=ROUND(ROUND((quantity_before+quantity)*unit_price,2)*tax_rate,2)-ROUND(ROUND(quantity_before*unit_price,2)*tax_rate,2)
    AND amount_including_tax=amount_excluding_tax+tax_amount);
  ALTER TABLE purchase_orders DROP CONSTRAINT purchase_orders_cancel_check;
  ALTER TABLE purchase_orders ADD CONSTRAINT purchase_orders_cancel_check
    CHECK (status<>'cancelled' OR (cancel_reason IS NOT NULL AND char_length(btrim(cancel_reason)) BETWEEN 4 AND 500));
END
$migration$;
