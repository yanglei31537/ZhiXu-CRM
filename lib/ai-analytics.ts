import type { PostgresDatabase } from "../db/postgres-compat";
import type { CompanyPermission } from "./auth";
import type { AiCard } from "./ai-assistant-types";
import { isStrictCalendarDate } from "./business-date";
import { settlementCreditSql, settlementPaidSql } from "./settlement-return-service";

type Field = {
  sql: string;
  label: string;
  type: "text" | "numeric" | "date";
  labels?: Record<string, string>;
};
type Dataset = {
  title: string;
  source: string;
  permissions: CompanyPermission[];
  fields: Record<string, Field>;
  from: string;
  order: string;
  orderLabel: string;
};
const text = (sql: string, label: string, labels?: Record<string, string>): Field => ({ sql, label, type: "text", labels });
const numeric = (sql: string, label: string): Field => ({ sql, label, type: "numeric" });
const date = (sql: string, label: string): Field => ({ sql, label, type: "date" });
const customer = { customerCode: text("c.code", "客户编码"), customer: text("c.name", "客户") };
const product = { productCode: text("p.code", "商品编码"), product: text("p.name", "商品"), unit: text("p.unit", "单位") };
const businessDate = "(CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Shanghai')::date";
const status = { active: "启用", archived: "归档" };

