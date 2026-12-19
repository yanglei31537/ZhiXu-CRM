export type CatalogEntity = "products" | "suppliers" | "categories" | "brands";
export type CatalogCriterion = { key: string; values: string[]; empty: boolean };
export const customEntity: Record<CatalogEntity, string> = {
  products: "product", suppliers: "supplier", categories: "product_category", brands: "product_brand",
};
const identity = [{ key: "name", label: "名称" }, { key: "code", label: "编码" }];
export const catalogFields: Record<CatalogEntity, { key:string; label:string }[]> = {
  products: [
    { key: "brand", label: "品牌" }, { key: "category", label: "分类" },
    { key: "specification", label: "规格" }, { key: "model", label: "型号" }, { key: "unit", label: "单位" },
    { key: "taxRate", label: "税率" }, ...identity,
  ],
  suppliers: [
    { key: "purchasingDepartment", label: "采购部门" }, { key: "purchaserName", label: "采购员" },
    { key: "settlementMethod", label: "结算方式" }, ...identity,
  ],
  brands: identity, categories: [{ key: "parent", label: "上级分类" }, ...identity],
};

// Do not surface lists of personal credentials, account identifiers or secrets.
export function isFilterableField(key: string, label: string) {
  const privateField = /password|passwd|secret|token|api[_-]?key|credential|authorization|bank[_-]?account|id[_-]?card|密码|密钥|授权码|银行账号|身份证/i;
  return !privateField.test(key) && !privateField.test(label);
}
