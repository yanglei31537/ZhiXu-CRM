#!/usr/bin/env node
import pg from "pg";

const companyTax = String(process.argv[2] ?? "").trim().toUpperCase();
if (!/^[0-9A-Z]{15,20}$/.test(companyTax)) {
  process.stderr.write("actor-selection-invalid-company\n");
  process.exit(2);
}

const connectionString = process.env.DATABASE_URL?.trim();
if (!connectionString) {
  process.stderr.write("actor-selection-database-unavailable\n");
  process.exit(2);
}

const client = new pg.Client({ connectionString, ssl: false });
try {
  await client.connect();
  const result = await client.query(`SELECT u.username,cm.role FROM company_members cm
    JOIN users u ON u.id=cm.user_id
    JOIN companies c ON c.id=cm.company_id
    WHERE c.tax_number=$1 AND c.status='active' AND cm.status='active' AND u.status='active'
      AND cm.role IN ('owner','admin')
    ORDER BY CASE WHEN cm.role='owner' THEN 0 ELSE 1 END,u.id`, [companyTax]);
  const owners = result.rows.filter(row => row.role === "owner");
  const candidates = owners.length ? owners : result.rows;
  if (candidates.length !== 1 || !/^[A-Za-z0-9_.-]{3,32}$/.test(candidates[0].username)) {
    process.stderr.write("actor-selection-not-unique\n");
    process.exitCode = 3;
  } else {
    process.stdout.write(String(candidates[0].username));
  }
} catch {
  process.stderr.write("actor-selection-query-failed\n");
  process.exitCode = 4;
} finally {
  await client.end().catch(() => undefined);
}
