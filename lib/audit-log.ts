type AuditDatabaseRow = Record<string, unknown>;

const GROWTH_ACTIONS: Record<string, string> = {
  trial_create: "创建示例公司",
  credit_policy: "设置客户授信",
  credit_apply: "申请接单特批",
  credit_approve: "批准接单特批",
  credit_reject: "驳回接单特批",
  credit_revoke: "撤销接单特批",
  credit_used: "核销接单特批",
  pool_add: "将资料纳入公海",
  pool_claim: "领取公海记录",
  pool_assign: "指派公海记录",
  pool_rotate: "按规则分配公海记录",
  pool_release: "将记录退回公海",
  pool_recover: "回收超时公海记录",
  pool_retire: "将记录移出公海",
  pool_follow: "记录公海跟进",
  pool_rules: "更新线索分配规则",
  inbox_queue: "登记待认领来信",
  inbox_link: "确认来信客户",
  inbox_lead: "将来信转为线索",
  inbox_dismiss: "忽略待认领来信",
  decision_saved: "保存接单推演",
  decision_watch: "委托数字员工跟进",
  decision_check: "复核接单推演",
  decision_noted: "跟进待办已完成",
  decision_attention: "数字员工提示复核",
  decision_pause: "暂停接单跟进",
  decision_closed: "结束接单跟进",
  decision_advice: "向助手请求推演建议",
  automation_save: "保存经营规则",
  automation_toggle: "启停经营规则",
  automation_preview: "试跑经营规则",
  automation_run: "执行经营规则",
  automation_claim: "创建经营待办",
  receipt_issue: "生成报价回签链接",
  receipt_revoke: "撤销报价回签链接",
  receipt_offline: "登记线下报价回执",
  receipt_online: "提交外部报价回复",
  service_case_create: "创建售后工单",
  service_case_attach: "关联工单来信",
  service_case_follow: "记录工单跟进",
  service_case_assign: "调整工单负责人",
  service_case_shipping: "核对售后发货",
  service_case_answer: "登记工单答复",
  service_case_close: "办结售后工单",
  service_case_reopen: "重开售后工单",
  service_case_escalate: "升级超时工单",
  customer_merge: "归并客户档案",
  customer_merge_undo: "撤销客户归并",
  repeat_alias: "确认复购商品别名",
  repeat_propose: "申请包装换算",
  repeat_approve: "批准包装换算",
  repeat_reject: "驳回包装换算",
  repeat_revoke: "撤销复购规则",
  repeat_quote: "核对复购报价",
  migration_repeat_upload: "导入本地迁移包",
  migration_repeat_confirm: "确认来源模板",
  migration_repeat_validate: "分批校验迁移包",
  migration_repeat_approve: "审批迁移批次",
  migration_repeat_commit: "提交迁移批次",
  migration_repeat_retry: "重新校验迁移包",
  migration_repeat_remap: "重新核对迁移模板",
  migration_repeat_cancel: "终止迁移任务",
};

