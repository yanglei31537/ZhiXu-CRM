import type { PostgresDatabase } from "../db/postgres-compat";
import type { CompanyPermission } from "./auth";
import type { BusinessModule, ModuleDefinition } from "./custom-modules";

const groupAccess: Record<ModuleDefinition["group"], [CompanyPermission, CompanyPermission]> = {
  sales: ["orders.read","orders.write"], purchase: ["suppliers.read","suppliers.write"],
  inventory: ["inventory.read","inventory.write"], production: ["inventory.read","inventory.write"],
  "master-data": ["products.read","products.write"], finance: ["finance.read","payments.write"],
  hr: ["employees.read","employees.write"], data: ["custom_fields.read","custom_fields.manage"],
};
type Row = { id: number; revision: number; status: BusinessModule["status"]; definition: ModuleDefinition };

/** Return the actual grant used, so saved results can be gated by the same permissions. */
export function modulePermissions(def: ModuleDefinition, permissions: readonly string[], write: boolean): CompanyPermission[] | null {
  if (def.access === "team") {
    const [view, edit] = groupAccess[def.group];
    const required: CompanyPermission[] = [view];
    if (def.group === "production") required.push("products.read");
    if (write) required.push(edit);
    if (required.every(p => permissions.includes(p))) return required;
  }
  return permissions.includes("custom_fields.manage") ? ["custom_fields.manage"] : null;
}

export async function accessibleModules(db: PostgresDatabase, companyId: number, permissions: readonly string[], id?: number, lock = false) {
  const manager = permissions.includes("custom_fields.manage");
  const result = await db.prepare(`SELECT id,revision,status,definition FROM custom_modules WHERE company_id=?${id ? " AND id=?" : ""}
    ORDER BY id ${lock ? "FOR UPDATE" : ""}`).bind(companyId,...(id ? [id] : [])).all<Row>();
  const modules: BusinessModule[] = [];
  for (const row of result.results) {
    const def = row.definition;
    if ((!manager && row.status === "archived") || !modulePermissions(def,permissions,false)) continue;
    modules.push({ ...def, id: row.id, revision: row.revision, status: row.status,
      canWrite: row.status === "active" && !!modulePermissions(def,permissions,true),
      canApprove: row.status === "active" && permissions.includes("finance.read") && permissions.includes("payments.write"),
    });
  }
  return {modules,canManage:manager};
}

export async function readModuleSummary(db: PostgresDatabase, companyId: number, modules: BusinessModule[], from: string, to: string) {
  if (!modules.length) return [];
  const {results} = await db.prepare(`SELECT module_id AS "moduleId",revision,mode,count(*)::int AS count,
    COALESCE(sum(amount),0)::text AS amount FROM custom_module_records
    WHERE company_id=? AND module_id IN (${modules.map(() => "?").join(",")}) AND business_date BETWEEN ? AND ?
    AND status IN ('recorded','posted') GROUP BY module_id,revision,mode ORDER BY module_id,revision DESC`)
    .bind(companyId,...modules.map(m => m.id),from,to).all<{moduleId:number; revision:number; mode: BusinessModule["mode"]; count:number; amount:string}>();
  const names = new Map(modules.map(m => [m.id,m.name]));
  return results.map(row => ({...row, name:names.get(row.moduleId)}));
}

export async function moduleReport(db:PostgresDatabase,companyId:number,permissions:CompanyPermission[],from:string,to:string) {
  const { modules } = await accessibleModules(db,companyId,permissions);
  return readModuleSummary(db,companyId,modules,from,to);
}
