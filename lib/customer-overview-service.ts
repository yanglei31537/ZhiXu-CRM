import type { PostgresDatabase, PostgresBindValue } from "../db/postgres-compat";
import { AuthError } from "./auth";
import { businessToday } from "./business-date";
import { positiveInteger } from "./enterprise-api-security";
import { settlementCreditSql, settlementPaidSql, settlementSignedSql } from "./settlement-return-service";
import type { CustomerOverview, CustomerOverviewItem, CustomerOverviewSection, CustomerOverviewTarget } from "./customer-overview-types";

type Db = PostgresDatabase; type Row = Record<string, unknown>;
const CRM_STAGE: Record<string, string> = { new: "新线索", contacted: "已联系", qualified: "需求确认", proposal: "方案报价", won: "赢单", lost: "失单" };
const QUOTE_STATUS: Record<string, string> = { draft: "草稿", submitted: "待审核", approved: "已批准", converted: "已转订单", cancelled: "已作废" };
const ORDER_STATUS: Record<string, string> = { pending_review: "待审核", stored: "已确认", completed: "已完成", cancelled: "已作废" };
const ACTIVITY_KIND: Record<string, string> = { call: "电话", email: "邮件", meeting: "拜访", note: "跟进", task: "待办" };

/** A read-only, repeatable snapshot. Each table is aggregated before its results
 * are combined; contacts, payments and line items can never multiply revenue. */
