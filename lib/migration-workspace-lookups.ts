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

// Only table/column names from the fixed master allowlist are interpolated.
// Group by input row to keep the old EXISTS behavior when legacy customer
// codes differ only by case or whitespace. Link and product alias keys are
// unique within (company, provider, entity), so MAX retains their sole ID.
function conflictSql(entity: MasterType) {
  const table = TABLES[entity];
  const column = entity === "employee" ? "employee_code" : "code";
  const scoped = entity === "customer_org_unit";
  const product = entity === "product";
  const taxable = entity === "customer" || entity === "supplier";
  return `WITH inputs AS (
      SELECT i.*, ?::integer AS company_id, ?::text AS source_provider
      FROM jsonb_to_recordset(?::jsonb) AS i(record_id integer, code text, customer_code text, external_key text, tax_number text)
    )
    SELECT i.record_id, bool_or(m.id IS NOT NULL) AS code_exists,
      max(l.local_entity_id) AS link_target,
      ${product ? "max(a.product_id)" : "NULL::integer"} AS alias_target,
      ${taxable ? "bool_or(t.id IS NOT NULL)" : "false"} AS tax_exists
    FROM inputs i
    ${scoped ? "LEFT JOIN customers c ON c.company_id=i.company_id AND upper(btrim(c.code))=i.customer_code" : ""}
    LEFT JOIN ${table} m ON m.company_id=i.company_id AND upper(btrim(m.${column}))=i.code
      ${scoped ? "AND m.customer_id=c.id" : ""}
    LEFT JOIN migration_entity_links l ON l.company_id=i.company_id AND lower(btrim(l.source_provider))=i.source_provider
      AND l.entity_type=? AND upper(btrim(l.external_key))=i.external_key
    ${product ? `LEFT JOIN product_external_codes a ON a.company_id=i.company_id
      AND lower(btrim(a.source_system))=i.source_provider AND upper(btrim(a.external_code))=i.external_key` : ""}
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
    const statement = db.prepare(conflictSql(entity));
    for (let offset = 0; offset < records.length; offset += BATCH_SIZE) {
      const batch = records.slice(offset, offset + BATCH_SIZE).map(p => ({
        record_id: p.id,
        code: key(p.normalized[entity === "employee" ? "employeeCode" : "code"]),
        customer_code: entity === "customer_org_unit" ? key(p.normalized.customerCode) : null,
        external_key: key(p.externalKey),
        tax_number: (entity === "customer" || entity === "supplier") && p.decision === "create" && p.normalized.taxNumber
          ? key(p.normalized.taxNumber) : null,
      }));
      const rows = await statement.bind(companyId, provider(project), JSON.stringify(batch), entity).all<Conflict>();
      for (const row of rows.results) conflicts.set(Number(row.record_id), row);
      if (batch.some(r => !conflicts.has(r.record_id))) throw new Error("迁移校验结果不完整，请重试");
    }
  }
  return conflicts;
}
