DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM companies GROUP BY upper(btrim(tax_number)) HAVING COUNT(*) > 1
  ) THEN
    RAISE EXCEPTION '公司税号规范化后存在重复，请先合并或修正历史公司记录';
  END IF;
  IF EXISTS (
    SELECT 1 FROM customers GROUP BY company_id,upper(btrim(tax_number)) HAVING COUNT(*) > 1
  ) THEN
    RAISE EXCEPTION '同一公司内客户税号规范化后存在重复，请先合并或修正历史客户记录';
  END IF;
  IF EXISTS (
    SELECT 1 FROM orders WHERE customer_order_number IS NOT NULL AND btrim(customer_order_number)<>''
    GROUP BY company_id,btrim(customer_order_number) HAVING COUNT(*) > 1
  ) THEN
    RAISE EXCEPTION '同一公司内客户订单号去除首尾空格后存在重复，请先修正历史订单';
  END IF;
END $$;--> statement-breakpoint
UPDATE companies SET tax_number=upper(btrim(tax_number)) WHERE tax_number<>upper(btrim(tax_number));--> statement-breakpoint
UPDATE customers SET tax_number=upper(btrim(tax_number)) WHERE tax_number<>upper(btrim(tax_number));--> statement-breakpoint
UPDATE orders SET customer_order_number=btrim(customer_order_number)
  WHERE customer_order_number IS NOT NULL AND customer_order_number<>btrim(customer_order_number);--> statement-breakpoint
ALTER TABLE "companies" ADD CONSTRAINT "companies_tax_number_canonical_check" CHECK ("companies"."tax_number" = upper(btrim("companies"."tax_number")));--> statement-breakpoint
ALTER TABLE "customers" ADD CONSTRAINT "customers_tax_number_canonical_check" CHECK ("customers"."tax_number" = upper(btrim("customers"."tax_number")));--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_customer_order_number_canonical_check" CHECK ("orders"."customer_order_number" IS NULL OR "orders"."customer_order_number" = btrim("orders"."customer_order_number"));
