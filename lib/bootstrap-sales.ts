// Financial dashboard aggregates use the same confirmed-order basis as reports.
// Returns affect the period in which the return was posted, not the original sale.
export const BOOTSTRAP_ORDER_SUMMARY_SQL = `
WITH selected AS (SELECT ?::integer AS company_id, ?::text AS business_month),
confirmed AS (
  SELECT o.* FROM orders o,selected s
  WHERE o.company_id=s.company_id AND o.status IN ('stored','completed')
), returned_by_order AS (
  SELECT r.order_id,SUM(r.amount_including_tax) AS amount FROM inventory_returns r,selected s
  WHERE r.company_id=s.company_id AND r.kind='sales_return' GROUP BY r.order_id
), current_sales AS (
  SELECT COALESCE(SUM(o.amount_including_tax),0) AS amount,COALESCE(SUM(o.tax_amount),0) AS tax,COUNT(*) AS count
  FROM confirmed o,selected s WHERE substr(o.order_date,1,7)=s.business_month
), current_returns AS (
  SELECT COALESCE(SUM(r.amount_including_tax),0) AS amount,COALESCE(SUM(r.tax_amount),0) AS tax
  FROM inventory_returns r JOIN confirmed o ON o.id=r.order_id AND o.company_id=r.company_id,selected s
  WHERE r.kind='sales_return' AND r.financial_status='processed' AND substr(r.business_date,1,7)=s.business_month
), pending AS (
  SELECT GREATEST(o.amount_including_tax-COALESCE(r.amount,0),0) AS amount
  FROM confirmed o LEFT JOIN returned_by_order r ON r.order_id=o.id WHERE o.invoice_status='pending' AND o.migration_mode='live'
)
SELECT s.amount AS month_sales,s.tax AS month_tax,s.count AS month_order_count,
  r.amount AS month_returned_sales,r.tax AS month_returned_tax,
  s.amount-r.amount AS month_net_sales,s.tax-r.tax AS month_net_tax,
  (SELECT COALESCE(SUM(amount),0) FROM pending WHERE amount>0) AS pending_invoice_amount,
  (SELECT COUNT(*) FROM pending WHERE amount>0) AS pending_invoice_count
FROM current_sales s CROSS JOIN current_returns r`;

export const BOOTSTRAP_MONTHLY_SALES_SQL = `
WITH confirmed AS (
  SELECT * FROM orders WHERE company_id=? AND status IN ('stored','completed')
), entries AS (
  SELECT substr(order_date,1,7) AS month,amount_including_tax AS sales,0::numeric AS returned_sales,1 AS order_count FROM confirmed
  UNION ALL
  SELECT substr(r.business_date,1,7),0::numeric,r.amount_including_tax,0
  FROM inventory_returns r JOIN confirmed o ON o.id=r.order_id AND o.company_id=r.company_id
  WHERE r.kind='sales_return' AND r.financial_status='processed'
)
SELECT month,SUM(sales) AS sales,SUM(returned_sales) AS returned_sales,
  SUM(sales)-SUM(returned_sales) AS net_sales,SUM(order_count) AS order_count
FROM entries GROUP BY month ORDER BY month ASC`;