export async function getCustomerOverview(db: Db, companyId: number, customerId: number, permissions: readonly string[], params: URLSearchParams): Promise<CustomerOverview> {
  const limit = Math.min(positiveInteger(params.get("limit") || 5, "展示条数"), 20);
  const access = { crm: permissions.includes("crm.read"), quotations: permissions.includes("orders.read") && permissions.includes("quotations.read"),
     sales: permissions.includes("orders.read"), inventory: permissions.includes("orders.read") && permissions.includes("inventory.read"), finance: permissions.includes("orders.read") && permissions.includes("finance.read") };
  return db.transaction(async tx => {
    await tx.prepare("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY").run();
    const customer = await tx.prepare("SELECT id,name,status FROM customers WHERE id=? AND company_id=?").bind(customerId, companyId).first<Row>();
    if (!customer) throw new AuthError("客户不存在或不属于当前公司", 404, "customer_overview_not_found");
    const linked = await tx.prepare(`SELECT c.id,c.name,c.code,m.source_id=? AS is_master FROM customer_merges m
      JOIN customers c ON c.company_id=m.company_id AND c.id=CASE WHEN m.source_id=? THEN m.master_id ELSE m.source_id END
      WHERE m.company_id=? AND m.undone_at IS NULL AND (m.master_id=? OR m.source_id=?) ORDER BY m.id DESC`)
      .bind(customerId, customerId, companyId, customerId, customerId).all<{id: number; name: string; code: string; is_master: boolean}>();
    const aliases = linked.results.filter(row => !row.is_master).map(({id,name,code}) => ({ id,name,code }));
    const parent = linked.results.find(row => row.is_master);
    const mergedInto = parent ? { id: parent.id, name: parent.name, code: parent.code } : null;
    const names = new Map(aliases.map(row => [row.id, row.name]));
    const scope = `{${[customerId,...names.keys()].join(",")}}`;
    const today = businessToday(), sections: Record<string, CustomerOverviewSection> = {};
    const target = (module: CustomerOverviewTarget["module"], entity?: CustomerOverviewTarget["entity"], id?: number): CustomerOverviewTarget => ({ module, customerId, ...(entity ? { entity } : {}), ...(id ? { id } : {}) });
    const section = async (key: string, title: string, query: string, order: string, bindings: PostgresBindValue[], destination: CustomerOverviewTarget, map: (row: Row) => CustomerOverviewItem) => {
      const count = await tx.prepare(`SELECT COUNT(*)::integer AS total FROM (${query}) counted`).bind(...bindings).first<Row>();
      const rows = await tx.prepare(`${query} ${order} LIMIT ?`).bind(...bindings, limit).all<Row>();
      const items = rows.results.map(row => {
        const item = map(row);
        const original = Number(row.customer_id);
        if (names.has(original)) return { ...item, sourceName: names.get(original), target: { ...item.target, customerId: original } };
        return item;
      });
      const total = Number(count?.total ?? 0); sections[key] = { title, total, limit, hasMore: total > rows.results.length, target: destination, items };
    };
    const summary: CustomerOverview["summary"] = {};
    if (access.crm) {
      const crm = await tx.prepare(`SELECT
        (SELECT COUNT(*)::integer FROM crm_contacts WHERE company_id=? AND customer_id=ANY(?::int[]) AND status='active') AS contacts,
        (SELECT COUNT(*)::integer FROM crm_opportunities WHERE company_id=? AND customer_id=ANY(?::int[]) AND status='active' AND stage NOT IN ('won','lost')) AS opportunities,
        (SELECT COALESCE(SUM(expected_amount),0)::text FROM crm_opportunities WHERE company_id=? AND customer_id=ANY(?::int[]) AND status='active' AND stage NOT IN ('won','lost')) AS expected,
        (SELECT COUNT(*)::integer FROM crm_activities WHERE company_id=? AND customer_id=ANY(?::int[]) AND status='active' AND kind='task' AND task_status='open') AS tasks,
        (SELECT COUNT(*)::integer FROM crm_activities WHERE company_id=? AND customer_id=ANY(?::int[]) AND status='active' AND kind='task' AND task_status='open' AND due_date<?::date) AS overdue`)
        .bind(companyId, scope, companyId, scope, companyId, scope, companyId, scope, companyId, scope, today).first<Row>();
      Object.assign(summary, { contactCount: Number(crm!.contacts), activeOpportunityCount: Number(crm!.opportunities), expectedOpportunityAmount: String(crm!.expected), openTaskCount: Number(crm!.tasks), overdueTaskCount: Number(crm!.overdue) });
      await section("contacts", "客户联系人", "SELECT id,customer_id,name,job_title,phone,email,status FROM crm_contacts WHERE company_id=? AND customer_id=ANY(?::int[])", "ORDER BY CASE WHEN status='active' THEN 0 ELSE 1 END,id DESC", [companyId, scope], target("crm", "contact"), row => ({ id: Number(row.id), title: String(row.name), description: [row.job_title, row.phone, row.email].filter(Boolean).join(" · "), status: row.status === "active" ? "启用" : "已归档", target: target("crm", "contact", Number(row.id)) }));
      await section("opportunities", "线索商机", `SELECT r.id,r.customer_id,r.title,r.stage,r.status,r.next_follow_up_date,r.expected_amount::text AS amount,u.display_name AS owner FROM crm_opportunities r JOIN users u ON u.id=r.owner_user_id WHERE r.company_id=? AND r.customer_id=ANY(?::int[])`, "ORDER BY r.updated_at DESC,r.id DESC", [companyId, scope], target("crm", "opportunity"), row => ({ id: Number(row.id), title: String(row.title), status: row.status === "archived" ? "已归档" : CRM_STAGE[String(row.stage)], date: row.next_follow_up_date ? String(row.next_follow_up_date) : undefined, amount: String(row.amount), owner: String(row.owner), description: "预计金额（非销售收入）", target: target("crm", "opportunity", Number(row.id)) }));
      const activitiesSql = `SELECT r.id,r.customer_id,r.subject,r.kind,r.content,r.status,r.task_status,r.occurred_date,r.due_date,u.display_name AS owner FROM crm_activities r JOIN users u ON u.id=r.owner_user_id WHERE r.company_id=? AND r.customer_id=ANY(?::int[])`;
      const activity = (row: Row): CustomerOverviewItem => ({ id: Number(row.id), title: String(row.subject), description: `${ACTIVITY_KIND[String(row.kind)]} · ${String(row.content ?? "").slice(0, 160)}`, owner: String(row.owner), date: String(row.kind === "task" ? row.due_date : row.occurred_date),
        status: row.status === "archived" ? "已归档" : row.kind !== "task" ? "已记录" : row.task_status === "cancelled" ? "已取消" : row.task_status === "done" ? "已完成" : String(row.due_date) < today ? "已逾期" : "待完成", target: target("crm", "activity", Number(row.id)) });
      await section("activities", "最近跟进", `${activitiesSql} AND r.kind!='task'`, "ORDER BY r.occurred_date DESC,r.id DESC", [companyId, scope], target("crm", "activity"), activity);
      await section("tasks", "未完成待办", `${activitiesSql} AND r.kind='task' AND r.status='active' AND r.task_status='open'`, "ORDER BY r.due_date,r.id DESC", [companyId, scope], target("crm", "activity"), activity);
    }
    if (access.sales) {
      const orders = await tx.prepare(`SELECT COUNT(*) FILTER(WHERE status IN ('stored','completed'))::integer AS confirmed,COUNT(*) FILTER(WHERE status='pending_review')::integer AS pending,
        COUNT(*) FILTER(WHERE status='cancelled')::integer AS cancelled,COALESCE(SUM(amount_including_tax) FILTER(WHERE status IN ('stored','completed')),0)::text AS amount FROM orders WHERE company_id=? AND customer_id=ANY(?::int[])`).bind(companyId, scope).first<Row>();
      summary.sales = { confirmedOrderCount: Number(orders!.confirmed), pendingOrderCount: Number(orders!.pending), cancelledOrderCount: Number(orders!.cancelled), confirmedOrderAmount: String(orders!.amount) };
      if (access.quotations) await section("quotations", "销售报价", `SELECT q.id,q.customer_id,q.quote_number,q.status,q.quote_date,q.valid_until,o.order_number,
        (SELECT COALESCE(SUM(l.amount_including_tax),0)::text FROM sales_quotation_lines l WHERE l.company_id=q.company_id AND l.quotation_id=q.id) AS amount
        FROM sales_quotations q LEFT JOIN orders o ON o.id=q.converted_order_id AND o.company_id=q.company_id WHERE q.company_id=? AND q.customer_id=ANY(?::int[])`, "ORDER BY q.quote_date DESC,q.id DESC", [companyId, scope], target("quotations"), row => ({ id: Number(row.id), title: String(row.quote_number), status: QUOTE_STATUS[String(row.status)], date: String(row.quote_date), amount: String(row.amount), description: row.order_number ? `已转订单 ${row.order_number}` : `有效期至 ${row.valid_until}`, target: target("quotations", undefined, Number(row.id)) }));
      await section("orders", "销售订单", "SELECT id,customer_id,order_number,order_date,status,amount_including_tax::text AS amount FROM orders WHERE company_id=? AND customer_id=ANY(?::int[])", "ORDER BY order_date DESC,id DESC", [companyId, scope], target("orders"), row => ({ id: Number(row.id), title: String(row.order_number), date: String(row.order_date), amount: String(row.amount), status: ORDER_STATUS[String(row.status)] || String(row.status), target: target("orders", undefined, Number(row.id)) }));
    }
    if (access.inventory) {
      const shipmentCount = await tx.prepare("SELECT COUNT(*)::integer AS n FROM sales_shipments s JOIN orders o ON o.id=s.order_id AND o.company_id=s.company_id WHERE s.company_id=? AND o.customer_id=ANY(?::int[])").bind(companyId, scope).first<Row>();
      const returned = await tx.prepare("SELECT COUNT(*)::integer AS n,COALESCE(SUM(r.amount_including_tax),0)::text AS amount FROM inventory_returns r JOIN orders o ON o.id=r.order_id AND o.company_id=r.company_id WHERE r.company_id=? AND o.customer_id=ANY(?::int[]) AND r.kind='sales_return'").bind(companyId, scope).first<Row>();
      summary.inventory = { shipmentCount: Number(shipmentCount!.n), returnCount: Number(returned!.n), returnAmount: String(returned!.amount) };
      await section("fulfillment", "订单履约", `SELECT o.id,o.customer_id,o.order_number,o.order_date,o.status,
        (SELECT COUNT(*) FROM order_items i WHERE i.company_id=o.company_id AND i.order_id=o.id) AS line_count,
        (SELECT COUNT(*) FROM order_items i WHERE i.company_id=o.company_id AND i.order_id=o.id AND i.quantity>COALESCE((SELECT SUM(s.quantity) FROM sales_shipment_lines s WHERE s.company_id=i.company_id AND s.order_item_id=i.id),0)) AS remaining_lines,
        EXISTS(SELECT 1 FROM sales_shipments s WHERE s.company_id=o.company_id AND s.order_id=o.id) AS has_shipment
        FROM orders o WHERE o.company_id=? AND o.customer_id=ANY(?::int[]) AND o.status IN ('stored','completed')`, "ORDER BY o.order_date DESC,o.id DESC", [companyId, scope], target("sales"), row => ({ id: Number(row.id), title: String(row.order_number), date: String(row.order_date), description: `商品 ${row.line_count} 行，待发 ${row.remaining_lines} 行`, status: Number(row.line_count) === 0 ? "待补商品明细" : Number(row.remaining_lines) === 0 ? "已发齐" : row.has_shipment ? "部分发货" : "待发货", target: target("sales", undefined, Number(row.id)) }));
      await section("shipments", "发货记录", `SELECT s.id,o.customer_id,s.order_id,s.business_date,d.document_number,o.order_number,w.name AS warehouse FROM sales_shipments s
        JOIN orders o ON o.id=s.order_id AND o.company_id=s.company_id JOIN inventory_documents d ON d.id=s.inventory_document_id AND d.company_id=s.company_id
        JOIN warehouses w ON w.id=s.warehouse_id AND w.company_id=s.company_id WHERE s.company_id=? AND o.customer_id=ANY(?::int[])`, "ORDER BY s.business_date DESC,s.id DESC", [companyId, scope], target("sales"), row => ({ id: Number(row.id), title: String(row.document_number), date: String(row.business_date), description: `${row.order_number} · ${row.warehouse}`, status: "已发货", target: target("sales", undefined, Number(row.order_id)) }));
      await section("returns", "销售退货", `SELECT r.id,o.customer_id,r.return_number,r.business_date,r.amount_including_tax::text AS amount,r.financial_status,o.order_number FROM inventory_returns r JOIN orders o ON o.id=r.order_id AND o.company_id=r.company_id WHERE r.company_id=? AND o.customer_id=ANY(?::int[]) AND r.kind='sales_return'`, "ORDER BY r.business_date DESC,r.id DESC", [companyId, scope], target("returns"), row => ({ id: Number(row.id), title: String(row.return_number), date: String(row.business_date), amount: String(row.amount), description: String(row.order_number), status: row.financial_status === "credited" ? "退货贷项已登记" : row.financial_status === "processed" ? "财务已处理" : "待财务处理", target: target("returns", undefined, Number(row.id)) }));
    }
    if (access.finance) {
      const billScope = `FROM settlement_bills b JOIN orders o ON o.id=b.order_id AND o.company_id=b.company_id WHERE b.company_id=? AND o.customer_id=ANY(?::int[]) AND b.direction='receivable'`;
      const billView = `SELECT b.id,o.customer_id,b.bill_number,b.source_number,b.business_date,b.due_date,b.status,b.amount,${settlementCreditSql} AS credit,${settlementPaidSql} AS paid ${billScope}`;
      const totals = await tx.prepare(`SELECT COUNT(*)::integer AS count,COALESCE(SUM(amount),0)::text AS gross,COALESCE(SUM(credit),0)::text AS credit,
        COALESCE(SUM(amount-credit),0)::text AS net,COALESCE(SUM(paid),0)::text AS paid,COALESCE(SUM(GREATEST(amount-credit-paid,0)),0)::text AS due,
        COALESCE(SUM(GREATEST(amount-credit-paid,0)) FILTER(WHERE due_date<?::date),0)::text AS overdue,COALESCE(SUM(GREATEST(paid-amount+credit,0)),0)::text AS refund_due
        FROM (${billView} AND b.status='open') bill_view`).bind(today, companyId, scope).first<Row>();
      const unallocated = await tx.prepare(`SELECT COALESCE(SUM(c.amount-COALESCE((SELECT SUM(a.amount) FROM settlement_credit_allocations a WHERE a.company_id=c.company_id AND a.credit_id=c.id),0)),0)::text AS amount
        FROM settlement_return_credits c JOIN orders o ON o.id=c.order_id AND o.company_id=c.company_id WHERE c.company_id=? AND o.customer_id=ANY(?::int[])`).bind(companyId, scope).first<Row>();
      summary.finance = { billCount: Number(totals!.count), grossReceivable: String(totals!.gross), allocatedCredit: String(totals!.credit), netReceivable: String(totals!.net), netCollected: String(totals!.paid), outstanding: String(totals!.due), overdue: String(totals!.overdue), refundDue: String(totals!.refund_due), unallocatedReturnCredit: String(unallocated!.amount) };
      await section("bills", "应收账单", `SELECT *,amount::text AS amount,credit::text AS credit,paid::text AS paid,(GREATEST(amount-credit-paid,0))::text AS remaining,(GREATEST(paid-amount+credit,0))::text AS refund_due FROM (${billView}) bills`, "ORDER BY business_date DESC,id DESC", [companyId, scope], target("settlements"), row => ({ id: Number(row.id), title: String(row.bill_number), date: String(row.business_date), amount: String(row.amount), description: `${row.source_number} · 净收款 ${row.paid} · 待收 ${row.remaining} · 待退 ${row.refund_due}`, status: row.status === "cancelled" ? "已作废" : "有效账单", target: target("settlements", undefined, Number(row.id)) }));
      await section("payments", "收款及退款流水", `SELECT p.id,o.customer_id,p.bill_id,p.business_date,p.event_type,p.amount::text AS amount,b.bill_number,${settlementSignedSql}::text AS signed_amount
        FROM settlement_payments p JOIN settlement_bills b ON b.id=p.bill_id AND b.company_id=p.company_id JOIN orders o ON o.id=b.order_id AND o.company_id=b.company_id
        WHERE p.company_id=? AND o.customer_id=ANY(?::int[]) AND b.direction='receivable'`, "ORDER BY p.business_date DESC,p.id DESC", [companyId, scope], target("settlements"), row => ({ id: Number(row.id), title: ({ payment: "收款", reversal: "收款冲销", refund: "退款", refund_reversal: "退款冲销" } as Record<string, string>)[String(row.event_type)] || String(row.event_type), date: String(row.business_date), amount: String(row.amount), description: `${row.bill_number} · 净变动 ${row.signed_amount}`, target: target("settlements", undefined, Number(row.bill_id)) }));
    }
    return { customer: { id: customerId, companyId, name: String(customer.name), status: String(customer.status) }, aliases, mergedInto, asOf: new Date().toISOString(), permissions: access, summary, sections };
  });
}