const ACTION_LABELS: Record<string, string> = {
  ...GROWTH_ACTIONS,
  ai_query: "处理业务请求",
  ai_query_request: "提交业务请求",
  ai_chat: "自由问答",
  ai_file_chat: "文件问答",
  ai_confirm: "确认办理",
  ai_draft_save: "保存业务草稿",
  ai_business_options: "查询草稿选项",
  ai_mail_options: "查询邮件选项",
  ai_mail_save: "保存邮件草稿",
  ai_mail_send: "请求发送客户邮件",
  ai_customer_email_draft: "保存邮件草稿",
  ai_customer_email_sending: "提交客户邮件发送请求",
  ai_customer_email_sent: "发送客户邮件，邮件服务器已接受",
  ai_customer_email_failed: "发送客户邮件失败",
  ai_customer_email_unknown: "客户邮件发送结果待核实",
  ai_import_preview: "预检客户导入",
  ai_import_commit: "确认导入客户",
  ai_paper: "识别纸质单据",
  ai_batch_read: "读取批量表格",
  ai_batch_preview: "检查批量任务",
  ai_batch_item: "执行批量任务",
  ai_batch_done: "完成批量任务",
  ai_batch_failed: "批量任务失败",
  ai_batch_cancel: "取消批量任务",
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
  order_credit_policy: "客户授信政策",
  order_credit_request: "接单特批申请",
  crm_pool_entry: "公海记录",
  crm_pool_rule: "分配规则",
  crm_inbox_pending: "来信认领",
  decision_watch: "接单推演",
  growth_automation: "经营自动化",
  service_case: "售后工单",
  repeat_customer: "客户复购",
  migration_repeat_job: "重复迁移任务",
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
  order_credit_policy: [["customerId", "客户编号"], ["revision", "版本"]],
  order_credit_request: [["customerId", "客户编号"], ["channel", "开单来源"], ["orderId", "订单编号"], ["revision", "版本"]],
  crm_pool_entry: [["entryId", "公海记录编号"], ["opportunityId", "商机编号"], ["ownerUserId", "负责人"], ["previousOwnerUserId", "原负责人"], ["activityId", "跟进编号"]],
  crm_pool_rule: [["holdingLimit", "在手上限"], ["dailyLimit", "每日上限"], ["recycleDays", "超时天数"]],
  crm_inbox_pending: [["messageId", "来信编号"], ["entryId", "公海记录编号"], ["opportunityId", "商机编号"]],
  decision_watch: [["revision", "方案版本"], ["taskId", "待办编号"], ["modeLabel", "操作方式"]],
  growth_automation: [["triggerLabel", "触发条件"], ["createdCount", "新增待办"], ["escalatedCount", "升级数"], ["enabled", "已启用"], ["thresholdDays", "条件天数"], ["dueDays", "待办期限天数"], ["escalationDays", "升级逾期天数"], ["assigneeId", "指定负责人"], ["supervisorId", "升级主管"], ["assignmentMode", "分派方式"], ["actionLabel", "处理动作"], ["modeLabel", "执行方式"], ["revision", "版本"]],
  service_case: [["revision", "版本"], ["ownerUserId", "负责人"]],
  repeat_customer: [["quotationId", "报价单"], ["replayed", "复用已有草稿"], ["sourceId", "来源单据"], ["ruleId", "复购规则"], ["productRevision", "商品版本"], ["quantity", "原始数量"], ["unit", "原始单位"], ["factor", "换算倍数"], ["baseQuantity", "档案单位数量"], ["revision", "规则版本"]],
  migration_repeat_job: [["rowCount", "来源行数"], ["templateRevision", "模板版本"], ["batchNumber", "批次号"], ["issueCount", "问题数"], ["phase", "迁移阶段"], ["projectId", "迁移项目"]],
  crm_opportunity: [["lossCategory", "失单分类"], ["loss_category", "失单分类"]],
  company_member: [["role", "角色"]],
  customer: [["code", "客户编号"], ["name", "客户"], ["mergeId", "归并编号"], ["masterId", "主档编号"], ["sourceId", "来源编号"]],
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
  sales_quotation: [["quoteNumber", "报价单号"], ["quotationNumber", "报价单号"], ["convertedOrderId", "销售订单编号"], ["eventId", "回执记录"], ["revision", "报价版本"], ["decision", "回复"], ["linkId", "原链接记录"], ["expiresOn", "截止日期"]],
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
  outcome: "success" | "failed" | "pending" | "cancelled";
  summary: string;
  createdAt: string;
};

