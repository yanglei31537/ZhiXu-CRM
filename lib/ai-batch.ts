import { randomUUID } from "node:crypto";
import type { PostgresDatabase } from "../db/postgres-compat";
import { AuthError, isCompanyRole, permissionsForMembership, type CompanyPermission } from "./auth";
import { aiCapability, parseAiIntent, type AiIntent } from "./ai-assistant-registry";
import type { AiScope } from "./ai-assistant-service";
import type { AiBatchKind, AiBatchView, AiBusinessDraft, AiResult, AiModuleRef } from "./ai-assistant-types";
import { postAiDraft } from "./ai-business-service";
import { checkFollowup } from "./ai-followup";
import { canReadModuleHistory, postModuleEntry, prepareModuleEntry } from "./ai-module-tools";
import { postProductEntry, prepareProductEntry } from "./ai-product-tools";
import { prepareOrderEntry, postOrderEntry } from "./ai-order-tools";
import { productHierarchy } from "./product-hierarchy.mjs";
import { encryptSecret, decryptSecret } from "./secrets";

type Db = PostgresDatabase;
type Row = Record<string,unknown>;
type Item = AiBatchView["rows"][number] & {
  kind: AiBatchKind; requestId: string; data: Row; link?: number; newCustomerId?: number;
};
type Plan = Omit<AiBatchView,"rows"> & { rows: Item[]; companyId: number; userId: number };
type Match = (intent: AiIntent) => Promise<AiBusinessDraft>;
const businessFields = {
  "customers.create": ["name","taxNumber","contactName","contactPhone","email"],
  "quotations.create": ["businessDate","validUntil","taxRate","notes","lines"],
  "crm.followup": ["businessDate","subject","content","activityKind","dueDate","nextSubject","nextContent","nextDueDate"],
};
const maxBytes = 512 * 1024;
const fail = (message: string, status = 422): never => { throw new AuthError(message,status,"ai_batch"); };
function object(v: unknown): v is Row { return !!v && typeof v === "object" && !Array.isArray(v); }

async function authorize(scope: AiScope, required: readonly CompanyPermission[]) {
  for (const p of new Set<CompanyPermission>(["company.read", ...required])) {
    if (!scope.permissions.includes(p)) fail("当前岗位没有这项业务权限。",403);
    await scope.authorize(p);
  }
}

function preview(draft: AiBusinessDraft) {
  const f = draft.fields;
  if (draft.kind === "customers.create") {
    if (!f.name || (f.email && !f.contactName)) fail("请补充客户名称，保存邮箱还需要联系人。");
    return [f.name, f.contactName, f.contactPhone, f.email, f.taxNumber && "税号 "+f.taxNumber].filter(Boolean).join(" · ");
  }
  if (draft.kind === "crm.followup") {
    return [f.businessDate, f.subject, f.content, f.dueDate, f.nextSubject, f.nextDueDate, f.nextContent].filter(Boolean).join(" · ");
  }
  if (!draft.lines?.length || !f.validUntil || !f.taxRate || !f.businessDate ||
      draft.lines.some(l => !l.id || !l.unitPrice || !l.quantity)) fail("报价请提供唯一商品编码、数量、含税单价、税率和有效期。");
  return [f.businessDate+" 至 "+f.validUntil, "税率 "+f.taxRate, ...f.lines!.map(l=>l.product+" × "+l.quantity+"，含税单价 "+l.unitPrice),f.notes].filter(Boolean).join(" · ");
}

