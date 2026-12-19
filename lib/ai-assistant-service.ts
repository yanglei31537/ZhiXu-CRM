import { createHash, randomUUID } from "node:crypto";
import type { PostgresDatabase } from "../db/postgres-compat";
import { AuthError, type CompanyPermission } from "./auth";
import { publicAiResult } from "./ai-batch";
import { canReadModuleHistory, moduleCatalog } from "./ai-module-tools";
import { aiCapability, availableAiCapabilities } from "./ai-assistant-registry";
import { createAiAssistantGraph } from "./ai-assistant-graph";
import { aiModelAvailability, understandAiInput } from "./ai-assistant-model";
import { groundFollowup, permissionsOf, resolveFollowup, selectFollowupCustomer, reviseFollowup, retireDraft, ReviewNeeded, type PriorDraft } from "./ai-employee";
import { queryDaily } from "./ai-daily";
import { queryAiCapability } from "./ai-assistant-queries";
import { canReadAiResult, executeAiWorkflow, PlanError, prepareMatchedDraft } from "./ai-workflow";
import { captureAiDiagnostic, type AiDiagnostic } from "./ai-assistant-diagnostics";
import type { AiCapabilityId, AiConversation, AiPending, AiResult, AiRowRef, AiTask } from "./ai-assistant-types";

type Db = PostgresDatabase;
type Row = Record<string, unknown>;
export type AiScope = { companyId: number; userId: number; permissions: readonly string[]; authorize: (permission: CompanyPermission) => Promise<void> };
export type AiMessageInput = { conversationId: string; requestId: string; text: string; module: string; capability: AiCapabilityId | null; source?: AiRowRef; sheet?: unknown[] };
const expiredResult: AiResult = { status: "failed", text: "上次查询已中断或超时。可重新发送查询，本次没有修改业务数据。", capability: null, mode: "direct" };

export function aiUuid(value: unknown, label: string) {
  if (typeof value !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)) throw new AuthError(`${label}无效`, 400, "invalid_ai_id");
  return value.toLowerCase();
}

async function readable(db: Db, scope: AiScope, result: AiResult) {
  return canReadAiResult(result,scope.permissions) && (!result.moduleRefs?.length ||
    await canReadModuleHistory(db,scope,result.moduleRefs));
}

async function taskView(db: Db, scope: AiScope, row: Row): Promise<AiTask> {
  const expired = row.status === "running" && new Date(String(row.lease_until)).getTime() <= Date.now();
  let result = expired ? expiredResult : row.result_json as AiResult | null;
  const hidden = result && !await readable(db,scope,result);
  if (hidden) {
    result = { status: "failed", capability: null, mode: "direct", text: "当前权限已变化，此查询结果不可查看。" };
  }
  if (result?.sealedBatch) result = await publicAiResult(scope,result);
  return { id: String(row.id), input: hidden ? "受限任务" : result?.batch?.instruction ?? String(row.input), module: String(row.module), status: result?.status ?? row.status as AiTask["status"], result, createdAt: String(row.created_at) };
}

async function ownedConversation(db: Db, scope: AiScope, id: string, lock = false) {
  const row = await db.prepare(`SELECT * FROM ai_conversations WHERE id=? AND company_id=? AND user_id=?${lock ? " FOR UPDATE" : ""}`)
    .bind(id, scope.companyId, scope.userId).first<Row>();
  if (!row) throw new AuthError("会话不存在或不可访问", 404, "ai_conversation_not_found");
  return row;
}

export async function listAiConversations(db: Db, scope: AiScope) {
  const rows = await db.prepare(`SELECT id,title,updated_at FROM ai_conversations WHERE company_id=? AND user_id=? ORDER BY updated_at DESC,id LIMIT 50`).bind(scope.companyId, scope.userId).all<Row>();
  return { conversations: rows.results.map(row => ({ id: String(row.id), title: String(row.title), updatedAt: String(row.updated_at) } satisfies AiConversation)),
    capabilities: availableAiCapabilities(scope.permissions).map(({ id, name, description, prompt }) => ({ id, name, description, prompt })),
    model: await aiModelAvailability(db, scope.companyId) };
}

export async function createAiConversation(db: Db, scope: AiScope, id: string) {
  await db.prepare(`INSERT INTO ai_conversations(id,company_id,user_id,title) VALUES (?,?,?,'新会话') ON CONFLICT(id) DO NOTHING`).bind(id, scope.companyId, scope.userId).run();
  await ownedConversation(db, scope, id);
  return { id };
}

