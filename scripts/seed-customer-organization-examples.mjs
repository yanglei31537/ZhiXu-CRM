import { pathToFileURL } from "node:url";

// npm run demo:seed-customer-org -- --company-id=<演示公司 ID>
export function parseDemoOptions(args, env) {
  if (env.DEMO_MODE !== "true" || env.APP_ENV !== "development" || env.NODE_ENV === "production") {
    throw new Error("只能在 APP_ENV=development 且 DEMO_MODE=true 的本机演示环境中运行");
  }
  const ids = args.filter(value => value.startsWith("--company-id="));
  const companyId = Number(ids[0]?.slice("--company-id=".length));
  if (!args.includes("--confirm-seed-examples") || ids.length !== 1 || !Number.isSafeInteger(companyId) || companyId < 1) {
    throw new Error("请明确传入 --confirm-seed-examples 和唯一的 --company-id=<正整数>");
  }
  let url;
  try { url = new URL(env.DATABASE_URL); } catch { throw new Error("请配置本机演示库的 DATABASE_URL"); }
  if (!["postgres:", "postgresql:"].includes(url.protocol) ||
      !["127.0.0.1", "[::1]", "localhost"].includes(url.hostname) || url.search || url.hash || url.pathname.length <= 1) {
    throw new Error("仅支持指定数据库名且无查询参数的本机 PostgreSQL 地址");
  }
  return { companyId, connectionString: url.href };
}

async function insert(client, sql, values) {
  const result = await client.query(sql, values);
  if (result.rowCount !== 1) throw new Error("无法写入演示记录，已取消本次操作");
  return result.rows[0].id;
}

export async function seedOrganization(client, companyId) {
  await client.query("BEGIN");
  try {
    const scope = await client.query(`SELECT b.id AS buyer_id, g.id AS group_id
      FROM companies c JOIN customer_groups g ON g.company_id=c.id
      JOIN customers b ON b.company_id=c.id AND b.customer_group_id=g.id
      WHERE c.id=$1 AND c.status='active' AND c.tax_number='DEMO00000000000001'
        AND g.code='DEMO-GROUP' AND g.status='active' AND b.code='DEMO-BUYER' AND b.status='active'
        AND EXISTS (SELECT 1 FROM audit_logs a WHERE a.company_id=c.id AND a.action='seed'
          AND a.entity_type='database' AND a.entity_id='public-demo-v1')
      FOR UPDATE OF c,g,b`, [companyId]);
    if (scope.rowCount !== 1) throw new Error("目标不是系统初始化的演示公司，或缺少演示客户");
    const previous = await client.query(`SELECT 1 FROM audit_logs WHERE company_id=$1
      AND action='seed' AND entity_type='database' AND entity_id='public-demo-org-v1'`, [companyId]);
    if (previous.rowCount) {
      await client.query("ROLLBACK");
      return { status: "already_exists" };
    }

    const { buyer_id: buyerId, group_id: groupId } = scope.rows[0];
    const examples = [
      { code: "A", department: "演示采购一部", product: "虚构样品甲", quantity: 1, itemUnit: "件" },
      { code: "B", department: "演示采购二部", product: "虚构样品乙", quantity: 2, itemUnit: "套" },
    ];
    for (const row of examples) {
      const orgUnitId = await insert(client, `INSERT INTO customer_org_units
        (company_id,customer_group_id,customer_id,code,name,unit_type)
        VALUES ($1,$2,$3,$4,$5,'department') RETURNING id`,
      [companyId, groupId, buyerId, "DEMO-TEAM-" + row.code, row.department]);
      // Each piece costs 100 before tax, with 13% VAT.
      const amounts = [100 * row.quantity, 13 * row.quantity, 113 * row.quantity];
      const orderId = await insert(client, `INSERT INTO orders
        (company_id,customer_group_id,customer_id,org_unit_id,order_number,order_date,
         amount_excluding_tax,tax_amount,amount_including_tax,tax_rate,status,invoice_status,payment_status)
        VALUES ($1,$2,$3,$4,$5,CURRENT_DATE,$6,$7,$8,0.13,'stored','pending','unpaid') RETURNING id`,
      [companyId, groupId, buyerId, orgUnitId, "DEMO-ORDER-" + row.code, ...amounts]);
      await insert(client, `INSERT INTO order_items
        (company_id,order_id,line_number,product_name,quantity,unit,unit_price,amount_excluding_tax,
         tax_amount,amount_including_tax,tax_rate)
        VALUES ($1,$2,1,$3,$4,$5,113,$6,$7,$8,0.13) RETURNING id`,
      [companyId, orderId, row.product, row.quantity, row.itemUnit, ...amounts]);
    }
    await client.query(`INSERT INTO audit_logs (company_id,actor,action,entity_type,entity_id,detail_json)
      VALUES ($1,'演示脚本','seed','database','public-demo-org-v1',$2)`,
    [companyId, JSON.stringify({ departments: examples.length, orders: examples.length })]);
    await client.query("COMMIT");
    return { status: "created", departments: examples.length, orders: examples.length };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { companyId, connectionString } = parseDemoOptions(process.argv.slice(2), process.env);
  const { default: pg } = await import("pg");
  const client = new pg.Client({ connectionString, application_name: "zhixu-demo-org", connectionTimeoutMillis: 5000 });
  try {
    await client.connect();
    console.log(JSON.stringify(await seedOrganization(client, companyId)));
  } catch {
    console.error("演示数据写入失败，请核对本机演示库连接、演示公司 ID 和初始化状态。");
    process.exitCode = 1;
  } finally {
    await client.end();
  }
}