// One company-bound source row per business record. Correlated totals prevent
// lines, shipments, credit allocations and payments from multiplying revenue.
const datasets: Record<string, Dataset> = {
  customers: {
    title: "客户档案", source: "客户档案（含归档）", permissions: ["customers.read"],
    fields: {
      ...customer, status: text("c.status", "状态", { ...status, needs_update: "待补全" }),
      contact: text("c.contact_name", "联系人"), taxNumber: text("c.tax_number", "税号"),
      date: date("(c.created_at AT TIME ZONE 'Asia/Shanghai')::date", "建档日期"),
    },
    from: "customers c WHERE c.company_id=?", order: "c.id DESC", orderLabel: "最近建档优先",
  },
  customerHealth: {
    title: "客户经营分析", source: "未归档客户 · 截至北京时间今天的有效订单（含历史单、未扣退货）及实际跟进（不含待办），无记录日期和天数留空",
    permissions: ["customers.read", "crm.read", "orders.read"],
    fields: {
      ...customer, status: text("c.status", "状态", { active: "启用", needs_update: "待补全" }),
      lastOrderDate: date("c.last_order", "最近下单日"), daysSinceOrder: numeric(`(${businessDate}-c.last_order)`, "未复购天数"),
      orderCount: numeric("c.order_count", "有效订单数"), totalAmount: numeric("c.gross", "累计含税金额"),
      lastFollowDate: date("c.last_follow", "最近跟进日"), daysSinceFollow: numeric(`(${businessDate}-c.last_follow)`, "未跟进天数"),
      openTasks: numeric("c.open_tasks", "未完成待办数"),
    },
    // Restrict both aggregates to the company's customers first. A customer
    // without any sales or activity must still be discoverable via "empty".
    from: `(WITH scoped AS (
        SELECT id,company_id,code,name,status FROM customers k WHERE k.company_id=? AND k.status!='archived'
      ), sales AS (
        SELECT o.company_id,o.customer_id,MAX(o.order_date) AS last_order,COUNT(*) AS order_count,SUM(o.amount_including_tax) AS gross
        FROM orders o JOIN scoped k ON k.company_id=o.company_id AND k.id=o.customer_id
        WHERE o.status IN ('stored','completed') AND o.order_date<=${businessDate}
        GROUP BY o.company_id,o.customer_id
      ), follow AS (
        SELECT a.company_id,a.customer_id,MAX(a.occurred_date) FILTER (WHERE a.kind!='task' AND a.occurred_date<=${businessDate} AND NOT EXISTS (SELECT 1 FROM customer_inbox_messages im WHERE im.company_id=a.company_id AND im.activity_id=a.id)) AS last_follow,
          COUNT(*) FILTER (WHERE a.kind='task' AND a.task_status='open') AS open_tasks
        FROM crm_activities a JOIN scoped k ON k.company_id=a.company_id AND k.id=a.customer_id
        WHERE a.status='active' GROUP BY a.company_id,a.customer_id
      )
      SELECT k.*,s.last_order,COALESCE(s.order_count,0) AS order_count,COALESCE(s.gross,0) AS gross,
        f.last_follow,COALESCE(f.open_tasks,0) AS open_tasks
      FROM scoped k LEFT JOIN sales s ON s.company_id=k.company_id AND s.customer_id=k.id
      LEFT JOIN follow f ON f.company_id=k.company_id AND f.customer_id=k.id) c WHERE TRUE`,
    order: "c.code,c.id", orderLabel: "按客户编码升序",
  },
  orders: {
    title: "销售订单", source: "非作废订单（含待审核、历史单，金额未扣退货，待发仅限当前可发单）",
    permissions: ["orders.read", "customers.read"],
    fields: {
      number: text("o.order_number", "订单号"), ...customer, date: date("o.order_date", "订单日期"),
      month: text("to_char(o.order_date,'YYYY-MM')", "月份"),
      status: text("o.status", "状态", { stored: "已登记", completed: "已完成", pending_review: "待审核", exception: "异常" }),
      amount: numeric("o.amount_including_tax", "含税金额"), netAmount: numeric("o.amount_excluding_tax", "未税金额"),
      quantity: numeric("o.qty", "订购数量"), shipped: numeric("CASE WHEN o.migration_mode='live' THEN o.shipped END", "已发数量"),
      unshipped: numeric("CASE WHEN o.migration_mode='live' AND o.status IN ('stored','completed') THEN GREATEST(o.qty-o.shipped,0) END", "待发数量"),
    },
    from: `(SELECT h.id,h.company_id,h.customer_id,h.order_number,h.order_date,h.status,h.migration_mode,h.amount_including_tax,h.amount_excluding_tax,
      COALESCE((SELECT SUM(i.quantity) FROM order_items i WHERE i.company_id=h.company_id AND i.order_id=h.id),0) AS qty,
      COALESCE((SELECT SUM(s.quantity) FROM sales_shipment_lines s WHERE s.company_id=h.company_id AND s.order_id=h.id),0) AS shipped
      FROM orders h WHERE h.company_id=? AND h.status!='cancelled') o
      JOIN customers c ON c.company_id=o.company_id AND c.id=o.customer_id WHERE TRUE`,
    order: "o.order_date DESC,o.id DESC", orderLabel: "最新订单优先",
  },
  inventory: {
    title: "库存余额", source: "库存余额（按商品、仓库及批次）", permissions: ["inventory.read", "products.read"],
    fields: {
      ...product, warehouse: text("w.name", "仓库"), batch: text("b.batch_number", "批次"),
      onHand: numeric("b.quantity_on_hand", "现存"), reserved: numeric("b.quantity_reserved", "预占"),
      available: numeric("(b.quantity_on_hand-b.quantity_reserved)", "可用"),
    },
    from: `inventory_balances b JOIN products p ON p.company_id=b.company_id AND p.id=b.product_id
      JOIN warehouses w ON w.company_id=b.company_id AND w.id=b.warehouse_id WHERE b.company_id=?`,
    order: "p.code,w.code,b.id", orderLabel: "按商品、仓库编码升序",
  },
  activities: {
    title: "客户跟进及待办", source: "未归档跟进 / 待办", permissions: ["crm.read", "customers.read"],
    fields: {
      ...customer, date: date("a.occurred_date", "发生日期"), subject: text("a.subject", "主题"),
      kind: text("a.kind", "类型", { call: "电话", meeting: "拜访", email: "邮件", note: "跟进", task: "待办" }),
      taskStatus: text("a.task_status", "状态", { open: "未完成", done: "已完成", cancelled: "已取消" }),
      dueDate: date("a.due_date", "截止日期"), owner: text("u.display_name", "负责人"),
    },
    from: `crm_activities a LEFT JOIN customers c ON c.company_id=a.company_id AND c.id=a.customer_id
      JOIN users u ON u.id=a.owner_user_id WHERE a.company_id=? AND a.status='active'`,
    order: "a.occurred_date DESC,a.id DESC", orderLabel: "最近发生优先",
  },
  receivables: {
    title: "应收账款", source: "有效应收账单（已扣分摊贷项、净收款，按北京时间计算逾期）",
    permissions: ["finance.read", "orders.read", "customers.read"],
    fields: {
      number: text("r.bill_number", "账单号"), ...customer, orderNumber: text("o.order_number", "订单号"),
      date: date("r.business_date", "账单日期"), dueDate: date("r.due_date", "到期日"),
      amount: numeric("r.amount", "应收原额"), paid: numeric("r.paid", "净收款"), credit: numeric("r.credit", "分摊贷项"),
      remaining: numeric("r.remaining", "待收金额"),
      overdueDays: numeric(`CASE WHEN r.remaining>0 AND r.due_date IS NOT NULL THEN GREATEST(${businessDate}-r.due_date,0) END`, "逾期天数"),
    },
    from: `(SELECT t.*, GREATEST(t.amount-t.credit-t.paid,0) AS remaining FROM
      (SELECT b.id,b.company_id,b.order_id,b.bill_number,b.business_date,b.due_date,b.amount,
        ${settlementPaidSql} AS paid,${settlementCreditSql} AS credit FROM settlement_bills b
        WHERE b.company_id=? AND b.direction='receivable' AND b.status='open') t) r
      JOIN orders o ON o.company_id=r.company_id AND o.id=r.order_id
      JOIN customers c ON c.company_id=o.company_id AND c.id=o.customer_id WHERE TRUE`,
    order: "r.due_date ASC NULLS LAST,r.id DESC", orderLabel: "最早到期优先",
  },
  products: {
    title: "商品档案", source: "商品档案（含归档）", permissions: ["products.read"],
    fields: {
      ...product, specification: text("p.specification", "规格"), model: text("p.model", "型号"),
      barcode: text("p.barcode", "条码"), status: text("p.status", "状态", status),
    },
    from: "products p WHERE p.company_id=?", order: "p.code,p.id", orderLabel: "按商品编码升序",
  },
};

