import { createHash } from "node:crypto";
import type { PostgresDatabase as Db } from "../db/postgres-compat";
import { AuthError } from "./auth";
import { assertOnlyKeys, enumValue, requiredText, safeAuditJson } from "./enterprise-api-security";
import { loadPair, mergeId, mergeImpact } from "./customer-merge-query";
import { mergeBlockers, mergeKeys, type MergeChanges, type MergeCustomer, type MergeField, type MergePreview } from "./customer-merge";

type Actor = { id: number; displayName: string };
type Pair = { masterId: number; sourceId: number; undoId: number | null };
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const conflict = (message: string) => new AuthError(message, 409, "merge_conflict");

export function mergePair(master: unknown, source: unknown, undo?: unknown): Pair {
  const masterId = mergeId(master, "主档"), sourceId = mergeId(source, "来源档案");
  if (masterId === sourceId) throw new AuthError("请选择两个不同的客户", 400, "merge_same_customer");
  return { masterId, sourceId, undoId: undo == null ? null : mergeId(undo, "归并记录") };
}

async function snapshot(tx: Db, company: number, pair: Pair): Promise<MergePreview> {
  const { masterId, sourceId, undoId } = pair;
  const { master, source } = await loadPair(tx, company, masterId, sourceId);
  const { results: links } = await tx.prepare(`SELECT id,master_id,source_id,source_status,changes
    FROM customer_merges WHERE company_id=? AND undone_at IS NULL
    AND (master_id IN (?,?) OR source_id IN (?,?)) ORDER BY id DESC`)
    .bind(company, masterId, sourceId, masterId, sourceId)
    .all<{ id: number; master_id: number; source_id: number; source_status: string; changes: MergeChanges }>();
  const children = links.filter(link => link.master_id === masterId);
  const related = children.filter(link => link.source_id !== sourceId).map(link => link.source_id);
  const left = await mergeImpact(tx, company, [masterId, ...related]);
  const right = await mergeImpact(tx, company, [sourceId]);
  let undo: MergePreview["undo"] = null;
  const blockers: string[] = [];
  if (undoId) {
    const link = children.find(item => item.id === undoId && item.source_id === sourceId);
    if (!link) throw conflict("归并记录不存在或已经撤销，请刷新。");
    if (children[0].id !== undoId) blockers.push("同一主档有更新的归并记录，请从最近的一次开始撤销。");
    if (master.status === "archived" || source.status !== "archived") blockers.push("档案状态已变更，请先核对客户状态。");
    if (source.groupStatus !== "active") blockers.push("请先恢复来源所在的客户集团。");
    const retained = mergeKeys.filter(key => link.changes[key] && master.fields[key] !== link.changes[key]?.after);
    undo = { id: link.id, status: link.source_status, changes: link.changes, retained };
  } else {
    blockers.push(...mergeBlockers(master, source, right));
    if (links.some(link => link.master_id === sourceId)) blockers.push("来源已是其他归并的主档。请互换两档，或先撤销原归并。");
    if (links.some(link => link.source_id === sourceId || link.source_id === masterId)) blockers.push("已归并来源不能再次参与归并。");
  }
  const current = { master, source, left, right, included: related.length, blockers, undo };
  return { ...current, version: digest({ company, pair, current, related }) };
}

export function previewMerge(db: Db, company: number, pair: Pair) {
  return db.transaction(async tx => {
    await tx.prepare("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY").run();
    return snapshot(tx, company, pair);
  });
}

function parseCommand(payload: Record<string, unknown>) {
  const action = enumValue(payload.action, ["merge", "undo"] as const, "操作");
  const common = ["companyId", "masterId", "sourceId", "action", "version", "reason", "requestId"];
  assertOnlyKeys(payload, [...common, action === "merge" ? "fields" : "undoId"]);
  const pair = mergePair(payload.masterId, payload.sourceId, action === "undo" ? mergeId(payload.undoId, "归并记录") : null);
  const reason = requiredText(payload.reason, "操作原因", 500);
  const requestId = requiredText(payload.requestId, "请求编号", 36).toLowerCase();
  const version = requiredText(payload.version, "预览版本", 64);
  if (reason.length < 4 || reason.includes("\0")) throw new AuthError("请填写 4 至 500 字的操作原因", 400, "merge_reason");
  if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(requestId) || !/^[a-f0-9]{64}$/.test(version))
    throw new AuthError("请求编号或预览版本无效，请重新预览", 400, "merge_request");
  const fields = action === "merge" ? payload.fields : [];
  if (!Array.isArray(fields) || fields.length > mergeKeys.length || new Set(fields).size !== fields.length ||
      fields.some(key => !mergeKeys.includes(key))) throw new AuthError("仅可选取列出的联系和开票字段", 400, "merge_fields");
  return { action, pair, reason, requestId, version, fields: mergeKeys.filter(key => fields.includes(key)) };
}

