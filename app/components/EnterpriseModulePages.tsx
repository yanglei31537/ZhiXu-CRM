"use client";
import ModalLayer from "./ModalLayer";
import EmployeeAccountDialog from "./EmployeeAccountDialog";

import {
  AlertCircle,
  ArrowDown,
  ArrowUp,
  ChevronLeft,
  ChevronRight,
  CheckCircle2,
  Database,
  FolderTree,
  Pencil,
  PackageCheck,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Settings2,
  Trash2,
  UploadCloud,
  Users,
  X,
} from "lucide-react";
import { FormEvent, ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { businessToday, isStrictCalendarDate } from "../../lib/business-date";
import { checkedInventoryAdjustmentResponse } from "../../lib/inventory-adjustment-ui";
import { notifyWorkspaceFormSaved } from "./GuardedModalLayer";
import CustomFieldValuesEditor, { customFieldInput, customValuesFromForm, useCustomFieldDefinitions, withoutCustomInputs } from "./CustomFieldValuesEditor";
import { useDialogDismissGuard } from "./useDialogDismissGuard";
import InventoryLedgerTable from "./InventoryLedgerTable";

type ModuleProps = { companyId: number };
type Feedback = { tone: "success" | "error"; message: string } | null;
type MasterRecord = { id: number; revision: number; code: string; name: string; status: string; customValues: Record<string, unknown> };
type Product = MasterRecord & { specification: string; model: string; barcode: string; unit: string; taxRate: number; categoryId: number | null; brandId: number | null; primarySupplierId: number | null; categoryName: string; brandName: string; supplierName: string; externalCodes: { sourceSystem: string; externalCode: string }[] };
type ProductCategory = MasterRecord & { parentId: number | null; parentName: string };
type ProductBrand = MasterRecord;
type Supplier = MasterRecord & { shortName: string; taxNumber: string; contactName: string; phone: string; address: string; bankName: string; purchasingDepartment: string; purchaserName: string; settlementMethod: string };
type ProductsPayload = { products: Product[]; categories: ProductCategory[]; brands: ProductBrand[]; suppliers: Supplier[] };
type PagePagination = { entity: string; page: number; pageSize: number; total: number; totalPages?: number; q?: string };
type ProductsResponse = Partial<ProductsPayload> & { pagination?: PagePagination };
type Department = { id: number; parentId: number | null; code: string; name: string; parentName: string; managerName: string; status: string; sortOrder: number; revision: number; customValues: Record<string, unknown> };
type Employee = { id: number; employeeCode: string; name: string; departmentId: number | null; departmentName: string; managerName: string; jobTitle: string; email: string; phone: string; linkedUsername: string; permissionReviewStatus: string; status: string; employmentStatus: string; hireDate: string; leaveDate: string; revision: number; customValues: Record<string, unknown> };
type EmployeeField = { id: number; fieldKey: string; label: string; dataType: string; required: boolean; searchable: boolean; options: unknown[]; validation: Record<string, unknown>; sortOrder: number; revision: number };
type OrganizationPayload = {
  departments: Department[];
  employees: Employee[];
  employeeFields: EmployeeField[];
  permissionReviewCount: number;
  pagination: { page: number; pageSize: number; total: number; totalPages: number };
};
type WarehouseRow = { id: number; code: string; name: string; warehouseType: string; batchManaged: boolean; address: string; status: string; revision: number; customValues: Record<string, unknown> };
type BalanceRow = { id: number; warehouseId: number; warehouseCode: string; warehouseName: string; productId: number; productCode: string; productName: string; batchNumber: string; quantity: string; availableQuantity: string; unit: string; updatedAt: string };
type MovementRow = { id: number; documentNumber: string; movementType: string; businessDate: string; warehouseName: string; productCode: string; productName: string; batchNumber: string; quantityDelta: string; unitCost: string; actor: string };
type InventoryProduct = { id: number; code: string; name: string; unit: string };
type InventoryPayload = { warehouses: WarehouseRow[]; balances: BalanceRow[]; movements: MovementRow[]; products: InventoryProduct[] };
type MigrationProject = { id: string; name: string; sourceProvider: string; status: string; fileCount: number; recordCount: number; issueCount: number; createdByName: string; createdAt: string; updatedAt?: string; revision?: number };
type MigrationsPayload = { projects: MigrationProject[]; supportedEntityTypes: Array<{ key: string; label: string }>; supportedModuleTypes: string[]; uploadCapabilities: { directLargeFileUpload: boolean; resumableUpload: boolean; backgroundWorkerCommit: boolean } };
type MigrationFile = { id: string; sourceDocumentId: string; module: string; fileFormat: string; fileHash: string; status: string; sortOrder: number; mapping: { analysis?: { state?: string; provider?: string; model?: string; error?: string } }; originalName: string; contentType: string; size: number; createdAt: string; updatedAt: string };
type MigrationIssue = { id: number; recordId: number | null; fileId: string | null; severity: string; code: string; field: string | null; message: string; status: string; resolution: Record<string, unknown>; sourceSheet: string | null; sourceRowNumber: number | null; resolvedAt: string | null; createdAt: string };
type MigrationDetailPayload = {
  project: { id: string; name: string; sourceProvider: string; status: string; mappingSchemaVersion: number; summary: Record<string, unknown>; revision: number; fileCount: number; recordCount: number; openIssueCount: number; createdByName: string; createdAt: string; updatedAt: string; committedAt: string | null };
  files: MigrationFile[];
  issues: MigrationIssue[];
  capabilities: { directUpload: boolean; directUploadMaxBytes: number; resumableUpload: boolean; tenGigabyteUpload: boolean; durableExternalWorker: boolean; commitImplemented: boolean; note: string };
};
type CustomField = { id: number; entityType: string; fieldKey: string; label: string; dataType: string; required: boolean; searchable: boolean; aiAliases: string[]; status: string; revision: number; sortOrder: number };

async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, { credentials: "same-origin", cache: "no-store", ...init });
  const payload = await response.json().catch(() => ({})) as T & { error?: string };
  if (!response.ok) throw new Error(payload.error || `请求失败（${response.status}）`);
  return payload;
}

function ModuleTitle({ eyebrow, title, action }: { eyebrow: string; title: string; action?: ReactNode }) {
  return <div className="section-heading"><div><span className="eyebrow">{eyebrow}</span><h1>{title}</h1></div>{action && <div className="section-action">{action}</div>}</div>;
}

function Tabs<T extends string>({ value, onChange, items }: { value: T; onChange: (next: T) => void; items: Array<{ key: T; label: string; count?: number }> }) {
  return <nav className="customer-workspace-tabs" aria-label="模块二级导航">{items.map(item => <button type="button" key={item.key} aria-current={value === item.key ? "page" : undefined} className={value === item.key ? "active" : ""} onClick={() => onChange(item.key)}>{item.label}{item.count !== undefined && <span>{item.count.toLocaleString("zh-CN")}</span>}</button>)}</nav>;
}

function LoadState({ loading, error, onRetry }: { loading: boolean; error: string; onRetry: () => void }) {
  if (loading) return <article className="panel empty-analysis"><span className="auth-loader" /><strong>正在加载业务数据...</strong></article>;
  if (error) return <article className="panel empty-analysis"><AlertCircle size={30} /><strong>数据加载失败</strong><p>{error}</p><button className="icon-text-btn" onClick={onRetry}><RefreshCw size={15} />重新加载</button></article>;
  return null;
}

function FeedbackBanner({ value }: { value: Feedback }) {
  if (!value) return null;
  return value.tone === "success"
    ? <div className="success-banner large"><CheckCircle2 size={20} /><div><strong>{value.message}</strong></div></div>
    : <p className="form-error" role="alert">{value.message}</p>;
}

function Dialog({ title, onClose, children, size = "wide", busy = false }: { title: string; onClose: () => void; children: ReactNode; size?: "wide" | "large"; busy?: boolean }) {
  const guard = useDialogDismissGuard({ busy, onClose });
  return <ModalLayer className="modal-layer" role="dialog" aria-modal="true" aria-label={title} {...guard.captureProps} onKeyDown={event => { if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); guard.requestClose(); } }}><button className="modal-backdrop" aria-label="关闭" onClick={guard.requestClose} /><div className={`modal-card modal-${size}`}><div className="panel-title"><div><h2>{title}</h2></div><button type="button" className="icon-only" aria-label="关闭" onClick={guard.requestClose}><X size={19} /></button></div>{children}</div></ModalLayer>;
}

function useDeferredLoad(load: () => void | Promise<void>) {
  useEffect(() => {
    const timer = window.setTimeout(() => { void load(); }, 0);
    return () => window.clearTimeout(timer);
  }, [load]);
}

function EmptyRows({ text }: { text: string }) {
  return <tr><td colSpan={9}><div className="empty-queue"><Database size={24} /><strong>{text}</strong></div></td></tr>;
}

type ProductTab = "products" | "categories" | "brands" | "suppliers";
const masterCustomEntity = { products: "product", categories: "product_category", brands: "product_brand", suppliers: "supplier" };