export function analyticsCatalog(permissions: readonly string[]): string {
  return Object.entries(datasets)
    .filter(([, dataset]) => dataset.permissions.every(item => permissions.includes(item)))
    .map(([key, dataset]) => {
      const fields = Object.entries(dataset.fields).map(([name, field]) => {
        const values = field.labels ? `(${Object.keys(field.labels).join("/")})` : "";
        return `${name}=${field.label}${values}`;
      });
      return `${key} ${dataset.source}：${fields.join(",")}`;
    }).join("\n");
}

function record(value: unknown, keys: string[]): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)
    || ![Object.prototype, null].includes(Object.getPrototypeOf(value))
    || Object.keys(value).some(key => !keys.includes(key))) throw new Error("统计请求包含不支持的字段");
  return value as Record<string, unknown>;
}

function list(value: unknown, max: number): unknown[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > max) throw new Error("统计条件数量或格式无效");
  return Array.from(value);
}

function keyOf(value: unknown, options: object): string {
  if (typeof value !== "string" || !Object.hasOwn(options, value)) throw new Error("统计数据源、字段或操作不支持");
  return value;
}

const operators: Record<string, string> = { eq: "=", ne: "<>", gt: ">", gte: ">=", lt: "<", lte: "<=" };
const aggregations: Record<string, string> = { sum: "合计", avg: "平均", min: "最小", max: "最大" };

