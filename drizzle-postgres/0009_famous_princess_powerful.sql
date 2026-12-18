DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM companies WHERE tax_number !~ '^[0-9A-Z]{15,20}$') THEN
    RAISE EXCEPTION '历史公司记录中存在格式无效的统一社会信用代码，请修正后重试迁移';
  END IF;
  IF EXISTS (SELECT 1 FROM customers WHERE tax_number !~ '^[0-9A-Z]{15,20}$') THEN
    RAISE EXCEPTION '历史客户记录中存在格式无效的统一社会信用代码，请修正后重试迁移';
  END IF;
END $$;--> statement-breakpoint
ALTER TABLE "companies" ADD CONSTRAINT "companies_tax_number_format_check" CHECK ("companies"."tax_number" ~ '^[0-9A-Z]{15,20}$');--> statement-breakpoint
ALTER TABLE "customers" ADD CONSTRAINT "customers_tax_number_format_check" CHECK ("customers"."tax_number" ~ '^[0-9A-Z]{15,20}$');
