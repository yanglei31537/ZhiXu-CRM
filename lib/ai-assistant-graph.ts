import { Annotation, END, START, StateGraph } from "@langchain/langgraph";
import { aiCapability, isAiWriteCapability, parseAiIntent, type AiIntent } from "./ai-assistant-registry";
import type { AiCapabilityId, AiPending, AiResult } from "./ai-assistant-types";

export type AiGraphInput = {
  text: string; module: string; capability: AiCapabilityId | null; pending: AiPending;
  history: { input: string; capability: AiCapabilityId | null; columns?: string[]; rowCount?: number }[];
  correction?: string;
  modules?: string;
  selectedCustomer?: boolean;
  lastDraft?: { kind: string; hasNext: boolean };
};
export type AiGraphDependencies = {
  workflow?: (raw: unknown, input: AiGraphInput) => Promise<AiResult>;
  understand: (input: AiGraphInput) => Promise<unknown>;
  authorize: (capability: AiCapabilityId) => Promise<void>;
  execute: (intent: AiIntent) => Promise<NonNullable<AiResult["card"]>>;
  prepare?: (intent: AiIntent) => Promise<NonNullable<AiResult["draft"]>>;
};

const GraphState = Annotation.Root({
  input: Annotation<AiGraphInput>(),
  intent: Annotation<AiIntent>(),
  mode: Annotation<AiResult["mode"]>(),
  result: Annotation<AiResult>(),
});

/** Persisted pending input is supplied on every invocation; no in-memory checkpointer is authoritative. */
export function createAiAssistantGraph(deps: AiGraphDependencies) {
  return new StateGraph(GraphState)
    .addNode("understand", async ({ input }) => {
      const direct = input.capability ?? input.pending?.capability;
      if (direct === "orders.create") {
        await deps.authorize(direct);
        if (!input.text.trim()) return { result: { status:"needs_input" as const, mode:"direct" as const,
          capability:direct, text:aiCapability(direct)!.prompt } };
      }
      if (direct && direct !== "orders.create" && direct !== "crm.email" && !isAiWriteCapability(direct)) return { intent: { capability: direct, query: input.text.trim() }, mode: "direct" as const };
      if (direct && !input.text.trim()) return { intent: { capability: direct, query: "" }, mode: "direct" as const };
      const raw = await deps.understand(input);
      // Text orders use the same sealed, employee-confirmed plan for one order and a batch.
      if (deps.workflow && (!direct || direct === "orders.create") && raw && typeof raw === "object") {
        const value=raw as Record<string,unknown>;
        let plan: Record<string,unknown>=value;
        if (value.capability === "orders.create") plan={steps:[],actions:[value]};
        else if (value.action && typeof value.action==="object" && "capability" in value.action &&
            value.action.capability==="orders.create" && !("actions" in value)) {
          const {action,...rest}=value;
          plan={...rest,actions:[action]};
        }
        if (direct==="orders.create") {
          const valid=Array.isArray(plan.actions) && plan.actions.length>0 &&
            plan.actions.every(row=>row?.capability==="orders.create") &&
            (!plan.steps || (Array.isArray(plan.steps) && !plan.steps.length)) &&
            Object.keys(plan).every(k=>["steps","actions"].includes(k));
          if (!valid) return { result:{status:"needs_input" as const, mode:"model" as const, capability:direct,
            text:typeof plan.question==="string" && plan.question.trim() && plan.question.length<=500
              ? plan.question+"（未开单）" : aiCapability(direct)!.prompt } };
          return {result:await deps.workflow({steps:[],actions:plan.actions},input),mode:"model" as const};
        }
        if (plan!==value) return { result:await deps.workflow(plan,input),mode:"model" as const };
      }
      if (!direct && deps.workflow && raw && typeof raw === "object" && !("capability" in raw)) {
        return { result: await deps.workflow(raw, input), mode: "model" as const };
      }
      const intent = parseAiIntent(raw);
      if (direct && intent.capability !== direct) return { intent: { capability: null, query: "" }, mode: "model" as const };
      return { intent, mode: "model" as const };
    })
    .addNode("validate", async ({ intent, mode }) => {
      if (!intent.capability) return { result: { status: "unsupported" as const, capability: null, mode, text: "我还不能确认这项操作。请补充要查的业务、时间范围或目标记录。可组合查询并接着起草业务，删除、审批和跨公司操作未开放。" } };
      await deps.authorize(intent.capability);
      if (intent.capability === "orders.capture") return { result: { status: "needs_input" as const, capability: intent.capability, mode, text: "请点击下方“上传纸质单据”，选择照片或 PDF。我会识别客户、部门、日期和订单明细，生成可校正的审核任务。" } };
      if (intent.capability !== "crm.today" && intent.capability !== "crm.email" && !intent.query && !isAiWriteCapability(intent.capability)) return { result: { status: "needs_input" as const, capability: intent.capability, mode, text: aiCapability(intent.capability)!.prompt } };
      if (intent.query.length > 120) throw new Error("查询条件不能超过 120 个字符");
      return {};
    })
    .addNode("execute", async ({ intent, mode }) => {
      // Recheck permissions at the tool boundary, including after a model/network wait.
      await deps.authorize(intent.capability!);
      if (intent.capability === "crm.email") {
        const fields = intent.fields ?? {};
        return { result: { status:"completed" as const, capability:intent.capability, mode,
          text:"邮件尚未发送。请核对客户、收件人和正文，确认后由公司邮箱发出。",
          mail:{status:"draft" as const, revision:1, query:intent.query, contactName:fields.contactName,
            subject:fields.subject || "", content:fields.content || ""} } };
      }
      if (isAiWriteCapability(intent.capability)) {
        if (!deps.prepare) throw new Error("草稿办理尚未配置");
        const draft = await deps.prepare(intent);
        const fields = draft.fields;
        const text = draft.kind === "crm.followup" && (fields.nextSubject || fields.nextDueDate)
          ? "整理成了一条跟进和一条回访待办。请核对客户与日期，确认后一起保存。"
          : draft.kind === "quotations.create" ? "已整理报价。请核对商品、数量和含税价格，确认后只生成报价草稿。"
          : "资料已整理好，请核对下方内容。确认前不会写入业务数据。";
        return { result: { status: "completed" as const, capability: intent.capability, mode, draft, text } };
      }
      const card = await deps.execute(intent);
      if (intent.capability === "crm.today") return { result: { status: "completed" as const, capability: intent.capability, mode, card,
        text: card.rows.length ? "建议先联系" + card.rows[0].customer + "，" + card.rows[0].reason + "。沟通后可从名单中直接记录结果。" : "今天没有符合条件的优先回访客户。" } };
      return { result: { status: "completed" as const, capability: intent.capability, mode, card,
        text: card.rows.length ? `已查询到${card.truncated ? "超过 20" : card.rows.length}条记录${card.truncated ? "，展示前 20 条" : ""}。请结合名称、编码和来源核对。` : "没有找到匹配记录，请核对名称或编码后重新查询。" } };
    })
    .addEdge(START, "understand")
    .addConditionalEdges("understand", state => state.result ? END : "validate", [END, "validate"])
    .addConditionalEdges("validate", state => state.result ? END : "execute", [END, "execute"])
    .addEdge("execute", END)
    .compile();
}