function describeValue(value: string) {
  const clean = [...value.replace(/\s+/g, " ").replace(/[\u202A-\u202E\u2066-\u2069]/g, "")];
  return clean.length > 28 ? `${clean.slice(0, 28).join("")}…` : clean.join("");
}

function condition(input: unknown, source: Dataset, params: string[]) {
  const { field, op, value } = record(input, ["field", "op", "value"]);
  const { sql, type, labels, label } = source.fields[keyOf(field, source.fields)];
  if (op === "empty" || op === "notEmpty") {
    if (value !== undefined && value !== "") throw new Error("空值判断无需填写比较值");
    const expr = type === "text" ? `NULLIF(btrim(${sql}),'')` : sql;
    return { sql: `${expr} IS ${op === "empty" ? "" : "NOT "}NULL`, description: label + (op === "empty" ? "为空" : "不为空") };
  }
  if (typeof value !== "string" || !value.trim() || value.length > 120 || value.includes("\0")) throw new Error("统计条件值无效");
  let term = value.trim();
  if (op === "contains") {
    if (type !== "text" || labels) throw new Error("关键词仅用于文本字段");
    params.push(`%${term.replace(/[!%_]/g, "!$&")}%`);
    return { sql: `${sql} ILIKE ? ESCAPE '!'`, description: `${label}包含“${describeValue(term)}”` };
  }
  const operator = operators[keyOf(op, operators)];
  if (type === "numeric" && !/^-?\d{1,20}(?:\.\d{1,8})?$/.test(term)) throw new Error("统计条件需要十进制数字");
  if (type === "date" && !isStrictCalendarDate(term)) throw new Error("统计日期需为有效的 YYYY-MM-DD");
  if (labels) {
    if (op !== "eq" && op !== "ne") throw new Error("枚举字段仅支持相等或不等比较");
    term = Object.keys(labels).find(code => code === term || labels[code] === term) ?? "";
    if (!term) throw new Error("未识别的业务状态");
  }
  params.push(term);
  const symbol = operator === "<>" ? "≠" : operator === ">=" ? "≥" : operator === "<=" ? "≤" : operator;
  return { sql: `${sql} ${operator} ?::${type}`, description: `${label}${symbol}${labels?.[term] ?? describeValue(term)}` };
}

type Projection = { key: string; label: string; sql: string; labels?: Record<string, string> };

function metric(input: unknown, source: Dataset): Projection {
  const { op, field } = record(input, ["op", "field"]);
  if (op === "count") {
    if (field !== undefined && field !== "*") throw new Error("计数按记录条数计算，无需字段");
    return { key: "count", label: "记录数", sql: "COUNT(*)" };
  }
  const action = keyOf(op, aggregations);
  const key = keyOf(field, source.fields);
  const item = source.fields[key];
  if (item.type !== "numeric" && !(item.type === "date" && (op === "min" || op === "max"))) throw new Error("所选字段不支持该统计方式");
  return {
    key: `${action}_${key}`, label: `${item.label}${aggregations[action]}`,
    sql: `${action.toUpperCase()}(${item.sql})`,
  };
}

