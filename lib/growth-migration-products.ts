import type { PostgresDatabase as Db } from "../db/postgres-compat";
import { protectJsonRecord } from "./enterprise-api-security";
import { encryptSecret } from "./secrets";
import { jsonObject } from "./migration-v2";
import { fault, key, provider, text, type Prepared, type Row } from "./migration-workspace-model";

// The legacy workspace, linked targets, custom values, dependent products and
// edited records all retain the individual path. This is a persistence choice;
// every record must go through the usual validation before it can be submitted.
export function plainRepeatProducts(project: Row, records: Prepared[], committing: boolean) {
  const job = jsonObject(project.summary_json).repeatJob;
  if (typeof job !== "string" || !job.startsWith("RPT-") || records.length < 50 || records.length > 500) return false;
  return records.every(p => p.entity === "product" && p.decision === "create" && !p.targetId
    && p.row.status === (committing ? "ready" : "pending") && Number(p.row.revision) === (committing ? 2 : 1)
    && !p.dependencies.length && !p.issues.length && !p.mappingNeedsReview && !Object.keys(p.customValues).length
    && key(p.externalKey) === p.normalized.code && Object.keys(p.normalized).every(k => ["code","name","unit","status"].includes(k)));
}

function verify(count: number, expected: number) {
  if (count !== expected) throw fault("迁移行数或版本发生变化，本批已回滚", "migration_product_count_mismatch", 409);
}

async function versions(db: Db, companyId: number, projectId: string, records: Prepared[], actorId: number, reason: string) {
  const versions = await Promise.all(records.map(async p => ({
    id: p.id, revision: Number(p.row.revision), snapshot: await encryptSecret(JSON.stringify(p.row)),
  })));
  const inserted = await db.prepare(`INSERT INTO migration_record_versions
    (company_id,project_id,record_id,revision,snapshot_encrypted,reason,created_by_user_id)
    SELECT ?,?,s.id,s.revision,s.snapshot,?,? FROM jsonb_to_recordset(?::jsonb) AS s(id int,revision int,snapshot text)`)
    .bind(companyId, projectId, reason, actorId, JSON.stringify(versions)).run();
  verify(inserted.meta.changes, records.length);
}

export async function persistProductValidation(db: Db, companyId: number, projectId: string, records: Prepared[], actorId: number) {
  await versions(db, companyId, projectId, records, actorId, "重新校验迁移记录");
  const rows = await Promise.all(records.map(async p => ({
    id: p.id, revision: Number(p.row.revision), external: p.externalKey, normalized: JSON.parse(await protectJsonRecord(p.normalized)),
    custom: JSON.parse(await protectJsonRecord(p.customValues)), proposed: { ...jsonObject(p.row.proposed_json),
      workspace: { initialized: true, decision: p.decision, targetId: p.targetId, validated: true } },
  })));
  await db.prepare(`UPDATE migration_issues i SET status='resolved',resolved_by_user_id=?,resolved_at=now(),updated_at=now(),
      resolution_json=jsonb_build_object('method','workspace_revalidation','recordRevision',s.revision+1)
    FROM jsonb_to_recordset(?::jsonb) AS s(id int,revision int)
    WHERE i.company_id=? AND i.project_id=? AND i.record_id=s.id AND i.status='open'`)
    .bind(actorId, JSON.stringify(rows.map(({ id,revision }) => ({ id,revision }))), companyId, projectId).run();
  const updated = await db.prepare(`UPDATE migration_records r SET external_key=s.external,normalized_json=s.normalized,
      custom_values_json=s.custom,proposed_json=s.proposed,status='ready',revision=r.revision+1,updated_at=now()
    FROM jsonb_to_recordset(?::jsonb) AS s(id int,revision int,external text,normalized jsonb,custom jsonb,proposed jsonb)
    WHERE r.company_id=? AND r.project_id=? AND r.id=s.id AND r.revision=s.revision AND r.status='pending' AND r.entity_type='product'`)
    .bind(JSON.stringify(rows), companyId, projectId).run();
  verify(updated.meta.changes, records.length);
}

