import type { PostgresDatabase } from "../db/postgres-compat";
import { TABLES, key, provider, supported, type MasterType, type Prepared, type Row } from "./migration-workspace-model";

const BATCH_SIZE = 500;

/** Use only the caller's locked transaction. Never share results between requests. */
export async function migrationResultIds(db: PostgresDatabase, companyId: number, records: readonly Prepared[]) {
  const present = new Set<number>();
  for (let offset = 0; offset < records.length; offset += BATCH_SIZE) {
    const ids = records.slice(offset, offset + BATCH_SIZE).map(p => p.id);
    const rows = await db.prepare(`SELECT DISTINCT record_id FROM migration_results
      WHERE company_id=? AND record_id IN (${ids.map(() => "?").join(",")})`)
      .bind(companyId, ...ids).all<{ record_id: number }>();
    for (const row of rows.results) present.add(Number(row.record_id));
  }
  return present;
}

type Conflict = {
  record_id: number;
  code_exists: boolean;
  link_target: number | null;
  alias_target: number | null;
  tax_exists: boolean;
};

// A new source can have thousands of rows before ANALYZE sees its first one.
// Filter each unique key set once, BEFORE joining the batch. Otherwise a bad
// estimate can rescan every source link and alias for every input. Bind the
// keys directly so a scan can also use a hashed IN list with stale statistics.
function productConflictSql(size: number) {
  const placeholders = Array(size).fill("?").join(",");
  return `WITH scope AS NOT MATERIALIZED (SELECT ?::integer AS company_id, ?::text AS source_provider),
    inputs AS (
      SELECT * FROM jsonb_to_recordset(?::jsonb) AS i(record_id integer, code text, external_key text)
    ), links AS MATERIALIZED (
      SELECT upper(btrim(l.external_key)) AS external_key, l.local_entity_id
      FROM migration_entity_links l CROSS JOIN scope i
      WHERE l.company_id=i.company_id AND lower(btrim(l.source_provider))=i.source_provider
        AND l.entity_type=? AND upper(btrim(l.external_key)) IN (${placeholders})
    ), aliases AS MATERIALIZED (
      SELECT upper(btrim(a.external_code)) AS external_key, a.product_id
      FROM product_external_codes a CROSS JOIN scope i
      WHERE a.company_id=i.company_id AND lower(btrim(a.source_system))=i.source_provider
        AND upper(btrim(a.external_code)) IN (${placeholders})
    ), codes AS MATERIALIZED (
      SELECT upper(btrim(m.code)) AS code FROM products m CROSS JOIN scope i
      WHERE m.company_id=i.company_id AND upper(btrim(m.code)) IN (${placeholders})
    )
    SELECT i.record_id, m.code IS NOT NULL AS code_exists, l.local_entity_id AS link_target,
      a.product_id AS alias_target, false AS tax_exists
    FROM inputs i
    LEFT JOIN links l ON l.external_key=i.external_key
    LEFT JOIN aliases a ON a.external_key=i.external_key
    LEFT JOIN codes m ON m.code=i.code`;
}

// Only table/column names from the fixed master allowlist are interpolated.
// Group by input row to keep the old EXISTS behavior when legacy customer
// codes differ only by case or whitespace.
function conflictSql(entity: Exclude<MasterType, "product">) {
  const table = TABLES[entity];
  const column = entity === "employee" ? "employee_code" : "code";
  const scoped = entity === "customer_org_unit";
  const taxable = entity === "customer" || entity === "supplier";
  return `WITH inputs AS (
      SELECT i.*, ?::integer AS company_id, ?::text AS source_provider
      FROM jsonb_to_recordset(?::jsonb) AS i(record_id integer, code text, customer_code text, external_key text, tax_number text)
    )
    SELECT i.record_id, bool_or(m.id IS NOT NULL) AS code_exists,
      max(l.local_entity_id) AS link_target,
      NULL::integer AS alias_target,
      ${taxable ? "bool_or(t.id IS NOT NULL)" : "false"} AS tax_exists
    FROM inputs i
    ${scoped ? "LEFT JOIN customers c ON c.company_id=i.company_id AND upper(btrim(c.code))=i.customer_code" : ""}
    LEFT JOIN ${table} m ON m.company_id=i.company_id AND upper(btrim(m.${column}))=i.code
      ${scoped ? "AND m.customer_id=c.id" : ""}
    LEFT JOIN migration_entity_links l ON l.company_id=i.company_id AND lower(btrim(l.source_provider))=i.source_provider
      AND l.entity_type=? AND upper(btrim(l.external_key))=i.external_key
    ${taxable ? `LEFT JOIN ${table} t ON t.company_id=i.company_id AND upper(btrim(t.tax_number))=i.tax_number` : ""}
    GROUP BY i.record_id`;
}

/** Gather only the conflict flags needed by validation, never entire master records. */
export async function migrationConflicts(db: PostgresDatabase, companyId: number, project: Row, selected: readonly Prepared[]) {
  const groups = new Map<MasterType, Prepared[]>();
  for (const p of selected) {
    if (p.decision === "skip" || !supported(p.entity)) continue;
    const group = groups.get(p.entity) ?? [];
    group.push(p);
    groups.set(p.entity, group);
  }
  const conflicts = new Map<number, Conflict>();
  for (const [entity, records] of groups) {
    const statement = entity === "product" ? null : db.prepare(conflictSql(entity));
    for (let offset = 0; offset < records.length; offset += BATCH_SIZE) {
      const batch = records.slice(offset, offset + BATCH_SIZE).map(p => ({
        record_id: p.id,
        code: key(p.normalized[entity === "employee" ? "employeeCode" : "code"]),
        customer_code: entity === "customer_org_unit" ? key(p.normalized.customerCode) : null,
        external_key: key(p.externalKey),
        tax_number: (entity === "customer" || entity === "supplier") && p.decision === "create" && p.normalized.taxNumber
          ? key(p.normalized.taxNumber) : null,
      }));
      const args = [companyId, provider(project), JSON.stringify(batch), entity] as const;
      const external = statement ? [] : batch.map(r => r.external_key);
      const query = statement ? statement.bind(...args)
        : db.prepare(productConflictSql(batch.length)).bind(...args, ...external, ...external, ...batch.map(r => r.code));
      const rows = await query.all<Conflict>();
      for (const row of rows.results) conflicts.set(Number(row.record_id), row);
      if (batch.some(r => !conflicts.has(r.record_id))) throw new Error("迁移校验结果不完整，请重试");
    }
  }
  return conflicts;
}
