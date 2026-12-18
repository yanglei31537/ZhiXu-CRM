import { constants } from "node:fs";
import { access, statfs } from "node:fs/promises";
import { ensureDatabase } from "../db/runtime";

type CompanyCounts = {
  customers: number;
  products: number;
  orders: number;
  pendingReviews: number;
  customersToReview: number;
};

export type LocalMaintenance = {
  checkedAt: string;
  db: { ok: boolean; version: string | null; latencyMs: number | null; bytes: number | null };
  storage: { writable: boolean | null; freeBytes: number | null };
  company: CompanyCounts | null;
};

// One snapshot for all counts. Follow the customer and product pages' default
// archive filter and the same tax-number review status used by the dashboard.
const COUNTS = `SELECT COUNT(*) AS customers,
    COUNT(*) FILTER (WHERE status='needs_update') AS "customersToReview",
    (SELECT COUNT(*) FROM products WHERE company_id=? AND status!='archived') AS products,
    (SELECT COUNT(*) FROM orders WHERE company_id=?) AS orders,
    (SELECT COUNT(*) FROM review_tasks WHERE company_id=? AND status='pending') AS "pendingReviews"
  FROM customers WHERE company_id=? AND status!='archived'`;

// Bound the caller's wait, including pool initialization. The existing pool
// still enforces its own statement timeout. Never mutate pooled session state.
async function probe<T>(deadline: number, run: () => Promise<T>): Promise<T | null> {
  const remaining = Math.ceil(deadline - performance.now());
  if (remaining <= 0) return null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      run(),
      new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), remaining); }),
    ]);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function integer(value: unknown): number | null {
  const n = typeof value === "string" && /^\d+$/.test(value) ? Number(value) : value;
  return typeof n === "number" && Number.isSafeInteger(n) && n >= 0 ? n : null;
}

async function inspectDatabase(companyId: number, deadline: number) {
  const database = await probe(deadline, ensureDatabase);
  if (!database) return { db: { ok: false, version: null, latencyMs: null, bytes: null }, company: null };
  const [ping, bytes, company] = await Promise.all([
    probe(deadline, async () => {
      const start = performance.now();
      const row = await database.prepare("SELECT current_setting('server_version') AS version").first<{ version: string }>();
      const version = row?.version.match(/^\d+(?:\.\d+){0,2}/)?.[0];
      return version ? { version, latencyMs: Math.round(performance.now() - start) } : null;
    }),
    probe(deadline, async () => {
      const row = await database.prepare("SELECT pg_database_size(current_database()) AS bytes").first<{ bytes: number }>();
      return integer(row?.bytes);
    }),
    probe(deadline, async () => {
      const row = await database.prepare(COUNTS).bind(companyId, companyId, companyId, companyId).first<CompanyCounts>();
      if (!row) return null;
      const customers = integer(row.customers), products = integer(row.products), orders = integer(row.orders);
      const pendingReviews = integer(row.pendingReviews), customersToReview = integer(row.customersToReview);
      if (customers === null || products === null || orders === null || pendingReviews === null || customersToReview === null) return null;
      return { customers, products, orders, pendingReviews, customersToReview };
    }),
  ]);
  return { db: { ok: !!ping, version: ping?.version ?? null, latencyMs: ping?.latencyMs ?? null, bytes }, company };
}

async function inspectStorage(deadline: number) {
  const root = process.env.LOCAL_STORAGE_PATH?.trim();
  if (!root || /^[\\/]{2}/.test(root)) return { writable: null, freeBytes: null };
  const [writable, freeBytes] = await Promise.all([
    probe(deadline, async () => {
      try {
        await access(root, constants.W_OK);
        return true;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        return code && ["EACCES", "EPERM", "EROFS", "ENOENT", "ENOTDIR"].includes(code) ? false : null;
      }
    }),
    probe(deadline, async () => {
      const { bavail, bsize } = await statfs(root);
      return integer(bavail * bsize);
    }),
  ]);
  return { writable, freeBytes };
}

export async function collectLocalMaintenance(companyId: number): Promise<LocalMaintenance> {
  if (!Number.isSafeInteger(companyId) || companyId <= 0) throw new RangeError("公司编号无效");
  const deadline = performance.now() + 3_000;
  const [database, storage] = await Promise.all([inspectDatabase(companyId, deadline), inspectStorage(deadline)]);
  return { checkedAt: new Date().toISOString(), ...database, storage };
}
