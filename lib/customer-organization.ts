import type { PostgresDatabase } from "../db/postgres-compat";

export const CUSTOMER_ORG_UNIT_TYPES = ["division", "department", "team", "cost_center"] as const;
export type CustomerOrgUnitType = typeof CUSTOMER_ORG_UNIT_TYPES[number];

export function isCustomerOrgUnitType(value: unknown): value is CustomerOrgUnitType {
  return typeof value === "string" && CUSTOMER_ORG_UNIT_TYPES.includes(value as CustomerOrgUnitType);
}

export function positiveInteger(value: unknown) {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : 0;
}

export function optionalPositiveInteger(value: unknown): number | null | false {
  if (value === undefined || value === null || value === "") return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : false;
}

export function correctionReason(value: unknown) {
  const reason = typeof value === "string" ? value.trim() : "";
  return reason.length >= 4 && reason.length <= 500 ? reason : "";
}

export type OrgUnitPathRow = {
  id: number;
  parent_id: number | null;
  name: string;
  customer_id?: number;
  customer_name?: string;
};

export function buildOrgUnitPaths(rows: readonly OrgUnitPathRow[], includeCustomer = false) {
  const byId = new Map(rows.map(row => [Number(row.id), row]));
  const paths = new Map<number, string>();
  const visiting = new Set<number>();

  const resolve = (id: number): string => {
    const cached = paths.get(id);
    if (cached !== undefined) return cached;
    const row = byId.get(id);
    if (!row) return "";
    if (visiting.has(id)) return "组织层级异常";
    visiting.add(id);
    const parentPath = row.parent_id ? resolve(Number(row.parent_id)) : "";
    const ownPath = [parentPath, String(row.name ?? "").trim()].filter(Boolean).join(" / ");
    const path = includeCustomer && !parentPath
      ? [String(row.customer_name ?? "").trim(), ownPath].filter(Boolean).join(" / ")
      : ownPath;
    visiting.delete(id);
    paths.set(id, path);
    return path;
  };

  for (const row of rows) resolve(Number(row.id));
  return paths;
}

export async function loadOrgUnitPath(db: PostgresDatabase, companyId: number, orgUnitId: number | null) {
  if (!orgUnitId) return "";
  const result = await db.prepare(`WITH RECURSIVE unit_path AS (
      SELECT id,parent_id,name,customer_id,1 AS depth
      FROM customer_org_units WHERE id=? AND company_id=?
      UNION ALL
      SELECT parent.id,parent.parent_id,parent.name,parent.customer_id,unit_path.depth+1
      FROM customer_org_units parent JOIN unit_path ON unit_path.parent_id=parent.id
      WHERE parent.company_id=? AND parent.customer_id=unit_path.customer_id AND unit_path.depth<8
    )
    SELECT string_agg(name,' / ' ORDER BY depth DESC) AS full_path FROM unit_path`)
    .bind(orgUnitId, companyId, companyId).first<{ full_path: string | null }>();
  return String(result?.full_path ?? "");
}

export async function wouldCreateOrgUnitCycle(
  db: PostgresDatabase,
  companyId: number,
  customerId: number,
  unitId: number,
  parentId: number | null,
) {
  if (!parentId) return false;
  if (parentId === unitId) return true;
  const found = await db.prepare(`WITH RECURSIVE descendants AS (
      SELECT id,parent_id,1 AS depth FROM customer_org_units
      WHERE id=? AND company_id=? AND customer_id=?
      UNION ALL
      SELECT child.id,child.parent_id,descendants.depth+1
      FROM customer_org_units child JOIN descendants ON child.parent_id=descendants.id
      WHERE child.company_id=? AND child.customer_id=? AND descendants.depth<8
    ) SELECT id FROM descendants WHERE id=? LIMIT 1`)
    .bind(unitId, companyId, customerId, companyId, customerId, parentId).first();
  return Boolean(found);
}

export async function orgUnitDepth(
  db: PostgresDatabase,
  companyId: number,
  customerId: number,
  parentId: number | null,
) {
  if (!parentId) return 1;
  const row = await db.prepare(`WITH RECURSIVE ancestors AS (
      SELECT id,parent_id,1 AS depth FROM customer_org_units
      WHERE id=? AND company_id=? AND customer_id=?
      UNION ALL
      SELECT parent.id,parent.parent_id,ancestors.depth+1
      FROM customer_org_units parent JOIN ancestors ON ancestors.parent_id=parent.id
      WHERE parent.company_id=? AND parent.customer_id=? AND ancestors.depth<8
    ) SELECT COALESCE(MAX(depth),0)+1 AS depth FROM ancestors`)
    .bind(parentId, companyId, customerId, companyId, customerId).first<{ depth: number }>();
  return Number(row?.depth ?? 1);
}
