type AuditDatabaseRow = Record<string, unknown>;

const ACTION_LABELS: Record<string, string> = {
  ai_query: "AI 业务查询",
  approve: "审核通过",
  post: "审核并过账",
  reverse: "冲销",
  create_bom: "新建",
  archive_bom: "归档",
  create_work_order: "新建",
  receive: "确认收货入库",
  ship: "审核并发货出库",
  bind_product: "关联库存商品",
  reserve_stock: "登记库存预占：",
  release_stock: "释放库存预占：",
  progress: "推进阶段",
  complete: "完成跟进",
  create_account: "新建资金账户",
  create_bill: "确认往来账款",
  pay: "登记收付款",
  reverse_payment: "冲销收付款记录",
  stop_operation_request: "安全终止未执行的",
  opening_initialize: "确认历史订单期初余额",
  opening_void: "撤销历史订单期初余额",
  migration_validate: "校验迁移记录",
  migration_record_edit: "修正迁移记录",
  migration_mapping_edit: "调整迁移字段映射",
  migration_commit: "确认迁移入库",
  register_migration_file: "登记来源文件",
  analyze_migration_file: "分析来源字段",
  migration_analysis_failed: "分析来源字段失败",
  queue_migration_analysis: "提交分析任务",
  recover_migration_analysis: "恢复分析任务",
  refund: "登记实际退款",
  reverse_refund: "冲销退款记录",
  return_credit: "登记退货抵减",
  submit: "提交审核",
  return: "退回修改",
  convert: "转为销售订单",
  post_return: "审核并过账退货",
  cancel_bill: "撤销账款确认",
  archive: "归档",
  bulk_import: "批量导入",
  bulk_import_failed: "批量导入失败",
  cancel: "作废",
  change_password: "修改登录密码",
  configure_invoice_provider: "配置第三方开票平台",
  configure_email_service: "配置邮件服务",
  correct: "校正",
  create: "新建",
  deactivate: "停用",
  delete: "删除",
  invoice_requested: "发起开票",
  invoice_provider_operation: "执行第三方开票操作",
  invoice_reconciliation_resolved: "完成订单开票校正对账",
  invoice_red_flushed: "确认原发票已红冲",
  invoice_provider_recovery_required: "标记第三方开票人工对账",
  invoice_cancelled: "取消开票",
  invoice_issued: "完成开票",
  invoice_rejected: "退回开票",
  issue: "完成开票",
  ask_maintenance_agent: "历史 AI 运维问答（已停用）",
  prepare_maintenance_action: "准备主机维护动作",
  queue_maintenance_action: "确认并排队主机维护动作",
  maintenance_action_completed: "完成主机维护动作",
  maintenance_action_failed: "主机维护动作失败",
  login_failed: "登录失败",
  login_succeeded: "登录成功",
  link_existing: "加入已有账号",
  reactivate: "重新启用",
  reactivate_existing: "重新加入已有账号",
  reject: "退回",
  resolve_reconciliation: "完成开票校正对账",
  restore: "恢复",
  seed: "初始化",
  send_invoice_email: "发送发票通知邮件",
  run_maintenance_diagnostics: "运行系统巡检",
  local_backup_create: "创建本地完整备份",
  local_backup_verify: "校验本地完整备份",
  test_connection: "测试服务连接",
  test_invoice_provider: "测试开票平台连接",
  test_email_service: "测试邮件服务",
  update: "修改",
  update_status: "更新状态",
  upload_and_extract: "上传并智能识别",
  export: "导出",
};

const ENTITY_LABELS: Record<string, string> = {
  ai_task: "AI 助手任务",
  account: "账号资料",
  company: "公司资料",
  company_member: "公司成员",
  customer: "客户档案",
  customer_group: "客户归属公司",
  customer_org_unit: "客户部门",
  customer_import: "客户档案",
  database: "业务数据库",
  document_extraction_row: "识别明细行",
  document: "订单文件",
  email_service_config: "邮件服务配置",
  invoice_request: "开票申请",
  invoice_provider_config: "第三方开票平台配置",
  invoice_reconciliation: "开票校正对账任务",
  maintenance_agent: "系统维护",
  local_backup: "本地备份",
  maintenance_action: "主机维护计划",
  order: "订单",
  order_item: "订单商品明细",
  purchase_order: "采购订单",
  product: "商品档案",
  product_category: "商品分类",
  product_brand: "品牌档案",
  supplier: "供应商档案",
  company_department: "本公司部门",
  employee: "员工档案",
  warehouse: "仓库档案",
  warehouse_location: "仓储位置档案",
  inventory_document: "库存单据",
  inventory_opening: "库存期初单",
  inventory_stocktake: "仓库盘点单",
  inventory_transfer: "仓库调拨单",
  production_bom: "生产物料清单",
  production_work_order: "生产工单",
  migration_project: "迁移项目",
  migration_file: "迁移文件",
  crm_contact: "客户联系人",
  crm_opportunity: "销售商机",
  crm_activity: "客户跟进",
  cash_account: "资金账户",
  custom_module: "自定义功能",
  custom_module_record: "自定义功能记录",
  settlement_bill: "应收应付账款",
  settlement_payment: "收付款记录",
  operation_request: "提交请求",
  settlement_return_credit: "退货抵减凭据",
  inventory_return: "退货单",
  sales_quotation: "销售报价",
  report: "经营报表",
  review: "审核任务",
  service_config: "AI 服务配置",
  system_settings: "系统设置",
  user: "用户账号",
};