function desiredChanges(view: MergePreview, fields: MergeField[]) {
  const changes: MergeChanges = {};
  for (const key of mergeKeys) {
    const before = view.master.fields[key];
    if (view.undo) {
      const previous = view.undo.changes[key];
      if (previous && !view.undo.retained.includes(key)) changes[key] = { before, after: previous.before };
    } else if (fields.includes(key)) {
      const after = view.source.fields[key];
      if (!after?.trim()) throw new AuthError("来源空值不能覆盖主档", 400, "merge_empty_value");
      if (after !== before) changes[key] = { before, after };
    }
  }
  return changes;
}

// Bump both versions, including an absent tax profile (implicit version one).
// The customer editor checks this version inside its own transaction.
async function writeCustomer(tx: Db, company: number, customer: MergeCustomer, changes: MergeChanges, status: string, primary: boolean) {
  const fields = { ...customer.fields };
  for (const key of mergeKeys) {
    const change = changes[key];
    if (change) fields[key] = change.after;
  }
  const profile = await tx.prepare(`INSERT INTO customer_tax_profiles(customer_id,invoice_address,invoice_phone,version)
    VALUES(?,?,?,2) ON CONFLICT (customer_id) DO UPDATE SET invoice_address=excluded.invoice_address,
    invoice_phone=excluded.invoice_phone,version=customer_tax_profiles.version+1
    WHERE customer_tax_profiles.version=? RETURNING version`)
    .bind(customer.id, fields.invoiceAddress, fields.invoicePhone, customer.version).first<{ version: number }>();
  if (!profile || profile.version !== customer.version + 1) throw conflict("开票资料版本有变化，请重新预览。");
  const updated = await tx.prepare(`UPDATE customers SET contact_name=?,contact_phone=?,status=?,is_primary=?,updated_at=now()
    WHERE company_id=? AND id=? AND status=? RETURNING id`)
    .bind(fields.contactName, fields.contactPhone, status, primary ? 1 : 0, company, customer.id, customer.status).first();
  if (!updated) throw conflict("客户状态有变化，请重新预览。");
}