function MasterEditDialog({ companyId, tab, record, canReadSuppliers, onClose, onSaved }: {
  companyId: number; tab: ProductTab; record: Product | ProductCategory | ProductBrand | Supplier;
  canReadSuppliers: boolean; onClose: () => void; onSaved: () => Promise<void>;
}) {
  const [saving, setSaving] = useState(false); const [error, setError] = useState("");
  const customFields = useCustomFieldDefinitions(companyId, masterCustomEntity[tab]);
  const [references, setReferences] = useState<ProductsPayload>({ products: [], categories: [], brands: [], suppliers: [] });
  const [referenceLoading, setReferenceLoading] = useState(false); const [supplierSearch, setSupplierSearch] = useState("");
  const product = record as Product; const supplier = record as Supplier; const category = record as ProductCategory;
  const [categoryId, setCategoryId] = useState(String(product.categoryId ?? ""));
  const [brandId, setBrandId] = useState(String(product.brandId ?? ""));
  const [supplierId, setSupplierId] = useState(String(product.primarySupplierId ?? ""));
  const [parentId, setParentId] = useState(String(category.parentId ?? ""));
  const loadReferences = useCallback(async () => {
    if (tab !== "products" && tab !== "categories") return;
    setReferenceLoading(true);
    try {
      const [categories, brands, suppliers] = await Promise.all([
        requestJson<ProductsResponse>(`/api/products?companyId=${companyId}&entity=categories`),
        tab === "products" ? requestJson<ProductsResponse>(`/api/products?companyId=${companyId}&entity=brands`) : Promise.resolve({} as ProductsResponse),
        tab === "products" && canReadSuppliers ? requestJson<ProductsResponse>(`/api/products?companyId=${companyId}&entity=suppliers&pageSize=50`) : Promise.resolve({} as ProductsResponse),
      ]);
      setReferences({ products: [], categories: categories.categories ?? [], brands: brands.brands ?? [], suppliers: suppliers.suppliers ?? [] });
    } catch (reason) { setError(reason instanceof Error ? reason.message : "候选资料加载失败"); }
    finally { setReferenceLoading(false); }
  }, [companyId, tab, canReadSuppliers]);
  useDeferredLoad(loadReferences);
  async function searchSuppliers() {
    setReferenceLoading(true); setError("");
    try { const result = await requestJson<ProductsResponse>(`/api/products?companyId=${companyId}&entity=suppliers&pageSize=50&q=${encodeURIComponent(supplierSearch)}`); setReferences(current => ({ ...current, suppliers: [...(result.suppliers ?? []), ...current.suppliers.filter(item => String(item.id) === supplierId && !result.suppliers?.some(candidate => candidate.id === item.id))] })); }
    catch (reason) { setError(reason instanceof Error ? reason.message : "供应商查询失败"); }
    finally { setReferenceLoading(false); }
  }
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!customFields.ready) { setError(customFields.error || "请等待自定义字段加载完成"); return; }
    setSaving(true); setError("");
    const form = new FormData(event.currentTarget);
    const body: Record<string, unknown> = { ...withoutCustomInputs(form, "master_custom_"), customValues: customValuesFromForm(form, customFields.fields, "master_custom_") };
    // Masked contact/bank values are never submitted as replacements.
    if (tab === "suppliers") { if (!body.phone) delete body.phone; if (!body.bankAccount) delete body.bankAccount; }
    try {
      await requestJson("/api/products", { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ...body, companyId, id: record.id, revision: record.revision, entity: tab === "categories" ? "category" : tab.slice(0, -1) }) });
      await onSaved(); onClose();
    } catch (reason) { setError(reason instanceof Error ? reason.message : "保存失败"); }
    finally { setSaving(false); }
  }
  return <Dialog title={`编辑${{ products: "商品", categories: "分类", brands: "品牌", suppliers: "供应商" }[tab]} · ${record.name}`} busy={saving} onClose={() => !saving && onClose()}>
    <form onSubmit={save}><fieldset disabled={saving} className="settings-fieldset"><div className="form-grid">
      <label><span>编码 *</span><input name="code" required maxLength={100} defaultValue={record.code} /></label>
      <label><span>名称 *</span><input name="name" required maxLength={tab === "products" ? 240 : tab === "suppliers" ? 200 : 160} defaultValue={record.name} /></label>
      {tab === "products" && <>
        <label><span>规格</span><input name="specification" maxLength={300} defaultValue={product.specification} /></label><label><span>型号</span><input name="model" maxLength={160} defaultValue={product.model} /></label>
        <label><span>条码</span><input name="barcode" maxLength={100} defaultValue={product.barcode} /></label><label><span>计量单位</span><input name="unit" maxLength={50} defaultValue={product.unit} /></label>
        <label><span>税率</span><input name="taxRate" type="number" min="0" max="1" step="0.000001" defaultValue={product.taxRate} required /></label>
        <label><span>商品分类</span><select name="categoryId" value={categoryId} onChange={event => setCategoryId(event.target.value)} disabled={referenceLoading}><option value="">未分类</option>{product.categoryId && !references.categories.some(item => item.id === product.categoryId) && <option value={product.categoryId}>{product.categoryName}（当前）</option>}{references.categories.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</select></label>
        <label><span>品牌</span><select name="brandId" value={brandId} onChange={event => setBrandId(event.target.value)} disabled={referenceLoading}><option value="">无</option>{product.brandId && !references.brands.some(item => item.id === product.brandId) && <option value={product.brandId}>{product.brandName}（当前）</option>}{references.brands.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</select></label>
        {canReadSuppliers && <><label className="wide"><span>搜索供应商</span><div className="button-row"><input value={supplierSearch} onChange={event => setSupplierSearch(event.target.value)} /><button type="button" className="secondary-btn" disabled={referenceLoading} onClick={() => void searchSuppliers()}>搜索</button></div></label><label><span>默认供应商</span><select name="primarySupplierId" value={supplierId} onChange={event => setSupplierId(event.target.value)} disabled={referenceLoading}><option value="">无</option>{product.primarySupplierId && !references.suppliers.some(item => item.id === product.primarySupplierId) && <option value={product.primarySupplierId}>{product.supplierName}（当前）</option>}{references.suppliers.map(item => <option key={item.id} value={item.id}>{item.code} · {item.name}</option>)}</select></label></>}
      </>}
      {tab === "categories" && <label><span>上级分类</span><select name="parentId" value={parentId} onChange={event => setParentId(event.target.value)} disabled={referenceLoading}><option value="">一级分类</option>{category.parentId && !references.categories.some(item => item.id === category.parentId) && <option value={category.parentId}>{category.parentName}（当前）</option>}{references.categories.filter(item => item.id !== record.id).map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</select></label>}
      {tab === "suppliers" && <>
        <label><span>简称</span><input name="shortName" maxLength={100} defaultValue={supplier.shortName} /></label><label><span>税号</span><input name="taxNumber" maxLength={20} defaultValue={supplier.taxNumber} /></label>
        <label><span>联系人</span><input name="contactName" maxLength={100} defaultValue={supplier.contactName} /></label><label><span>替换联系电话</span><input name="phone" maxLength={32} placeholder={`${supplier.phone || "未填写"}；留空保留`} /></label>
        <label className="wide"><span>地址</span><input name="address" maxLength={500} defaultValue={supplier.address} /></label><label><span>开户行</span><input name="bankName" maxLength={200} defaultValue={supplier.bankName} /></label>
        <label><span>替换银行账号</span><input name="bankAccount" type="password" autoComplete="new-password" maxLength={100} placeholder="留空保留原账号" /></label>
        <label><span>采购部门</span><input name="purchasingDepartment" maxLength={200} defaultValue={supplier.purchasingDepartment} /></label><label><span>采购员</span><input name="purchaserName" maxLength={100} defaultValue={supplier.purchaserName} /></label><label><span>结算方式</span><input name="settlementMethod" maxLength={100} defaultValue={supplier.settlementMethod} /></label>
      </>}
      <label><span>状态</span><select name="status" defaultValue={record.status}><option value="active">启用</option><option value="archived">归档（保留历史）</option></select></label>
      <label className="wide"><span>修改原因 *</span><textarea name="reason" required maxLength={500} rows={2} placeholder="填写修改、归档或恢复原因" /></label>
    </div><CustomFieldValuesEditor {...customFields} onRetry={customFields.retry} values={record.customValues} prefix="master_custom_" /></fieldset>{error && <p className="form-error" role="alert">{error}</p>}<div className="review-actions"><button type="button" data-dialog-dismiss className="secondary-btn" disabled={saving} onClick={onClose}>取消</button><button className="primary-btn" disabled={saving || referenceLoading || !customFields.ready}>{saving ? "保存中..." : "保存并记录变更"}</button></div></form>
  </Dialog>;
}

function matchedExternalCode(product: Product, query?: string) {
  if (!query) return null;
  const term = query.toLowerCase();
  const matches = product.externalCodes?.filter(item => item.externalCode.toLowerCase().includes(term));
  if (!matches?.length) return null;
  const best = matches.find(item => item.externalCode.toLowerCase() === term) ?? matches[0];
  const sources = matches.map(item => `${item.sourceSystem} · ${item.externalCode}`).join("\n");
  return <small className="block-small" title={sources}>
    外部编码 {best.externalCode} · {best.sourceSystem}{matches.length > 1 ? ` 等 ${matches.length} 项` : ""}
  </small>;
}

export function ProductsPage({ companyId, canReadProducts, canWriteProducts, canReadSuppliers, canWriteSuppliers, view }: ModuleProps & {
  canReadProducts: boolean; canWriteProducts: boolean; canReadSuppliers: boolean; canWriteSuppliers: boolean; view?: "products" | "suppliers";
}) {
  const [tab, setTab] = useState<ProductTab>(view === "suppliers" ? "suppliers" : canReadProducts ? "products" : "suppliers");
  const [data, setData] = useState<ProductsPayload>({ products: [], categories: [], brands: [], suppliers: [] });
  const [totals, setTotals] = useState<Partial<Record<ProductTab, number>>>({});
  const listRequest = useRef(0);
  const [pagination, setPagination] = useState<PagePagination>({ entity: canReadProducts ? "products" : "suppliers", page: 1, pageSize: 100, total: 0, totalPages: 0 });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [queryInput, setQueryInput] = useState("");
  const [query, setQuery] = useState("");
  const [page, setPage] = useState(1);
  const [showForm, setShowForm] = useState(false);
  const customFields = useCustomFieldDefinitions(companyId, masterCustomEntity[tab], showForm);
  const [saving, setSaving] = useState(false);
  const [referenceLoading, setReferenceLoading] = useState(false);
  const [supplierQuery, setSupplierQuery] = useState("");
  const [feedback, setFeedback] = useState<Feedback>(null);
  const [editingRecord, setEditingRecord] = useState<Product | ProductCategory | ProductBrand | Supplier | null>(null);
  const [includeArchived, setIncludeArchived] = useState(false);

  const load = useCallback(async () => {
    const request = ++listRequest.current;
    setLoading(true); setError("");
    try {
      const params = new URLSearchParams({ companyId: String(companyId), entity: tab });
      if (includeArchived) params.set("includeArchived", "1");
      if (tab === "products" || tab === "suppliers") {
        params.set("page", String(page)); params.set("pageSize", "100");
        if (query) params.set("q", query);
      }
      const payload = await requestJson<ProductsResponse>(`/api/products?${params.toString()}`);
      if (request !== listRequest.current) return;
      if (tab === "products") setData(current => ({ ...current, products: payload.products ?? [] }));
      if (tab === "categories") setData(current => ({ ...current, categories: payload.categories ?? [] }));
      if (tab === "brands") setData(current => ({ ...current, brands: payload.brands ?? [] }));
      if (tab === "suppliers") setData(current => ({ ...current, suppliers: payload.suppliers ?? [] }));
      const total = payload.pagination?.total ?? (tab === "products" ? payload.products?.length : tab === "suppliers" ? payload.suppliers?.length : tab === "categories" ? payload.categories?.length : payload.brands?.length) ?? 0;
      if (!query) setTotals(current => ({ ...current, [tab]: total }));
      setPagination(payload.pagination ?? { entity: tab, page: 1, pageSize: total || 1, total, totalPages: total ? 1 : 0 });
    }
    catch (reason) { if (request === listRequest.current) setError(reason instanceof Error ? reason.message : "商品资料加载失败"); }
    finally { if (request === listRequest.current) setLoading(false); }
  }, [companyId, page, query, tab, includeArchived]);
  useDeferredLoad(load);

  useEffect(() => {
    if (tab !== "products" && tab !== "suppliers") return;
    const timer = window.setTimeout(() => { setPage(1); setQuery(queryInput.trim()); }, 350);
    return () => window.clearTimeout(timer);
  }, [queryInput, tab]);

  function changeTab(next: ProductTab) {
    setTab(next); setPage(1); setQuery(""); setQueryInput(""); setFeedback(null);
  }

  async function openCreateForm() {
    setFeedback(null); setShowForm(true);
    if (tab !== "products") return;
    setReferenceLoading(true); setSupplierQuery("");
    try {
      const [categoryPayload, brandPayload, supplierPayload] = await Promise.all([
        requestJson<ProductsResponse>(`/api/products?companyId=${companyId}&entity=categories`),
        requestJson<ProductsResponse>(`/api/products?companyId=${companyId}&entity=brands`),
        canReadSuppliers
          ? requestJson<ProductsResponse>(`/api/products?companyId=${companyId}&entity=suppliers&page=1&pageSize=50`)
          : Promise.resolve({} as ProductsResponse),
      ]);
      setData(current => ({ ...current, categories: categoryPayload.categories ?? [], brands: brandPayload.brands ?? [], suppliers: supplierPayload.suppliers ?? [] }));
    } catch (reason) {
      setFeedback({ tone: "error", message: reason instanceof Error ? reason.message : "商品表单候选项加载失败" });
    } finally { setReferenceLoading(false); }
  }

  async function searchSupplierCandidates() {
    if (!canReadSuppliers) return;
    setReferenceLoading(true);
    try {
      const params = new URLSearchParams({ companyId: String(companyId), entity: "suppliers", page: "1", pageSize: "50" });
      if (supplierQuery.trim()) params.set("q", supplierQuery.trim());
      const payload = await requestJson<ProductsResponse>(`/api/products?${params.toString()}`);
      setData(current => ({ ...current, suppliers: payload.suppliers ?? [] }));
    } catch (reason) {
      setFeedback({ tone: "error", message: reason instanceof Error ? reason.message : "供应商候选项加载失败" });
    } finally { setReferenceLoading(false); }
  }

  async function createRecord(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!customFields.ready) { setFeedback({ tone: "error", message: customFields.error || "请等待自定义字段加载完成" }); return; }
    setSaving(true); setFeedback(null);
    const form = new FormData(event.currentTarget);
    const entity = String(form.get("entity") || tab.slice(0, -1));
    const body = { ...withoutCustomInputs(form, "master_custom_"), customValues: customValuesFromForm(form, customFields.fields, "master_custom_") };
    try {
      await requestJson("/api/products", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ companyId, entity, ...body }) });
      setShowForm(false); setFeedback({ tone: "success", message: "主数据已保存" }); await load();
    } catch (reason) { setFeedback({ tone: "error", message: reason instanceof Error ? reason.message : "保存失败" }); }
    finally { setSaving(false); }
  }

  const tabs: Array<{ key: ProductTab; label: string; count?: number }> = [
    ...(canReadProducts && view !== "suppliers" ? [
      { key: "products" as const, label: "商品档案", count: totals.products },
      { key: "categories" as const, label: "商品分类", count: totals.categories },
      { key: "brands" as const, label: "品牌", count: totals.brands },
    ] : []),
    ...(canReadSuppliers && view !== "products" ? [{ key: "suppliers" as const, label: "供应商", count: totals.suppliers }] : []),
  ];
  const titleByTab = { products: "新建商品", categories: "新建商品分类", brands: "新建品牌", suppliers: "新建供应商" };
  const canWriteCurrentTab = tab === "suppliers" ? canWriteSuppliers : canWriteProducts;
  const totalPages = Math.max(1, pagination.totalPages ?? Math.ceil(pagination.total / Math.max(1, pagination.pageSize)));
  const pagedTab = tab === "products" || tab === "suppliers";

  const title = view === "suppliers" ? "供应商档案" : view === "products" ? "商品资料" : "商品与供应商";
  return <div className="page-stack catalog-workspace">
    <div className="catalog-title">
      <h1><span aria-hidden="true">{view === "suppliers" ? <Users size={20} /> : <PackageCheck size={21} />}</span>{title}</h1>
      {tabs.length > 1 && <Tabs value={tab} onChange={changeTab} items={tabs} />}
      {canWriteCurrentTab && <button type="button" className="primary-btn" onClick={() => void openCreateForm()}><Plus size={16} />{titleByTab[tab]}</button>}
    </div>
    <FeedbackBanner value={feedback} />
    <article className="panel catalog-panel">
      <div className="catalog-filters" data-workspace-filter="">
        {pagedTab && <label className="search-box">
          <Search size={17} aria-hidden="true" />
          <input type="search" value={queryInput} aria-label={tab === "products" ? "搜索商品" : "搜索供应商"} onChange={event => setQueryInput(event.target.value)}
            placeholder={tab === "products" ? "搜索商品编码、外部编码、名称、规格、分类或品牌" : "搜索供应商编码、名称、税号或采购员"} />
        </label>}
        <span className="catalog-result-count" role="status">{loading ? "查询中…" : !error && pagination.entity === tab ? `共 ${pagination.total.toLocaleString("zh-CN")} 条` : ""}</span>
        <label className="catalog-archive" title="可查看、编辑和恢复已归档的资料"><input type="checkbox" checked={includeArchived} onChange={event => { setIncludeArchived(event.target.checked); setTotals({}); setPage(1); }} />显示已归档资料</label>
      </div>
      <LoadState loading={loading} error={error} onRetry={() => void load()} />
      {!loading && !error && <>
      {tab === "products" && <>
        <div className="data-table-wrap"><table className="data-table"><thead><tr><th>商品编码</th><th>名称 / 规格</th><th>分类</th><th>品牌</th><th>供应商</th><th>单位</th><th>税率</th><th>状态</th></tr></thead><tbody>{data.products.map(item => <tr key={item.id}><td className="mono-cell">{item.code}</td><td><strong>{canWriteCurrentTab ? <button type="button" className="button-link" title="编辑、归档或恢复" onClick={() => { setFeedback(null); setEditingRecord(item); }}>{item.name} <Pencil size={13} /></button> : item.name}</strong><small className="block-small">{item.specification || "未填写规格"}</small>{matchedExternalCode(item, pagination.q)}</td><td>{item.categoryName || "未分类"}</td><td>{item.brandName || "—"}</td><td>{item.supplierName || "—"}</td><td>{item.unit || "—"}</td><td>{Number(item.taxRate || 0) * 100}%</td><td>{item.status === "active" ? "正常" : "已归档"}</td></tr>)}{data.products.length === 0 && <EmptyRows text="暂无匹配商品" />}</tbody></table></div>
      </>}
      {tab === "categories" && <div className="data-table-wrap"><table className="data-table"><thead><tr><th>分类编码</th><th>分类名称</th><th>上级分类</th><th>状态</th></tr></thead><tbody>{data.categories.map(item => <tr key={item.id}><td className="mono-cell">{item.code}</td><td><strong>{canWriteCurrentTab ? <button type="button" className="button-link" title="编辑、归档或恢复" onClick={() => { setFeedback(null); setEditingRecord(item); }}>{item.name} <Pencil size={13} /></button> : item.name}</strong></td><td>{item.parentName || "一级分类"}</td><td>{item.status === "active" ? "正常" : "已归档"}</td></tr>)}{data.categories.length === 0 && <EmptyRows text="暂无商品分类" />}</tbody></table></div>}
      {tab === "brands" && <div className="data-table-wrap"><table className="data-table"><thead><tr><th>品牌编码</th><th>品牌名称</th><th>状态</th></tr></thead><tbody>{data.brands.map(item => <tr key={item.id}><td className="mono-cell">{item.code}</td><td><strong>{canWriteCurrentTab ? <button type="button" className="button-link" title="编辑、归档或恢复" onClick={() => { setFeedback(null); setEditingRecord(item); }}>{item.name} <Pencil size={13} /></button> : item.name}</strong></td><td>{item.status === "active" ? "正常" : "已归档"}</td></tr>)}{data.brands.length === 0 && <EmptyRows text="暂无品牌" />}</tbody></table></div>}
      {tab === "suppliers" && <div className="data-table-wrap"><table className="data-table"><thead><tr><th>供应商编码</th><th>供应商 / 简称</th><th>税号</th><th>采购员 / 部门</th><th>结算方式</th><th>联系人 / 电话</th><th>状态</th></tr></thead><tbody>{data.suppliers.map(item => <tr key={item.id}><td className="mono-cell">{item.code}</td><td><strong>{canWriteCurrentTab ? <button type="button" className="button-link" title="编辑、归档或恢复" onClick={() => { setFeedback(null); setEditingRecord(item); }}>{item.name} <Pencil size={13} /></button> : item.name}</strong><small className="block-small">{item.shortName || "未填写简称"}</small></td><td className="mono-cell">{item.taxNumber || "—"}</td><td>{item.purchaserName || "未指定"}<small className="block-small">{item.purchasingDepartment || "未分配采购部门"}</small></td><td>{item.settlementMethod || "—"}</td><td>{item.contactName || "—"}<small className="block-small">{item.phone || "—"}</small></td><td>{item.status === "active" ? "正常" : "已归档"}</td></tr>)}{data.suppliers.length === 0 && <EmptyRows text="暂无匹配供应商" />}</tbody></table></div>}
      {pagedTab && <div className="table-toolbar"><span className="muted">第 {pagination.page} / {totalPages} 页，每页最多 {pagination.pageSize} 条</span><div className="button-row"><button type="button" className="secondary-btn" disabled={pagination.page <= 1} onClick={() => setPage(current => Math.max(1, current - 1))}>上一页</button><button type="button" className="secondary-btn" disabled={pagination.page >= totalPages} onClick={() => setPage(current => current + 1)}>下一页</button></div></div>}
      </>}
    </article>
    {showForm && <Dialog title={titleByTab[tab]} busy={saving} onClose={() => setShowForm(false)}><form onSubmit={createRecord}><fieldset disabled={saving} className="settings-fieldset">
      <input type="hidden" name="entity" value={tab === "categories" ? "category" : tab === "brands" ? "brand" : tab === "suppliers" ? "supplier" : "product"} />
      <div className="form-grid"><label><span>编码 *</span><input name="code" required maxLength={100} /></label><label className="wide"><span>名称 *</span><input name="name" required maxLength={300} /></label>
        {tab === "products" && <>
          <label><span>规格型号</span><input name="specification" maxLength={300} /></label><label><span>计量单位</span><input name="unit" maxLength={50} /></label>
          <label><span>商品分类</span><select name="categoryId" disabled={referenceLoading}><option value="">未分类</option>{data.categories.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</select></label>
          <label><span>品牌</span><select name="brandId" disabled={referenceLoading}><option value="">无</option>{data.brands.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</select></label>
          {canReadSuppliers && <label className="wide"><span>搜索默认供应商</span><div className="button-row"><input value={supplierQuery} onChange={event => setSupplierQuery(event.target.value)} maxLength={120} placeholder="输入编码或名称" /><button type="button" className="secondary-btn" disabled={referenceLoading} onClick={() => void searchSupplierCandidates()}>搜索</button></div><small className="muted">每次最多显示 50 个候选，不会加载全部供应商。</small></label>}
          {canReadSuppliers && <label><span>默认供应商</span><select name="supplierId" disabled={referenceLoading}><option value="">无</option>{data.suppliers.map(item => <option key={item.id} value={item.id}>{item.code} · {item.name}</option>)}</select></label>}
          <label><span>税率</span><input name="taxRate" type="number" min="0" max="1" step="0.01" defaultValue="0.13" /></label>
        </>}
        {tab === "categories" && <label><span>上级分类</span><select name="parentId"><option value="">一级分类</option>{data.categories.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</select></label>}
        {tab === "suppliers" && <><label><span>简称</span><input name="shortName" maxLength={100} /></label><label><span>税号</span><input name="taxNumber" maxLength={30} /></label><label><span>联系人</span><input name="contactName" maxLength={100} /></label><label><span>联系电话</span><input name="phone" maxLength={50} /></label><label className="wide"><span>地址</span><input name="address" maxLength={500} /></label><label><span>采购部门</span><input name="purchasingDepartment" maxLength={150} /></label><label><span>采购员</span><input name="purchaserName" maxLength={100} /></label><label><span>结算方式</span><input name="settlementMethod" maxLength={100} placeholder="例如：月结 30 天" /></label><label><span>开户行</span><input name="bankName" maxLength={200} /></label><label className="wide"><span>银行账号（敏感）</span><input name="bankAccount" type="password" autoComplete="new-password" maxLength={100} aria-describedby="supplier-bank-account-help" placeholder="仅用于本次保存，保存后不回显" /><small className="muted" id="supplier-bank-account-help">敏感信息：输入内容仅用于本次保存，保存后不会在列表或表单中回显原值。</small></label></>}
      </div><CustomFieldValuesEditor {...customFields} onRetry={customFields.retry} prefix="master_custom_" /></fieldset>{feedback?.tone === "error" && <FeedbackBanner value={feedback} />}<div className="review-actions"><button data-dialog-dismiss type="button" className="secondary-btn" onClick={() => setShowForm(false)}>取消</button><button className="primary-btn" disabled={saving || referenceLoading || !customFields.ready}>{saving ? "正在保存..." : referenceLoading ? "正在加载候选..." : "保存"}</button></div>
    </form></Dialog>}
    {editingRecord && <MasterEditDialog companyId={companyId} tab={tab} record={editingRecord} canReadSuppliers={canReadSuppliers} onClose={() => setEditingRecord(null)} onSaved={async () => { setFeedback({ tone: "success", message: "资料已更新，历史业务快照保留" }); await load(); }} />}
  </div>;
}

type OrganizationTab = "departments" | "employees" | "permissions";

function OrganizationEditDialog({ companyId, department, employee, departments, onClose, onSaved }: {
  companyId: number; department?: Department; employee?: Employee; departments: Department[]; onClose: () => void; onSaved: () => Promise<void>;
}) {
  const [saving, setSaving] = useState(false); const [error, setError] = useState("");
  const record = department ?? employee!;
  const blockedParents = useMemo(() => {
    const blocked = new Set<number>(department ? [department.id] : []); let changed = true;
    while (changed) { changed = false; for (const item of departments) if (item.parentId && blocked.has(item.parentId) && !blocked.has(item.id)) { blocked.add(item.id); changed = true; } }
    return blocked;
  }, [department, departments]);
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); setSaving(true); setError("");
    const body: Record<string, unknown> = Object.fromEntries(new FormData(event.currentTarget));
    if (employee) { if (!body.phone) delete body.phone; if (!body.email) delete body.email; }
    try {
      await requestJson(department ? "/api/organization" : `/api/organization/employees/${record.id}`, {
        method: "PATCH", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...body, companyId, revision: record.revision, ...(department ? { entity: "department", id: department.id } : {}) }),
      });
      await onSaved(); onClose();
    } catch (reason) { setError(reason instanceof Error ? reason.message : "保存失败"); }
    finally { setSaving(false); }
  }
  return <Dialog title={`编辑${department ? "部门" : "员工"} · ${record.name}`} busy={saving} onClose={() => !saving && onClose()}><form onSubmit={save}>
    <fieldset disabled={saving} className="settings-fieldset"><div className="form-grid">
      <label><span>{department ? "部门编码" : "工号"} *</span><input name={department ? "code" : "employeeCode"} required maxLength={100} defaultValue={department?.code ?? employee?.employeeCode} /></label>
      <label><span>{department ? "部门名称" : "姓名"} *</span><input name="name" required maxLength={department ? 150 : 100} defaultValue={record.name} /></label>
      {department ? <><label><span>上级部门</span><select name="parentId" defaultValue={department.parentId ?? ""}><option value="">一级部门</option>{departments.filter(item => !blockedParents.has(item.id) && (item.status === "active" || item.id === department.parentId)).map(item => <option key={item.id} value={item.id}>{item.name}{item.status === "archived" ? "（已停用）" : ""}</option>)}</select></label><label><span>部门状态</span><select name="status" defaultValue={department.status}><option value="active">启用</option><option value="archived">停用（保留历史）</option></select></label></> : <>
        <label><span>所属部门</span><select name="departmentId" defaultValue={employee?.departmentId ?? ""}><option value="">未分配</option>{employee?.departmentId && !departments.some(item => item.id === employee.departmentId) && <option value={employee.departmentId}>{employee.departmentName || "当前部门"}</option>}{departments.filter(item => item.status === "active" || item.id === employee?.departmentId).map(item => <option key={item.id} value={item.id}>{item.name}{item.status === "archived" ? "（已停用）" : ""}</option>)}</select></label>
        <label><span>岗位</span><input name="jobTitle" maxLength={100} defaultValue={employee?.jobTitle} /></label>
        <label><span>在职状态</span><select name="employmentStatus" defaultValue={employee?.employmentStatus}><option value="active">在职</option><option value="probation">试用</option><option value="leave">离职交接</option><option value="terminated">已离职</option></select></label>
        <label><span>替换联系电话</span><input name="phone" maxLength={50} placeholder={`${employee?.phone || "未填写"}；留空保留`} /></label>
        <label><span>替换邮箱</span><input name="email" type="email" maxLength={254} placeholder={`${employee?.email || "未填写"}；留空保留`} /></label>
        <label><span>入职日期</span><input name="hireDate" type="date" defaultValue={employee?.hireDate?.slice(0, 10)} /></label><label><span>离职日期</span><input name="leaveDate" type="date" defaultValue={employee?.leaveDate?.slice(0, 10)} /></label>
        <p className="muted wide">此处只修改人事档案，不修改登录账号、账号状态或角色权限。离职员工的登录权限请另由管理员在公司成员中处理。</p>
      </>}
      <label className="wide"><span>修改原因 *</span><textarea name="reason" required maxLength={500} rows={2} /></label>
    </div></fieldset>{error && <p className="form-error" role="alert">{error}</p>}<div className="review-actions"><button type="button" data-dialog-dismiss className="secondary-btn" disabled={saving} onClick={onClose}>取消</button><button className="primary-btn" disabled={saving}>{saving ? "保存中..." : "保存并记录变更"}</button></div>
  </form></Dialog>;
}