export async function readAiConversation(db: Db, scope: AiScope, id: string) {
  const row = await ownedConversation(db, scope, id);
  const tasks = await db.prepare(`SELECT * FROM (SELECT * FROM ai_tasks WHERE conversation_id=? AND company_id=? AND user_id=? ORDER BY created_at DESC,id DESC LIMIT 100) recent ORDER BY created_at,id`)
    .bind(id, scope.companyId, scope.userId).all<Row>();
  return { conversation: { id, title: String(row.title), updatedAt: String(row.updated_at) }, tasks: await Promise.all(tasks.results.map(task => taskView(db,scope,task))) };
}

export async function sendAiMessage(db: Db, scope: AiScope, input: AiMessageInput) {
  const fingerprint = createHash("sha256").update(JSON.stringify([input.text, input.module, input.capability, ...(input.source ? [input.source] : []), ...(input.sheet ? [input.sheet] : [])])).digest("hex");
  // Claim under a short database lock. No model call holds a connection/transaction.
  const claim = await db.transaction(async tx => {
    const conversation = await ownedConversation(tx, scope, input.conversationId, true);
    await tx.prepare(`UPDATE ai_tasks SET status='failed',result_json=?::jsonb,updated_at=now()
      WHERE conversation_id=? AND status='running' AND lease_until<=now()`).bind(JSON.stringify(expiredResult), input.conversationId).run();
    const previous = await tx.prepare("SELECT * FROM ai_tasks WHERE conversation_id=? AND request_id=?").bind(input.conversationId, input.requestId).first<Row>();
    if (previous) {
      if (previous.fingerprint !== fingerprint) throw new AuthError("同一请求标识不能用于不同内容", 409, "ai_request_conflict");
      return { existing: previous, pending: null as AiPending, taskId: "" };
    }
    const running = await tx.prepare("SELECT id FROM ai_tasks WHERE conversation_id=? AND status='running'").bind(input.conversationId).first();
    if (running) throw new AuthError("当前会话仍有查询处理中，请稍后刷新结果", 409, "ai_task_running");
    // Also bound concurrent provider requests across multiple tabs/conversations.
    await tx.prepare("SELECT pg_advisory_xact_lock(hashtext(?))").bind(`ai-assistant:${scope.companyId}:${scope.userId}`).run();
    const active = await tx.prepare("SELECT COUNT(*)::integer AS count FROM ai_tasks WHERE company_id=? AND user_id=? AND status='running' AND lease_until>now()")
      .bind(scope.companyId, scope.userId).first<{ count: number }>();
    if (Number(active?.count) >= 2) throw new AuthError("最多同时处理两个 AI 查询，请等待已有查询完成", 429, "ai_rate_limited");
    const taskId = randomUUID();
    await tx.prepare(`INSERT INTO ai_tasks(id,conversation_id,company_id,user_id,request_id,fingerprint,input,module,lease_until)
      VALUES (?,?,?,?,?,?,?,?,now()+interval '3 minutes')`).bind(taskId, input.conversationId, scope.companyId, scope.userId, input.requestId, fingerprint, input.text, input.module).run();
    await tx.prepare(`UPDATE ai_conversations SET title=CASE WHEN title='新会话' THEN ? ELSE title END,updated_at=now() WHERE id=?`)
      .bind(input.text.slice(0, 60) || aiCapability(input.capability)?.name || "业务查询", input.conversationId).run();
    return { existing: null, pending: conversation.pending_json as AiPending, taskId };
  });
  if (claim.existing) return { task: await taskView(db,scope,claim.existing) };
  let result: AiResult;
  let priorDraft: PriorDraft | undefined;
  let diagnostic: AiDiagnostic | null = null;
  let denied = false;
  let stage = "history.read";
  try {
    if (input.sheet) {
      stage = "batch.preview";
      result = {...await executeAiWorkflow(db,scope,{steps:[],actions:input.sheet},null,"",true),mode:"direct"};
    } else {
      const recent = await db.prepare(`SELECT id,input,result_json FROM ai_tasks
      WHERE conversation_id=? AND company_id=? AND user_id=? AND status IN ('completed','needs_input')
      ORDER BY created_at DESC,id DESC LIMIT 4`).bind(input.conversationId, scope.companyId, scope.userId).all<{ id: string; input: string; result_json: AiResult }>();
      const history: typeof recent.results = [];
      for (const row of recent.results) {
        if (row.result_json && !row.result_json.sealedBatch && await readable(db,scope,row.result_json)) history.push(row);
      }
      // The model gets employee requests and result shape only. Resolve row references locally under fresh permissions.
      const context = history.map(row => {
        const result = row.result_json, card = result.cards?.at(-1) ?? result.card;
        return { input: row.input.slice(0, 400), capability: result.capability, columns: card?.columns.map(c => c.key), rowCount: card?.rows.length };
      }).reverse();
      const lastCard = recent.results.find(row => row.result_json?.cards?.length || row.result_json?.card);
      const prior = lastCard && history.includes(lastCard) ? lastCard.result_json : null;
      const modules = !input.capability && !claim.pending ? await moduleCatalog(db,scope.companyId,scope.permissions,input.text) : undefined;
      const selected = input.source ? await selectFollowupCustomer(db,scope,input.conversationId,input.source) : null;
      priorDraft = !input.capability && recent.results[0] === history[0] ? await resolveFollowup(db,scope,input.conversationId,history[0]) : undefined;
      const graph = createAiAssistantGraph({
        workflow: async (raw, graphInput) => {
          stage = "workflow.execute";
          if (raw && typeof raw === "object" && "revise" in raw && Object.keys(raw).length === 1) {
            try {
              return await reviseFollowup(scope,priorDraft,raw.revise);
            } catch (error) {
              if (!(error instanceof ReviewNeeded) || !priorDraft) throw error;
              return { status:"needs_input", capability:null, mode:"model", text:error.message,
                requiredPermissions:permissionsOf(priorDraft.result), retryFollowup:{ id:priorDraft.id, revision:priorDraft.draft.revision } };
            }
          }
          try { return await executeAiWorkflow(db,scope,raw,prior,input.text); }
          catch (error) {
            if (!(error instanceof PlanError)) throw error;
            if (raw && typeof raw === "object" && "actions" in raw) throw new ReviewNeeded(error.message);
            stage = "workflow.repair";
            await scope.authorize("company.read");
            const retry = await understandAiInput(db,scope.companyId,scope.permissions,{ ...graphInput,
              correction: error.message + "。请仅重新生成合法的 steps 计划，不能执行时返回 question。" });
            try { return await executeAiWorkflow(db,scope,retry,prior,input.text); }
            catch (second) {
              if (!(second instanceof PlanError)) throw second;
              return { status: "needs_input", capability: null, mode: "model",
                text: "我没能确认统计口径（" + second.message + "）。请补充要查的对象、时间或指标。没有写入业务数据。" };
            }
          }
        },
        understand: async graphInput => { stage = "model.understand"; await scope.authorize("company.read"); return understandAiInput(db, scope.companyId, scope.permissions, graphInput); },
        authorize: async id => { stage = "capability.authorize"; for (const permission of aiCapability(id)!.permissions) await scope.authorize(permission); },
        execute: intent => { stage = "capability.query"; return intent.capability === "crm.today" ? queryDaily(db,scope.companyId,scope.userId) : queryAiCapability(db, scope.companyId, intent); },
        prepare: async intent => {
          stage = "capability.draft";
          if (selected) {
            if (intent.capability !== "crm.followup" || !["", "$selected", selected.name, selected.code].includes(intent.query)) {
              throw new ReviewNeeded("描述中的客户与所选客户不一致，请核对客户后再提交。");
            }
            const draft = await prepareMatchedDraft(db,scope,{...intent,query:selected.code});
            if (draft.customerId !== selected.id) throw new ReviewNeeded("客户无法唯一匹配，请重新核对。");
            return draft;
          }
          return prepareMatchedDraft(db,scope,intent);
        },
      });
      const output = await graph.invoke({ input: { ...input, modules, pending: claim.pending, history: context,
        selectedCustomer: !!selected,
        lastDraft: priorDraft ? {kind:priorDraft.draft.fields.activityKind ?? "note", hasNext:!!priorDraft.draft.fields.nextSubject} : undefined } });
      result = groundFollowup(output.result, input.text);
      if (selected && result.draft) result = { ...result,requiredPermissions:selected.required };
    }
    // A role/session may have changed while awaiting the model or database.
    await scope.authorize("company.read");
    for (const permission of new Set([...(result.requiredPermissions ?? []), ...(aiCapability(result.capability)?.permissions ?? [])])) await scope.authorize(permission);
  } catch (error) {
    diagnostic = error instanceof ReviewNeeded ? null : captureAiDiagnostic(error, stage);
    // Diagnostics are stored separately; normal task APIs never serialize them.
    denied = error instanceof AuthError && [401, 403].includes(error.status);
    const invalidBatch = (error instanceof AuthError && error.code === "ai_batch" && !denied) || (input.sheet && (error instanceof PlanError || error instanceof RangeError));
    result = invalidBatch && error instanceof Error ? {status:"needs_input",capability:null,mode:"direct",text:error.message+" 未写入业务数据。"} : error instanceof ReviewNeeded ? {status:"needs_input",capability:null,mode:"model",text:error.message} : { status: "failed", capability: null, mode: input.capability || claim.pending ? "direct" : "model",
      text: denied ? "登录或业务权限已变化，请重新登录或联系管理员。" : "本次请求未完成。请检查输入资料及公司 AI 服务配置后重试；也可选择办理能力，留空发送后手动补录草稿。" };
  }
  await db.transaction(async tx => {
    await ownedConversation(tx, scope, input.conversationId, true);
    if (result.replacesTaskId) {
      const claimValid = await tx.prepare("SELECT id FROM ai_tasks WHERE id=? AND status='running' AND lease_until>now() FOR UPDATE").bind(claim.taskId).first();
      if (!claimValid) return;
      if (!priorDraft || result.replacesTaskId !== priorDraft.id || !await retireDraft(tx,scope,input.conversationId,priorDraft)) {
        result = { status:"needs_input",capability:null,mode:"model",text:"原草稿已修改或办理，本次更正没有生效。请刷新会话核对。" };
      }
    }
    const saved = await tx.prepare(`UPDATE ai_tasks SET status=?,result_json=?::jsonb,diagnostic_json=?::jsonb,updated_at=now() WHERE id=? AND status='running' AND lease_until>now() RETURNING id`)
      .bind(result.status, JSON.stringify(result), diagnostic ? JSON.stringify(diagnostic) : null, claim.taskId).first();
    if (!saved && result.replacesTaskId) throw new Error("更正请求已过期，原草稿保留");
    if (!saved) return; // An expired worker may never overwrite a later conversation state.
    if (result.sealedBatch && !input.sheet) {
      // Keep the structured preview in the protected plan. Avoid leaking its source text in the history menu.
      const title = "连续办理 · "+new Date().toISOString().slice(0,10);
      await tx.prepare("UPDATE ai_tasks SET input=? WHERE id=?").bind(title,claim.taskId).run();
      await tx.prepare("UPDATE ai_conversations SET title=? WHERE id=? AND title=?").bind(title,input.conversationId,input.text.slice(0,60)).run();
    }
    const pending: AiPending = result.status === "needs_input" && result.capability ? { capability: result.capability } : null;
    await tx.prepare("UPDATE ai_conversations SET pending_json=?::jsonb,updated_at=now() WHERE id=?").bind(pending ? JSON.stringify(pending) : null, input.conversationId).run();
    await tx.prepare(`INSERT INTO audit_logs(company_id,actor_user_id,actor,action,entity_type,entity_id,detail_json)
      SELECT ?,u.id,u.display_name,'ai_query','ai_task',?,? FROM users u WHERE u.id=?`).bind(scope.companyId, claim.taskId,
        JSON.stringify({ status: result.status, capability: result.capability, mode: result.mode, replacedTask:result.replacesTaskId,toolCount: result.cards?.length, batch: !!result.sealedBatch, denied }), scope.userId).run();
  });
  // Re-read through current authorization before disclosing a persisted result.
  await scope.authorize("company.read");
  const saved = await db.prepare("SELECT * FROM ai_tasks WHERE id=?").bind(claim.taskId).first<Row>();
  if (!saved) throw new Error("AI 任务保存失败");
  for (const permission of new Set([...(result.requiredPermissions ?? []), ...(aiCapability(result.capability)?.permissions ?? [])])) await scope.authorize(permission);
  return { task: await taskView(db,scope,saved) };
}
