import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import { aiAuditReference, presentAuditLog } from "../lib/audit-log.ts";

test("AI diary distinguishes employee actions, unconfirmed work, failure and unknown delivery", () => {
  for (const [action, status, outcome, label] of [
    ["ai_query","needs_input","pending","待补充"], ["ai_query","unsupported","failed","暂不支持"],
    ["ai_query","denied","failed","已拒绝"], ["ai_query","failed","failed","执行失败"],
    ["ai_chat","completed","success","自由问答"], ["ai_file_chat","failed","failed","文件问答"],
    ["ai_draft_save","draft","success","保存业务草稿"], ["ai_confirm","posted","success","确认办理"],
    ["ai_customer_email_sending","sending","pending","提交客户邮件"], ["ai_customer_email_sent","sent","success","服务器已接受"],
    ["ai_customer_email_failed","failed","failed","发送客户邮件失败"], ["ai_customer_email_unknown","unknown","pending","待核实"],
    ["ai_batch_done","posted","success","完成批量任务"], ["ai_batch_failed","failed","failed","批量任务失败"],
    ["ai_batch_cancel","cancelled","cancelled","已办理 2/3 项"],
  ]) {
    const row = presentAuditLog({ actor:"员工甲",actor_user_id:7,action,entity_type:"ai_task",entity_id:"t-1",
      detail_json: { status,step:2,total:3,receipt:"客户姓名 private-person",fileName:"private.csv",content:"private-mail" } });
    assert.equal(row.outcome,outcome);
    assert.equal(row.actorUserId,7);
    assert.ok(row.summary.includes("员工甲通过 AI 助手") && row.summary.includes(label), row.summary);
    assert.doesNotMatch(JSON.stringify(row),/private/);
  }
});

test("AI batch shows only the allowed field names and receipt identifiers", () => {
  assert.equal(aiAuditReference("客户 KH-12345 · private-person 已创建"), "客户编码 KH-12345");
  assert.equal(aiAuditReference("报价草稿已创建（QT-20260102-ABCD）"), "报价单号 QT-20260102-ABCD");
  assert.equal(aiAuditReference("客户跟进记录 #123 已保存。回访待办 #456 已登记，截止 2026-01-01"), "跟进编号 #123、#456");
  assert.equal(aiAuditReference("商品编码 A1 private-secret"), undefined);
  const row = presentAuditLog({ actor:"员工甲",action:"ai_batch_item",entity_type:"ai_task",
    detail_json: JSON.stringify({kind:"products.update",status:"posted",step:2,total:5,batch:1,receipt:"商品编码 A1",
      changedFields:["model","barcode","private-field"],fields:{model:"private-model"}}) });
  for (const label of ["修改商品","第 1 批","第 2/5 项","型号、条码","商品编码 A1"]) assert.ok(row.summary.includes(label), row.summary);
  assert.doesNotMatch(JSON.stringify(row),/private/);
});

test("operational workflow events identify the actual action and document", () => {
  for (const [action, entity, expected] of [
    ["receive", "purchase_order", "确认收货入库采购订单"],
    ["ship", "order", "审核并发货出库订单"],
    ["reserve_stock", "order", "登记库存预占：订单"],
    ["release_stock", "order", "释放库存预占：订单"],
    ["progress", "crm_opportunity", "推进阶段销售商机"],
    ["reverse_payment", "settlement_payment", "冲销收付款记录收付款记录"],
    ["opening_initialize", "order", "确认历史订单期初余额订单"],
    ["opening_void", "order", "撤销历史订单期初余额订单"],
    ["migration_record_edit", "migration_project", "修正迁移记录迁移项目"],
    ["migration_mapping_edit", "migration_project", "调整迁移字段映射迁移项目"],
    ["migration_validate", "migration_project", "校验迁移记录迁移项目"],
    ["migration_commit", "migration_project", "确认迁移入库迁移项目"],
    ["issue", "production_work_order", "领料生产工单"],
    ["complete", "production_work_order", "完工入库生产工单"],
    ["issue", "invoice_request", "完成开票开票申请"],
    ["reverse", "inventory_transfer", "冲销仓库调拨单"],
    ["post", "inventory_document", "审核并过账库存单据"],
    ["analyze_migration_file", "migration_file", "分析来源字段迁移文件"],
    ["approve", "inventory_opening", "审核承接库存期初单"],
    ["create_from_migration", "inventory_opening", "从迁移来源生成库存期初单"],
    ["reverse", "inventory_opening", "冲销库存期初单"],
  ]) {
    const result = presentAuditLog({ id: 1, company_id: 7, actor: "员工A", action, entity_type: entity, entity_id: "12", detail_json: "{}" });
    assert.ok(result.summary.includes(expected));
  }
});