type OrganizationDialog = "department" | "employee" | "column-settings" | "custom-field" | "rename-custom-field" | "delete-custom-field" | "employee-custom-values" | null;
type DepartmentSelection = "all" | "unassigned" | number;
type EmployeeColumn = { key: string; label: string; kind: "base" | "custom"; field?: EmployeeField };
type EmployeeColumnLayoutDraft = { hidden: string[]; order: string[]; widths: Record<string, string>; frozen: string[] };

const BASE_EMPLOYEE_COLUMNS: EmployeeColumn[] = [
  { key: "employeeCode", label: "员工编码", kind: "base" },
  { key: "name", label: "姓名", kind: "base" },
  { key: "department", label: "部门", kind: "base" },
  { key: "jobTitle", label: "岗位", kind: "base" },
  { key: "phone", label: "联系电话", kind: "base" },
  { key: "linkedUsername", label: "登录账号", kind: "base" },
  { key: "permission", label: "权限映射", kind: "base" },
  { key: "status", label: "状态", kind: "base" },
];

const DEFAULT_EMPLOYEE_COLUMN_WIDTHS: Record<string, number> = {
  employeeCode: 110, name: 130, department: 150, jobTitle: 140, phone: 130,
  linkedUsername: 120, permission: 115, status: 90,
};
const MAX_FROZEN_COLUMNS_WIDTH = 420;

function normalizedColumnWidth(key: string, widths: Record<string, number>) {
  const value = Number(widths[key] ?? DEFAULT_EMPLOYEE_COLUMN_WIDTHS[key] ?? 130);
  return Math.max(70, Math.min(360, Number.isFinite(value) ? Math.round(value) : 130));
}

function employeeColumnText(employee: Employee, column: EmployeeColumn) {
  if (column.key === "employeeCode") return employee.employeeCode;
  if (column.key === "name") return employee.name;
  if (column.key === "department") return employee.departmentName || "未分配";
  if (column.key === "jobTitle") return employee.jobTitle || "—";
  if (column.key === "phone") return employee.phone || "—";
  if (column.key === "linkedUsername") return employee.linkedUsername || "未开通";
  if (column.key === "permission") return employee.permissionReviewStatus === "pending" ? "待管理员确认" : "已确认";
  if (column.key === "status") return employee.status === "active" ? "在职" : employee.status === "probation" ? "试用" : employee.status === "leave" ? "离职交接" : "已离职";
  return column.field ? displayCustomValue(column.field, employee.customValues[column.field.fieldKey]) : "—";
}

function flattenedDepartments(departments: Department[]) {
  const byParent = new Map<number | null, Department[]>();
  const ids = new Set(departments.map(item => item.id));
  for (const department of departments) {
    const parentId = department.parentId !== null && ids.has(department.parentId) ? department.parentId : null;
    byParent.set(parentId, [...(byParent.get(parentId) ?? []), department]);
  }
  for (const children of byParent.values()) children.sort((a, b) => a.sortOrder - b.sortOrder || a.code.localeCompare(b.code, "zh-CN") || a.id - b.id);
  const rows: Array<Department & { depth: number }> = [];
  const visited = new Set<number>();
  const visit = (parentId: number | null, depth: number) => {
    for (const department of byParent.get(parentId) ?? []) {
      if (visited.has(department.id)) continue;
      visited.add(department.id); rows.push({ ...department, depth }); visit(department.id, depth + 1);
    }
  };
  visit(null, 0);
  for (const department of departments) if (!visited.has(department.id)) rows.push({ ...department, depth: 0 });
  return rows;
}

function displayCustomValue(field: EmployeeField, value: unknown) {
  if (value === null || value === undefined || value === "") return "—";
  if (field.dataType === "boolean") return value ? "是" : "否";
  if (Array.isArray(value)) return value.map(String).join("、") || "—";
  return String(value);
}

function pageNumbers(current: number, total: number) {
  const safeTotal = Math.max(1, total);
  const start = Math.max(1, Math.min(current - 2, safeTotal - 4));
  const end = Math.min(safeTotal, start + 4);
  return Array.from({ length: end - start + 1 }, (_, index) => start + index);
}

