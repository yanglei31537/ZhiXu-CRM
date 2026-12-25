import { randomUUID } from "node:crypto";
import type { PostgresDatabase } from "../db/postgres-compat";
import { AuthError, permissionsForRole } from "./auth";
import { businessToday } from "./business-date";
import { mutateCase } from "./cases";
import { mutateCrm } from "./crm-service";
import { createCustomerRecord } from "./customer-create-service";
import { mutatePool } from "./lead-pool";
import { isLocalDesktopRuntime } from "./local-desktop-mode";
import { createSalesOrder } from "./order-create";
import { audit, createProduct } from "./product-mutations";
import { getPurchaseOrder, mutatePurchasing } from "./purchasing-service";
import { quotationLine, quotationTotals } from "./quotation-input";
import { mutateQuotation } from "./quotation-service";
import { mutateSalesFulfillment } from "./sales-fulfillment-service";

type Actor = { id: number; displayName: string };
type Db = PostgresDatabase;
const name = "示例 · 星禾食品包材（虚构）";
const shortName = "星禾包材（示例）";
const taxNumber = "TRIALPACK00000001";
const receipt = JSON.stringify({ name, reason: "独立体验版首次创建虚构示例，包含采购、发货、商机、报价、线索和工单" });
const day = (today: string, offset: number) =>
  new Date(Date.parse(today + "T00:00:00Z") + offset * 86400000).toISOString().slice(0, 10);

const sampleQuoteNote = "示例报价 · 供转单与库存核对练习";

// Only the creator of this local, explicitly seeded company sees the shortcut.
// The completion event and quote must be from the same seed transaction.
export async function trialWalkthrough(db: Db, companyId: number, userId: number) {
  if (process.env.ZHIXU_LOCAL_TRIAL !== "1" || !isLocalDesktopRuntime()) return null;
  const q = await db.prepare(`SELECT q.id, q.status, q.converted_order_id,
      q.valid_until >= ?::date AS current
    FROM sales_quotations q JOIN audit_logs a ON a.company_id=q.company_id AND a.created_at=q.created_at
      AND a.entity_type='company' AND a.entity_id=q.company_id::text AND a.action='trial_create' AND a.detail_json=?
      AND a.actor_user_id=q.created_by_user_id
    WHERE q.company_id=? AND q.created_by_user_id=? AND q.notes=?
    ORDER BY q.id LIMIT 1`).bind(businessToday(), receipt, companyId, userId, sampleQuoteNote)
    .first<{id:number; status:string; converted_order_id:number|null; current:boolean}>();
  if (!q || (q.status !== "approved" && q.status !== "converted")) return null;
  return { quoteId: q.id, orderId: q.converted_order_id, expired: q.status === "approved" && !q.current };
}

// Never run at login or startup. Only the explicit local trial action calls this service.
export async function createTrialCompany(db: Db, user: Actor): Promise<{ companyId: number; created: boolean }> {
  if (!isLocalDesktopRuntime() || process.env.ZHIXU_LOCAL_TRIAL !== "1") {
    throw new AuthError("仅独立体验版支持创建示例公司", 403, "trial_unavailable");
  }
  return db.transaction(async tx => {
    // Also serialize with ordinary company creation, which takes RowExclusiveLock
    // and does not participate in a trial-specific advisory lock.
    await tx.prepare("LOCK TABLE companies IN SHARE ROW EXCLUSIVE MODE").run();
    const actor = await tx.prepare(`SELECT id,display_name AS "displayName" FROM users
      WHERE id=? AND status='active' AND global_role='platform_admin' AND must_change_password=0
        AND password_changed_at IS NOT NULL FOR SHARE`).bind(user.id).first<Actor>();
    if (!actor) throw new AuthError("请由已完成首次改密的平台管理员创建示例公司", 403, "trial_admin_required");

    const existing = await tx.prepare("SELECT id FROM companies ORDER BY id LIMIT 2").all<{ id: number }>();
    if (existing.results.length) {
      // The owner, company and immutable completion event must belong together.
      // Name or demo tax ID alone must never grant access to an existing business.
      const replay = existing.results.length === 1 && await tx.prepare(`
        SELECT c.id FROM companies c
        JOIN company_members m ON m.company_id=c.id AND m.user_id=? AND m.role='owner' AND m.status='active'
        JOIN audit_logs a ON a.company_id=c.id AND a.actor_user_id=m.user_id AND a.entity_type='company'
          AND a.entity_id=c.id::text AND a.action='trial_create' AND a.detail_json=? AND a.created_at=c.created_at
        WHERE c.id=? AND c.status='active' AND c.tax_number=? AND c.name=? AND c.short_name=? AND c.revision=1
        FOR SHARE OF c,m`).bind(actor.id, receipt, existing.results[0].id, taxNumber, name, shortName).first<{ id: number }>();
      if (replay) return { companyId: replay.id, created: false };
      throw new AuthError("此数据库已有公司，不能添加示例数据", 409, "trial_company_exists");
    }

    const created = await tx.prepare("INSERT INTO companies(name,short_name,tax_number) VALUES(?,?,?) RETURNING id")
      .bind(name, shortName, taxNumber).first<{ id: number }>();
    if (!created) throw new Error("未能创建示例公司");
    const companyId = created.id;
    await tx.prepare("INSERT INTO company_members(company_id,user_id,role,status) VALUES(?,?,'owner','active')").bind(companyId, actor.id).run();
    await tx.prepare("INSERT INTO system_settings(company_id) VALUES(?)").bind(companyId).run();
    await seedTrial(tx, companyId, actor);
    await tx.prepare(`INSERT INTO audit_logs(company_id,actor_user_id,actor,action,entity_type,entity_id,detail_json)
      VALUES(?,?,?,'trial_create','company',?,?)`).bind(companyId, actor.id, actor.displayName, String(companyId), receipt).run();
    return { companyId, created: true };
  });
}