export async function prepareAiBatch(db: Db, scope: AiScope, actions: unknown, match: Match, original: string,
  sheet = false): Promise<Pick<AiResult,"sealedBatch"|"moduleRefs"|"requiredPermissions">> {
  const limit = sheet ? 200 : 30;
  if (!Array.isArray(actions) || !actions.length || actions.length > limit || Buffer.byteLength(JSON.stringify(actions)) > maxBytes)
    return fail(`请一次提交 1 至 ${limit} 项，超出时请分开办理。`);
  // Preview reads check each grant once, then revalidate all of them before exposing the plan.
  const checked = new Set<CompanyPermission>();
  const previewScope: AiScope = {...scope,authorize:async permission=>{
    if (!checked.has(permission)) {
      await scope.authorize(permission);
      checked.add(permission);
    }
  }};
  const rows: Item[] = [], moduleRefs: AiModuleRef[] = [];
  const required = new Set<CompanyPermission>(["company.read"]);
  const seen = new Set<string>();
  const orderCount = actions.filter(entry => object(entry) && entry.capability === "orders.create").length;
  // Inspect all rows before any ten-row chunk is eligible for confirmation.
  const categories = productHierarchy(actions.flatMap(entry =>
    object(entry) && entry.capability === "products.create" && typeof entry.code === "string" && entry.code.length <= 100
      ? [entry.code] : []));
  if (categories.size) {
    const first = categories.keys().next().value;
    const row = actions.findIndex(x => object(x) && x.capability === "products.create" &&
      typeof x.code === "string" && x.code.trim().toUpperCase() === first);
    fail("第 " + (row+1) + " 项等共 " + categories.size + " 个编码疑似商品分类。请在数据迁移中核对分类，或移除分类行后重新预览。");
  }
  for (const raw of actions) {
    const step = rows.length+1;
    try {
      if (!object(raw)) fail("请检查操作格式。");
      const kind = raw.capability as AiBatchKind;
      const requestId = randomUUID();
      if (kind === "orders.create") {
        const item = await prepareOrderEntry(db, previewScope, raw, original, sheet, orderCount);
        item.required.forEach(p=>required.add(p));
        const {customer,customerOrderNumber,orderDate,taxRate}=item.data;
        if (customerOrderNumber) {
          const token=JSON.stringify([customer.id,customerOrderNumber,orderDate,Number(taxRate)]);
          if (seen.has(token)) fail("清单中存在相同客户订单号，请先合并明细。");
          seen.add(token);
        }
        rows.push({kind,requestId,label:item.label,summary:item.summary,data:item.data});
        continue;
      }
      if (kind === "modules.add" || kind === "products.update" || kind === "products.create") {
        const product = kind !== "modules.add";
        if (product) {
          const token = String(raw.code ?? "").trim().toLowerCase();
          if (seen.has(token)) fail("同一商品只能出现一次，请先合并修改内容。");
          seen.add(token);
        }
        const item = product ? await prepareProductEntry(db,previewScope,raw) : await prepareModuleEntry(db,previewScope,raw);
        item.required.forEach(p=>required.add(p));
        if (!product) moduleRefs.push({ moduleId:Number(item.data.moduleId),revision:Number(item.data.revision) });
        rows.push({ ...item,kind,requestId });
        continue;
      }
      if (!(kind === "customers.create" || kind === "crm.followup" || kind === "quotations.create"))
        return fail("该操作不支持连续办理。");
      const capability = aiCapability(kind)!;
      capability.permissions.forEach(p=>required.add(p));
      await authorize(previewScope,capability.permissions);
      let intent: AiIntent;
      try { intent = parseAiIntent({query:"",...raw}); } catch { return fail(`第 ${step} 项的字段不符合业务格式。`); }
      if (Object.keys(intent.fields ?? {}).some(k=>!businessFields[kind].includes(k))) fail("含不属于该业务的字段。");
      const link = /^\$new\.([1-9]\d?)$/.exec(intent.query);
      const source = link ? rows[Number(link[1])-1] : undefined;
      if (link && (!source || source.kind !== "customers.create" || kind === "customers.create")) fail("只能引用前面新增的客户。");
      if (kind !== "customers.create" && !intent.query) fail("必须指定客户。");
      if (kind === "customers.create" && intent.query) fail("新客户名称请写在客户名称栏。");
      const draft = await match(link ? {...intent,query:""} : intent);
      const f = draft.fields;
      if (kind === "crm.followup") {
        if (!sheet && f.activityKind !== "task" && (!f.content || !original.includes(f.content))) fail("跟进正文必须来自员工本次输入的原文。");
        if (!f.subject || !f.businessDate || (f.activityKind === "task" && !f.dueDate)) fail("请补全主题、业务日期及待办截止日期。");
        if (!link) {
          const warnings = await checkFollowup(db,scope.companyId,scope.userId,draft);
          if (warnings.length) fail(warnings[0]);
        }
      }
      const target = link ? "第 "+link[1]+" 项的新客户" : draft.query;
      const summary = preview(draft);
      rows.push({kind,requestId,label:capability.name+(target ? " · "+target : ""),summary,
        data:{draft}, ...(link ? {link:Number(link[1])} : {})});
    } catch (error) {
      if (error instanceof AuthError) fail(`第 ${step} 项：`+error.message,error.status);
      if (error instanceof RangeError) fail(`第 ${step} 项：`+error.message);
      throw error;
    }
  }
  await authorize(scope,[...required]);
  const plan: Plan = { companyId:scope.companyId,userId:scope.userId,revision:1,status:"ready",completed:0,size:10,rows,...(!sheet && original ? {instruction:original} : {}) };
  const json = JSON.stringify(plan);
  if (Buffer.byteLength(json)>maxBytes*2) fail("任务内容过长，请拆分后提交。");
  return {sealedBatch:await encryptSecret(json),moduleRefs,requiredPermissions:[...required]};
}