export function OrganizationPage({ companyId, preferenceOwnerKey, canReadDepartments, canWriteDepartments, canReadEmployees, canWriteEmployees, canManageCustomFields, onManageMembers, canAssignOwner = false, view }: ModuleProps & {
  preferenceOwnerKey: string; canReadDepartments: boolean; canWriteDepartments: boolean; canReadEmployees: boolean; canWriteEmployees: boolean; canManageCustomFields: boolean; onManageMembers?: () => void; canAssignOwner?: boolean; view?: OrganizationTab;
}) {
  const [legacyTab, setTab] = useState<OrganizationTab>(canReadEmployees ? "employees" : "departments");
  const tab = view ?? legacyTab;
  const [data, setData] = useState<OrganizationPayload>({ departments: [], employees: [], employeeFields: [], permissionReviewCount: 0, pagination: { page: 1, pageSize: 20, total: 0, totalPages: 0 } });
  const [loading, setLoading] = useState(true); const [error, setError] = useState("");
  const [dialog, setDialog] = useState<OrganizationDialog>(null); const [saving, setSaving] = useState(false); const [feedback, setFeedback] = useState<Feedback>(null); const [formError, setFormError] = useState("");
  const [selectedDepartment, setSelectedDepartment] = useState<DepartmentSelection>("all");
  const [includeArchivedDepartments, setIncludeArchivedDepartments] = useState(false);
  const [editingDepartment, setEditingDepartment] = useState<Department | null>(null);
  const [editingBasicEmployee, setEditingBasicEmployee] = useState<Employee | null>(null);
  const [accountEmployee, setAccountEmployee] = useState<Employee | null>(null);
  const [includeDescendants, setIncludeDescendants] = useState(true);
  const [queryInput, setQueryInput] = useState(""); const [query, setQuery] = useState(""); const [employmentStatus, setEmploymentStatus] = useState("");
  const [page, setPage] = useState(1); const [pageSize, setPageSize] = useState(20); const [jumpPage, setJumpPage] = useState("1");
  const [hiddenColumns, setHiddenColumns] = useState<string[]>([]); const [columnOrder, setColumnOrder] = useState<string[]>([]); const [columnWidths, setColumnWidths] = useState<Record<string, number>>({}); const [frozenColumns, setFrozenColumns] = useState<string[]>([]); const [preferencesScopeKey, setPreferencesScopeKey] = useState<string | null>(null);
  const [columnDraft, setColumnDraft] = useState<EmployeeColumnLayoutDraft | null>(null); const [columnManagerNotice, setColumnManagerNotice] = useState(""); const [showArchivedFields, setShowArchivedFields] = useState(false); const [archivedFields, setArchivedFields] = useState<Array<EmployeeField & { status?: string }>>([]); const [archivedLoading, setArchivedLoading] = useState(false);
  const [editingEmployee, setEditingEmployee] = useState<Employee | null>(null); const [renamingField, setRenamingField] = useState<EmployeeField | null>(null); const [deletingField, setDeletingField] = useState<EmployeeField | null>(null); const [customFieldType, setCustomFieldType] = useState("text");
  const loadSequence = useRef(0);
  const employeeTableViewportRef = useRef<HTMLDivElement>(null); const [employeeTableViewportWidth, setEmployeeTableViewportWidth] = useState(640);
  const preferenceScope = `${companyId}:${preferenceOwnerKey}`;
  const departmentRows = useMemo(() => flattenedDepartments(data.departments), [data.departments]);
  const employeeColumns = useMemo<EmployeeColumn[]>(() => [...BASE_EMPLOYEE_COLUMNS, ...data.employeeFields.map(field => ({ key: `custom:${field.fieldKey}`, label: field.label, kind: "custom" as const, field }))], [data.employeeFields]);
  const orderedColumns = useMemo(() => {
    const byKey = new Map(employeeColumns.map(column => [column.key, column]));
    return [...columnOrder.map(key => byKey.get(key)).filter((column): column is EmployeeColumn => Boolean(column)), ...employeeColumns.filter(column => !columnOrder.includes(column.key))];
  }, [columnOrder, employeeColumns]);
  const visibleColumns = useMemo(() => orderedColumns.filter(column => column.key === "name" || !hiddenColumns.includes(column.key)), [orderedColumns, hiddenColumns]);
  const allowedFrozenWidth = Math.max(70, Math.min(MAX_FROZEN_COLUMNS_WIDTH, employeeTableViewportWidth - 94 - 120));
  const effectiveFrozenColumns = useMemo(() => {
    const result: string[] = []; let total = 0;
    for (const column of visibleColumns) {
      if (!frozenColumns.includes(column.key)) continue;
      const width = normalizedColumnWidth(column.key, columnWidths);
      if (total + width > allowedFrozenWidth) break;
      result.push(column.key); total += width;
    }
    return result;
  }, [allowedFrozenWidth, columnWidths, frozenColumns, visibleColumns]);
  const frozenColumnLeft = useMemo(() => {
    const positions: Record<string, number> = {}; let left = 0;
    visibleColumns.filter(column => effectiveFrozenColumns.includes(column.key)).forEach(column => { positions[column.key] = left; left += normalizedColumnWidth(column.key, columnWidths); });
    return positions;
  }, [columnWidths, effectiveFrozenColumns, visibleColumns]);
  const employeeTableWidth = useMemo(() => Math.max(900, visibleColumns.reduce((total, column) => total + normalizedColumnWidth(column.key, columnWidths), 0) + 94), [columnWidths, visibleColumns]);
  const draftOrderedColumns = useMemo(() => {
    if (!columnDraft) return employeeColumns;
    const byKey = new Map(employeeColumns.map(column => [column.key, column]));
    return [...columnDraft.order.map(key => byKey.get(key)).filter((column): column is EmployeeColumn => Boolean(column)), ...employeeColumns.filter(column => !columnDraft.order.includes(column.key))];
  }, [columnDraft, employeeColumns]);

  const load = useCallback(async () => {
    const requestId = ++loadSequence.current;
    setLoading(true); setError("");
    try {
      const params = new URLSearchParams({ companyId: String(companyId), page: String(page), pageSize: String(pageSize) });
      if (includeArchivedDepartments) params.set("includeArchived", "1");
      if (selectedDepartment !== "all") { params.set("departmentId", String(selectedDepartment)); params.set("includeDescendants", includeDescendants ? "1" : "0"); }
      if (query) params.set("q", query);
      if (employmentStatus) params.set("employmentStatus", employmentStatus);
      params.set("permissionReview", tab === "permissions" ? "pending" : "all");
      const payload = await requestJson<OrganizationPayload>(`/api/organization?${params.toString()}`);
      if (requestId !== loadSequence.current) return;
      setData(payload);
      if (payload.pagination.page !== page) setPage(payload.pagination.page);
      setJumpPage(String(payload.pagination.page));
    } catch (reason) { if (requestId === loadSequence.current) setError(reason instanceof Error ? reason.message : "组织人事加载失败"); }
    finally { if (requestId === loadSequence.current) setLoading(false); }
  }, [companyId, employmentStatus, includeDescendants, page, pageSize, query, selectedDepartment, tab, includeArchivedDepartments]);
  useDeferredLoad(load);

  useEffect(() => {
    const node = employeeTableViewportRef.current;
    if (!node || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(entries => { const width = Math.round(entries[0]?.contentRect.width ?? 0); if (width > 0) setEmployeeTableViewportWidth(width); });
    observer.observe(node); return () => observer.disconnect();
  }, [loading, tab]);

  useEffect(() => {
    const timer = window.setTimeout(() => { setPage(1); setQuery(queryInput.trim()); }, 300);
    return () => window.clearTimeout(timer);
  }, [queryInput]);

  useEffect(() => {
    const key = `zhixu:organization-columns:${preferenceScope}`;
    const timer = window.setTimeout(() => {
      try {
        const parsed = JSON.parse(window.localStorage.getItem(key) || "{}");
        setHiddenColumns(Array.isArray(parsed.hidden) ? parsed.hidden.filter((value: unknown) => typeof value === "string" && value !== "name") : []);
        setColumnOrder(Array.isArray(parsed.order) ? parsed.order.filter((value: unknown) => typeof value === "string") : []);
        setColumnWidths(parsed.widths && typeof parsed.widths === "object" && !Array.isArray(parsed.widths)
          ? Object.fromEntries(Object.entries(parsed.widths).filter((entry): entry is [string, number] => typeof entry[1] === "number" && Number.isFinite(entry[1]))) : {});
        setFrozenColumns(Array.isArray(parsed.frozen) ? parsed.frozen.filter((value: unknown) => typeof value === "string") : []);
      } catch { setHiddenColumns([]); setColumnOrder([]); setColumnWidths({}); setFrozenColumns([]); }
      setPreferencesScopeKey(preferenceScope);
    }, 0);
    return () => window.clearTimeout(timer);
  }, [preferenceScope]);

  useEffect(() => {
    if (preferencesScopeKey !== preferenceScope) return;
    window.localStorage.setItem(`zhixu:organization-columns:${preferenceScope}`, JSON.stringify({ hidden: hiddenColumns, order: columnOrder, widths: columnWidths, frozen: frozenColumns }));
  }, [preferencesScopeKey, preferenceScope, hiddenColumns, columnOrder, columnWidths, frozenColumns]);

  async function createRecord(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); setSaving(true); setFeedback(null); setFormError("");
    const form = new FormData(event.currentTarget); const entity = String(form.get("entity")); const body: Record<string, unknown> = Object.fromEntries(form.entries());
    for (const key of [...form.keys()]) if (key.startsWith("custom__")) delete body[key];
    if (entity === "employee") body.customValues = customValuesFromForm(form, data.employeeFields, "custom__");
    try {
      const result = await requestJson<{ department?: Department }>("/api/organization", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ companyId, ...body }) });
      if (entity === "department" && result.department) {
        const department = { ...result.department, parentName: data.departments.find(item => item.id === result.department?.parentId)?.name ?? "", managerName: result.department.managerName ?? "" };
        setData(current => ({ ...current, departments: current.departments.some(item => item.id === department.id) ? current.departments : [...current.departments, department] }));
        setSelectedDepartment(department.id);
      }
      setDialog(null); setFeedback({ tone: "success", message: entity === "department" ? "部门已新增，左侧组织树已同步" : "员工档案已保存" });
      if (entity !== "department") await load();
    }
    catch (reason) { setFormError(reason instanceof Error ? reason.message : "保存失败"); } finally { setSaving(false); }
  }

  async function createCustomField(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); setSaving(true); setFeedback(null); setFormError("");
    const form = new FormData(event.currentTarget); const options = String(form.get("options") ?? "").split(/[，,]/).map(item => item.trim()).filter(Boolean);
    try {
      const result = await requestJson<{ field: EmployeeField }>("/api/custom-fields", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({
        companyId, entityType: "employee", label: String(form.get("label") ?? ""), dataType: customFieldType,
        required: false, options: ["select", "multi_select"].includes(customFieldType) ? options : [],
      }) });
      const columnKey = `custom:${result.field.fieldKey}`;
      const fullCurrentOrder = [...draftOrderedColumns.map(column => column.key).filter(key => key !== columnKey), columnKey];
      setData(current => ({ ...current, employeeFields: current.employeeFields.some(field => field.id === result.field.id) ? current.employeeFields : [...current.employeeFields, result.field] }));
      setColumnDraft(current => current ? { ...current, order: fullCurrentOrder, hidden: current.hidden.filter(key => key !== columnKey), widths: { ...current.widths, [columnKey]: "130" } } : current);
      setDialog("column-settings"); setColumnManagerNotice(`自定义列“${result.field.label}”已添加到末尾`);
    } catch (reason) { setFormError(reason instanceof Error ? reason.message : "自定义列创建失败"); }
    finally { setSaving(false); }
  }

  async function renameCustomField(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); if (!renamingField) return; setSaving(true); setFormError(""); setFeedback(null);
    const label = String(new FormData(event.currentTarget).get("label") ?? "").trim();
    try {
      const result = await requestJson<{ field: EmployeeField }>(`/api/custom-fields/${renamingField.id}`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ companyId, revision: renamingField.revision, label }) });
      setData(current => ({ ...current, employeeFields: current.employeeFields.map(field => field.id === renamingField.id ? { ...field, ...result.field } : field) }));
      setDialog("column-settings"); setRenamingField(null); setColumnManagerNotice(`自定义列已改名为“${result.field.label}”`);
    } catch (reason) { setFormError(reason instanceof Error ? reason.message : "自定义列改名失败"); }
    finally { setSaving(false); }
  }

  async function saveEmployeeCustomValues(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); if (!editingEmployee) return; setSaving(true); setFeedback(null); setFormError("");
    const form = new FormData(event.currentTarget);
    try {
      await requestJson(`/api/organization/employees/${editingEmployee.id}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({
        companyId, revision: editingEmployee.revision, customValues: customValuesFromForm(form, data.employeeFields, "edit_custom__"),
      }) });
      setDialog(null); setEditingEmployee(null); setFeedback({ tone: "success", message: `已保存 ${editingEmployee.name} 的自定义字段` }); await load();
    } catch (reason) { setFormError(reason instanceof Error ? reason.message : "员工自定义字段保存失败"); }
    finally { setSaving(false); }
  }

  async function deleteCustomField() {
    if (!deletingField) return; setSaving(true); setFormError(""); setFeedback(null);
    try {
      const result = await requestJson<{ field: { id: number; status: string; revision: number } }>(`/api/custom-fields/${deletingField.id}`, { method: "DELETE", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ companyId, revision: deletingField.revision, reason: "管理员从员工列设置归档" }) });
      const columnKey = `custom:${deletingField.fieldKey}`;
      setData(current => ({ ...current, employeeFields: current.employeeFields.filter(field => field.id !== deletingField.id) }));
      setColumnDraft(current => current ? { ...current, order: current.order.filter(key => key !== columnKey), hidden: current.hidden.filter(key => key !== columnKey), frozen: current.frozen.filter(key => key !== columnKey), widths: Object.fromEntries(Object.entries(current.widths).filter(([key]) => key !== columnKey)) } : current);
      setArchivedFields(current => [...current.filter(field => field.id !== deletingField.id), { ...deletingField, status: "archived", revision: result.field.revision }]);
      setDialog("column-settings"); setDeletingField(null); setColumnManagerNotice(`自定义列“${deletingField.label}”已归档，历史值仍保留`);
    } catch (reason) { setFormError(reason instanceof Error ? reason.message : "自定义列归档失败"); }
    finally { setSaving(false); }
  }

  function switchTab(next: OrganizationTab) { if (view) return; setTab(next); setPage(1); setFeedback(null); }
  function chooseDepartment(next: DepartmentSelection) { setSelectedDepartment(next); setPage(1); setFeedback(null); }
  function openColumnSettings() {
    setColumnDraft({
      hidden: hiddenColumns.filter(key => key !== "name"),
      order: orderedColumns.map(column => column.key),
      widths: Object.fromEntries(orderedColumns.map(column => [column.key, String(normalizedColumnWidth(column.key, columnWidths))])),
      frozen: frozenColumns.filter(key => orderedColumns.some(column => column.key === key) && !hiddenColumns.includes(key)),
    });
    setFormError(""); setColumnManagerNotice(""); setShowArchivedFields(false); setDialog("column-settings");
    if (canManageCustomFields) void loadArchivedCustomFields();
  }
  function cancelColumnSettings() { setColumnDraft(null); setFormError(""); setColumnManagerNotice(""); setDialog(null); }
  function toggleDraftColumn(key: string) {
    if (key === "name") return;
    setColumnDraft(current => current ? current.hidden.includes(key)
      ? { ...current, hidden: current.hidden.filter(item => item !== key) }
      : { ...current, hidden: [...current.hidden, key], frozen: current.frozen.filter(item => item !== key) } : current);
  }
  function moveDraftColumn(key: string, direction: -1 | 1) {
    if (!columnDraft) return;
    const keys = draftOrderedColumns.map(column => column.key); const index = keys.indexOf(key); const nextIndex = index + direction;
    if (index < 0 || nextIndex < 0 || nextIndex >= keys.length) return;
    [keys[index], keys[nextIndex]] = [keys[nextIndex], keys[index]]; setColumnDraft(current => current ? { ...current, order: keys } : current);
  }
  function setDraftColumnWidth(key: string, value: string) { setColumnDraft(current => current ? { ...current, widths: { ...current.widths, [key]: value } } : current); }
  function validateDraftColumnWidth(key: string) {
    if (!columnDraft) return false;
    const value = Number(columnDraft.widths[key]); const column = employeeColumns.find(item => item.key === key);
    if (!columnDraft.widths[key]?.trim() || !Number.isFinite(value) || value < 70 || value > 360) { setFormError(`${column?.label ?? "当前列"}宽度必须为 70-360 像素`); return false; }
    setFormError(""); return true;
  }
  function toggleDraftFrozen(key: string) {
    if (!columnDraft || columnDraft.hidden.includes(key)) return;
    if (columnDraft.frozen.includes(key)) { setColumnDraft(current => current ? { ...current, frozen: current.frozen.filter(item => item !== key) } : current); setFormError(""); return; }
    const nextKeys = [...columnDraft.frozen, key];
    const total = nextKeys.reduce((sum, item) => {
      const value = Number(columnDraft.widths[item]); return sum + (Number.isFinite(value) ? Math.max(70, Math.min(360, value)) : 130);
    }, 0);
    if (total > allowedFrozenWidth) { setFormError(`当前表格冻结列总宽度不能超过 ${allowedFrozenWidth} 像素，请缩小列宽或减少冻结列`); return; }
    setColumnDraft(current => current ? { ...current, frozen: nextKeys } : current); setFormError("");
  }
  function resetColumnLayoutDraft() {
    setColumnDraft({ hidden: [], order: employeeColumns.map(column => column.key), widths: Object.fromEntries(employeeColumns.map(column => [column.key, String(DEFAULT_EMPLOYEE_COLUMN_WIDTHS[column.key] ?? 130)])), frozen: [] });
    setFormError(""); setColumnManagerNotice("");
  }
  function commitColumnLayout() {
    if (!columnDraft) return;
    const keys = employeeColumns.map(column => column.key); const completeOrder = [...columnDraft.order.filter((key, index) => keys.includes(key) && columnDraft.order.indexOf(key) === index), ...keys.filter(key => !columnDraft.order.includes(key))];
    const widths: Record<string, number> = {};
    for (const column of employeeColumns) {
      const raw = columnDraft.widths[column.key]; const value = Number(raw);
      if (!raw?.trim() || !Number.isFinite(value) || value < 70 || value > 360) { setFormError(`${column.label}宽度必须为 70-360 像素`); return; }
      widths[column.key] = Math.round(value);
    }
    const hidden = columnDraft.hidden.filter(key => key !== "name" && keys.includes(key));
    const frozen = columnDraft.frozen.filter(key => keys.includes(key) && !hidden.includes(key));
    const frozenWidth = frozen.reduce((sum, key) => sum + widths[key], 0);
    if (frozenWidth > allowedFrozenWidth) { setFormError(`当前表格冻结列总宽度不能超过 ${allowedFrozenWidth} 像素`); return; }
    setHiddenColumns(hidden); setColumnOrder(completeOrder); setColumnWidths(widths); setFrozenColumns(frozen);
    setColumnDraft(null); setDialog(null); setFormError(""); setColumnManagerNotice(""); setFeedback({ tone: "success", message: "员工表格列设置已保存" });
  }
  async function loadArchivedCustomFields() {
    setArchivedLoading(true);
    try {
      const payload = await requestJson<{ fields: Array<EmployeeField & { entityType?: string; status?: string }> }>(`/api/custom-fields?companyId=${companyId}&entityType=employee&includeArchived=1`);
      setArchivedFields(payload.fields.filter(field => field.status === "archived"));
    } catch (reason) { setFormError(reason instanceof Error ? reason.message : "已归档字段加载失败"); }
    finally { setArchivedLoading(false); }
  }
  async function restoreCustomField(field: EmployeeField) {
    setSaving(true); setFormError("");
    try {
      const result = await requestJson<{ field: EmployeeField }>(`/api/custom-fields/${field.id}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ companyId, revision: field.revision, action: "restore", reason: "管理员从员工列设置恢复" }) });
      const columnKey = `custom:${result.field.fieldKey}`;
      setData(current => ({ ...current, employeeFields: current.employeeFields.some(item => item.id === result.field.id) ? current.employeeFields : [...current.employeeFields, result.field] }));
      setArchivedFields(current => current.filter(item => item.id !== field.id));
      setColumnDraft(current => current ? { ...current, order: [...current.order.filter(key => key !== columnKey), columnKey], hidden: current.hidden.filter(key => key !== columnKey), widths: { ...current.widths, [columnKey]: current.widths[columnKey] || "130" } } : current);
      setColumnManagerNotice(`自定义列“${result.field.label}”已恢复，历史值已重新显示`);
    } catch (reason) { setFormError(reason instanceof Error ? reason.message : "自定义列恢复失败"); }
    finally { setSaving(false); }
  }
  function returnToColumnSettings() {
    setRenamingField(null); setDeletingField(null); setFormError(""); setDialog(columnDraft ? "column-settings" : null);
  }
  function goToPage(next: number) { const total = Math.max(1, data.pagination.totalPages); setPage(Math.max(1, Math.min(next, total))); }
  function submitJumpPage(event: FormEvent<HTMLFormElement>) { event.preventDefault(); goToPage(Number(jumpPage) || 1); }

  const tabs: Array<{ key: OrganizationTab; label: string; count: number }> = [
    ...(canReadDepartments ? [{ key: "departments" as const, label: "本公司部门", count: data.departments.length }] : []),
    ...(canReadEmployees ? [
      { key: "employees" as const, label: "员工档案", count: data.pagination.total },
      { key: "permissions" as const, label: "权限待确认", count: data.permissionReviewCount },
    ] : []),
  ];
  const canWriteCurrentTab = tab === "departments" ? canWriteDepartments : tab === "employees" ? canWriteEmployees : false;
  const selectedDepartmentName = selectedDepartment === "all" ? "全部员工" : selectedDepartment === "unassigned" ? "未分配部门" : data.departments.find(item => item.id === selectedDepartment)?.name || "当前部门";
  const departmentTableRows = selectedDepartment === "all" ? departmentRows : typeof selectedDepartment === "number" ? departmentRows.filter(item => item.id === selectedDepartment) : [];

  return <div className="page-stack organization-page">
    <ModuleTitle eyebrow="人事管理" title={view ? { departments: "部门档案", employees: "员工档案", permissions: "权限待确认" }[view] : "组织架构"} action={canWriteCurrentTab ? <button className="primary-btn" onClick={() => { setFeedback(null); setFormError(""); setDialog(tab === "departments" ? "department" : "employee"); }}><Plus size={16} />{tab === "departments" ? "新增部门" : "新增员工"}</button> : undefined} />
    <FeedbackBanner value={feedback} />{!view && <Tabs value={tab} onChange={switchTab} items={tabs} />}
    {tab === "permissions" && <div className="validation-box"><AlertCircle size={17} /><div><strong>仅展示原系统权限待核对记录</strong><span>员工档案与登录账号独立。管理员可在员工行点击“分配账号”，或在“账号权限”中选择预设及自定义角色。</span>{onManageMembers && <button type="button" className="button-link" onClick={onManageMembers}>前往公司成员管理</button>}</div></div>}
    {canReadDepartments && <label className="organization-descendants"><input type="checkbox" checked={includeArchivedDepartments} onChange={event => { setIncludeArchivedDepartments(event.target.checked); setSelectedDepartment("all"); setPage(1); }} />显示已停用部门（可恢复）</label>}
    <LoadState loading={loading} error={error} onRetry={() => void load()} />
    {!loading && !error && <div className="organization-workspace">
      <aside className="organization-tree-panel">
        <header><div><FolderTree size={17} /><strong>部门</strong></div>{canWriteDepartments && <button type="button" aria-label="新增部门" title="新增部门" onClick={() => { setFeedback(null); setFormError(""); setDialog("department"); }}><Plus size={16} /></button>}</header>
        <nav aria-label="部门筛选">
          <button type="button" className={selectedDepartment === "all" ? "is-selected" : ""} onClick={() => chooseDepartment("all")}><Users size={15} /><span>全部员工</span></button>
          <button type="button" className={selectedDepartment === "unassigned" ? "is-selected" : ""} onClick={() => chooseDepartment("unassigned")}><Users size={15} /><span>未分配部门</span></button>
          {departmentRows.map(item => <button type="button" key={item.id} className={selectedDepartment === item.id ? "is-selected" : ""} style={{ paddingLeft: 12 + item.depth * 18 }} onClick={() => chooseDepartment(item.id)}><ChevronRight size={13} /><span>{item.name}</span><small>{item.code}</small></button>)}
        </nav>
      </aside>
      <article className="panel organization-table-panel">
        {tab === "departments" ? <>
          <div className="organization-table-toolbar"><div><strong>{selectedDepartmentName}</strong><span>部门档案</span></div>{canWriteDepartments && <button type="button" className="secondary-btn" onClick={() => { setFormError(""); setDialog("department"); }}><Plus size={15} />新增部门</button>}</div>
          <div className="data-table-wrap"><table className="data-table organization-data-table"><thead><tr><th>部门编码</th><th>部门名称</th><th>上级部门</th><th>负责人</th><th>状态</th></tr></thead><tbody>{departmentTableRows.map(item => <tr key={item.id}><td className="mono-cell">{item.code}</td><td><strong>{canWriteDepartments ? <button type="button" className="button-link" title="编辑部门、停用或恢复" onClick={() => setEditingDepartment(item)}>{item.name} <Pencil size={13} /></button> : item.name}</strong></td><td>{item.parentName || "一级部门"}</td><td>{item.managerName || "—"}</td><td>{item.status === "active" ? "正常" : "已归档"}</td></tr>)}{departmentTableRows.length === 0 && <EmptyRows text="暂无本公司部门" />}</tbody></table></div>
        </> : <>
          <div className="organization-table-toolbar organization-employee-toolbar">
            <div><strong>{selectedDepartmentName}</strong><span>共 {data.pagination.total} 名员工</span></div>
            <div className="organization-filter-row"><label className="search-box"><Search size={15} /><input aria-label="搜索员工" value={queryInput} onChange={event => setQueryInput(event.target.value)} placeholder="搜索工号、姓名、岗位或电话" /></label><select aria-label="在职状态" value={employmentStatus} onChange={event => { setEmploymentStatus(event.target.value); setPage(1); }}><option value="">全部状态</option><option value="active">在职</option><option value="probation">试用</option><option value="leave">离职交接</option><option value="terminated">已离职</option></select>{typeof selectedDepartment === "number" && <label className="organization-descendants"><input type="checkbox" checked={includeDescendants} onChange={event => { setIncludeDescendants(event.target.checked); setPage(1); }} />包含下级部门</label>}</div>
          </div>
          <div className="data-table-wrap organization-table-scroll" ref={employeeTableViewportRef}>
            <table className="data-table organization-data-table" style={{ width: employeeTableWidth }}>
              <colgroup>{visibleColumns.map(column => <col key={column.key} style={{ width: normalizedColumnWidth(column.key, columnWidths) }} />)}<col style={{ width: 94 }} /></colgroup>
              <thead><tr>{visibleColumns.map(column => <th key={column.key} className={effectiveFrozenColumns.includes(column.key) ? "is-frozen" : undefined} style={effectiveFrozenColumns.includes(column.key) ? { left: frozenColumnLeft[column.key] } : undefined} title={column.label}>{column.label}</th>)}<th className="organization-actions-heading">
                <button type="button" aria-label="列设置" title="列设置" onClick={openColumnSettings}><Settings2 size={17} /></button>
              </th></tr></thead>
              <tbody>{data.employees.map(employee => <tr key={employee.id}>
                {visibleColumns.map(column => { const text = employeeColumnText(employee, column); return <td key={column.key} className={effectiveFrozenColumns.includes(column.key) ? "is-frozen" : undefined} style={effectiveFrozenColumns.includes(column.key) ? { left: frozenColumnLeft[column.key] } : undefined} title={text}>{column.key === "employeeCode" ? <span className="mono-cell">{text}</span> : column.key === "name" ? <strong>{text}</strong> : text}</td>; })}
                <td className="organization-row-actions">{onManageMembers && <button type="button" className="button-link" onClick={() => setAccountEmployee(employee)}>{employee.linkedUsername ? "账号权限" : "分配账号"}</button>}{canWriteEmployees && <button type="button" className="button-link" onClick={() => setEditingBasicEmployee(employee)}><Pencil size={14} />编辑档案</button>}{canWriteEmployees && data.employeeFields.length > 0 && <button type="button" className="button-link" onClick={() => { setEditingEmployee(employee); setFormError(""); setDialog("employee-custom-values"); }}><Pencil size={14} />编辑字段</button>}</td>
              </tr>)}{data.employees.length === 0 && <tr><td colSpan={visibleColumns.length + 1}><div className="empty-queue"><Database size={24} /><strong>{tab === "permissions" ? "没有待确认权限" : "暂无匹配员工"}</strong></div></td></tr>}</tbody>
            </table>
          </div>
          <div className="organization-pagination"><span>共 {data.pagination.total} 条</span><label><select aria-label="每页条数" value={pageSize} onChange={event => { setPageSize(Number(event.target.value)); setPage(1); }}><option value="20">20 条/页</option><option value="50">50 条/页</option><option value="100">100 条/页</option></select></label><nav aria-label="员工分页"><button type="button" aria-label="上一页" disabled={data.pagination.page <= 1} onClick={() => goToPage(data.pagination.page - 1)}><ChevronLeft size={15} /></button>{pageNumbers(data.pagination.page, data.pagination.totalPages).map(item => <button type="button" key={item} className={item === data.pagination.page ? "is-current" : ""} aria-current={item === data.pagination.page ? "page" : undefined} onClick={() => goToPage(item)}>{item}</button>)}<button type="button" aria-label="下一页" disabled={data.pagination.page >= Math.max(1, data.pagination.totalPages)} onClick={() => goToPage(data.pagination.page + 1)}><ChevronRight size={15} /></button></nav><form onSubmit={submitJumpPage}><span>前往</span><input aria-label="跳转页码" type="number" min="1" max={Math.max(1, data.pagination.totalPages)} value={jumpPage} onChange={event => setJumpPage(event.target.value)} /><button type="submit">跳转</button></form></div>
        </>}
      </article>
    </div>}
    {(dialog === "department" || dialog === "employee") && <Dialog title={dialog === "department" ? "新增本公司部门" : "新增员工档案"} busy={saving} onClose={() => setDialog(null)}><form onSubmit={createRecord}><input type="hidden" name="entity" value={dialog === "department" ? "department" : "employee"} /><div className="form-grid">{dialog === "department" ? <><label><span>部门编码 *</span><input name="code" required maxLength={50} /></label><label><span>部门名称 *</span><input name="name" required maxLength={150} /></label><label><span>上级部门</span><select name="parentId" defaultValue={typeof selectedDepartment === "number" ? String(selectedDepartment) : ""}><option value="">一级部门</option>{departmentRows.map(item => <option key={item.id} value={item.id}>{"　".repeat(item.depth)}{item.name}</option>)}</select></label></> : <><label><span>员工编码 *</span><input name="employeeCode" required maxLength={50} /></label><label><span>姓名 *</span><input name="name" required maxLength={100} /></label><label><span>所属部门</span><select name="departmentId" defaultValue={typeof selectedDepartment === "number" ? String(selectedDepartment) : ""}><option value="">未分配</option>{departmentRows.map(item => <option key={item.id} value={item.id}>{"　".repeat(item.depth)}{item.name}</option>)}</select></label><label><span>岗位</span><input name="jobTitle" maxLength={100} /></label><label><span>联系电话</span><input name="phone" maxLength={50} /></label><label><span>邮箱（用于开通账号）</span><input name="email" type="email" maxLength={254} placeholder="员工本人邮箱" /></label>{data.employeeFields.map(field => <label key={field.id} className={field.dataType === "multi_select" ? "wide" : ""}><span>{field.label}{field.required ? " *" : ""}</span>{customFieldInput(field, null, "custom__")}</label>)}<label className="wide"><span>原系统权限说明</span><textarea name="permissionProposal" rows={3} maxLength={2000} placeholder="仅作为管理员确认依据，不会自动开通权限" /></label></>}</div>{formError && <p className="form-error" role="alert">{formError}</p>}<div className="review-actions"><button data-dialog-dismiss type="button" className="secondary-btn" onClick={() => setDialog(null)}>取消</button><button className="primary-btn" disabled={saving}>{saving ? "正在保存..." : "保存"}</button></div></form></Dialog>}
    {dialog === "column-settings" && columnDraft && <Dialog title="员工表格列设置" size="large" busy={saving} onClose={cancelColumnSettings}><div className="organization-column-manager">
      <header><div><strong>当前表格列</strong><span>按当前表格宽度，冻结列合计不超过 {allowedFrozenWidth}px</span></div><div>{canManageCustomFields && <button type="button" className="secondary-btn" onClick={() => setShowArchivedFields(current => !current)}>已归档 {archivedFields.length}</button>}<button type="button" className="secondary-btn" onClick={resetColumnLayoutDraft}><RotateCcw size={14} />恢复默认</button></div></header>
      {columnManagerNotice && <div className="organization-column-notice"><CheckCircle2 size={15} />{columnManagerNotice}</div>}
      {formError && <p className="form-error organization-column-error" role="alert">{formError}</p>}
      <div className="organization-column-manager-scroll">
        <div className="organization-column-manager-head"><span>顺序</span><span>列标题</span><span>宽度</span><span>是否显示</span><span>是否冻结</span><span>操作</span></div>
        <div className="organization-column-manager-list">{draftOrderedColumns.map((column, index) => { const hidden = column.key !== "name" && columnDraft.hidden.includes(column.key); const frozen = columnDraft.frozen.includes(column.key); return <div className="organization-column-manager-row" key={column.key}>
          <div className="organization-column-move"><button type="button" aria-label={`上移${column.label}`} disabled={index === 0} onClick={() => moveDraftColumn(column.key, -1)}><ArrowUp size={13} /></button><button type="button" aria-label={`下移${column.label}`} disabled={index === draftOrderedColumns.length - 1} onClick={() => moveDraftColumn(column.key, 1)}><ArrowDown size={13} /></button></div>
          <div className="organization-column-title"><strong>{column.label}</strong><small>{column.kind === "custom" ? "自定义列" : column.key === "name" ? "系统身份列" : "系统列"}</small></div>
          <label className="organization-column-width"><input aria-label={`${column.label}列宽`} inputMode="numeric" value={columnDraft.widths[column.key] ?? ""} onChange={event => setDraftColumnWidth(column.key, event.target.value)} onBlur={() => validateDraftColumnWidth(column.key)} /><span>px</span></label>
          <label className="organization-column-visible"><input type="checkbox" checked={!hidden} disabled={column.key === "name"} onChange={() => toggleDraftColumn(column.key)} /><span>{column.key === "name" ? "固定显示" : hidden ? "隐藏" : "显示"}</span></label>
          <label className="organization-column-frozen"><input type="checkbox" checked={frozen} disabled={hidden} onChange={() => toggleDraftFrozen(column.key)} /><span>{frozen ? "冻结" : "不冻结"}</span></label>
          <div className="organization-column-manager-actions">{column.kind === "custom" && column.field && canManageCustomFields ? <><button type="button" className="organization-column-edit" aria-label={`修改自定义列${column.label}`} title="修改列标题" onClick={() => { setRenamingField(column.field ?? null); setFormError(""); setDialog("rename-custom-field"); }}><Pencil size={14} /></button><button type="button" className="organization-column-delete" aria-label={`归档自定义列${column.label}`} title="归档自定义列" onClick={() => { setDeletingField(column.field ?? null); setFormError(""); setDialog("delete-custom-field"); }}><Trash2 size={14} /></button></> : <span>—</span>}</div>
        </div>; })}</div>
        {showArchivedFields && <section className="organization-archived-fields"><header><strong>已归档自定义列</strong><span>恢复后原员工字段值会重新显示</span></header>{archivedLoading ? <p>正在加载...</p> : archivedFields.length === 0 ? <p>暂无已归档字段</p> : archivedFields.map(field => <div key={field.id}><span><strong>{field.label}</strong><small>{field.dataType}</small></span><button type="button" disabled={saving} onClick={() => void restoreCustomField(field)}>恢复</button></div>)}</section>}
      </div>
      <footer><div>{canManageCustomFields && <button type="button" className="secondary-btn" onClick={() => { setCustomFieldType("text"); setFormError(""); setDialog("custom-field"); }}><Plus size={14} />新增自定义列</button>}</div><div><button type="button" data-dialog-dismiss className="secondary-btn" onClick={cancelColumnSettings}>取消</button><button type="button" className="primary-btn" onClick={commitColumnLayout}>确定</button></div></footer>
    </div></Dialog>}
    {dialog === "custom-field" && <Dialog title="新增员工自定义列" busy={saving} onClose={returnToColumnSettings}><form onSubmit={createCustomField}><div className="form-grid"><label className="wide"><span>列标题 *</span><input name="label" required maxLength={100} placeholder="例如：工龄、职级" autoFocus /></label><label><span>字段类型 *</span><select name="dataType" value={customFieldType} onChange={event => setCustomFieldType(event.target.value)}><option value="text">文本</option><option value="number">数字</option><option value="date">日期</option><option value="boolean">是 / 否</option><option value="select">单选</option><option value="multi_select">多选</option></select></label>{["select", "multi_select"].includes(customFieldType) && <label className="wide"><span>可选项 *</span><input name="options" required placeholder="一级, 二级, 三级" /><small className="muted">使用逗号分隔</small></label>}</div>{formError && <p className="form-error" role="alert">{formError}</p>}<div className="review-actions"><button type="button" data-dialog-dismiss className="secondary-btn" onClick={returnToColumnSettings}>取消</button><button className="primary-btn" disabled={saving}>{saving ? "正在添加..." : "添加并显示"}</button></div></form></Dialog>}
    {dialog === "rename-custom-field" && renamingField && <Dialog title="修改自定义列标题" busy={saving} onClose={returnToColumnSettings}><form onSubmit={renameCustomField}><div className="form-grid"><label className="wide"><span>列标题 *</span><input name="label" required maxLength={100} defaultValue={renamingField.label} autoFocus /></label></div>{formError && <p className="form-error" role="alert">{formError}</p>}<div className="review-actions"><button type="button" data-dialog-dismiss className="secondary-btn" onClick={returnToColumnSettings}>取消</button><button className="primary-btn" disabled={saving}>{saving ? "正在保存..." : "保存新标题"}</button></div></form></Dialog>}
    {dialog === "delete-custom-field" && deletingField && <Dialog title="归档自定义列" busy={saving} onClose={returnToColumnSettings}><div className="organization-delete-confirm"><AlertCircle size={24} /><div><strong>确认归档“{deletingField.label}”？</strong><span>该列将从员工表格和录入表单中移除，可随时从已归档列表恢复，历史数据和操作记录不会删除。</span></div></div>{formError && <p className="form-error" role="alert">{formError}</p>}<div className="review-actions"><button type="button" data-dialog-dismiss className="secondary-btn" onClick={returnToColumnSettings}>取消</button><button type="button" className="danger-btn" disabled={saving} onClick={() => void deleteCustomField()}><Trash2 size={15} />{saving ? "正在归档..." : "确认归档"}</button></div></Dialog>}
    {accountEmployee && <EmployeeAccountDialog companyId={companyId} employeeId={accountEmployee.id} allowOwner={canAssignOwner} onClose={() => setAccountEmployee(null)} onSaved={() => void load()} />}
    {dialog === "employee-custom-values" && editingEmployee && <Dialog title={`编辑 ${editingEmployee.name} 的自定义字段`} busy={saving} onClose={() => { setDialog(null); setEditingEmployee(null); }}><form onSubmit={saveEmployeeCustomValues}><div className="form-grid">{data.employeeFields.map(field => <label key={field.id} className={field.dataType === "multi_select" ? "wide" : ""}><span>{field.label}{field.required ? " *" : ""}</span>{customFieldInput(field, editingEmployee.customValues[field.fieldKey], "edit_custom__")}</label>)}</div>{formError && <p className="form-error" role="alert">{formError}</p>}<div className="review-actions"><button data-dialog-dismiss type="button" className="secondary-btn" onClick={() => { setDialog(null); setEditingEmployee(null); }}>取消</button><button className="primary-btn" disabled={saving}>{saving ? "正在保存..." : "保存字段值"}</button></div></form></Dialog>}
    {editingDepartment && <OrganizationEditDialog companyId={companyId} department={editingDepartment} departments={data.departments} onClose={() => setEditingDepartment(null)} onSaved={async () => { setFeedback({ tone: "success", message: "部门资料已更新" }); setSelectedDepartment("all"); if (selectedDepartment === "all") await load(); }} />}
    {editingBasicEmployee && <OrganizationEditDialog companyId={companyId} employee={editingBasicEmployee} departments={data.departments} onClose={() => setEditingBasicEmployee(null)} onSaved={async () => { setFeedback({ tone: "success", message: "员工档案已更新；账号权限未改变" }); await load(); }} />}
  </div>;
}