async function seedTrial(tx: Db, companyId: number, actor: Actor) {
  const today = businessToday();
  const date = (offset: number) => day(today, offset);
  const request = (action: string) => ({ companyId, requestId: randomUUID(), action });
  const permissions = permissionsForRole("owner");
  const canCorrect = permissions.includes("records.correct");
  const crmActor = { ...actor, canCorrect, canReadOrders: permissions.includes("orders.read") };
  const quoteActor = { ...actor, canApprove: canCorrect };
  const customer = async (label: string, code: string) => {
    const response = await createCustomerRecord(tx, actor, { companyId, name: label + "（示例）", taxNumber: "TRIALCUSTOMER" + code });
    if (!response.ok) throw new Error("示例客户创建失败");
    return (await response.json() as { customer: { id: number } }).customer.id;
  };
  const qinglan = await customer("青岚包装", "001");
  const haitang = await customer("海棠纸业", "002");
  const qiyun = await customer("栖云食品", "003");

  // Warehouse and supplier creation are route-local. Define only their master
  // records here. All quantities, costs and balances come from posted documents.
  const supplier = await tx.prepare("INSERT INTO suppliers(company_id,code,name) VALUES(?,?,?) RETURNING id")
    .bind(companyId, "DEMO-S01", "澄谷材料（示例）").first<{ id: number }>();
  const warehouse = await tx.prepare(`INSERT INTO warehouses(company_id,code,name,warehouse_type,batch_managed,shipping_warehouse,returns_warehouse)
    VALUES(?,?,?,'shipping',1,1,1) RETURNING id`).bind(companyId, "DEMO-W01", "华东成品仓（示例）").first<{ id: number }>();
  if (!warehouse || !supplier) throw new Error("示例供应商或仓库创建失败");
  await audit(tx, companyId, actor.id, actor.displayName, "supplier", supplier.id, { code: "DEMO-S01", name: "澄谷材料（示例）" });
  await audit(tx, companyId, actor.id, actor.displayName, "warehouse", warehouse.id, { code: "DEMO-W01", name: "华东成品仓（示例）", batchManaged: true });
  const product = async (code: string, title: string, unit: string, specification: string, cost: string, quantity: string) => {
    const label = title + "（示例）";
    const entry = await createProduct(tx, { companyId, code: "DEMO-" + code, name: label, unit, specification,
      primarySupplierId: supplier.id, taxRate: 0.13 }, companyId, actor.id, actor.displayName);
    return { productId: entry.id, productName: label, unit, unitPrice: cost, quantity, batchNumber: "DEMO-" + code + "-A" };
  };
  const film = await product("FM01", "食品级高阻隔卷膜", "千克", "透明 · 500 mm × 80 μm", "9.80", "2000");
  const bags = await product("BG02", "哑光复合自立袋", "只", "180 × 260 mm", "0.38", "18000");
  const paper = await product("PP03", "防油淋膜纸", "卷", "420 mm · 45 g/m²", "115.00", "50");
  const goods = [film, bags, paper];
  const purchase = async (offset: number, arrival: number, lines: typeof goods) => {
    const result = await mutatePurchasing(tx, companyId, actor, { ...request("create"), supplierId: supplier.id, warehouseId: warehouse.id,
      orderDate: date(offset), expectedDate: date(arrival), notes: "示例采购 · 食品包材备货",
      lines: lines.map(({ productId, quantity, unitPrice }) => ({ productId, quantity, unitPrice, taxRate: "0.13" })),
    }) as { order: { id: number; revision: number } };
    const { id, revision } = result.order;
    await mutatePurchasing(tx, companyId, actor, { ...request("approve"), id, revision, reason: "示例采购审核" });
    return getPurchaseOrder(tx, companyId, id);
  };
  const stock = await purchase(-50, -48, goods);
  await mutatePurchasing(tx, companyId, actor, { ...request("receive"), id: stock.id, revision: stock.revision,
    businessDate: date(-48), notes: "示例采购到货 · 分批次入库",
    lines: stock.lines.map(line => ({ purchaseOrderLineId: line.id, quantity: line.quantity,
      batchNumber: goods.find(item => item.productId === line.productId)!.batchNumber })),
  });

  const opportunity = async (customerId: number | null, title: string, expectedAmount: string, close: number, next: number | null) => {
    const { record } = await mutateCrm(tx, companyId, crmActor, { ...request("create"), entity: "opportunity", customerId,
      title, expectedAmount, expectedCloseDate: date(close), nextFollowUpDate: next == null ? null : date(next),
      prospectName: customerId ? "" : "麦穗食品（示例）", source: "体验版示例", reason: "创建示例商机" });
    return record;
  };
  type Deal = { id: number; revision: number };
  const progress = async (deal: Deal, stage: string, reason: string, next?: number, lossCategory?: string) => {
    const { record } = await mutateCrm(tx, companyId, crmActor, { ...request("progress"), entity: "opportunity", id: deal.id,
      revision: deal.revision, stage, reason, nextFollowUpDate: next == null ? null : date(next), ...(lossCategory ? { lossCategory } : {}) });
    return record;
  };

  // Three separate purchase dates two weeks apart make a due repeat suggestion.
  for (const [index, quantity] of ["420", "460", "500"].entries()) {
    const offset = -44 + index * 14;
    const sale = await createSalesOrder(tx, companyId, actor, { ...request("create"), customerId: qinglan, taxRate: "0.13",
      customerOrderNumber: "DEMO-SALE-0" + (index + 1), orderDate: date(offset), creditDueDate: date(offset + 30),
      items: [{ productId: film.productId, productName: film.productName, quantity, unitPrice: "14.80" }] });
    const { order } = sale;
    await mutateSalesFulfillment(tx, companyId, actor, { ...request("ship"), id: order.id, revision: 1, businessDate: date(offset + 1),
      warehouseId: warehouse.id, notes: "示例销售发货", lines: [{ orderItemId: order.items[0].id, quantity, batchNumber: film.batchNumber }] });
    const lead = await opportunity(qinglan, "示例复盘 · 卷膜第 " + (index + 1) + " 批补货", order.amountIncludingTax.toFixed(2), offset, null);
    const contacted = await progress(lead, "contacted", "示例复盘 · 核对卷膜规格");
    await progress(contacted, "won", "示例复盘 · 按独立销售订单完成发货");
  }
  await purchase(-1, 4, [{ ...film, quantity: "800" }]);
  for (const [client, title, amount, category] of [
    [haitang, "防油纸试样", "3800", "需求不符"], [qiyun, "点心袋试单", "5200", "项目暂停"],
  ] as const) {
    const lead = await opportunity(client, "示例复盘 · " + title, amount, -5, null);
    const contacted = await progress(lead, "contacted", "示例复盘 · 核对试样要求");
    await progress(contacted, "lost", category === "需求不符" ? "示例复盘 · 现有克重不符合试样要求" : "示例复盘 · 新品排期推迟", undefined, category);
  }

  const pool = await opportunity(null, "新品烘焙袋打样", "6800", 20, null);
  await mutatePool(tx, { companyId, userId: actor.id }, { ...request("opportunity"), opportunityId: pool.id,
    revision: pool.revision, reason: "示例线索 · 等待领取" });
  await progress(await opportunity(haitang, "防油淋膜纸季度采购", "12600", 12, -2), "contacted", "示例 · 待确认纸张克重", -2);
  await progress(await opportunity(qiyun, "坚果自立袋改版", "8160", 8, 0), "qualified", "示例 · 已确认规格，今天跟进样袋", 0);

  const lines = [{ productId: film.productId, unit: film.unit, quantity: "580", unitPrice: "14.80" },
    { productId: bags.productId, unit: bags.unit, quantity: "4000", unitPrice: "0.68" }];
  const expected = quotationTotals(lines.map(line => quotationLine(line.quantity, line.unitPrice, "0.13"))).amountIncludingTax;
  const proposal = await progress(await opportunity(qinglan, "卷膜与自立袋联合补货", expected, 5, 1), "proposal", "示例 · 等待客户确认报价", 1);
  const quote = async (payload: Record<string, unknown>) => (await mutateQuotation(tx, companyId, quoteActor, payload)).quotation;
  const draft = await quote({ ...request("create"), customerId: qinglan, opportunityId: proposal.id,
    quoteDate: today, validUntil: date(14), taxRate: "0.13", notes: sampleQuoteNote, lines });
  const submitted = await quote({ ...request("submit"), id: draft.id, revision: draft.revision, reason: "提交示例报价" });
  await quote({ ...request("approve"), id: submitted.id, revision: submitted.revision, reason: "审核示例报价" });
  await mutateCase(tx, companyId, actor.id, { ...request("create"), customerId: qinglan, ownerId: actor.id,
    title: "示例 · 补发卷膜批次检验说明", note: "请核对上一批发货记录和卷膜批次，再登记答复。",
    dueAt: new Date(Date.now() + 8 * 3600000).toISOString() });
}