const ENTITY_ACTION_LABELS: Record<string, Record<string, string>> = {
  purchase_order: { close_remaining: "结束剩余采购：" },
  production_work_order: { issue: "领料", complete: "完工入库", return_all_and_close: "全部退料并终止：" },
  custom_module: { create: "创建功能", update: "修改设计", archive: "归档功能", restore: "恢复功能" },
  custom_module_record: { create: "新增记录", void: "作废记录", approve: "确认挂账" },
  inventory_opening: { create: "新建", create_from_migration: "从迁移来源生成", approve: "审核承接", cancel: "取消草稿", reverse: "冲销" },
  inventory_stocktake: { create: "创建整仓快照", save: "保存实盘草稿", approve: "审核盘点", cancel: "取消草稿" },
};

// Audit details are deliberately projected through a small allow-list. Raw detail_json
// can contain storage keys, contact data or service diagnostics and must never be sent
// to the browser merely because a member can read the activity diary.
const SAFE_DETAIL_FIELDS: Record<string, ReadonlyArray<[string, string]>> = {
  company_member: [["role", "角色"]],
  customer: [["code", "客户编号"], ["name", "客户"]],
  customer_group: [["code", "归属公司编号"], ["name", "归属公司"]],
  customer_org_unit: [["code", "部门编号"], ["name", "部门"], ["unitType", "类型"], ["customerName", "采购主体"]],
  customer_import: [["rowCount", "文件行数"], ["importedCount", "导入数"], ["errorCount", "错误数"]],
  document: [["reviewId", "审核单"], ["provider", "识别服务"], ["riskCount", "风险项"]],
  email_service_config: [["host", "SMTP 主机"], ["port", "端口"], ["enabled", "启用"], ["success", "测试结果"]],
  invoice_request: [["requestNumber", "申请单"], ["orderNumber", "订单"], ["invoiceType", "发票类型"], ["invoiceNumber", "发票号码"], ["recipientMasked", "收件邮箱"], ["provider", "平台"], ["providerStatus", "平台状态"]],
  invoice_provider_config: [["name", "配置名称"], ["provider", "平台类型"], ["enabled", "启用"], ["success", "测试结果"]],
  invoice_reconciliation: [["orderNumber", "订单号"], ["resolutionType", "处理类型"], ["newInvoiceNumber", "新发票号码"]],
  local_backup: [["status", "执行状态"], ["resultCode", "结果码"]],
  maintenance_agent: [["riskLevel", "风险等级"], ["findingCount", "发现项"], ["model", "巡检引擎"]],
  maintenance_action: [["action", "固定动作"], ["status", "状态"], ["resultCode", "结果码"]],
  order: [["orderNumber", "订单号"], ["documentNumber", "库存单号"], ["requestNumber", "开票申请"], ["status", "状态"], ["paymentStatus", "回款状态"], ["openingId", "期初记录"]],
  migration_project: [["recordId", "来源行编号"], ["affectedRecords", "受影响行数"], ["committed", "入库行数"], ["skipped", "跳过行数"]],
  migration_file: [["projectId", "迁移项目"], ["rowCount", "行数"]],
  inventory_document: [["documentNumber", "库存单号"], ["businessDate", "业务日期"]],
  inventory_opening: [["openingNumber", "期初单号"], ["warehouseId", "仓库编号"], ["cutoffDate", "截止日期"]],
  inventory_stocktake: [["number", "盘点单号"], ["revision", "版本"], ["warehouseId", "仓库编号"], ["lineCount", "明细行数"], ["differenceCount", "差异行数"], ["documentId", "差异库存单编号"]],
  inventory_transfer: [["businessDate", "业务日期"]],
  production_work_order: [["workOrderNumber", "工单号"], ["documentNumber", "库存单号"], ["businessDate", "业务日期"], ["plannedDate", "计划日期"], ["revision", "版本"]],
  purchase_order: [["orderNumber", "采购单号"], ["documentNumber", "入库单号"], ["businessDate", "业务日期"], ["closedQuantity", "已终止数量"], ["remainingQuantity", "待收数量"], ["revision", "版本"]],
  settlement_bill: [["number", "账单号"], ["billId", "账单编号"], ["businessDate", "业务日期"]],
  settlement_payment: [["billId", "账单编号"], ["businessDate", "业务日期"], ["reversalOfId", "原流水"]],
  settlement_return_credit: [["returnId", "退货单编号"], ["kind", "类型"], ["businessDate", "业务日期"]],
  inventory_return: [["returnNumber", "退货单号"], ["sourceNumber", "原单号"], ["businessDate", "业务日期"]],
  sales_quotation: [["quotationNumber", "报价单号"], ["convertedOrderId", "销售订单编号"]],
  order_item: [["orderNumber", "订单号"], ["productCode", "商品编号"], ["productName", "商品"]],
  report: [["reportType", "报表类型"], ["rowCount", "记录数"]],
  review: [["orderNumber", "订单号"], ["riskCount", "风险项"]],
  service_config: [["name", "服务名称"], ["provider", "服务商"], ["enabled", "启用"], ["success", "测试结果"]],
  system_settings: [["timezone", "时区"], ["currency", "币种"]],
};

