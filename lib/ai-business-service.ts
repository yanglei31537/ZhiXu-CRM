import type { PostgresDatabase } from "../db/postgres-compat";
import { AuthError } from "./auth";
import { aiAuditReference } from "./audit-log";
import { aiCapability, isAiWriteCapability, parseAiDraftFields, type AiIntent } from "./ai-assistant-registry";
import type { AiBusinessDraft, AiResult } from "./ai-assistant-types";
import type { AiScope } from "./ai-assistant-service";
import { assertOnlyKeys, plainObject, positiveInteger } from "./enterprise-api-security";
import { getWarehouseWorkbench, mutateWarehouseWorkbench } from "./warehouse-workbench-service";
import { createCustomerRecord } from "./customer-create-service";
import { mutateCrm } from "./crm-service";
import { checkFollowup, postFollowup } from "./ai-followup";
import { includeQuoteSelections } from "./ai-quote-match";
import { getQuotations, mutateQuotation } from "./quotation-service";

export function prepareAiBusinessDraft(intent: AiIntent): AiBusinessDraft {
  if (!isAiWriteCapability(intent.capability)) throw new Error("未注册的办理能力");
  return { kind: intent.capability, status: "draft", revision: 1, query: intent.query, fields: intent.fields ?? {} };
}
async function authorize(scope: AiScope, kind: unknown) {
  if (!isAiWriteCapability(kind)) throw new AuthError("无效办理能力", 400, "invalid_ai_business");
  await scope.authorize("company.read");
  for (const permission of aiCapability(kind)!.permissions) await scope.authorize(permission);
}
async function taskFor(db: PostgresDatabase, scope: AiScope, taskId: string, lock = false) {
  const row = await db.prepare(`SELECT result_json FROM ai_tasks WHERE id=? AND company_id=? AND user_id=? AND status='completed'${lock ? " FOR UPDATE" : ""}`)
    .bind(taskId, scope.companyId, scope.userId).first<{ result_json: AiResult }>();
  if (!row?.result_json?.draft) throw new AuthError("草稿不存在或不可访问", 404, "ai_draft_not_found");
  await authorize(scope, row.result_json.draft.kind);
  for (const permission of row.result_json.requiredPermissions ?? []) await scope.authorize(permission);
  return row.result_json;
}
export async function readAiBusinessOptions(db: PostgresDatabase, scope: AiScope, taskId: string, params: URLSearchParams) {
  const result = await taskFor(db, scope, taskId), draft = result.draft!;
  const query = (params.get("q") ?? draft.query).trim();
  if (query.length > 120) throw new AuthError("搜索词过长", 400, "invalid_query");
  let options: unknown;
  if (draft.status === "posted") return { draft, options: {} };
  if (draft.kind.startsWith("warehouse.")) {
    const filters = new URLSearchParams({ mode: draft.kind === "warehouse.ship" ? "shipping" : "receiving", q: query, pageSize: "100" });
    if (params.get("orderId")) filters.set("id", String(positiveInteger(params.get("orderId"), "业务订单")));
    options = await getWarehouseWorkbench(db, scope.companyId, filters);
  } else if (draft.kind === "quotations.create") {
    const quotationOptions = (await getQuotations(db, scope.companyId, new URLSearchParams({
      optionsOnly: "1", customerQuery: query, productQuery: params.get("productQuery") ?? "", productPage: params.get("productPage") ?? "1",
    }))).options;
    options = await includeQuoteSelections(db,scope.companyId,draft,quotationOptions);
  } else if (draft.kind === "crm.followup") {
    options = { customers: (await db.prepare("SELECT id,code,name FROM customers WHERE company_id=? AND status!='archived' AND (?='' OR name ILIKE ? OR code ILIKE ?) ORDER BY name,id LIMIT 100")
      .bind(scope.companyId, query, `%${query}%`, `%${query}%`).all()).results };
  } else options = {};
  const warnings = draft.kind === "crm.followup" && draft.customerId ? await checkFollowup(db,scope.companyId,scope.userId,draft) : [];
  await authorize(scope, draft.kind);
  for (const permission of result.requiredPermissions ?? []) await scope.authorize(permission);
  return { draft, options, warnings };
}

