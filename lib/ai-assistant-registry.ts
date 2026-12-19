import { businessToday } from "./business-date";
import type { CompanyPermission } from "./auth";
import type { AiCapabilityId, AiCapabilityInfo, AiDraftFields } from "./ai-assistant-types";

export const AI_CAPABILITIES: readonly (AiCapabilityInfo & { permissions: readonly CompanyPermission[] })[] = [
  { id: "crm.email", name: "给客户发邮件", description: "拟写给一位客户的邮件，从联系人中选择收件人，员工确认后由公司共享邮箱发送", prompt: "例如：给星河商贸写封邮件，问这周五是否方便收货。也可留空手动写。", permissions: ["customers.read","crm.read","email.send"] },
  { id: "crm.today", name: "今天先联系谁", description: "先看我的到期回访，再看公司内没有待办、值得联系的客户，列出理由", prompt: "直接发送，按今天的跟进优先级查询。", permissions: ["customers.read", "orders.read", "crm.read"] },
  { id: "orders.create", name: "文字开销售订单", description: "根据文字为已有客户和商品创建销售订单，核对金额并确认后入账", prompt: "请写明客户、商品、数量、含税单价、税率和订单日期，有客户订单号请一并填写。", permissions: ["orders.read","orders.write","customers.read","products.read"] },
  { id: "orders.capture", name: "纸质订单采集", description: "拍照或上传纸质订单，AI 填写单据并关联审核任务，核对后入库", prompt: "请使用下方“上传纸质单据”选择照片或 PDF。", permissions: ["intake.create", "reviews.read"] },
  { id: "crm.followup", name: "客户跟进", description: "记录沟通结果，可同时安排回访待办，核对后一起保存", prompt: "客户、刚才谈了什么、下次要做什么和日期，可直接粘贴沟通记录。", permissions: ["customers.read", "crm.read", "customers.write"] },
  { id: "quotations.create", name: "销售报价", description: "描述客户、商品、数量和单价，核对后生成正式报价草稿", prompt: "请描述客户、商品、数量、单价、税率和报价有效期。", permissions: ["orders.read", "orders.write", "quotations.read", "customers.read", "products.read"] },
  { id: "customers.create", name: "新增客户", description: "描述客户资料，核对并补录后确认创建客户及联系人", prompt: "请输入客户名称、联系人、电话、邮箱等资料。", permissions: ["customers.read", "customers.write", "crm.read"] },
  { id: "warehouse.receive", name: "采购收货入库", description: "按已审核采购单生成收货草稿，人工确认后增加库存", prompt: "请描述采购单号或供应商、商品、本次数量和批次。", permissions: ["warehouse.read", "warehouse.write"] },
  { id: "warehouse.ship", name: "销售发货出库", description: "按销售订单生成发货草稿，人工确认后扣减库存", prompt: "请描述销售单号或客户、商品、本次数量、仓库和批次。", permissions: ["warehouse.read", "warehouse.write"] },
  { id: "inventory.search", name: "查库存", description: "按商品名称或编码查询各仓库、批次的现存、预占与可用数量", prompt: "请输入商品名称或编码，例如 A102。", permissions: ["inventory.read", "products.read"] },
  { id: "orders.search", name: "查订单", description: "按订单号或客户名称查询订单及发货数量", prompt: "请输入订单号或客户名称。", permissions: ["orders.read", "customers.read"] },
  { id: "customers.search", name: "查客户", description: "按客户名称或编码查询客户档案", prompt: "请输入客户名称或编码。", permissions: ["customers.read"] },
];

export function aiCapability(value: unknown) {
  return AI_CAPABILITIES.find(item => item.id === value);
}

export function availableAiCapabilities(permissions: readonly string[]) {
  return AI_CAPABILITIES.filter(item => item.permissions.every(permission => permissions.includes(permission)));
}

export type AiIntent = { capability: AiCapabilityId | null; query: string; fields?: AiDraftFields };
export function isAiWriteCapability(id: unknown): id is "customers.create" | "warehouse.receive" | "warehouse.ship" | "crm.followup" | "quotations.create" {
  return id === "crm.followup" || id === "quotations.create" || id === "customers.create" || id === "warehouse.receive" || id === "warehouse.ship";
}
/** Only an allowlisted capability and bounded search text can leave the model adapter. */
export function parseAiIntent(value: unknown): AiIntent {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("AI 意图格式无效");
  const record = value as Record<string, unknown>;
  if (Object.keys(record).some(key => !["capability", "query", "fields"].includes(key))) throw new Error("AI 意图包含未知字段");
  if (record.capability !== null && !aiCapability(record.capability)) throw new Error("AI 返回未注册的能力");
  if (typeof record.query !== "string" || record.query.trim().length > 120) throw new Error("AI 查询条件无效");
  const fields = record.fields === undefined ? undefined : parseAiDraftFields(record.fields);
  if (fields && record.capability === "crm.email" && Object.keys(fields).some(k=>!["contactName","subject","content"].includes(k))) throw new Error("邮件仅允许称呼、主题及正文");
  if (fields && record.capability !== "crm.email" && !isAiWriteCapability(record.capability)) throw new Error("查询能力不能包含办理字段");
  if (fields && (fields.nextDueDate || fields.nextSubject || fields.nextContent) && (record.capability !== "crm.followup" || fields.activityKind === "task")) throw new Error("只有跟进记录可以同时安排待办");
  return { capability: record.capability as AiCapabilityId | null, query: record.query.trim(), ...(fields ? { fields } : {}) };
}

export function parseAiDraftFields(value: unknown): AiDraftFields {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("草稿字段格式无效");
  const row = value as Record<string, unknown>;
  const allowed = ["name", "contactName", "contactPhone", "email", "taxNumber", "businessDate", "warehouse", "subject", "content", "activityKind", "dueDate", "nextSubject", "nextDueDate", "nextContent", "validUntil", "taxRate", "notes", "lines"];
  if (Object.keys(row).some(key => !allowed.includes(key))) throw new Error("草稿包含未知字段");
  const fields: Record<string, unknown> = {};
  let resolvedToday: string | undefined;
  for (const [key, item] of Object.entries(row)) {
    if (key === "lines") {
      if (!Array.isArray(item) || item.length > 100) throw new Error("草稿商品行无效");
      fields.lines = item.map(line => {
        if (!line || typeof line !== "object" || Array.isArray(line) || Object.keys(line).some(k => !["product", "quantity", "batchNumber", "unitPrice"].includes(k))) throw new Error("草稿商品字段无效");
        return Object.fromEntries(["product", "quantity", "batchNumber", "unitPrice"].filter(k => k !== "unitPrice" || line[k] !== undefined).map(k => {
          const text = line[k] ?? "";
          if (typeof text !== "string" || text.length > 120) throw new Error("草稿商品内容过长");
          return [k, text.trim()];
        }));
      });
    } else {
      if (typeof item !== "string" || item.length > (["content", "notes", "nextContent"].includes(key) ? 2000 : 200)) throw new Error("草稿字段过长或格式无效");
      const text = item.trim();
      const dateField = ["businessDate", "dueDate", "nextDueDate", "validUntil"].includes(key);
      fields[key] = dateField && /^(today|今天)$/i.test(text) ? (resolvedToday ??= businessToday()) : text;
    }
  }
  return fields as AiDraftFields;
}