export async function commitPlainProducts(db: Db, companyId: number, projectId: string, project: Row, records: Prepared[], actorId: number) {
  const source = provider(project);
  const input = records.map((p,i) => ({ position: i, code: text(p.normalized.code), name: text(p.normalized.name),
    unit: text(p.normalized.unit), status: text(p.normalized.status), custom: JSON.parse(p.customProtected!) }));
  const created = await db.prepare(`INSERT INTO products(company_id,code,name,unit,status,custom_values,
      category_id,brand_id,primary_supplier_id,specification,barcode,tax_rate)
    SELECT ?,s.code,s.name,s.unit,s.status,s.custom,NULL,NULL,NULL,'','',NULL
    FROM jsonb_to_recordset(?::jsonb) AS s(position int,code text,name text,unit text,status text,custom jsonb)
    ORDER BY s.position RETURNING id,code`).bind(companyId, JSON.stringify(input)).all<{ id: number; code: string }>();
  // RETURNING order is not contractual; use the normalized unique product code.
  const codes = new Map(created.results.map(row => [row.code, row.id]));
  verify(codes.size, records.length);
  const links = records.map((p,i) => {
    const target = codes.get(input[i].code);
    if (!target) throw fault("商品编码与入库返回结果不一致", "migration_product_return_invalid", 409);
    return { id: p.id, external: p.externalKey, target, revision: Number(p.row.revision) };
  });
  const encoded = JSON.stringify(links);
  const linked = await db.prepare(`INSERT INTO migration_entity_links(company_id,source_provider,entity_type,external_key,local_entity_id,record_id)
    SELECT ?,?,'product',s.external,s.target,s.id FROM jsonb_to_recordset(?::jsonb) AS s(id int,external text,target int)`)
    .bind(companyId, source, encoded).run();
  verify(linked.meta.changes, records.length);
  // Recheck all aliases after inserting the targets, just as in the single-row
  // flow. A concurrent assignment must fail the whole savepoint.
  const clash = await db.prepare(`SELECT 1 FROM product_external_codes WHERE company_id=? AND lower(btrim(source_system))=?
    AND upper(btrim(external_code)) IN (SELECT jsonb_array_elements_text(?::jsonb)) LIMIT 1`)
    .bind(companyId, source, JSON.stringify(records.map(p => key(p.externalKey)))).first();
  if (clash) throw fault("来源商品编码已绑定另一商品", "migration_external_code_conflict", 409);
  const aliases = await db.prepare(`INSERT INTO product_external_codes(company_id,product_id,source_system,external_code)
    SELECT ?,s.target,?,s.external FROM jsonb_to_recordset(?::jsonb) AS s(external text,target int)`)
    .bind(companyId, source, encoded).run();
  verify(aliases.meta.changes, records.length);
  const results = await db.prepare(`INSERT INTO migration_results(company_id,project_id,record_id,local_entity_type,local_entity_id,action)
    SELECT ?,?,s.id,'product',s.target::text,'create' FROM jsonb_to_recordset(?::jsonb) AS s(id int,target int)`)
    .bind(companyId, projectId, encoded).run();
  verify(results.meta.changes, records.length);
  await versions(db, companyId, projectId, records, actorId, "正式提交迁移记录");
  const updated = await db.prepare(`UPDATE migration_records r SET status='committed',revision=r.revision+1,updated_at=now()
    FROM jsonb_to_recordset(?::jsonb) AS s(id int,revision int)
    WHERE r.company_id=? AND r.project_id=? AND r.id=s.id AND r.revision=s.revision AND r.status='ready' AND r.entity_type='product'`)
    .bind(encoded, companyId, projectId).run();
  verify(updated.meta.changes, records.length);
  return links.map(link => ({ recordId: link.id, action: "create", localEntityType: "product", localEntityId: String(link.target) }));
}