/** The saved review and business receipt commit atomically; retrying can never post twice. */
export async function mutateAiBusinessDraft(db: PostgresDatabase, scope: AiScope, taskId: string, body: Record<string, unknown>) {
  assertOnlyKeys(body, ["companyId", "taskId", "action", "revision", "draft"]);
  if (body.action !== "save" && body.action !== "post") throw new AuthError("无效草稿操作", 400, "invalid_ai_action");
  return db.transaction(async tx => {
    const result = await taskFor(tx, scope, taskId, true), current = result.draft!;
    if (current.status === "posted") return { draft: current, replayed: true };
    if (current.revision !== positiveInteger(body.revision, "草稿版本")) throw new AuthError("草稿已更新，请刷新后重新核对", 409, "ai_draft_revision");
    let draft = current;
    if (body.action === "save") {
      const input = plainObject(body.draft);
      assertOnlyKeys(input, ["fields", "query", "customerId", "orderId", "orderRevision", "warehouseId", "lines"]);
      const query = typeof input.query === "string" ? input.query.trim() : current.query;
      if (query.length > 120) throw new AuthError("搜索词过长", 400, "invalid_query");
      draft = { kind: current.kind, status: "draft", revision: current.revision + 1, query, fields: parseAiDraftFields(input.fields) };
      for (const key of ["customerId", "orderId", "orderRevision", "warehouseId"] as const) if (input[key] != null && input[key] !== "") draft[key] = positiveInteger(input[key], key);
      if (input.lines !== undefined) {
        if (!Array.isArray(input.lines) || input.lines.length > 100) throw new AuthError("商品行无效", 400, "invalid_lines");
        draft.lines = input.lines.map(value => {
          const line = plainObject(value); assertOnlyKeys(line, ["id", "quantity", "batchNumber", "unitPrice"]);
          for (const key of ["quantity", "batchNumber", "unitPrice"]) if (line[key] !== undefined && (typeof line[key] !== "string" || String(line[key]).length > 120)) throw new AuthError("商品行格式无效", 400, "invalid_line");
          return { id: positiveInteger(line.id, "商品行"), quantity: String(line.quantity ?? ""), batchNumber: String(line.batchNumber ?? ""), ...(line.unitPrice !== undefined ? { unitPrice: String(line.unitPrice) } : {}) };
        });
      }
    } else {
      // Confirmation always operates on the persisted version displayed to the human.
      if (body.draft !== undefined) throw new AuthError("请先保存草稿再确认办理", 400, "ai_save_required");
      const actorRow = await tx.prepare("SELECT id,display_name FROM users WHERE id=? AND status='active'").bind(scope.userId).first<{ id: number; display_name: string }>();
      if (!actorRow) throw new AuthError("账号已停用", 403, "inactive_user");
      const actor = { id: actorRow.id, displayName: actorRow.display_name };
      const { receipt } = await postAiDraft(tx, scope, actor, current, `ai-${taskId}`);
      await authorize(scope, current.kind);
      for (const permission of result.requiredPermissions ?? []) await scope.authorize(permission);
      draft = { ...current, revision: current.revision + 1, status: "posted", receipt };
    }
    await tx.prepare("UPDATE ai_tasks SET result_json=?::jsonb,diagnostic_json=NULL,updated_at=now() WHERE id=?").bind(JSON.stringify({ ...result, draft }), taskId).run();
    await tx.prepare("INSERT INTO audit_logs(company_id,actor_user_id,actor,action,entity_type,entity_id,detail_json) SELECT ?,id,display_name,?,'ai_task',?,? FROM users WHERE id=?")
      .bind(scope.companyId, body.action === "post" ? "ai_confirm" : "ai_draft_save", taskId, JSON.stringify({ kind: draft.kind, revision: draft.revision, status: draft.status, receipt: aiAuditReference(draft.receipt) }), scope.userId).run();
    const warnings = draft.status === "draft" && draft.kind === "crm.followup" && draft.customerId
      ? await checkFollowup(tx,scope.companyId,scope.userId,draft) : [];
    return { draft, replayed: false, warnings };
  });
}