function WarehouseEditDialog({ companyId, warehouse, onClose, onSaved }: { companyId: number; warehouse: WarehouseRow; onClose: () => void; onSaved: () => Promise<void> }) {
  const [saving, setSaving] = useState(false); const [error, setError] = useState("");
  const customFields = useCustomFieldDefinitions(companyId, "warehouse");
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!customFields.ready) { setError(customFields.error || "请等待自定义字段加载完成"); return; }
    setSaving(true); setError("");
    const form = new FormData(event.currentTarget);
    try {
      await requestJson(`/api/inventory/warehouses/${warehouse.id}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({
        ...withoutCustomInputs(form, "warehouse_custom_"), companyId, revision: warehouse.revision,
        customValues: customValuesFromForm(form, customFields.fields, "warehouse_custom_"),
      }) });
      await onSaved(); onClose();
    } catch (reason) { setError(reason instanceof Error ? reason.message : "仓库修改失败"); }
    finally { setSaving(false); }
  }
  return <Dialog title={`编辑仓库 · ${warehouse.name}`} busy={saving} onClose={onClose}><form onSubmit={save}><fieldset disabled={saving} className="settings-fieldset"><div className="form-grid">
    <label><span>仓库编码 *</span><input name="code" required maxLength={100} defaultValue={warehouse.code} /></label><label><span>仓库名称 *</span><input name="name" required maxLength={150} defaultValue={warehouse.name} /></label>
    <label className="wide"><span>地址</span><input name="address" maxLength={500} defaultValue={warehouse.address} /></label>
    <p className="muted wide">仓库类型：{warehouseTypeLabel(warehouse.warehouseType)}；批次管理：{warehouse.batchManaged ? "启用" : "未启用"}。此处不改变库存规则。</p>
    <label className="wide"><span>修改原因 *</span><textarea name="reason" required maxLength={500} rows={2} /></label>
  </div><CustomFieldValuesEditor {...customFields} onRetry={customFields.retry} values={warehouse.customValues} prefix="warehouse_custom_" /></fieldset>
    {error && <p className="form-error" role="alert">{error}</p>}<div className="review-actions"><button type="button" data-dialog-dismiss className="secondary-btn" disabled={saving} onClick={onClose}>取消</button><button className="primary-btn" disabled={saving || !customFields.ready}>{saving ? "保存中…" : "保存并记录变更"}</button></div>
  </form></Dialog>;
}

type InventoryPageProps = ModuleProps & { canCreateWarehouse: boolean; canPostAdjustment: boolean; targetWarehouseId?: number; targetRequestKey?: number; onOpenInventoryDocument?: (id: number) => void };
export function InventoryPage(props: InventoryPageProps) { return <InventoryWorkspace key={props.companyId} {...props} />; }
function InventoryWorkspace({ companyId, canCreateWarehouse, canPostAdjustment, targetWarehouseId, targetRequestKey, onOpenInventoryDocument }: InventoryPageProps) {
  const [tab, setTab] = useState<"balances" | "warehouses" | "movements">("balances");
  const [data, setData] = useState<InventoryPayload>({ warehouses: [], balances: [], movements: [], products: [] });
  const [adjustmentWarehouseId, setAdjustmentWarehouseId] = useState("");
  const [editingWarehouse, setEditingWarehouse] = useState<WarehouseRow | null>(null);
  const [productQuery, setProductQuery] = useState("");
  const [productOptions, setProductOptions] = useState<InventoryProduct[]>([]);
  const [selectedProductId, setSelectedProductId] = useState("");
  const [productSearchLoading, setProductSearchLoading] = useState(false);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [quantityDelta, setQuantityDelta] = useState("");
  const requestId = useRef("");
  const submitting = useRef(false);
  const active = useRef(true), formEpoch = useRef(0), metadataSequence = useRef(0), productSequence = useRef(0);
  const submittedRequest = useRef<{ signature: string; payload: Record<string, unknown>; uncertain: boolean } | null>(null);
  const [uncertain, setUncertain] = useState(false);
  const renderedFormEpoch = formEpoch.current;
  const [ledgerRefresh, setLedgerRefresh] = useState(0);
  const outgoing = quantityDelta.trim().startsWith("-");
  const fieldError = (name: string) => fieldErrors[name] ? <small className="form-error" role="alert">{fieldErrors[name]}</small> : null;
  function clearField(name: string) { setFieldErrors(previous => { const next = { ...previous }; delete next[name]; return next; }); }
  const [loading, setLoading] = useState(true); const [error, setError] = useState(""); const [showForm, setShowForm] = useState<"warehouse" | "adjustment" | null>(null); const [saving, setSaving] = useState(false); const [feedback, setFeedback] = useState<Feedback>(null);
  const customFields = useCustomFieldDefinitions(companyId, showForm === "warehouse" ? "warehouse" : "inventory_document", showForm !== null);
  const lineFields = useCustomFieldDefinitions(companyId, "inventory_document_line", showForm === "adjustment");
  const locked = saving || uncertain;
  const targetKey = Number.isSafeInteger(targetWarehouseId) && Number(targetWarehouseId) > 0 ? `${targetWarehouseId}:${targetRequestKey ?? ""}` : "";
  const [ledgerTarget, setLedgerTarget] = useState<{ key: string; warehouseId?: number; requestKey?: number }>({ key: "" });
  const pendingLedgerTarget = Boolean(targetKey && ledgerTarget.key !== targetKey);
  // Consume a new external target only when no mutation draft needs preserving.
  // Guarded render adjustment avoids an effect rendering the old tab first.
  if (targetKey && ledgerTarget.key !== targetKey && !showForm && !editingWarehouse && !locked) {
    setTab("balances"); setLedgerTarget({ key: targetKey, warehouseId: targetWarehouseId, requestKey: targetRequestKey });
  }
  useEffect(() => {
    const formScope = formEpoch, metadataScope = metadataSequence, productScope = productSequence;
    active.current = true;
    return () => { active.current = false; formScope.current++; metadataScope.current++; productScope.current++; };
  }, []);
  const load = useCallback(async () => {
    if (!active.current) return false; const sequence = ++metadataSequence.current; setLoading(true); setError("");
    try { const next = await requestJson<InventoryPayload>(`/api/inventory?companyId=${companyId}&metadataOnly=1`);
      if (!active.current || sequence !== metadataSequence.current) return false;
      if (!next || !Array.isArray(next.warehouses) || !Array.isArray(next.products) || !Array.isArray(next.balances) || !Array.isArray(next.movements)) throw new Error("库存资料返回不完整，请重新加载");
      setData(next); return true;
    } catch (reason) { if (active.current && sequence === metadataSequence.current) setError(reason instanceof Error ? reason.message : "库存数据加载失败"); return false;
    } finally { if (active.current && sequence === metadataSequence.current) { setLoading(false); setLedgerRefresh(v => v + 1); } }
  }, [companyId]);
  const refreshMetadata = useCallback(async () => { await load(); }, [load]);
  useDeferredLoad(refreshMetadata);
  const adjustmentWarehouse = useMemo(() => data.warehouses.find(item => String(item.id) === adjustmentWarehouseId), [adjustmentWarehouseId, data.warehouses]);
  function openAdjustment() {
    if (!canPostAdjustment || submitting.current || submittedRequest.current?.uncertain) return;
    formEpoch.current++; productSequence.current++; submittedRequest.current = null; setUncertain(false);
    setFeedback(null); setFieldErrors({}); setQuantityDelta(""); requestId.current = crypto.randomUUID();
    setAdjustmentWarehouseId(""); setProductQuery(""); setProductOptions([]); setSelectedProductId(""); setProductSearchLoading(false); setShowForm("adjustment");
  }
  async function searchInventoryProducts() {
    if (!active.current || submitting.current || submittedRequest.current?.uncertain) return;
    const sequence = ++productSequence.current, scope = formEpoch.current;
    const q = productQuery.trim();
    if (!q) { setProductOptions([]); setSelectedProductId(""); setFeedback({ tone: "error", message: "请输入商品编码、名称、规格或条码后再搜索" }); return; }
    setProductSearchLoading(true); setFeedback(null);
    try {
      const params = new URLSearchParams({ companyId: String(companyId), productOptionsOnly: "1", productQuery: q });
      const payload = await requestJson<{ products: InventoryProduct[] }>(`/api/inventory?${params.toString()}`);
      if (!active.current || scope !== formEpoch.current || sequence !== productSequence.current) return;
      if (!payload || !Array.isArray(payload.products)) throw new Error("商品候选返回不完整，请重新搜索");
      setProductOptions(payload.products ?? []); setSelectedProductId("");
      if (!payload.products?.length) setFeedback({ tone: "error", message: "没有找到匹配的有效商品，请换一个关键词" });
    } catch (reason) { if (active.current && scope === formEpoch.current && sequence === productSequence.current) setFeedback({ tone: "error", message: reason instanceof Error ? reason.message : "商品搜索失败" }); }
    finally { if (active.current && scope === formEpoch.current && sequence === productSequence.current) setProductSearchLoading(false); }
  }
  function closeInventoryForm() { if (submitting.current || submittedRequest.current?.uncertain) return; formEpoch.current++; productSequence.current++; setProductSearchLoading(false); setShowForm(null); }
  function openWarehouse() { if (!canCreateWarehouse || submitting.current || submittedRequest.current?.uncertain) return; formEpoch.current++; productSequence.current++; submittedRequest.current = null; setUncertain(false); setFieldErrors({}); setFeedback(null); setShowForm("warehouse"); }
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); if (submitting.current || !active.current || renderedFormEpoch !== formEpoch.current || !showForm) return;
    if (showForm === "adjustment" ? !canPostAdjustment : !canCreateWarehouse) return;
    const form = event.currentTarget;
    const adjusting = showForm === "adjustment", scope = formEpoch.current;
    const hadUncertainResult = Boolean(adjusting && submittedRequest.current?.uncertain);
    let payload: Record<string, unknown>;
    if (adjusting && submittedRequest.current?.uncertain) payload = submittedRequest.current.payload;
    else {
      if (!customFields.ready || (adjusting && !lineFields.ready)) { setFeedback({ tone: "error", message: customFields.error || lineFields.error || "请等待自定义字段加载完成" }); return; }
      const formData = new FormData(form), body = withoutCustomInputs(formData, "inventory_custom_", "inventory_line_custom_") as Record<string, string>;
      const errors: Record<string, string> = {};
      if (adjusting) {
        if (!body.warehouseId) errors.warehouseId = "请选择仓库";
        if (!body.productId) errors.productId = "请搜索并选择商品";
        if (adjustmentWarehouse?.batchManaged && !body.batchNumber?.trim()) errors.batchNumber = "该仓库必须填写批次号";
        const rawQuantity = (body.quantityDelta ?? "").trim(), decreases = rawQuantity.startsWith("-");
        if (!/^-?\d{1,12}(?:\.\d{1,6})?$/.test(rawQuantity) || /^-?0+(?:\.0+)?$/.test(rawQuantity)) errors.quantityDelta = "请输入非零数量，最多12位整数、6位小数";
        if (!decreases && !/^\d{1,12}(?:\.\d{1,6})?$/.test((body.unitCost ?? "").trim())) errors.unitCost = "入库单位成本必须是非负数，最多6位小数";
        if (!isStrictCalendarDate(body.businessDate) || body.businessDate > businessToday()) errors.businessDate = "请选择不晚于今天的有效业务日期";
        if ((body.reason ?? "").trim().length < 4) errors.reason = "调整原因至少4个字符";
        body.quantityDelta = rawQuantity; body.unitCost = decreases ? "0" : (body.unitCost ?? "").trim(); body.batchNumber = adjustmentWarehouse?.batchManaged ? (body.batchNumber ?? "").trim() : "";
      }
      setFieldErrors(errors); setFeedback(null); if (!form.checkValidity() || Object.keys(errors).length) return;
      try { payload = { companyId, action: adjusting ? "adjust" : "create_warehouse", ...body, customValues: customValuesFromForm(formData, customFields.fields, "inventory_custom_"),
        ...(adjusting ? { lines: [{ productId: body.productId, quantityDelta: body.quantityDelta, unitCost: body.unitCost, batchNumber: body.batchNumber, customValues: customValuesFromForm(formData, lineFields.fields, "inventory_line_custom_") }] } : {}) };
      } catch (reason) { setFeedback({ tone: "error", message: reason instanceof Error ? reason.message : "自定义字段无效" }); return; }
      if (adjusting) {
        const signature = JSON.stringify(payload);
        if (submittedRequest.current?.signature !== signature) { requestId.current = crypto.randomUUID(); submittedRequest.current = { signature, payload, uncertain: false }; }
        payload = submittedRequest.current.payload;
      }
    }
    submitting.current = true; setSaving(true);
    let definiteFailure = false;
    try {
      const response = await fetch("/api/inventory", { method: "POST", credentials: "same-origin", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...payload, ...(adjusting ? { requestId: requestId.current } : {}) }), signal: AbortSignal.timeout(45000) });
      const raw: unknown = await response.json();
      if (!active.current || scope !== formEpoch.current) return;
      if (!response.ok) {
        const failure = raw && typeof raw === "object" && !Array.isArray(raw) ? raw as { error?: unknown; fieldErrors?: unknown } : {};
        definiteFailure = response.status >= 400 && response.status < 500 && response.status !== 408;
        if (failure.fieldErrors && typeof failure.fieldErrors === "object") setFieldErrors(Object.fromEntries(Object.entries(failure.fieldErrors).filter((entry): entry is [string, string] => typeof entry[1] === "string").map(([key, value]) => [key.replace(/^lines\.0\./, ""), value])));
        throw new Error(typeof failure.error === "string" ? failure.error : `请求失败（${response.status}）`);
      }
      let message = "仓库已保存";
      if (adjusting) { const result = checkedInventoryAdjustmentResponse(raw, payload); message = `${result.replayed ? "已核对上次过账结果，未重复调整库存" : "库存调整已过账并写入不可变流水"}${result.warnings.length ? "；" + result.warnings.map(item => item.message).join("；") : ""}`; }
      else { const result = raw as { warehouse?: { id?: unknown; revision?: unknown; code?: unknown } }; if (!result?.warehouse || !Number.isSafeInteger(result.warehouse.id) || Number(result.warehouse.id) < 1 || !Number.isSafeInteger(result.warehouse.revision) || typeof result.warehouse.code !== "string") throw new Error("仓库保存结果不完整，请先刷新仓库档案核对，勿重复创建"); }
      notifyWorkspaceFormSaved(form); submittedRequest.current = null; requestId.current = ""; setUncertain(false); formEpoch.current++; const committedScope = formEpoch.current; productSequence.current++; setShowForm(null); setFeedback({ tone: "success", message });
      const refreshed = await load();
      if (active.current && committedScope === formEpoch.current && !refreshed) setFeedback({ tone: "success", message: `${message}。库存资料刷新失败，请刷新核对，无需重复提交；库存表格保留原筛选。` });
    } catch (reason) {
      if (!active.current || scope !== formEpoch.current) return;
      const unresolved = hadUncertainResult || !definiteFailure;
      if (adjusting && submittedRequest.current) { submittedRequest.current.uncertain = unresolved; setUncertain(unresolved); }
      setFeedback({ tone: "error", message: adjusting && unresolved ? "暂时无法确认是否已过账。原内容和请求编号已锁定，请点击“重试确认上次结果”，不要另建相同库存调整。" : reason instanceof Error ? reason.message : "操作失败，请核对输入" });
    } finally { submitting.current = false; if (active.current) setSaving(false); }
  }
  return <div className="page-stack">
    <ModuleTitle eyebrow="仓储库存" title="库存管理" action={<div className="button-row">{canCreateWarehouse && <button className="icon-text-btn" disabled={locked} onClick={openWarehouse}><Plus size={16} />新建仓库</button>}{canPostAdjustment && <button className="primary-btn" disabled={locked || !data.warehouses.length} onClick={openAdjustment}><Database size={16} />库存调整</button>}</div>} />
    <FeedbackBanner value={feedback} /><Tabs value={tab} onChange={setTab} items={[{ key: "balances", label: "实时库存" }, { key: "warehouses", label: "仓库档案", count: data.warehouses.length }, { key: "movements", label: "库存流水" }]} /><LoadState loading={loading} error={error} onRetry={() => void load()} />
    {pendingLedgerTarget && (showForm || editingWarehouse || locked) && <p className="muted" role="status">已收到仓库库存查看请求。请先完成或关闭当前表单，系统会保留表单内容，之后再切换仓库。</p>}
    {tab !== "warehouses" && <InventoryLedgerTable companyId={companyId} mode={tab} refreshToken={ledgerRefresh} targetWarehouseId={ledgerTarget.warehouseId} targetRequestKey={ledgerTarget.requestKey} onOpenInventoryDocument={onOpenInventoryDocument} />}
    {!loading && !error && tab === "warehouses" && <article className="panel"><div className="data-table-wrap"><table className="data-table"><thead><tr><th>仓库编码</th><th>仓库名称</th><th>类型</th><th>批次管理</th><th>地址</th><th>状态</th></tr></thead><tbody>{data.warehouses.map(item => <tr key={item.id}><td className="mono-cell">{item.code}</td><td><strong>{canCreateWarehouse ? <button type="button" className="button-link" onClick={() => setEditingWarehouse(item)}>{item.name} <Pencil size={13} /></button> : item.name}</strong></td><td>{warehouseTypeLabel(item.warehouseType)}</td><td>{item.batchManaged ? "是" : "否"}</td><td>{item.address || "—"}</td><td>{item.status === "active" ? "正常" : "已归档"}</td></tr>)}{!data.warehouses.length && <EmptyRows text="暂无仓库档案" />}</tbody></table></div></article>}
    {showForm && <Dialog key={showForm} title={showForm === "warehouse" ? "新建仓库" : "库存调整入账"} busy={locked} onClose={closeInventoryForm}><form onSubmit={submit} noValidate={showForm === "adjustment"}><fieldset disabled={locked} style={{ border: 0, padding: 0, margin: 0, minWidth: 0 }}><div className="form-grid">{showForm === "warehouse" ? <><label><span>仓库编码 *</span><input name="code" required maxLength={50} /></label><label><span>仓库名称 *</span><input name="name" required maxLength={150} /></label><label><span>仓库类型</span><select name="warehouseType"><option value="shipping">发货仓</option><option value="returns">退货仓</option><option value="defective">残次仓</option><option value="reserve">备货仓</option><option value="general">普通仓</option></select></label><label><span>批次管理</span><select name="batchManaged"><option value="false">否</option><option value="true">是</option></select></label><label className="wide"><span>地址</span><input name="address" maxLength={500} /></label></> : <>
      <label><span>仓库 *</span><select name="warehouseId" required aria-invalid={Boolean(fieldErrors.warehouseId)} onChange={event => { setAdjustmentWarehouseId(event.currentTarget.value); clearField("warehouseId"); }}><option value="">请选择</option>{data.warehouses.map(item => <option key={item.id} value={item.id}>{item.code} · {item.name}</option>)}</select>{fieldError("warehouseId")}</label>
      <label className="wide"><span>搜索商品 *</span><div className="button-row"><input value={productQuery} onChange={event => setProductQuery(event.target.value)} onKeyDown={event => { if (event.key === "Enter") { event.preventDefault(); void searchInventoryProducts(); } }} maxLength={120} placeholder="输入商品编码、名称、规格或条码" /><button type="button" className="secondary-btn" disabled={productSearchLoading} onClick={() => void searchInventoryProducts()}>{productSearchLoading ? "搜索中..." : "搜索"}</button></div><small className="muted">服务端每次最多返回 100 个匹配商品，不会加载全部商品档案。</small></label>
      <label className="wide"><span>商品 *</span><select name="productId" required value={selectedProductId} aria-invalid={Boolean(fieldErrors.productId)} onChange={event => { setSelectedProductId(event.target.value); clearField("productId"); }} disabled={productSearchLoading || !productOptions.length}><option value="">{productOptions.length ? "请选择匹配商品" : "请先搜索商品"}</option>{productOptions.map(item => <option key={item.id} value={item.id}>{item.code} · {item.name}{item.unit ? ` · ${item.unit}` : ""}</option>)}</select>{fieldError("productId")}</label>
      <label><span>批次号{adjustmentWarehouse?.batchManaged ? " *" : ""}</span><input name="batchNumber" required={adjustmentWarehouse?.batchManaged === true} disabled={!adjustmentWarehouse?.batchManaged} maxLength={100} aria-invalid={Boolean(fieldErrors.batchNumber)} onChange={() => clearField("batchNumber")} placeholder={adjustmentWarehouse?.batchManaged ? "请输入本次库存批次" : "该仓库未启用批次管理"} />{fieldError("batchNumber")}</label>
      <label><span>变动数量 *</span><input name="quantityDelta" required inputMode="decimal" value={quantityDelta} onChange={event => { setQuantityDelta(event.target.value); clearField("quantityDelta"); }} aria-invalid={Boolean(fieldErrors.quantityDelta)} placeholder="增加填正数，减少填负数" />{fieldError("quantityDelta")}</label>
      <label><span>{outgoing ? "出库成本" : "入库单位成本"}</span><input name="unitCost" inputMode="decimal" defaultValue="0" disabled={outgoing} aria-invalid={Boolean(fieldErrors.unitCost)} onChange={() => clearField("unitCost")} /><small className="muted">{outgoing ? "自动采用当前移动平均成本，不接受手填出库成本" : "增加库存按填写成本计入移动平均价"}</small>{fieldError("unitCost")}</label>
      <label><span>业务日期 *</span><input name="businessDate" type="date" required defaultValue={businessToday()} max={businessToday()} aria-invalid={Boolean(fieldErrors.businessDate)} onChange={() => clearField("businessDate")} />{fieldError("businessDate")}</label>
      <label className="wide"><span>调整原因 *</span><textarea name="reason" required minLength={4} maxLength={500} rows={3} aria-invalid={Boolean(fieldErrors.reason)} onChange={() => clearField("reason")} />{fieldError("reason")}</label>
    </>}</div><CustomFieldValuesEditor {...customFields} onRetry={customFields.retry} prefix="inventory_custom_" title={showForm === "warehouse" ? "仓库自定义字段" : "单据自定义字段"} />{showForm === "adjustment" && <CustomFieldValuesEditor {...lineFields} onRetry={lineFields.retry} prefix="inventory_line_custom_" title="明细自定义字段" />}</fieldset>{fieldError("requestId")}{fieldErrors.lines && <p className="form-error" role="alert">{fieldErrors.lines}</p>}{feedback?.tone === "error" && <FeedbackBanner value={feedback} />}<div className="review-actions"><button data-dialog-dismiss type="button" className="secondary-btn" disabled={locked} onClick={closeInventoryForm}>取消</button><button className="primary-btn" disabled={saving || (!uncertain && (productSearchLoading || !customFields.ready || (showForm === "adjustment" && (!selectedProductId || !lineFields.ready))))}>{saving ? "正在过账..." : uncertain ? "重试确认上次结果" : "确认保存"}</button></div></form></Dialog>}
    {editingWarehouse && <WarehouseEditDialog companyId={companyId} warehouse={editingWarehouse} onClose={() => setEditingWarehouse(null)} onSaved={refreshMetadata} />}
  </div>;
}

export function MigrationsPage({ companyId, canCreate, canAnalyze }: ModuleProps & { canCreate: boolean; canAnalyze: boolean }) {
  const [data, setData] = useState<MigrationsPayload>({ projects: [], supportedEntityTypes: [], supportedModuleTypes: [], uploadCapabilities: { directLargeFileUpload: false, resumableUpload: false, backgroundWorkerCommit: false } });
  const [selectedProjectId, setSelectedProjectId] = useState("");
  const [detail, setDetail] = useState<MigrationDetailPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [detailLoading, setDetailLoading] = useState(false);
  const [error, setError] = useState("");
  const [detailError, setDetailError] = useState("");
  const [showProjectForm, setShowProjectForm] = useState(false);
  const [showUploadForm, setShowUploadForm] = useState(false);
  const [saving, setSaving] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [analyzing, setAnalyzing] = useState(false);
  const [feedback, setFeedback] = useState<Feedback>(null);

  const load = useCallback(async () => {
    setLoading(true); setError("");
    try {
      const payload = await requestJson<MigrationsPayload>(`/api/migrations/projects?companyId=${companyId}`);
      setData(payload);
      setSelectedProjectId(current => payload.projects.some(project => project.id === current) ? current : payload.projects[0]?.id ?? "");
    } catch (reason) { setError(reason instanceof Error ? reason.message : "迁移项目加载失败"); }
    finally { setLoading(false); }
  }, [companyId]);

  const loadDetail = useCallback(async (projectId: string, silent = false) => {
    if (!projectId) return;
    if (!silent) setDetailLoading(true);
    if (!silent) setDetailError("");
    try {
      const payload = await requestJson<MigrationDetailPayload>(`/api/migrations/projects/${encodeURIComponent(projectId)}?companyId=${companyId}`);
      setDetail(payload);
    } catch (reason) { if (!silent) setDetailError(reason instanceof Error ? reason.message : "迁移项目详情加载失败"); }
    finally { if (!silent) setDetailLoading(false); }
  }, [companyId]);

  useDeferredLoad(load);
  useEffect(() => {
    const timer = window.setTimeout(() => {
      if (!selectedProjectId) { setDetail(null); setDetailError(""); return; }
      setDetail(null); void loadDetail(selectedProjectId);
    }, 0);
    return () => window.clearTimeout(timer);
  }, [loadDetail, selectedProjectId]);

  const analysisActive = Boolean(detail && (detail.project.status === "analyzing" || detail.files.some(file => file.status === "analyzing")));
  useEffect(() => {
    if (!analysisActive || !selectedProjectId) return;
    const timer = window.setInterval(() => { void loadDetail(selectedProjectId, true); }, 3_000);
    return () => window.clearInterval(timer);
  }, [analysisActive, loadDetail, selectedProjectId]);

  const uploadModules = useMemo(() => {
    const requested = detail?.project.summary.requestedModuleTypes;
    const selected = Array.isArray(requested) ? requested.filter((value): value is string => typeof value === "string") : [];
    return selected.length ? data.supportedModuleTypes.filter(module => selected.includes(module)) : data.supportedModuleTypes;
  }, [data.supportedModuleTypes, detail]);
  const analyzableFiles = detail?.files.filter(file => file.status === "uploaded" || file.status === "failed") ?? [];
  const directMaxBytes = detail?.capabilities.directUploadMaxBytes ?? 20 * 1024 * 1024;

  async function createProject(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); setFeedback(null);
    const form = new FormData(event.currentTarget); const moduleTypes = form.getAll("moduleTypes").map(String);
    if (!moduleTypes.length) { setFeedback({ tone: "error", message: "请至少选择一个迁移模块" }); return; }
    setSaving(true);
    try {
      const payload = await requestJson<{ project: MigrationProject }>("/api/migrations/projects", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ companyId, name: form.get("name"), sourceProvider: form.get("sourceProvider"), description: form.get("description"), moduleTypes }) });
      setShowProjectForm(false); setFeedback({ tone: "success", message: "迁移项目已创建，可登记小文件并发起分析" }); await load(); setSelectedProjectId(payload.project.id);
    } catch (reason) { setFeedback({ tone: "error", message: reason instanceof Error ? reason.message : "创建失败" }); }
    finally { setSaving(false); }
  }

  async function uploadFile(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); if (!selectedProjectId || !detail) return;
    const form = new FormData(event.currentTarget); const file = form.get("file");
    if (!(file instanceof File) || file.size <= 0) { setFeedback({ tone: "error", message: "请选择 CSV、XLSX 或 JSON 文件" }); return; }
    if (file.size > directMaxBytes) { setFeedback({ tone: "error", message: "单个文件不能超过 20 MiB；当前不支持分片或超大文件上传" }); return; }
    if (!/\.(csv|xlsx|json)$/i.test(file.name)) { setFeedback({ tone: "error", message: "当前仅支持 CSV、XLSX 或 JSON" }); return; }
    form.set("companyId", String(companyId)); setUploading(true); setFeedback(null);
    try {
      await requestJson(`/api/migrations/projects/${encodeURIComponent(selectedProjectId)}/files`, { method: "POST", body: form });
      setShowUploadForm(false); setFeedback({ tone: "success", message: "文件已登记，可发起分析" }); await Promise.all([load(), loadDetail(selectedProjectId)]);
    } catch (reason) { setFeedback({ tone: "error", message: reason instanceof Error ? reason.message : "文件登记失败" }); }
    finally { setUploading(false); }
  }

  async function analyzeFiles(fileIds: string[]) {
    if (!selectedProjectId || !detail || !canAnalyze) return;
    const allowed = detail.files.filter(file => fileIds.includes(file.id) && (file.status === "uploaded" || file.status === "failed")).map(file => file.id).slice(0, 10);
    if (!allowed.length) { setFeedback({ tone: "error", message: "没有可分析的 uploaded 或 failed 文件" }); return; }
    setAnalyzing(true); setFeedback(null);
    try {
      await requestJson(`/api/migrations/projects/${encodeURIComponent(selectedProjectId)}/analyze`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ companyId, fileIds: allowed }) });
      setFeedback({ tone: "success", message: "分析任务已排队，页面将自动刷新状态" }); await Promise.all([load(), loadDetail(selectedProjectId)]);
    } catch (reason) { setFeedback({ tone: "error", message: reason instanceof Error ? reason.message : "分析任务发起失败" }); }
    finally { setAnalyzing(false); }
  }

  function selectProject(projectId: string) { setSelectedProjectId(projectId); setShowUploadForm(false); setFeedback(null); }

  return <div className="page-stack">
    <ModuleTitle eyebrow="数据中心" title="数据迁移" action={canCreate && <button className="primary-btn" onClick={() => { setFeedback(null); setShowProjectForm(true); }}><Plus size={16} />新建迁移项目</button>} />
    <FeedbackBanner value={feedback} />
    <div className="submetrics"><div><span>迁移项目</span><strong>{data.projects.length}</strong></div><div><span>处理中</span><strong>{data.projects.filter(item => ["uploading", "analyzing"].includes(item.status)).length}</strong></div><div><span>已登记文件</span><strong>{data.projects.reduce((sum, item) => sum + item.fileCount, 0)}</strong></div><div><span>待解决问题</span><strong>{data.projects.reduce((sum, item) => sum + item.issueCount, 0)}</strong></div></div>
    <LoadState loading={loading} error={error} onRetry={() => void load()} />
    {!loading && !error && <div className="migration-v2-layout">
      <article className="panel migration-v2-projects"><div className="panel-title"><div><span className="eyebrow">项目</span><h2>迁移项目</h2></div><button type="button" className="icon-text-btn" onClick={() => void load()}><RefreshCw size={14} />刷新</button></div><div className="migration-v2-project-list">{data.projects.map(project => <button type="button" key={project.id} className={selectedProjectId === project.id ? "is-selected" : ""} onClick={() => selectProject(project.id)}><span><strong>{project.name}</strong><small>{project.sourceProvider || "未填写来源"} · {project.fileCount} 个文件</small></span><em>{migrationStatus(project.status)}</em></button>)}{!data.projects.length && <div className="migration-v2-empty"><Database size={24} /><strong>暂无迁移项目</strong></div>}</div></article>
      <div className="migration-v2-detail-stack">
        {!selectedProjectId && <article className="panel migration-v2-empty"><Database size={28} /><strong>请选择迁移项目</strong></article>}
        {selectedProjectId && detailLoading && !detail && <article className="panel migration-v2-empty"><span className="auth-loader" /><strong>正在加载项目详情...</strong></article>}
        {selectedProjectId && detailError && !detail && <article className="panel migration-v2-empty is-error"><AlertCircle size={28} /><strong>{detailError}</strong><button className="icon-text-btn" onClick={() => void loadDetail(selectedProjectId)}>重试</button></article>}
        {detail && <>
          <article className="panel migration-v2-summary"><div className="panel-title"><div><span className="eyebrow">{detail.project.sourceProvider || "迁移项目"}</span><h2>{detail.project.name}</h2></div><div className="button-row"><button type="button" className="icon-text-btn" onClick={() => void loadDetail(detail.project.id)}><RefreshCw size={14} />刷新状态</button>{canCreate && detail.capabilities.directUpload && <button type="button" className="primary-btn" onClick={() => setShowUploadForm(true)}><UploadCloud size={15} />登记文件</button>}</div></div><div className="detail-summary four"><span><small>项目状态</small><strong>{migrationStatus(detail.project.status)}</strong></span><span><small>文件</small><strong>{detail.project.fileCount}</strong></span><span><small>暂存记录</small><strong>{detail.project.recordCount}</strong></span><span><small>未解决问题</small><strong>{detail.project.openIssueCount}</strong></span></div><div className="migration-v2-capabilities"><span><small>直接上传</small><strong>{detail.capabilities.directUpload ? `${Math.round(detail.capabilities.directUploadMaxBytes / 1024 / 1024)} MiB` : "未开放"}</strong></span><span><small>断点续传</small><strong>{detail.capabilities.resumableUpload ? "已开放" : "未实现"}</strong></span><span><small>分析 Worker</small><strong>{detail.capabilities.durableExternalWorker ? "持久队列" : "进程内临时任务"}</strong></span><span><small>业务入库</small><strong>{detail.capabilities.commitImplemented ? "后端已声明" : "未实现"}</strong></span></div><div className="validation-box migration-v2-boundary"><AlertCircle size={18} /><div><strong>当前是小文件分析闭环</strong><span>直接上传单个文件最大 20 MiB；解析器当前总计最多 5,000 行、单个工作表最多 2,000 行、100 列。10GB 文件、分片上传和断点续传当前不支持。分析 Worker 为非持久的进程内任务，服务器进程重启可能中断；分析只生成迁移暂存记录和问题，不会写入客户、商品、订单等业务表，也不会修改账号或角色。</span></div></div></article>
          <article className="panel migration-v2-files"><div className="panel-title"><div><span className="eyebrow">文件</span><h2>已登记文件</h2></div>{canAnalyze && analyzableFiles.length > 0 && <button type="button" className="primary-btn" disabled={analyzing} onClick={() => void analyzeFiles(analyzableFiles.map(file => file.id))}>{analyzing ? "正在排队..." : `分析可用文件（${Math.min(analyzableFiles.length, 10)}）`}</button>}</div><div className="data-table-wrap"><table className="data-table migration-v2-file-table"><thead><tr><th>文件</th><th>模块</th><th>格式 / 大小</th><th>状态</th><th>分析信息</th><th>操作</th></tr></thead><tbody>{detail.files.map(file => <tr key={file.id}><td><strong>{file.originalName}</strong><small className="block-small mono-cell">{file.id}</small></td><td>{migrationModuleLabel(file.module)}</td><td>{file.fileFormat.toLocaleUpperCase()}<small className="block-small">{formatFileSize(file.size)}</small></td><td><span className={`migration-v2-state tone-${migrationFileTone(file.status)}`}>{migrationFileStatus(file.status)}</span></td><td>{migrationAnalysisStatus(file.mapping.analysis?.state || file.status)}{file.mapping.analysis?.model && <small className="block-small">{file.mapping.analysis.model}</small>}{file.mapping.analysis?.error && <small className="block-small migration-v2-inline-error">{file.mapping.analysis.error}</small>}</td><td>{canAnalyze && (file.status === "uploaded" || file.status === "failed") ? <button type="button" className="small-btn" disabled={analyzing} onClick={() => void analyzeFiles([file.id])}>{file.status === "failed" ? "重新分析" : "发起分析"}</button> : "—"}</td></tr>)}{!detail.files.length && <EmptyRows text="尚未登记迁移文件" />}</tbody></table></div></article>
          <article className="panel migration-v2-issues"><div className="panel-title"><div><span className="eyebrow">校验与分析</span><h2>问题清单</h2></div><span className="muted">最多显示 200 条</span></div><div className="data-table-wrap"><table className="data-table migration-v2-issue-table"><thead><tr><th>级别</th><th>位置</th><th>问题</th><th>状态</th></tr></thead><tbody>{detail.issues.map(issue => <tr key={issue.id}><td><span className={`migration-v2-state tone-${migrationIssueTone(issue.severity)}`}>{migrationIssueSeverity(issue.severity)}</span></td><td>{issue.sourceSheet || "—"}<small className="block-small">{issue.sourceRowNumber ? `第 ${issue.sourceRowNumber} 行` : issue.fileId || "项目级"}</small></td><td><strong>{issue.message}</strong><small className="block-small">{issue.field ? `${issue.field} · ${issue.code}` : issue.code}</small></td><td>{issue.status === "resolved" ? "已解决" : "待处理"}</td></tr>)}{!detail.issues.length && <EmptyRows text="当前没有分析问题" />}</tbody></table></div></article>
        </>}
      </div>
    </div>}
    {showProjectForm && <Dialog title="新建迁移项目" busy={saving} onClose={() => setShowProjectForm(false)}><form onSubmit={createProject}><div className="form-grid"><label className="wide"><span>项目名称 *</span><input name="name" required maxLength={200} placeholder="例如：金蝶 KIS 基础资料迁移" /></label><label><span>原服务商 / 系统</span><input name="sourceProvider" maxLength={100} placeholder="金蝶 KIS" /></label><fieldset className="wide migration-v2-module-picker"><legend>迁移模块 *</legend>{data.supportedModuleTypes.map(module => <label key={module}><input type="checkbox" name="moduleTypes" value={module} /><span>{migrationModuleLabel(module)}</span></label>)}</fieldset><label className="wide"><span>说明</span><textarea name="description" maxLength={1000} rows={3} /></label></div>{feedback?.tone === "error" && <FeedbackBanner value={feedback} />}<div className="review-actions"><button data-dialog-dismiss type="button" className="secondary-btn" onClick={() => setShowProjectForm(false)}>取消</button><button className="primary-btn" disabled={saving}>{saving ? "正在创建..." : "创建项目"}</button></div></form></Dialog>}
    {showUploadForm && detail && <Dialog title={`登记迁移文件 · ${detail.project.name}`} busy={uploading} onClose={() => setShowUploadForm(false)}><form onSubmit={uploadFile}><div className="form-grid"><label><span>迁移模块 *</span><select name="module" required defaultValue=""><option value="" disabled>请选择模块</option>{uploadModules.map(module => <option key={module} value={module}>{migrationModuleLabel(module)}</option>)}</select></label><label className="wide"><span>文件 *</span><input name="file" type="file" required accept=".csv,.xlsx,.json,text/csv,application/json,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" /></label><div className="wide migration-v2-upload-limit"><AlertCircle size={16} /><span><strong>单个文件最大 20 MiB</strong><small>仅支持 CSV、XLSX、JSON；解析器总计最多 5,000 行、单表 2,000 行、100 列；不支持旧版 XLS、含宏 XLSM、分片上传、断点续传或 10GB 文件。</small></span></div></div>{feedback?.tone === "error" && <FeedbackBanner value={feedback} />}<div className="review-actions"><button data-dialog-dismiss type="button" className="secondary-btn" onClick={() => setShowUploadForm(false)}>取消</button><button className="primary-btn" disabled={uploading}>{uploading ? "正在登记..." : "登记文件"}</button></div></form></Dialog>}
  </div>;
}
export function CustomFieldsPage({ companyId, canManage }: ModuleProps & { canManage: boolean }) {
  const [fields, setFields] = useState<CustomField[]>([]); const [loading, setLoading] = useState(true); const [error, setError] = useState(""); const [showForm, setShowForm] = useState(false); const [saving, setSaving] = useState(false); const [feedback, setFeedback] = useState<Feedback>(null);
  const [fieldDataType, setFieldDataType] = useState("text");
  const [showArchived, setShowArchived] = useState(false);
  const [editing, setEditing] = useState<{ field: CustomField; action: "rename" | "archive" | "restore" } | null>(null);
  const [editError, setEditError] = useState("");
  const visibleFields = fields.filter(field => showArchived || field.status === "active");
  const load = useCallback(async () => { setLoading(true); setError(""); try { const payload = await requestJson<{ fields: CustomField[] }>(`/api/custom-fields?companyId=${companyId}&includeArchived=1`); setFields(payload.fields); } catch (reason) { setError(reason instanceof Error ? reason.message : "自定义字段加载失败"); } finally { setLoading(false); } }, [companyId]);
  useDeferredLoad(load);
  async function saveDefinition(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); if (!editing || !canManage) return;
    setSaving(true); setEditError("");
    const form = new FormData(event.currentTarget);
    try {
      await requestJson(`/api/custom-fields/${editing.field.id}`, { method: editing.action === "rename" ? "PUT" : editing.action === "archive" ? "DELETE" : "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({
        companyId, revision: editing.field.revision,
        ...(editing.action === "rename" ? { label: form.get("label"), sortOrder: Number(form.get("sortOrder")) } : { reason: form.get("reason"), ...(editing.action === "restore" ? { action: "restore" } : {}) }),
      }) });
      setEditing(null); await load(); setFeedback({ tone: "success", message: "字段定义已更新，历史数据保留" });
    } catch (reason) { setEditError(reason instanceof Error ? reason.message : "字段更新失败"); }
    finally { setSaving(false); }
  }
  async function createField(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); setSaving(true); setFeedback(null);
    const form = new FormData(event.currentTarget);
    const dataType = String(form.get("dataType") || "text");
    const supportsOptions = dataType === "select" || dataType === "multi_select";
    const options = supportsOptions
      ? [...new Set(String(form.get("options") || "").split(/[，,]/).map(value => value.trim()).filter(Boolean))]
      : [];
    try {
      await requestJson("/api/custom-fields", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({
        companyId, entityType: form.get("entityType"), fieldKey: form.get("fieldKey"), label: form.get("label"), dataType,
        required: form.get("required") === "on", searchable: form.get("searchable") === "on",
        aiAliases: String(form.get("aiAliases") || "").split(/[，,]/).map(value => value.trim()).filter(Boolean),
        ...(supportsOptions ? { options } : {}),
      }) });
      setShowForm(false); setFeedback({ tone: "success", message: "自定义字段已创建，可在 AI 字段映射中使用" }); await load();
    } catch (reason) { setFeedback({ tone: "error", message: reason instanceof Error ? reason.message : "创建失败" }); }
    finally { setSaving(false); }
  }
return <div className="page-stack"><ModuleTitle eyebrow="数据中心" title="自定义字段" action={canManage && <button className="primary-btn" onClick={() => { setFieldDataType("text"); setShowForm(true); }}><Plus size={16} />新建字段</button>} /><FeedbackBanner value={feedback} /><label className="organization-descendants"><input type="checkbox" checked={showArchived} onChange={event => setShowArchived(event.target.checked)} />显示已归档字段</label><LoadState loading={loading} error={error} onRetry={() => void load()} />{!loading && !error && <article className="panel"><div className="data-table-wrap"><table className="data-table"><thead><tr><th>适用对象</th><th>字段键</th><th>显示名称</th><th>类型</th><th>必填</th><th>搜索索引规划</th><th>AI 导入别名</th><th>状态</th>{canManage && <th>操作</th>}</tr></thead><tbody>{visibleFields.map(item => <tr key={item.id}><td>{entityLabel(item.entityType)}</td><td className="mono-cell">{item.fieldKey}</td><td><strong>{item.label}</strong></td><td>{dataTypeLabel(item.dataType)}</td><td>{item.required ? "是" : "否"}</td><td>{item.searchable ? "已预留" : "未预留"}</td><td>{item.aiAliases.join("、") || "—"}</td><td>{item.status === "active" ? "启用" : "已归档"}</td>{canManage && <td><div className="button-row">{item.status === "active" && <button type="button" className="button-link" onClick={() => { setEditError(""); setEditing({ field: item, action: "rename" }); }}>修改标题/排序</button>}<button type="button" className="button-link" onClick={() => { setEditError(""); setEditing({ field: item, action: item.status === "active" ? "archive" : "restore" }); }}>{item.status === "active" ? "归档" : "恢复"}</button></div></td>}</tr>)}{!visibleFields.length && <EmptyRows text="暂无自定义字段" />}</tbody></table></div></article>}{showForm && <Dialog title="新建自定义字段" busy={saving} onClose={() => setShowForm(false)}><form onSubmit={createField}><div className="form-grid"><label><span>适用对象 *</span><select name="entityType" required defaultValue="customer"><option value="customer_group">客户公司</option><option value="customer">采购主体</option><option value="customer_org_unit">客户部门</option><option value="supplier">供应商</option><option value="product">商品</option><option value="product_category">商品分类</option><option value="product_brand">商品品牌</option><option value="order">订单</option><option value="order_item">订单明细</option><option value="company_department">本公司部门</option><option value="employee">员工</option><option value="warehouse">仓库</option><option value="warehouse_location">仓储位置</option><option value="inventory_document">库存单据</option><option value="inventory_document_line">库存单据明细</option></select></label><label><span>字段键（可留空自动生成）</span><input name="fieldKey" pattern="[a-z][a-z0-9_]{0,63}" placeholder="例如 factory_code" /></label><label><span>显示名称 *</span><input name="label" required maxLength={100} /></label><label><span>数据类型 *</span><select name="dataType" value={fieldDataType} onChange={event => setFieldDataType(event.target.value)}><option value="text">文本</option><option value="number">数字</option><option value="date">日期</option><option value="datetime">日期时间</option><option value="boolean">是/否</option><option value="select">单选</option><option value="multi_select">多选</option></select></label>{(fieldDataType === "select" || fieldDataType === "multi_select") && <label className="wide"><span>可选项 *</span><input name="options" required maxLength={4000} placeholder="待确认, 已确认, 已归档" /><small className="muted">使用中文或英文逗号分隔；保存时会去空格和重复项。</small></label>}<label className="wide"><span>AI 导入别名</span><input name="aiAliases" maxLength={1000} placeholder="厂编, 原系统厂商编码" /></label><label><input type="checkbox" name="required" /> 必填字段</label><label className="wide"><span><input type="checkbox" name="searchable" /> 预留搜索索引</span><small className="muted">当前用于字段定义，搜索索引功能尚未启用。</small></label></div>{feedback?.tone === "error" && <FeedbackBanner value={feedback} />}<div className="review-actions"><button data-dialog-dismiss type="button" className="secondary-btn" onClick={() => setShowForm(false)}>取消</button><button className="primary-btn" disabled={saving}>{saving ? "正在创建..." : "创建字段"}</button></div></form></Dialog>}{editing && <Dialog key={`${editing.action}:${editing.field.id}`} title={editing.action === "rename" ? "修改字段标题和顺序" : editing.action === "archive" ? "归档字段" : "恢复字段"} busy={saving} onClose={() => setEditing(null)}><form onSubmit={saveDefinition}><fieldset className="settings-fieldset" disabled={saving}><p>{entityLabel(editing.field.entityType)} · {editing.field.label}</p>{editing.action === "rename" ? <div className="form-grid"><label><span>显示名称 *</span><input name="label" required maxLength={100} defaultValue={editing.field.label} /></label><label><span>排列顺序 *</span><input name="sortOrder" type="number" min="0" max="1000000" step="1" required defaultValue={editing.field.sortOrder} /></label></div> : <><p className="muted">归档只隐藏字段，已保存的字段值不会删除。恢复后历史值会重新显示。</p><label><span>操作原因 *</span><textarea name="reason" required minLength={4} maxLength={500} rows={3} /></label></>}</fieldset>{editError && <p className="form-error" role="alert">{editError}</p>}<div className="review-actions"><button type="button" data-dialog-dismiss className="secondary-btn" disabled={saving} onClick={() => setEditing(null)}>取消</button><button className="primary-btn" disabled={saving}>{saving ? "保存中…" : "确认保存"}</button></div></form></Dialog>}</div>;
}

function warehouseTypeLabel(value: string) {
  const labels: Record<string, string> = { shipping: "发货仓", returns: "退货仓", defective: "残次仓", reserve: "备货仓", general: "普通仓" };
  return labels[value] || "其他仓";
}
const migrationModuleLabels: Record<string, string> = {
  company_departments: "本公司部门", employees: "员工", product_categories: "商品分类", product_brands: "品牌",
  suppliers: "供应商", products: "商品", warehouses: "仓库", inventory_opening: "库存期初",
  inventory_documents: "库存单据", customer_groups: "客户公司", customers: "采购主体",
  customer_org_units: "客户部门", orders: "历史订单",
};
function migrationModuleLabel(value: string) { return migrationModuleLabels[value] || value; }
function formatFileSize(value: number) { return value >= 1024 * 1024 ? `${(value / 1024 / 1024).toFixed(2)} MiB` : `${Math.max(1, Math.round(value / 1024))} KiB`; }
function migrationFileStatus(value: string) { return ({ uploaded: "等待分析", analyzing: "分析中", analyzed: "分析完成", failed: "失败", cancelled: "已取消" } as Record<string, string>)[value] || value; }
function migrationAnalysisStatus(value: string) { return ({ not_requested: "尚未发起", queued: "已排队", running: "正在分析", completed: "已完成", failed: "失败", analyzed: "已完成", analyzing: "正在分析", uploaded: "尚未发起" } as Record<string, string>)[value] || value; }
function migrationFileTone(value: string) { return value === "failed" ? "red" : value === "analyzing" ? "blue" : value === "analyzed" ? "green" : "amber"; }
function migrationIssueSeverity(value: string) { return ({ blocking: "阻断", error: "错误", warning: "警告", info: "提示" } as Record<string, string>)[value] || "提示"; }
function migrationIssueTone(value: string) { return value === "blocking" || value === "error" ? "red" : value === "warning" ? "amber" : "blue"; }
function migrationStatus(status: string) {
  const labels: Record<string, string> = { draft: "草稿", uploading: "等待分析", analyzing: "分析中", review: "待确认", validating: "校验中", ready: "分析完成", committing: "历史处理中", committed: "历史已完成", failed: "失败", cancelled: "已取消" };
  return labels[status] || status;
}

function entityLabel(value: string) {
  const labels: Record<string, string> = { customer_group: "客户公司", customer: "采购主体", customer_org_unit: "客户部门", supplier: "供应商", product: "商品", product_category: "商品分类", product_brand: "商品品牌", inventory_document_line: "库存单据明细", order: "订单", order_item: "订单明细", company_department: "本公司部门", employee: "员工", warehouse: "仓库", warehouse_location: "仓储位置", inventory_document: "库存单据" };
  return labels[value] || value;
}

function dataTypeLabel(value: string) {
  const labels: Record<string, string> = { text: "文本", number: "数字", date: "日期", datetime: "日期时间", boolean: "是/否", select: "单选", multi_select: "多选" };
  return labels[value] || value;
}