export function presentAuditLog(row: AuditDatabaseRow): AuditLogItem {
  const action = safeCode(row.action);
  const entityType = safeCode(row.entity_type);
  const actor = limitedText(row.actor, 100) || "系统";
  const entityId = limitedText(row.entity_id, 100);
  const detail = parseDetail(row.detail_json);
  const isTask = entityType === "ai_task";
  const viaAssistant = isTask || detail.source === "ai_assistant";
  const outcome = auditOutcome(action, detail, isTask);
  const actionLabel = ENTITY_ACTION_LABELS[entityType]?.[action] ?? ACTION_LABELS[action] ?? "执行操作";
  const entityLabel = ENTITY_LABELS[entityType] ?? "业务记录";
  const detailSummary = isTask ? summarizeAiDetail(action, detail) : summarizeAllowedDetail(entityType, detail);
  const reference = detailSummary || (!isTask && entityId ? `编号 ${entityId}` : "");
  const subject = isTask || Object.hasOwn(GROWTH_ACTIONS, action) ? "" : entityLabel;
  const description = viaAssistant
    ? actor + "通过 AI 助手" + actionLabel + subject
    : actor + (outcome === "failed" ? "尝试" : "") + actionLabel + subject;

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
    summary: description + (reference ? "（" + reference + "）" : ""),
    createdAt: String(row.created_at ?? ""),
  };
}

function auditOutcome(action: string, detail: Record<string, unknown>, isTask: boolean): AuditLogItem["outcome"] {
  if (detail.success === false || detail.outcome === "failed" || /(?:^|_)(?:failed|failure|error)(?:_|$)/.test(action)) return "failed" as const;
  if (isTask) {
    if (detail.denied === true || ["failed", "denied", "unsupported", "rejected", "error"].includes(String(detail.status))) return "failed";
    if (action === "ai_batch_cancel" || detail.status === "cancelled") return "cancelled";
    if ((action === "ai_query" && detail.batch === true) || ["needs_input", "sending", "unknown", "running"].includes(String(detail.status)) ||
        action === "ai_customer_email_sending" || action === "ai_customer_email_unknown") return "pending";
  }
  return "success" as const;
}

const AI_KINDS = new Map(Object.entries({
  "customers.create": "新增客户", "customers.search": "查询客户", "crm.followup": "登记客户跟进",
  "quotations.create": "创建报价草稿", "orders.search": "查询订单", "orders.create": "新建销售订单", "orders.capture": "识别纸质单据",
  "warehouse.ship": "发货出库", "warehouse.receive": "收货入库", "inventory.search": "查询库存",
  "crm.email": "拟写客户邮件", "crm.today": "查看今日工作", "products.create": "新增商品",
  "products.update": "修改商品", "modules.add": "新增自定义记录",
}));
const AI_FIELDS = new Map(Object.entries({
  code: "编码", name: "名称", specification: "规格", model: "型号", barcode: "条码", unit: "单位",
  taxRate: "税率", lines: "明细", subject: "主题", businessDate: "业务日期", customer: "客户",
  contactName: "联系人", contactPhone: "联系电话", taxNumber: "税号", email: "邮箱",
}));

