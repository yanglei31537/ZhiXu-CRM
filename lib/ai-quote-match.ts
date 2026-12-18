import type { PostgresDatabase } from "../db/postgres-compat";
import type { AiBusinessDraft, AiDraftFields } from "./ai-assistant-types";
import type { getQuotations } from "./quotation-service";
import type { WarehouseLine } from "./warehouse-workbench-model";
import { quotationLine, quotationRate, quotationTotals } from "./quotation-input";

type Options = Awaited<ReturnType<typeof getQuotations>>["options"];
type Product = Options["products"][number];
type Customer = Options["customers"][number];
type Lines = NonNullable<AiBusinessDraft["lines"]>;

/** Resolve only the original extraction. A manually edited order or a saved empty list wins. */
export async function matchQuoteProducts(db: PostgresDatabase, companyId: number, draft: AiBusinessDraft): Promise<AiBusinessDraft> {
  const source = draft.fields.lines;
  if (draft.kind !== "quotations.create" || draft.status !== "draft" || draft.lines || !source?.length) return draft;
  const terms = [...new Set(source.map(item => item.product.trim()).filter(Boolean))];
  // UNION collapses code=name for one SKU, but leaves collisions across different SKUs ambiguous.
  const hits = terms.length ? (await db.prepare(
    "WITH wanted AS (SELECT jsonb_array_elements_text(?::jsonb) AS term), matches AS (" +
      "SELECT w.term,p.id FROM wanted w JOIN products p ON p.code=w.term WHERE p.company_id=? AND p.status='active' UNION " +
      "SELECT w.term,p.id FROM wanted w JOIN products p ON p.name=w.term WHERE p.company_id=? AND p.status='active'" +
    ") SELECT term,MIN(id) AS id FROM matches GROUP BY term HAVING COUNT(*)=1"
  ).bind(JSON.stringify(terms), companyId, companyId).all<{ term: string; id: number }>()).results : [];
  const ids = new Map(hits.map(hit => [hit.term, Number(hit.id)]));
  return { ...draft, lines: source.map(line => ({
    id: ids.get(line.product.trim()) ?? 0, quantity: line.quantity, unitPrice: line.unitPrice ?? "", batchNumber: "",
  })) };
}

/** Rehydrate choices outside the first page using the same visibility rules as getQuotations. */
export async function includeQuoteSelections(db: PostgresDatabase, companyId: number, draft: AiBusinessDraft,
  options: Options = { customers: [], products: [], opportunities: [], units: [] }): Promise<Options> {
  if (draft.kind !== "quotations.create" || draft.status !== "draft") return options;
  const loaded = new Set(options.products.map(p => p.id));
  const missing = [...new Set(draft.lines?.map(line => line.id).filter(id => id > 0 && !loaded.has(id)))];
  let { products, customers } = options;
  if (missing.length) {
    const rows = await db.prepare(
      "SELECT id,code,name,COALESCE(specification,'') AS specification,unit,tax_rate::text AS \"taxRate\" " +
      "FROM products WHERE company_id=? AND status='active' AND id IN " +
      "(SELECT value::integer FROM jsonb_array_elements_text(?::jsonb)) ORDER BY code,id"
    ).bind(companyId, JSON.stringify(missing)).all<Product>();
    // The first count entries must remain the exact page, including its exact-code ranking.
    products = options.productPage ? [...products, ...rows.results] : [...rows.results, ...products];
  }
  if (draft.customerId && !customers.some(c => c.id === draft.customerId)) {
    const customer = await db.prepare(
      "SELECT c.id,c.code,c.name FROM customers c JOIN customer_groups g ON g.id=c.customer_group_id AND g.company_id=c.company_id " +
      "WHERE c.company_id=? AND c.id=? AND c.status!='archived' AND g.status!='archived'"
    ).bind(companyId, draft.customerId).first<Customer>();
    if (customer) customers = [customer, ...customers];
  }
  return { ...options, products, customers };
}

/** Keep only live unsaved picks that the server cannot yet know about. Saved picks
 * are rehydrated on the server, so their absence here means they are no longer eligible. */
export function mergeQuoteCandidates<T extends { id: number }>(
  incoming: T[], previous: T[], current: Lines, saved: Lines = [],
) {
  const keep = new Set(current.map(line => line.id));
  for (const line of saved) keep.delete(line.id);
  for (const item of incoming) keep.delete(item.id);
  return [...incoming, ...previous.filter(item => keep.has(item.id))];
}

/** Require a one-to-one match in both directions. Duplicate source lines must stay empty. */
export function matchWarehouseLines(targets: WarehouseLine[], extracted: AiDraftFields["lines"] = []): Lines {
  const matches = (target: WarehouseLine, product: string) => !!product && (target.productCode === product || target.productName === product);
  return targets.map(target => {
    const candidates = extracted.filter(line => matches(target, line.product));
    const only = candidates.length === 1 && targets.filter(item => matches(item, candidates[0].product)).length === 1
      ? candidates[0] : null;
    return { id: target.id, quantity: only?.quantity ?? "", batchNumber: only?.batchNumber ?? "" };
  });
}

/** Same scaled-decimal rounding as quotation posting. Never display a partial total. */
export function quotePreview(lines: Lines, rate?: string) {
  if (!lines.length) return { error: "请添加报价商品" };
  if (!rate?.trim()) return { error: "请填写税率" };
  let row = "";
  try {
    quotationRate(rate);
    const amounts = lines.map((line, index) => {
      row = "第 " + (index + 1) + " 行 · ";
      if (!line.quantity.trim() || !line.unitPrice?.trim()) throw new Error("请补齐数量和含税单价");
      return quotationLine(line.quantity, line.unitPrice, rate);
    });
    row = "";
    return { amounts, totals: quotationTotals(amounts) };
  } catch (error) {
    return { error: row + (error instanceof Error ? error.message : "请核对报价数据") };
  }
}
