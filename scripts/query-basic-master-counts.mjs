#!/usr/bin/env node
import pg from "pg";

const connectionString = process.env.DATABASE_URL?.trim();
if (!connectionString) {
  process.stderr.write("acceptance-database-unavailable\n");
  process.exit(2);
}

const client = new pg.Client({ connectionString, ssl: false });
try {
  await client.connect();
  const result = await client.query(`SELECT json_build_object(
    'customers',(SELECT count(*) FROM customers),
    'products',(SELECT count(*) FROM products),
    'productsWithoutCategory',(SELECT count(*) FROM products WHERE category_id IS NULL),
    'productsWithoutBrand',(SELECT count(*) FROM products WHERE brand_id IS NULL),
    'suppliers',(SELECT count(*) FROM suppliers),
    'employees',(SELECT count(*) FROM employees),
    'departments',(SELECT count(*) FROM company_departments),
    'warehouses',(SELECT count(*) FROM warehouses),
    'inventoryBalances',(SELECT count(*) FROM inventory_balances),
    'projectsCommitted',(SELECT count(*) FROM migration_projects WHERE status='committed')) AS result`);
  process.stdout.write(JSON.stringify(result.rows[0].result));
} catch {
  process.stderr.write("acceptance-query-failed\n");
  process.exitCode = 3;
} finally {
  await client.end().catch(() => undefined);
}