async function openPlan(scope: AiScope, result: AiResult): Promise<Plan> {
  if (!result.sealedBatch) return fail("找不到办理清单。",404);
  const plan: Plan = JSON.parse(await decryptSecret(result.sealedBatch));
  if (plan.companyId !== scope.companyId || plan.userId !== scope.userId) fail("无权访问该清单。",403);
  return plan;
}
function view(plan: Plan): AiBatchView {
  const {revision,status,completed,size} = plan;
  return {revision,status,completed,size,instruction:plan.instruction,rows:plan.rows.map(({label,summary,receipt})=>({label,summary,receipt}))};
}
export async function publicAiResult(scope: AiScope, result: AiResult) {
  if (!result.sealedBatch) return result;
  const safe = {...result};
  delete safe.sealedBatch;
  return {...safe,batch:view(await openPlan(scope,result))};
}

async function log(db:Db,scope:AiScope,taskId:string,action:string,detail:Row) {
  await db.prepare(`INSERT INTO audit_logs(company_id,actor_user_id,actor,action,entity_type,entity_id,detail_json)
    SELECT ?,id,display_name,?,'ai_task',?,? FROM users WHERE id=?`)
    .bind(scope.companyId,action,taskId,JSON.stringify(detail),scope.userId).run();
}

export async function confirmAiBatch(db:Db, scope:AiScope, taskId:string, revision:number, action:"post"|"cancel") {
  let step = 0, total = 0, batch = 0;
  try {
    return await db.transaction(async tx=>{
      const row = await tx.prepare(`SELECT result_json FROM ai_tasks WHERE id=? AND company_id=? AND user_id=?
        AND status='completed' FOR UPDATE`).bind(taskId,scope.companyId,scope.userId).first<{result_json:AiResult}>();
      if (!row?.result_json?.sealedBatch) return fail("找不到该清单或没有访问权限。",404);
      const result = row.result_json;
      const plan = await openPlan(scope,result);
      total = plan.rows.length; batch = Math.floor(plan.completed/plan.size)+1;
      await authorize(scope,result.requiredPermissions ?? []);
      // Serialize role changes with the current chunk. Never trust the role or operator in a request payload.
      const actorRow = await tx.prepare(`SELECT m.role,m.access_policy,u.display_name FROM company_members m
        JOIN users u ON u.id=m.user_id JOIN companies c ON c.id=m.company_id
        WHERE m.company_id=? AND m.user_id=? AND m.status='active' AND u.status='active'
        AND c.status='active' AND u.must_change_password=0 FOR UPDATE OF c FOR SHARE OF m,u`)
        .bind(scope.companyId,scope.userId).first<{role:string;access_policy:unknown;display_name:string}>();
      if (!actorRow || !isCompanyRole(actorRow.role)) return fail("账号状态已变化。",403);
      const permissions = permissionsForMembership(actorRow.role,actorRow.access_policy);
      if (!permissions.includes("company.read") || result.requiredPermissions?.some(p=>!permissions.includes(p)))
        fail("岗位权限已变化，本批没有写入。",403);
      if (result.moduleRefs?.length && !await canReadModuleHistory(tx,{...scope,permissions},result.moduleRefs))
        fail("自定义功能或权限已变更，请重新预览。",409);
      if (plan.revision !== revision || plan.status === "done" || plan.status === "cancelled")
        return {batch:view(plan),replayed:true};
      const lockedScope: AiScope = { ...scope,permissions:permissions.filter(p=>scope.permissions.includes(p)),authorize:async p=>{
        if (!permissions.includes(p) || !scope.permissions.includes(p)) fail("没有此业务权限。",403);
      }};
      const actor = {id:scope.userId,displayName:actorRow.display_name};
      if (action === "cancel") {
        plan.status = "cancelled";
        await log(tx,scope,taskId,"ai_batch_cancel",{status:"cancelled",step:plan.completed,total,batch});
      } else {
        const end = Math.min(total,plan.completed+plan.size);
        while (plan.completed<end) {
          const item = plan.rows[plan.completed];
          step = plan.completed+1;
          let reference: string|undefined;
          let changedFields: string[] = [];
          if (item.kind === "orders.create") {
            const order = await postOrderEntry(tx,lockedScope,actor,item.data,item.requestId);
            item.receipt = order.receipt;
            reference = order.reference;
            changedFields = ["customerId","orderDate","items","taxRate","amountIncludingTax",
              ...(item.data.customerOrderNumber ? ["customerOrderNumber"] : []),
              ...(item.data.creditDueDate ? ["creditDueDate"] : [])];
          } else if (item.kind === "modules.add") {
            item.receipt = await postModuleEntry(tx,lockedScope,actor,item.data,item.requestId);
            reference = "模块编号 "+item.data.moduleId;
          } else if (item.kind === "products.create" || item.kind === "products.update") {
            item.receipt = await postProductEntry(tx,lockedScope,actor,item.data,item.requestId);
            reference = "商品编码 "+item.data.code;
            changedFields = Object.keys(item.data.fields ?? {});
          } else {
            const draft = item.data.draft as AiBusinessDraft;
            if (item.link) {
              const id = plan.rows[item.link-1]?.newCustomerId;
              if (!id) fail("前序客户未成功创建，请核对。",409);
              draft.customerId = id;
            }
            const response = await postAiDraft(tx,scope,actor,draft,item.requestId);
            item.receipt = response.receipt;
            item.newCustomerId = response.newCustomerId;
            reference = response.reference;
            changedFields = Object.keys(draft.fields);
          }
          await log(tx,scope,taskId,"ai_batch_item",{kind:item.kind,requestId:item.requestId,status:"posted",step,total,batch,receipt:reference,changedFields});
          plan.completed++;
        }
        plan.status = plan.completed === total ? "done" : "partial";
        if (plan.status === "done") await log(tx,scope,taskId,"ai_batch_done",{status:"posted",step,total,batch});
      }
      plan.revision++;
      await scope.authorize("company.read");
      const updated = {...result,sealedBatch:await encryptSecret(JSON.stringify(plan))};
      await tx.prepare("UPDATE ai_tasks SET result_json=?::jsonb,updated_at=now() WHERE id=? AND company_id=? AND user_id=?")
        .bind(JSON.stringify(updated),taskId,scope.companyId,scope.userId).run();
      return {batch:view(plan),replayed:false};
    });
  } catch(error) {
    await log(db,scope,taskId,"ai_batch_failed",{status:"failed",step,total,batch,denied:error instanceof AuthError && [401,403].includes(error.status)}).catch(()=>console.warn("未能记录批次失败事件"));
    if (error instanceof AuthError) fail((step ? "第 "+step+" 项，本批已回滚。" : "")+error.message,error.status);
    throw error;
  }
}
