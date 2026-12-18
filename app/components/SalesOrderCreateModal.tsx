"use client";
import GuardedModalLayer, { notifyWorkspaceFormSaved } from "./GuardedModalLayer";

import { FormEvent, ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { Plus, Trash2, X } from "lucide-react";
import { businessToday } from "../../lib/business-date";
import { calculateSalesLine, parseSalesOrderLines, sumSalesOrderLines } from "../../lib/sales-order-lines";

type Product = { id: number; code: string; name: string; specification: string | null; unit: string | null };
type DraftLine = { key: string; productId: number | null; productCode: string; productName: string; specification: string; unit: string; quantity: string; unitPrice: string };
const blankLine = (): DraftLine => ({ key: crypto.randomUUID(), productId: null, productCode: "", productName: "", specification: "", unit: "", quantity: "1", unitPrice: "" });
const money = (value: number) => value.toLocaleString("zh-CN", { style: "currency", currency: "CNY" });

export default function SalesOrderCreateModal({ companyId, assignmentFields, onClose, onCreated }: {
  companyId: number; assignmentFields: ReactNode; onClose: () => void; onCreated: () => Promise<void>;
}) {
  const [lines, setLines] = useState<DraftLine[]>(() => [blankLine()]);
  const [taxRate, setTaxRate] = useState("0.13");
  const [amountOnly, setAmountOnly] = useState(false);
  const [query, setQuery] = useState("");
  const [products, setProducts] = useState<Product[]>([]);
  const [productError, setProductError] = useState("");
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const [created, setCreated] = useState(false);
  const requestId = useRef<string | null>(null);
  const submitting = useRef(false);
  useEffect(() => {
    const controller = new AbortController();
    const timer = setTimeout(() => {
      fetch(`/api/orders/products?companyId=${companyId}&q=${encodeURIComponent(query)}`, { cache: "no-store", signal: controller.signal })
        .then(async response => { const data = await response.json(); if (!response.ok) throw new Error(data.error || "商品读取失败"); return data; })
        .then(data => { setProducts(data.products ?? []); setProductError(""); })
        .catch(reason => { if (!controller.signal.aborted) setProductError(reason instanceof Error ? reason.message : "商品读取失败"); });
    }, 200);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [companyId, query]);
  const amounts = useMemo(() => lines.map(line => {
    try { return calculateSalesLine(line.quantity, line.unitPrice, taxRate); } catch { return null; }
  }), [lines, taxRate]);
  function patch(key: string, value: Partial<DraftLine>) { setLines(current => current.map(row => row.key === key ? { ...row, ...value } : row)); }
  function chooseProduct(key: string, id: number) {
    const product = products.find(item => item.id === id);
    patch(key, { productId: product?.id ?? null, productCode: product?.code ?? "", productName: product?.name ?? "", specification: product?.specification ?? "", unit: product?.unit ?? "" });
  }
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); if (submitting.current) return;
    const formElement = event.currentTarget;
    submitting.current = true;
    setError(""); setSaving(true);
    try {
      if (!created) {
        const form = new FormData(formElement);
        const items = amountOnly ? [] : parseSalesOrderLines(lines, taxRate);
        if (!amountOnly && !items.length) throw new Error("请至少添加一行商品");
        requestId.current ??= crypto.randomUUID();
        const payload = { ...Object.fromEntries(form.entries()), companyId, taxRate, items, requestId: requestId.current,
          ...(items.length ? sumSalesOrderLines(items) : {}) };
        const response = await fetch("/api/orders", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) });
        const data = await response.json();
        if (!response.ok) throw new Error(data.error || "订单保存失败");
        setCreated(true);
        notifyWorkspaceFormSaved(formElement);
      }
      await onCreated();
      onClose();
    } catch (reason) { setError(reason instanceof Error ? reason.message : "订单保存失败"); }
    finally { submitting.current = false; setSaving(false); }
  }
  return <GuardedModalLayer busy={saving} onClose={onClose} className="modal-layer" role="dialog" aria-modal="true" aria-label="新建销售订单">
    <button data-dialog-dismiss className="modal-backdrop" aria-label="关闭" disabled={saving} onClick={onClose} />
    <form className="modal-card modal-wide" style={{ width: "min(1200px, 96vw)" }} onSubmit={submit}>
      <div className="panel-title"><h2>新建销售订单</h2><button data-dialog-dismiss type="button" className="icon-only" aria-label="关闭" disabled={saving} onClick={onClose}><X size={19} /></button></div>
      <fieldset className="settings-fieldset" disabled={saving || created}>
        <div className="form-grid">{assignmentFields}
          <label><span>客户订单号</span><input name="customerOrderNumber" maxLength={120} /></label>
          <label><span>订单日期 *</span><input name="orderDate" type="date" required defaultValue={businessToday()} max={businessToday()} /></label>
          <label><span>税率（含税单价）</span><select value={taxRate} onChange={event => setTaxRate(event.target.value)}>{["0.13", "0.09", "0.06", "0.03", "0"].map(rate => <option key={rate} value={rate}>{Number(rate) * 100}%</option>)}</select></label>
          <label><span>录入方式</span><select value={amountOnly ? "amount" : "items"} onChange={event => setAmountOnly(event.target.value === "amount")}><option value="items">商品明细订单</option><option value="amount">历史金额登记（不参与库存）</option></select></label>
          {amountOnly && <label><span>含税金额 *</span><input name="amountIncludingTax" type="number" min="0.01" step="0.01" required /></label>}
        </div>
        {!amountOnly && <div className="order-item-editor">
          <div className="table-toolbar"><input type="search" aria-label="查找商品" placeholder="输入商品编码或名称，再从商品行选择" value={query} onChange={event => setQuery(event.target.value)} style={{ minWidth: 280 }} /><button data-dirty-action type="button" className="secondary-btn" disabled={lines.length >= 200} onClick={() => setLines(current => [...current, blankLine()])}><Plus size={15} />添加商品行</button></div>
          {productError && <p className="form-error" role="alert">{productError}</p>}
          <div className="data-table-wrap"><table className="data-table"><thead><tr><th>#</th><th>商品编码 / 名称</th><th>规格 / 单位</th><th>数量</th><th>含税单价</th><th>含税金额</th><th>操作</th></tr></thead><tbody>
            {lines.map((line, index) => <tr key={line.key}><td>{index + 1}</td><td style={{ minWidth: 230 }}>
              <select aria-label={`第${index + 1}行选择商品`} value={line.productId ?? ""} onChange={event => chooseProduct(line.key, Number(event.target.value))}><option value="">手工填写 / 非库存服务</option>{line.productId && !products.some(item => item.id === line.productId) && <option value={line.productId}>{line.productCode} · {line.productName}</option>}{products.map(product => <option key={product.id} value={product.id}>{product.code} · {product.name}</option>)}</select>
              <input aria-label={`第${index + 1}行商品名称`} required maxLength={200} placeholder="商品名称" readOnly={line.productId !== null} value={line.productName} onChange={event => patch(line.key, { productName: event.target.value })} />
            </td><td style={{ minWidth: 120 }}><input aria-label={`第${index + 1}行规格`} maxLength={200} readOnly={line.productId !== null} value={line.specification} onChange={event => patch(line.key, { specification: event.target.value })} placeholder="规格" /><input aria-label={`第${index + 1}行单位`} maxLength={32} readOnly={line.productId !== null} value={line.unit} onChange={event => patch(line.key, { unit: event.target.value })} placeholder="单位" /></td>
              <td><input aria-label={`第${index + 1}行数量`} type="number" required min="0.0001" step="0.0001" value={line.quantity} onChange={event => patch(line.key, { quantity: event.target.value })} style={{ width: 105 }} /></td>
              <td><input aria-label={`第${index + 1}行含税单价`} type="number" required min="0" step="0.0001" value={line.unitPrice} onChange={event => patch(line.key, { unitPrice: event.target.value })} style={{ width: 120 }} /></td>
              <td>{amounts[index] ? money(amounts[index]!.amountIncludingTax) : "—"}</td><td><button data-dirty-action type="button" className="icon-only" aria-label={`删除第${index + 1}行`} disabled={lines.length === 1} onClick={() => setLines(current => current.filter(row => row.key !== line.key))}><Trash2 size={16} /></button></td></tr>)}
          </tbody></table></div>
          <div className="review-actions"><span>共 {lines.length} 行 · 含税合计 <strong>{money(amounts.reduce((sum, value) => sum + (value?.amountIncludingTax ?? 0), 0))}</strong></span></div>
        </div>}
      </fieldset>
      {created && <p role="status">订单已保存；若列表刷新失败，可重新刷新，不会再次创建订单。</p>}
      {error && <p className="form-error" role="alert">{error}</p>}
      <div className="review-actions"><button data-dialog-dismiss type="button" className="secondary-btn" disabled={saving} onClick={onClose}>取消</button><button className="primary-btn" disabled={saving}>{saving ? "正在处理…" : created ? "刷新并完成" : "保存订单"}</button></div>
    </form>
  </GuardedModalLayer>;
}
