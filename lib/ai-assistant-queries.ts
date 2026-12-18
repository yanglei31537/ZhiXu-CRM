import type { PostgresDatabase } from "../db/postgres-compat";
import type { AiIntent } from "./ai-assistant-registry";
import type { AiCard } from "./ai-assistant-types";

/** SQL and columns are owned by the application, never supplied by a model. */
export async function queryAiCapability(db: PostgresDatabase, companyId: number, intent: AiIntent): Promise<AiCard> {
  const pattern = `%${intent.query.replace(/[\\%_]/g, char => `\\${char}`)}%`;
  return db.transaction(async tx => {
    await tx.prepare("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY").run();
    await tx.prepare("SET LOCAL statement_timeout='10s'").run();
    let title: string, source: string, columns: AiCard["columns"], rows: Record<string, unknown>[];
    if (intent.capability === "inventory.search") {
      title = "商品库存"; source = "库存余额 / 商品档案 / 仓库档案";
      columns = [{ key: "code", label: "商品编码" }, { key: "name", label: "商品" }, { key: "warehouse", label: "仓库" }, { key: "batch", label: "批次" }, { key: "onHand", label: "现存" }, { key: "reserved", label: "预占" }, { key: "available", label: "可用" }, { key: "unit", label: "单位" }];
      rows = (await tx.prepare(`SELECT p.code,p.name,p.unit,w.name AS warehouse,b.batch_number AS batch,
        b.quantity_on_hand::text AS "onHand",b.quantity_reserved::text AS reserved,
        (b.quantity_on_hand-b.quantity_reserved)::text AS available
        FROM inventory_balances b JOIN products p ON p.id=b.product_id AND p.company_id=b.company_id
        JOIN warehouses w ON w.id=b.warehouse_id AND w.company_id=b.company_id
        WHERE b.company_id=? AND (p.code ILIKE ? OR p.name ILIKE ?)
        ORDER BY p.code,w.code,b.batch_number,b.id LIMIT 21`).bind(companyId, pattern, pattern).all()).results;
    } else if (intent.capability === "orders.search") {
      title = "销售订单与发货"; source = "销售订单 / 客户档案 / 销售发货明细";
      columns = [{ key: "number", label: "订单号" }, { key: "customer", label: "客户" }, { key: "date", label: "日期" }, { key: "status", label: "状态" }, { key: "quantity", label: "订购数量" }, { key: "shipped", label: "已发数量" }];
      rows = (await tx.prepare(`SELECT o.order_number AS number,c.name AS customer,o.order_date::text AS date,o.status,
        COALESCE((SELECT SUM(i.quantity) FROM order_items i WHERE i.order_id=o.id AND i.company_id=o.company_id),0)::text AS quantity,
        COALESCE((SELECT SUM(s.quantity) FROM sales_shipment_lines s WHERE s.order_id=o.id AND s.company_id=o.company_id),0)::text AS shipped
        FROM orders o JOIN customers c ON c.id=o.customer_id AND c.company_id=o.company_id
        WHERE o.company_id=? AND (o.order_number ILIKE ? OR o.customer_order_number ILIKE ? OR c.name ILIKE ?)
        ORDER BY o.order_date DESC,o.id DESC LIMIT 21`).bind(companyId, pattern, pattern, pattern).all()).results;
      const labels: Record<string, string> = { stored: "已登记", completed: "已完成", pending_review: "待审核", exception: "异常", cancelled: "已取消" };
      rows = rows.map(row => ({ ...row, status: labels[String(row.status)] ?? row.status }));
    } else if (intent.capability === "customers.search") {
      title = "客户档案"; source = "客户档案";
      columns = [{ key: "code", label: "客户编码" }, { key: "name", label: "客户名称" }, { key: "contact", label: "联系人" }, { key: "phone", label: "电话" }, { key: "status", label: "状态" }];
      rows = (await tx.prepare(`SELECT code,name,contact_name AS contact,contact_phone AS phone,status FROM customers
        WHERE company_id=? AND (name ILIKE ? OR code ILIKE ?) ORDER BY code,id LIMIT 21`).bind(companyId, pattern, pattern).all()).results;
      rows = rows.map(row => ({ ...row, status: row.status === "active" ? "启用" : row.status === "archived" ? "归档" : String(row.status) }));
    } else throw new Error("未注册的查询能力");
    return { title, source, columns, rows: rows.slice(0, 20).map(row => Object.fromEntries(columns.map(column => [column.key, String(row[column.key] ?? "")]))), observedAt: new Date().toISOString(), truncated: rows.length > 20 };
  });
}