test("reservation diary names the actor and source order without claiming stock or money moved", () => {
  for (const action of ["reserve_stock", "release_stock"]) {
    const result = presentAuditLog({ id: 6, company_id: 7, actor_user_id: 9, actor: "仓管A", action, entity_type: "order", entity_id: "18",
      detail_json: JSON.stringify({ orderNumber: "SO-18", reason: "private-reason", reservations: [{ privateCustomerNote: "private-note" }], reservationEvents: [{ requestId: "private-request" }] }) });
    assert.match(result.summary, /仓管A/); assert.match(result.summary, /库存预占/); assert.match(result.summary, /订单号：SO-18/);
    assert.doesNotMatch(result.summary, /发货出库|收付款|退款/);
    assert.doesNotMatch(JSON.stringify(result), /private-reason|private-note|private-request/);
    assert.equal(result.actorUserId, 9); assert.equal(result.entityId, "18");
  }
});

test("purchase closure is distinct from cancellation and receipt in the responsibility diary", () => {
  const result = presentAuditLog({ id: 1, company_id: 7, actor: "采购管理员", action: "close_remaining", entity_type: "purchase_order", entity_id: "18", detail_json: JSON.stringify({ orderNumber: "PO-18", revision: 4, closedQuantity: "40.000000", remainingQuantity: "0.000000", reason: "private-closure-reason", lines: [{ privatePrice: "secret-cost" }] }) });
  assert.match(result.summary, /采购管理员结束剩余采购：采购订单/);
  assert.match(result.summary, /已终止数量：40.000000/);
  assert.match(result.summary, /待收数量：0.000000/);
  assert.doesNotMatch(result.summary, /已收齐|作废|确认收货/);
  assert.doesNotMatch(JSON.stringify(result), /private-closure-reason|secret-cost|privatePrice/);
});

test("production full return is distinguished from completion and draft cancellation without leaking material costs", () => {
  const result = presentAuditLog({ id: 2, company_id: 7, actor: "仓库管理员", action: "return_all_and_close", entity_type: "production_work_order", entity_id: "19", detail_json: JSON.stringify({ workOrderNumber: "WO-19", documentNumber: "PMR-7", businessDate: "2026-11-06", revision: 4, reason: "private-return-reason", materialCost: "sensitive-cost", lines: [{ supplier: "private-supplier" }] }) });
  assert.match(result.summary, /仓库管理员全部退料并终止：生产工单/);
  assert.match(result.summary, /工单号：WO-19/); assert.match(result.summary, /库存单号：PMR-7/);
  assert.doesNotMatch(result.summary, /完工入库|取消草稿/);
  assert.doesNotMatch(JSON.stringify(result), /private-return-reason|sensitive-cost|private-supplier/);
});

test("migration and opening diary describe responsibility without exposing raw source rows", () => {
  const result = presentAuditLog({ id: 1, company_id: 7, actor: "员工A", action: "migration_record_edit", entity_type: "migration_project", entity_id: "M-1", detail_json: JSON.stringify({ recordId: 42, reason: "private-reason", fields: { phone: "13900000013" }, raw: { credential: "secret-credential" } }) });
  assert.match(result.summary, /来源行编号：42/);
  assert.doesNotMatch(JSON.stringify(result), /private-reason|13900000013|secret-credential/);
  const opening = presentAuditLog({ id: 2, company_id: 7, actor: "财务A", action: "opening_initialize", entity_type: "order", entity_id: "8", detail_json: JSON.stringify({ openingId: 12, reason: "private-reason", sourceReference: "private-source" }) });
  assert.match(opening.summary, /期初记录：12/);
  assert.doesNotMatch(JSON.stringify(opening), /private-reason|private-source/);
});

test("request recovery diary does not confuse stopping a pending request with reversing a posted bill", () => {
  const result = presentAuditLog({ id: 3, company_id: 7, actor: "操作员A", action: "stop_operation_request", entity_type: "operation_request", entity_id: "own-request-1234",
    detail_json: JSON.stringify({ module: "settlements", reason: "本人终止尚未执行的原请求", businessReversed: false, payload: { amount: "private-amount" } }) });
  assert.match(result.summary, /操作员A安全终止未执行的提交请求/);
  assert.match(result.summary, /own-request-1234/);
  assert.doesNotMatch(result.summary, /冲销|退款|撤销账单/);
  assert.doesNotMatch(JSON.stringify(result), /private-amount|payload/);
});

