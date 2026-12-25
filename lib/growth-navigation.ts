import { canDecide } from "./decision-model";
import type { GrowthTarget, GrowthTool } from "./growth-types";
import type { DesktopWindowTarget } from "./desktop-window-protocol.mjs";

// Only controls discovery. Routes always authorize again against the current membership.
export const GROWTH_TOOLS = [
  { id: "automation", label: "经营提醒", hint: "今天要跟的单和自动化规则" },
  { id: "decision", label: "接单推演", hint: "比较报价、备货与未来 90 天资金，委托数字员工跟进" },
  { id: "pool", label: "线索公海", hint: "认领询价、分配和回收" },
  { id: "forecast", label: "销售预测", hint: "按月核对商机和成交" },
  { id: "orders", label: "接单核对", hint: "可发库存、在途采购和授信" },
  { id: "receipts", label: "报价回签", hint: "查看回执与版本差异" },
  { id: "repeat", label: "客户复购", hint: "查找补货机会与常购商品" },
  { id: "cases", label: "售后工单", hint: "核对来信、发货与退款" },
  { id: "simulator", label: "经营试算", hint: "估算成本变化和回款延迟的影响" },
  { id: "merge", label: "客户归并", hint: "核对重复档案和关联单据" },
  { id: "migration", label: "来源模板", hint: "复用映射、分批审核和入库" },
] as const satisfies ReadonlyArray<{ id: GrowthTool; label: string; hint: string }>;

export function canUseTool(tool: GrowthTool, permissions: readonly string[], role?: string) {
  const has = (...keys: string[]) => keys.every(key => permissions.includes(key));
  switch (tool) {
    case "decision": return canDecide(permissions);
    case "automation": return has("orders.read") || has("finance.read") || has("crm.read", "customers.read");
    case "pool":
    case "cases":
    case "forecast": return has("crm.read", "customers.read");
    case "orders": return has("customers.read", "orders.read");
    case "receipts": return has("quotations.read", "orders.read");
    case "repeat": return has("customers.read", "orders.read", "products.read", "inventory.read", "quotations.read");
    case "simulator": return has("reports.read", "finance.read", "orders.read", "customers.read");
    case "migration": return has("migrations.read", "orders.read", "customers.read", "products.read");
    case "merge": return (role === "owner" || role === "admin") && has("customers.read", "customers.write", "orders.read", "crm.read", "quotations.read", "finance.read", "inventory.read", "audit.read", "records.correct");
    default: return false;
  }
}

export function growthLink(tool: GrowthTool, id?: number): DesktopWindowTarget {
  if (!id) return { module: "growth", tool };
  if (tool === "pool" && (id === -1 || id === -2)) return { module: "growth", tool, poolView: id === -1 ? "pending" : "overdue" };
  // An inbox item is not a case yet. Encode a separate positive ID on the wire.
  return tool === "cases" && id < 0 ? { module: "growth", tool, inboxId: -id } : { module: "growth", tool, id };
}

export function originalLink(target: GrowthTarget, id: number): DesktopWindowTarget {
  switch (target) {
    case "customer": return { module: "customers", searchDetail: { kind: "customer", id } };
    case "opportunity":
    case "activity": return { module: "crm", id, entity: target };
    case "order": return { module: "orders", id };
    case "quotation": return { module: "quotations", id };
    case "return": return { module: "returns", id };
    case "bill": return { module: "settlement-receivables", id };
  }
}

export function promptTarget(tool?: GrowthTool, phrase?: string): number | undefined {
  if (tool !== "pool") return;
  const value = phrase?.replace(/\s/g, "");
  if (value?.includes("待认领来信")) return -1;
  if (value?.includes("首次跟进超时")) return -2;
}

export function canUsePrompt(tool: GrowthTool, phrase: string, permissions: readonly string[], role?: string) {
  if (!canUseTool(tool, permissions, role)) return false;
  switch (promptTarget(tool, phrase)) {
    case -1: return permissions.includes("email.read") && (role === "owner" || role === "admin");
    case -2: return permissions.includes("records.correct") && permissions.includes("customers.write");
    default: return true;
  }
}

// A local intent only opens a view. It cannot write, approve or send anything.
export function growthIntent(phrase: string): GrowthTool | undefined {
  const value = phrase.trim().replace(/\s/g, "");
  if (!value || value.length > 500) return;
  // A note may quote a customer request. Explicit business actions stay with the existing agent.
  if (/^(?:(?:请|麻烦|帮我|给我|替我|我要|我想|先|再|一下|你)){0,5}(?:记录|记下|写入|登记|新建|创建|新增|补录|录入|下单|开单|修改|更新|变更|删除|撤销|发邮件|发消息|发送|导出|导入|批量|回复|转发|安排|提醒我|添加)/.test(value)) return;
  if (/(?:发一?封?邮件|发消息|发送给|回复客户|登记为|记在跟进|记录跟进|写进备注|生成订单|直接下单)/.test(value)) return;
  if (/^(?:查看|进入|打开)?(?:数字员工|数字孪生)(?:跟进)?[？?。]?$/.test(value))return "decision";
  if (/接单推演|经营推演|这笔(?:订单|报价|单子|单).{0,9}(?:能接|该接|能不能接|接不接|值得接|怎么接)|比较.{0,6}接单方案/.test(value)) return "decision";
  if (/按(?:照)?上次|照(?:着)?上次|跟上次一样|还是上次|老样子|复购建议|该补货的客户/.test(value)) return "repeat";
  if (/(?:原材料?|原料|采购价|材料成本).{0,9}(?:涨|跌|升|降)|(?:回款|付款|付钱).{0,6}(?:慢|推迟|延迟|延后|晚)|(?:推迟|延迟|延后|晚).{0,9}(?:付|回款)|经营试算|模拟接单|新单备货|接一笔.{0,10}单|新订单.{0,9}(?:试算|备货|能接|缺口)|(?:能否|能不能)接.{0,8}单/.test(value)) return "simulator";
  if (/今天(?:优先|先)?(?:处理什么|处理哪|要做什么)|需要处理的异常|经营提醒|快到期的报价/.test(value)) return "automation";
  if (/^(?:看看|打开|查看|进入)?(?:销售预测|商机看板|失单复盘)[？?。]?$/.test(value)) return "forecast";
  if (/^(?:看看|打开|查看|进入)?(?:线索池|线索公海|客户公海|待认领来信|首次跟进超时)[？?。]?$/.test(value)) return "pool";
  if (/^(?:看看|打开|查看|进入)?(?:售后工单|超时工单)[？?。]?$/.test(value)) return "cases";
  if (/^(?:看看|打开|查看|进入)?(?:接单核对|授信审批|信用额度)[？?。]?$/.test(value)) return "orders";
  if (/^(?:看看|打开|查看|进入)?(?:报价回签|报价回执)[？?。]?$/.test(value)) return "receipts";
}