// Only application-owned identifiers and expressions reach the query text.
// Filter values, including dates and decimal amounts, stay separate throughout.
function compile(spec: unknown) {
  const input = record(spec, ["dataset", "filters", "groupBy", "metrics", "sort", "limit"]);
  const source = datasets[keyOf(input.dataset, datasets)];
  const params: string[] = [];
  const conditions = list(input.filters, 8).map(item => condition(item, source, params));
  const groups = list(input.groupBy, 3).map(value => keyOf(value, source.fields));
  const metrics = list(input.metrics, 5).map(value => metric(value, source));
  const detail = !groups.length && !metrics.length;
  const fields = detail ? Object.keys(source.fields) : groups;
  const projections: Projection[] = [...fields.map(key => ({ key, ...source.fields[key] })), ...metrics];
  if (new Set(projections.map(p => p.key)).size !== projections.length) throw new Error("统计字段不能重复");
  const limit = input.limit === undefined ? 20 : input.limit;
  if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > 20) throw new Error("展示条数须为 1 到 20");

  // Use original typed expressions for sorting before rendering as strings.
  const order: string[] = [];
  let rankKey: string | undefined;
  let orderLabel = detail ? source.orderLabel : groups.length ? "按分组字段升序" : "";
  if (input.sort !== undefined) {
    const sort = record(input.sort, ["field", "direction"]);
    const item = projections.find(p => p.key === sort.field);
    if (!item || (sort.direction !== "asc" && sort.direction !== "desc")) throw new Error("排序必须选择结果中的字段和方向");
    // A lexical tie-breaker such as customer code does not make an ambiguous
    // customer search unique. Dates, quantities and aggregates can define a rank.
    if (source.fields[item.key]?.type !== "text" || item.key === "month") rankKey = item.key;
    orderLabel = `按${item.label}${sort.direction === "desc" ? "降序" : "升序"}`;
    order.push(`${item.sql} ${sort.direction.toUpperCase()} NULLS LAST`);
  }
  const groupSql = groups.map(key => source.fields[key].sql);
  if (detail) order.push(source.order);
  else order.push(...groupSql);
  const select = projections.map(p => `(${p.sql})::text AS "${p.key}"`).join(", ");
  const sql = `SELECT ${select} FROM ${source.from}`
    + (conditions.length ? ` AND ${conditions.map(item => item.sql).join(" AND ")}` : "")
    + (groupSql.length ? ` GROUP BY ${groupSql.join(", ")}` : "")
    + (order.length ? ` ORDER BY ${order.join(", ")}` : "")
    + " LIMIT ?";
  const description = [
    source.source, conditions.map(item => item.description).join(" 且 ") || "无额外筛选",
    groups.length ? `按${groups.map(key => source.fields[key].label).join("、")}分组` : "",
    orderLabel, `最多展示 ${limit} 条`,
  ].filter(Boolean).join(" · ");
  return { source, description, sql, params, projections, limit, rankKey };
}

// Compare exact PostgreSQL values, including averages with different decimal
// scales. The extra row is never included in the employee's card or history.
function firstRank(rows: Record<string, unknown>[], key: string): AiCard["firstRank"] {
  if (!rows.length) return undefined;
  const normalize = (value: unknown) => String(value ?? "").replace(/(\.\d*?)0+$/, "$1").replace(/\.$/, "");
  const first = normalize(rows[0][key]);
  if (!first) return "missing";
  return rows.length > 1 && first === normalize(rows[1][key]) ? "tied" : "unique";
}

/** Check every returned permission against the current session before executing or redisplaying a card. */
export function analyticsPermissions(spec: unknown): CompanyPermission[] {
  return [...compile(spec).source.permissions];
}

export async function runAnalytics(db: PostgresDatabase, companyId: number, spec: unknown): Promise<AiCard> {
  if (!Number.isSafeInteger(companyId) || companyId < 1) throw new Error("公司编号无效");
  const { source, description, sql, params, projections, limit, rankKey } = compile(spec);
  return db.transaction(async tx => {
    await tx.prepare("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY").run();
    await tx.prepare("SET LOCAL statement_timeout='10s'").run();
    const { results } = await tx.prepare(sql).bind(companyId, ...params, limit + 1).all<Record<string, unknown>>();
    return {
      title: source.title, source: description, observedAt: new Date().toISOString(),
      ...(rankKey ? { firstRank: firstRank(results, rankKey) } : {}),
      columns: projections.map(({ key, label }) => ({ key, label })),
      rows: results.slice(0, limit).map(row => Object.fromEntries(projections.map(({ key, labels }) => {
        const raw = String(row[key] ?? "");
        return [key, labels && Object.hasOwn(labels, raw) ? labels[raw] : raw];
      }))),
      truncated: results.length > limit,
    };
  });
}