/** Both confirmation paths call the same domain services within the caller transaction. */
export async function postAiDraft(tx: PostgresDatabase, scope: AiScope, actor: {id:number;displayName:string}, current: AiBusinessDraft, requestId: string) {
  const fields = current.fields;
  let receipt: string, newCustomerId: number | undefined, reference: string | undefined;
  if (current.kind === "customers.create") {
    const email = fields.email?.trim() ?? "";
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new AuthError("邮箱格式不正确", 400, "invalid_email");
    if (email && !fields.contactName) throw new AuthError("保存邮箱需要填写联系人姓名", 400, "contact_name_required");
    const response = await createCustomerRecord(tx, actor, { companyId: scope.companyId, name: fields.name, contactName: fields.contactName, contactPhone: fields.contactPhone, taxNumber: fields.taxNumber });
    const value = await response.json();
    if (!response.ok) throw new AuthError(value.error, response.status, "ai_customer_invalid");
    newCustomerId = Number(value.customer.id);
    reference = `客户编码 ${value.customer.code}`;
    if (fields.contactName) await mutateCrm(tx, scope.companyId, { ...actor, canCorrect: false, canReadOrders: false }, { companyId: scope.companyId, entity: "contact", action: "create", requestId, customerId: value.customer.id, name: fields.contactName, phone: fields.contactPhone ?? "", email });
    receipt = `客户 ${value.customer.code} · ${value.customer.name} 已创建${fields.contactName ? "，联系人已保存" : ""}${value.customer.status === "needs_update" ? "（税号待补充）" : ""}`;
  } else if (current.kind === "crm.followup") {
    reference = `客户编号 ${current.customerId}`;
    receipt = await postFollowup(tx, scope.companyId, actor, current, requestId);
  } else if (current.kind === "quotations.create") {
    if (!current.customerId) throw new AuthError("请选择报价客户", 400, "customer_required");
    const lines = [];
    for (const line of current.lines ?? []) {
      const product = await tx.prepare("SELECT unit FROM products WHERE id=? AND company_id=? AND status='active'").bind(line.id, scope.companyId).first<{ unit: string }>();
      if (!product) throw new AuthError("报价商品不存在或已停用", 409, "product_invalid");
      if (!line.unitPrice?.trim()) throw new AuthError("请补充每行报价单价", 400, "price_required");
      lines.push({ productId: line.id, unit: product.unit, quantity: line.quantity, unitPrice: line.unitPrice });
    }
    if (!fields.businessDate || !fields.validUntil || !fields.taxRate) throw new AuthError("请补齐报价日期、有效期和税率", 400, "quotation_fields_required");
    const value = await mutateQuotation(tx, scope.companyId, { ...actor, canApprove: false }, { companyId: scope.companyId, action: "create", requestId, customerId: current.customerId, quoteDate: fields.businessDate, validUntil: fields.validUntil, taxRate: fields.taxRate, notes: fields.notes ?? "", lines });
    const number = (value as {quotation?:{quoteNumber?:string}}).quotation?.quoteNumber;
    if (number) reference = `报价单号 ${number}`;
    receipt = `报价草稿已创建（${number || "请在销售报价查看"}），请在销售报价提交审核`;
  } else {
    if (!current.orderId || !current.orderRevision || !current.lines?.length || !fields.businessDate) throw new AuthError("请补齐订单、业务日期和本次数量", 400, "warehouse_fields_required");
    const ship = current.kind === "warehouse.ship";
    const value = await mutateWarehouseWorkbench(tx, scope.companyId, actor, { companyId: scope.companyId, action: ship ? "ship" : "receive", requestId, id: current.orderId, revision: current.orderRevision, businessDate: fields.businessDate,
      ...(ship ? { warehouseId: current.warehouseId } : {}), lines: current.lines.filter(line => line.quantity.trim()).map(line => ({ [ship ? "orderItemId" : "purchaseOrderLineId"]: line.id, quantity: line.quantity, batchNumber: line.batchNumber })) });
    receipt = `${value.task.orderNumber} ${ship ? "发货出库" : "收货入库"}已登记，库存已更新`;
  }
  return { receipt, newCustomerId, reference };
}