export type AuditLogItem = {
  id: number;
  companyId: number;
  companyName: string;
  actorUserId: number | null;
  actor: string;
  actorUsername: string;
  action: string;
  actionLabel: string;
  entityType: string;
  entityLabel: string;
  entityId: string;
  outcome: "success" | "failed";
  summary: string;
  createdAt: string;
};

export function presentAuditLog(row: AuditDatabaseRow): AuditLogItem {
  const action = safeCode(row.action);
  const entityType = safeCode(row.entity_type);
  const actor = limitedText(row.actor, 100) || "系统";
  const entityId = limitedText(row.entity_id, 100);
  const detail = parseDetail(row.detail_json);
  const outcome = auditOutcome(action, detail);
  const actionLabel = ENTITY_ACTION_LABELS[entityType]?.[action] ?? ACTION_LABELS[action] ?? "执行操作";
  const entityLabel = ENTITY_LABELS[entityType] ?? "业务记录";
  const detailSummary = summarizeAllowedDetail(entityType, detail);
  const reference = detailSummary || (entityId ? `编号 ${entityId}` : "");

  return {
    id: Number(row.id),
    companyId: Number(row.company_id),
    companyName: limitedText(row.company_name, 160),
    actorUserId: row.actor_user_id === null || row.actor_user_id === undefined ? null : Number(row.actor_user_id),
    actor,
    actorUsername: limitedText(row.actor_username, 100),
    action,
    actionLabel,
    entityType,
    entityLabel,
    entityId,
    outcome,
    summary: `${actor}${outcome === "failed" ? "尝试" : ""}${actionLabel}${entityLabel}${reference ? `（${reference}）` : ""}`,
    createdAt: String(row.created_at ?? ""),
  };
}

function auditOutcome(action: string, detail: Record<string, unknown>) {
  if (detail.success === false || detail.outcome === "failed" || /(?:^|_)(?:failed|failure|error)(?:_|$)/.test(action)) return "failed" as const;
  return "success" as const;
}

function summarizeAllowedDetail(entityType: string, detail: Record<string, unknown>) {
  const parts: string[] = [];
  for (const [key, label] of SAFE_DETAIL_FIELDS[entityType] ?? []) {
    if (!(key in detail) || detail[key] === null || detail[key] === "") continue;
    const value = typeof detail[key] === "boolean" ? (detail[key] ? "是" : "否") : limitedText(detail[key], 80);
    if (value) parts.push(`${label}：${value}`);
    if (parts.length >= 3) break;
  }
  return parts.join("；");
}

function parseDetail(value: unknown): Record<string, unknown> {
  if (typeof value !== "string" || !value) return {};
  try {
    const parsed = JSON.parse(value) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

function safeCode(value: unknown) {
  const code = String(value ?? "");
  return /^[a-z0-9_]{1,64}$/.test(code) ? code : "unknown";
}

function limitedText(value: unknown, limit: number) {
  const text = String(value ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").trim();
  return text.slice(0, limit);
}