// A business receipt shown to its owner may include names and free text.
// Persist and display only identifiers from the known service formats.
export function aiAuditReference(value: unknown): string | undefined {
  if (typeof value !== "string") return;
  if (/^(?:(?:商品编码|客户编码|报价单号|订单号) [A-Za-z0-9][A-Za-z0-9._/-]{0,99}|(?:模块编号|客户编号) \d{1,16}|跟进编号 #\d{1,16}(?:、#\d{1,16})?)$/.test(value)) return value;
  const customer = /^客户 (KH-\d+) · /.exec(value);
  if (customer) return "客户编码 " + customer[1];
  const quote = /^报价草稿已创建（(QT-[A-Za-z0-9-]+)）/.exec(value);
  if (quote) return "报价单号 " + quote[1];
  const order = /^([A-Za-z0-9._/-]{1,64}) (?:发货出库|收货入库)已登记/.exec(value);
  if (order) return "订单号 " + order[1];
  if (/^(客户跟进记录|待办) #/.test(value)) {
    const ids = value.match(/#\d{1,16}(?= 已)/g);
    if (ids) return "跟进编号 " + ids.slice(0, 2).join("、");
  }
}

function summarizeAiDetail(action: string, detail: Record<string, unknown>) {
  const parts: string[] = [];
  const kind = AI_KINDS.get(String(detail.kind ?? detail.capability));
  if (kind) parts.push(kind);
  if (detail.batch === true) parts.push("批量任务预览，未写入");
  if (Number.isSafeInteger(detail.batch) && Number(detail.batch) > 0) parts.push("第 " + detail.batch + " 批");
  if (Number.isSafeInteger(detail.total) && Number(detail.total) > 0) {
    if (action === "ai_batch_cancel" && Number.isSafeInteger(detail.step)) parts.push("已办理 " + detail.step + "/" + detail.total + " 项，已办理项保留");
    else if (action !== "ai_batch_done" && Number.isSafeInteger(detail.step) && Number(detail.step) > 0) parts.push("第 " + detail.step + "/" + detail.total + " 项");
    else parts.push("共 " + detail.total + " 项");
  }
  for (const [field, label] of [["revision","版本"], ["toolCount","结果表数"], ["fileCount","附件数"], ["rowCount","文件行数"], ["errorCount","错误数"]]) {
    if (Number.isSafeInteger(detail[field])) parts.push(label + " " + detail[field]);
  }
  if (Array.isArray(detail.changedFields)) {
    const labels = detail.changedFields.map(key => AI_FIELDS.get(key)).filter(Boolean);
    if (labels.length) parts.push("涉及字段 " + [...new Set(labels)].join("、"));
  }
  const reference = aiAuditReference(detail.receipt);
  if (reference) parts.push(reference);
  if (detail.status === "denied" || detail.denied === true || detail.code === "not_authorized") parts.push("身份或权限校验未通过，已拒绝");
  else if (detail.status === "unsupported") parts.push("暂不支持");
  else if (detail.status === "needs_input") parts.push("待补充");
  else if (detail.status === "failed" && !action.endsWith("_failed")) parts.push("执行失败");
  else if (detail.status === "unknown" && action !== "ai_customer_email_unknown") parts.push("结果待核实");
  else if (action === "ai_query" && detail.status === "completed" && ["customers.create", "warehouse.ship", "warehouse.receive", "crm.email", "crm.followup", "quotations.create"].includes(String(detail.capability))) parts.push("待确认，未办理");
  return parts.join("，");
}

function summarizeAllowedDetail(entityType: string, detail: Record<string, unknown>) {
  const parts: string[] = [];
  if (entityType === "product" && detail.source === "ai_assistant") {
    const before = parseDetail(detail.before), after = parseDetail(detail.after);
    const code = limitedText(detail.code ?? before.code,100);
    if (code) parts.push("编码 "+code);
    if (Array.isArray(detail.changedFields)) {
      for (const key of ["name","model","specification","barcode","unit","tax_rate"]) {
        if (!detail.changedFields.includes(key) || !Object.hasOwn(after,key)) continue;
        const label = AI_FIELDS.get(key==="tax_rate"?"taxRate":key);
        parts.push(label+" "+(limitedText(before[key],64)||"空")+" → "+(limitedText(after[key],64)||"空"));
      }
    }
    return parts.join("，");
  }
  for (const [key, label] of SAFE_DETAIL_FIELDS[entityType] ?? []) {
    if (!(key in detail) || detail[key] === null || detail[key] === "") continue;
    if (!["string","number","boolean"].includes(typeof detail[key])) continue;
    const value = typeof detail[key] === "boolean" ? (detail[key] ? "是" : "否") : limitedText(detail[key], 80);
    if (value) parts.push(`${label}：${value}`);
    if (parts.length >= 3) break;
  }
  return parts.join("；");
}

function parseDetail(value: unknown): Record<string, unknown> {
  if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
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
