import { productHierarchy } from "./product-hierarchy.mjs";
import { add, key, type Prepared } from "./migration-workspace-model";

/** Generic uploads have no declared tree format. Flag possible parents for
 * review rather than changing the destination type or creating a category. */
export function reviewMigrationProductHierarchy(selected: readonly Prepared[], projectRows: readonly Prepared[]) {
  const creating = selected.filter(p => p.entity === "product" && p.decision === "create");
  if (!creating.length) return;
  // Include already committed children and unselected sheets. Code length
  // follows the migration model, even for rows not normalized in this pass.
  const codes: string[] = [];
  for (const p of projectRows) {
    if (p.entity !== "product" || p.decision === "skip") continue;
    const code = key(p.normalized.code);
    if (code.length <= 100) codes.push(code);
  }
  const parents = productHierarchy(codes);
  for (const p of creating) {
    if (parents.has(key(p.normalized.code))) {
      add(p, "code", "项目中存在以此编码和英文句点开头的下级编码。请核对是否为分类。若为分类，请跳过该行并从商品分类导入。若为商品，请更正编码或显式复用已有商品。", "migration_product_category_review");
    }
  }
}