export async function mutateMerge(db: Db, company: number, actor: Actor, payload: Record<string, unknown>) {
  const command = parseCommand(payload);
  const { action, pair, reason, requestId, version, fields } = command;
  const { masterId, sourceId, undoId } = pair;
  const requestHash = digest({ command, actor: actor.id, company });
  return db.transaction(async tx => {
    await tx.prepare("SELECT pg_advisory_xact_lock(hashtext('zhixu-customer-merge-v1'),?)").bind(company).run();
    const member = await tx.prepare(`SELECT m.id FROM company_members m JOIN companies c ON c.id=m.company_id JOIN users u ON u.id=m.user_id
      WHERE m.company_id=? AND m.user_id=? AND m.status='active' AND m.role IN ('owner','admin') AND c.status='active'
      AND u.status='active' AND u.must_change_password=0 FOR SHARE OF m,c,u`).bind(company, actor.id).first();
    if (!member) throw new AuthError("仅企业所有者或管理员可以确认客户归并", 403, "merge_permission");
    const prior = await tx.prepare(`SELECT id,request_hash,undo_hash,undone_at FROM customer_merges
      WHERE company_id=? AND (request_id=? OR undo_request_id=?)`).bind(company, requestId, requestId)
      .first<{ id: number; request_hash: string; undo_hash: string | null; undone_at: string | null }>();
    if (prior) {
      if ((undoId ? prior.undo_hash : prior.request_hash) !== requestHash) throw conflict("请求编号已被其他操作使用。");
      return { id: prior.id, replayed: true, undone: Boolean(prior.undone_at) };
    }

    // Credit checks acquire customer locks before the settlement lock as well.
    await tx.prepare(`SELECT c.id FROM customers c JOIN customer_groups g ON c.customer_group_id=g.id AND c.company_id=g.company_id
      WHERE c.company_id=? AND c.id IN (?,?) ORDER BY c.id FOR UPDATE OF c,g`).bind(company, masterId, sourceId).run();
    await tx.prepare(`SELECT p.id FROM customer_tax_profiles p JOIN customers c ON c.id=p.customer_id
      WHERE c.company_id=? AND c.id IN (?,?) ORDER BY c.id FOR UPDATE OF p`).bind(company, masterId, sourceId).run();
    await tx.prepare("SELECT pg_advisory_xact_lock(hashtext('zhixu-settlement-ledger-v1'),?)").bind(company).run();
    const view = await snapshot(tx, company, pair);
    if (view.version !== version) throw conflict("资料、归属或关联业务已变化，请重新预览后确认。");
    if (view.blockers.length) throw conflict(view.blockers.join(" "));
    const { master, source, left, right, undo } = view;
    const changes = desiredChanges(view, fields);
    const impact = { master: left, source: right, included: view.included };
    const record = undo ? await tx.prepare(`UPDATE customer_merges SET undone_at=now(),undone_by=?,undo_reason=?,undo_request_id=?,undo_hash=?
      WHERE company_id=? AND id=? AND master_id=? AND source_id=? AND undone_at IS NULL RETURNING id`)
      .bind(actor.id, reason, requestId, requestHash, company, undo.id, masterId, sourceId).first<{ id: number }>() :
      await tx.prepare(`INSERT INTO customer_merges(company_id,master_id,source_id,source_status,reason,actor_user_id,
        request_id,request_hash,changes,impact) VALUES(?,?,?,?,?,?,?,?,?::jsonb,?::jsonb) RETURNING id`)
        .bind(company, masterId, sourceId, source.status, reason, actor.id, requestId, requestHash,
          JSON.stringify(changes), JSON.stringify(impact)).first<{ id: number }>();
    if (!record) throw conflict("操作状态有变化，请刷新后重试。");

    const sourceStatus = undo?.status ?? "archived";
    const sourcePrimary = source.isPrimary && (!undo || !source.hasOtherPrimary);
    await writeCustomer(tx, company, master, changes, master.status, master.isPrimary);
    await writeCustomer(tx, company, source, {}, sourceStatus, sourcePrimary);
    // Reconcile both original ledgers after the writes, before committing the link.
    const links = await tx.prepare(`SELECT source_id FROM customer_merges WHERE company_id=? AND master_id=?
      AND undone_at IS NULL AND source_id<>?`).bind(company, masterId, sourceId).all<{ source_id: number }>();
    const masterCheck = await mergeImpact(tx, company, [masterId, ...links.results.map(row => row.source_id)]);
    const sourceCheck = await mergeImpact(tx, company, [sourceId]);
    if (digest([left, right]) !== digest([masterCheck, sourceCheck])) throw conflict("关联记录或金额核对不一致，本次操作已回滚。");

    for (const customer of [master, source]) {
      const isSource = customer.id === sourceId;
      const changedFields = isSource ? ["status", ...(source.isPrimary !== sourcePrimary ? ["isPrimary"] : [])] : Object.keys(changes);
      const details = { reason, mergeId: record.id, masterId, sourceId, changedFields, retainedFields: undo?.retained,
        previousVersion: customer.version, nextVersion: customer.version + 1,
        before: { status: customer.status, isPrimary: customer.isPrimary },
        after: { status: isSource ? sourceStatus : master.status, isPrimary: isSource ? sourcePrimary : master.isPrimary } };
      await tx.prepare(`INSERT INTO audit_logs(company_id,actor_user_id,actor,action,entity_type,entity_id,detail_json)
        VALUES(?,?,?,?,'customer',?,?)`)
        .bind(company, actor.id, actor.displayName, action === "merge" ? "customer_merge" : "customer_merge_undo",
          String(customer.id), safeAuditJson(details)).run();
    }
    return { id: record.id, replayed: false, undone: Boolean(undo) };
  });
}