test("audit presenter creates a human-readable responsibility record without exposing raw sensitive detail", () => {
  const result = presentAuditLog({
    id: 42,
    company_id: 7,
    company_name: "测试公司",
    actor_user_id: 9,
    actor: "员工A",
    actor_username: "employee.a",
    action: "upload_and_extract",
    entity_type: "document",
    entity_id: "DOC-42",
    detail_json: JSON.stringify({
      reviewId: "RV-42",
      provider: "vision-service",
      riskCount: 2,
      objectKey: "private/company-7/raw-order.png",
      apiKey: "secret-value",
      bankAccount: "0000000000000055",
      contactPhone: "13900000013",
    }),
    created_at: "2026-07-14T08:30:00.000Z",
  });

  assert.equal(result.actorUserId, 9);
  assert.equal(result.outcome, "success");
  assert.match(result.summary, /员工A上传并智能识别订单文件/);
  assert.match(result.summary, /RV-42/);
  const serialized = JSON.stringify(result);
  assert.doesNotMatch(serialized, /private\/company-7|secret-value|0000000000000055|13900000013/);
});

test("failed service probes are shown as failed while rejection actions remain successful recorded operations", () => {
  const failed = presentAuditLog({
    id: 1, company_id: 1, actor: "管理员", action: "test_connection", entity_type: "service_config",
    entity_id: "3", detail_json: JSON.stringify({ name: "AI服务", success: false, message: "Bearer very-secret" }), created_at: "2026-07-14T08:30:00Z",
  });
  const rejected = presentAuditLog({
    id: 2, company_id: 1, actor: "审核员", action: "reject", entity_type: "review",
    entity_id: "RV-2", detail_json: JSON.stringify({ reason: "包含客户隐私" }), created_at: "2026-07-14T08:31:00Z",
  });
  const providerFailure = presentAuditLog({
    id: 3, company_id: 1, actor: "财务A", action: "invoice_provider_operation", entity_type: "invoice_request",
    entity_id: "INV-3", detail_json: JSON.stringify({ outcome: "failed", provider: "generic_http", providerStatus: "failed" }), created_at: "2026-07-14T08:32:00Z",
  });

  assert.equal(failed.outcome, "failed");
  assert.doesNotMatch(JSON.stringify(failed), /very-secret/);
  assert.equal(rejected.outcome, "success");
  assert.doesNotMatch(JSON.stringify(rejected), /客户隐私/);
  assert.equal(providerFailure.outcome, "failed");
});

test("linking an existing account has a clear company audit description", () => {
  const result = presentAuditLog({
    id: 9,
    company_id: 3,
    company_name: "测试公司",
    actor_user_id: 2,
    actor: "管理员A",
    actor_username: "admin.a",
    action: "link_existing",
    entity_type: "company_member",
    entity_id: "18",
    detail_json: JSON.stringify({ role: "operator", userId: 27, globalProfileChanged: false }),
    created_at: "2026-07-14T09:00:00Z",
  });

  assert.match(result.summary, /管理员A加入已有账号公司成员/);
  assert.match(result.summary, /角色：operator/);
  assert.doesNotMatch(JSON.stringify(result), /userId|globalProfileChanged/);
});

test("stocktake audit explains snapshot, saved count, approval and cancellation without exposing line payloads", () => {
  for (const [action, label] of [["create", "创建整仓快照"], ["save", "保存实盘草稿"], ["approve", "审核盘点"], ["cancel", "取消草稿"]]) {
    const result = presentAuditLog({ id: 10, company_id: 3, company_name: "测试公司", actor_user_id: 2, actor: "操作员A", actor_username: "operator.a",
      action, entity_type: "inventory_stocktake", entity_id: "9", created_at: "2026-11-06T00:00:00Z",
      detail_json: JSON.stringify({ number: "ST-9", revision: 3, warehouseId: 2, lineCount: 3, differenceCount: 2, documentId: 11, reason: "private free text", lines: [{ secret: "private lines" }] }) });
    assert.ok(result.summary.includes(label)); assert.match(result.summary, /仓库盘点单/); assert.match(result.summary, /盘点单号：ST-9/);
    assert.doesNotMatch(JSON.stringify(result), /private free text|private lines/);
  }
});

test("company audit endpoint is tenant-scoped, permission protected and paginated", async () => {
  const [route, page, exportRoute] = await Promise.all([
    readFile(new URL("../app/api/audit-logs/route.ts", import.meta.url), "utf8"),
    readFile(new URL("../app/page.tsx", import.meta.url), "utf8"),
    readFile(new URL("../app/api/reports/export/route.ts", import.meta.url), "utf8"),
  ]);

  assert.match(route, /requireCompanyPermission\(request, companyId, "audit\.read"\)/);
  assert.match(route, /WHERE a\.company_id=\?/);
  assert.match(route, /a\.id<\?/);
  assert.match(route, /Cache-Control": "private, no-store/);
  assert.doesNotMatch(route, /detail_json[^\n]+Response\.json/);
  assert.match(page, /setInterval[\s\S]{0,200}5_000/);
  assert.match(page, /section === "audit"[\s\S]{0,80}can\("audit\.read"\)/);
  assert.match(exportRoute, /"export"[\s\S]{0,100}"report"/);
});
