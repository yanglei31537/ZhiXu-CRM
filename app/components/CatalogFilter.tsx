"use client";

import { useEffect, useState } from "react";
import { Filter, Search, X } from "lucide-react";
import { catalogFields, customEntity, isFilterableField, type CatalogCriterion, type CatalogEntity } from "../../lib/catalog-filter-types";
import BusinessFormModal from "./BusinessFormModal";
import { useCustomFieldDefinitions } from "./CustomFieldValuesEditor";
import styles from "./CatalogFilter.module.css";

type Props = {
  companyId: number;
  entity: CatalogEntity;
  includeArchived: boolean;
  query: string;
  filters: CatalogCriterion[];
  onChange: (next: CatalogCriterion[]) => void;
};
type Choice = { value: string; label: string; count: number };
type Facet = { options: Choice[]; missing: number; hasMore: boolean };
type Field = { key: string; label: string };
const titles = { products: "商品", suppliers: "供应商", categories: "商品分类", brands: "品牌" };
const labelKey = (key: string, value: string) => JSON.stringify([key, value]);

// The list depends on the other columns, never on the boxes being checked in this one.
function useOptions(props: Props, draft: CatalogCriterion[], facet: string, keyword: string) {
  const params = new URLSearchParams({ companyId: String(props.companyId), entity: props.entity });
  if (props.includeArchived) params.set("includeArchived", "1");
  if (props.query) params.set("q", props.query);
  const url = "/api/products/filter?" + params;
  const body = JSON.stringify({ filters: draft.filter(item => item.key !== facet), facet, keyword: keyword.trim() });
  const [attempt, setAttempt] = useState(0);
  const key = JSON.stringify([url, body, attempt]);
  const [result, setResult] = useState<{ key: string; data?: Facet; error?: string }>();
  const delay = keyword.trim() ? 240 : 0;
  useEffect(() => {
    if (!facet) return;
    const controller = new AbortController();
    const timer = window.setTimeout(async () => {
      try {
        const response = await fetch(url, {
          method: "POST", credentials: "same-origin", cache: "no-store", signal: controller.signal,
          headers: { "Content-Type": "application/json" }, body,
        });
        const data = await response.json();
        if (!response.ok) throw new Error(data.error || "筛选项加载失败");
        if (!controller.signal.aborted) setResult({ key, data });
      } catch (reason) {
        if (!controller.signal.aborted) setResult({ key, error: reason instanceof Error ? reason.message : "筛选项加载失败" });
      }
    }, delay);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [body, delay, facet, key, url]);
  return { ...(result?.key === key ? result : {}), retry: () => setAttempt(n => n + 1), release: () => setResult(undefined) };
}

export default function CatalogFilter(props: Props) {
  return <ScopedFilter key={props.companyId + ":" + props.entity} {...props} />;
}

function ScopedFilter(props: Props) {
  const { companyId, entity, filters, onChange } = props;
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<CatalogCriterion[]>([]);
  const [active, setActive] = useState("");
  const [keyword, setKeyword] = useState("");
  const [labels, setLabels] = useState(new Map<string, string>());
  const native = catalogFields[entity];
  const custom = useCustomFieldDefinitions(companyId, customEntity[entity], open || filters.some(f => f.key.startsWith("custom:")));
  const extra = custom.fields.filter(f => isFilterableField(f.fieldKey, f.label))
    .map(f => ({ key: "custom:" + f.fieldKey, label: f.label }));
  const fields = [...native, ...extra];
  const field = fields.find(f => f.key === active);
  const { data, error, retry, release } = useOptions(props, draft, open && field ? active : "", keyword);
  const selected = draft.find(f => f.key === active) ?? { key: active, values: [], empty: false };
  const atFieldLimit = draft.length >= 12 && !draft.some(f => f.key === active);
  const atValueLimit = selected.values.length >= 100;
  const visible = data?.options ?? [];
  const hidden = keyword.trim() ? [] : selected.values.filter(v => !visible.some(o => o.value === v));

  const showEmpty = !!data && !keyword.trim() && (data.missing > 0 || selected.empty);
  const union = Array.from(new Set([...selected.values, ...visible.map(item => item.value)]));
  const allChecked = union.length === selected.values.length && (!showEmpty || selected.empty);

  function close() {
    setOpen(false);
    setDraft([]);
    release();
  }
  function move(key: string) { setActive(key); setKeyword(""); }
  function choose(values: string[], empty: boolean) {
    const next = draft.filter(f => f.key !== active);
    if (values.length || empty) next.push({ key: active, values, empty });
    // Keep only the labels needed for the draft and for cancelling back to the current selection.
    const known = new Map<string, string>();
    for (const f of [...filters, ...next]) for (const value of f.values) {
      const key = labelKey(f.key, value);
      known.set(key, labels.get(key) ?? value);
    }
    for (const item of visible) if (values.includes(item.value)) known.set(labelKey(active, item.value), item.label);
    setLabels(known);
    setDraft(next);
  }
  function toggle(value: string) {
    const picked = selected.values.includes(value);
    if (!picked && (atFieldLimit || atValueLimit)) return;
    choose(picked ? selected.values.filter(v => v !== value) : [...selected.values, value], selected.empty);
  }
  function fieldButton(f: Field) {
    const condition = draft.find(item => item.key === f.key);
    return <button key={f.key} type="button" aria-pressed={f.key === active} onClick={() => move(f.key)}>
      <span title={f.label}>{f.label}</span>
      {condition && <b>{condition.values.length + Number(condition.empty)}</b>}
    </button>;
  }
  function option(value: string, label: string, count?: number) {
    const checked = selected.values.includes(value);
    return <label className={styles.option} key={value}>
      <input type="checkbox" checked={checked} onChange={() => toggle(value)} disabled={!checked && (atFieldLimit || atValueLimit)} />
      <span title={label}>{label}</span>{count !== undefined && <small>{count.toLocaleString("zh-CN")}</small>}
    </label>;
  }
  const reset = keyword ? () => setKeyword("") : () => setDraft([]);
  return <>
    <button type="button" className={"icon-text-btn " + styles.trigger} aria-haspopup="dialog" aria-expanded={open}
      data-filtered={!!filters.length} onClick={() => { setDraft(filters); move(filters[0]?.key ?? native[0].key); setOpen(true); }}>
      <Filter size={15} aria-hidden="true" />筛选{filters.length > 0 && <b>{filters.length}</b>}
    </button>
    {filters.length > 0 && <div className={styles.chips} aria-label="已应用的筛选条件">
      {filters.map(f => {
        const name = fields.find(item => item.key === f.key)?.label ?? "自定义字段";
        const names = f.values.map(value => labels.get(labelKey(f.key, value)) ?? value);
        if (f.empty) names.push("空白");
        const summary = name + " · " + names.slice(0, 2).join("、") + (names.length > 2 ? " 等 " + names.length + " 项" : "");
        return <button type="button" key={f.key} title={summary} aria-label={"移除筛选 " + summary}
          onClick={() => onChange(filters.filter(item => item.key !== f.key))}>
          <span>{summary}</span><X size={13} aria-hidden="true" />
        </button>;
      })}
      <button type="button" className={styles.link} onClick={() => onChange([])}>清除筛选</button>
    </div>}
    {open && <BusinessFormModal title={"筛选" + titles[entity]} busy={false} onClose={close} cardClassName={styles.dialog}>
      <div className={styles.panel} data-workspace-filter="">
        <div className={styles.fields} role="group" aria-label="选择筛选字段">
          <h3>常用字段</h3>{native.slice(0, 3).map(fieldButton)}
          {custom.loading && <p role="status">正在读取字段…</p>}
          {custom.error && <p role="alert">{custom.error} <button type="button" className={styles.link} onClick={custom.retry}>重试</button></p>}
          {extra.length > 0 && <><h3>自定义字段</h3>{extra.map(fieldButton)}</>}
          {native.length > 3 && <><h3>更多字段</h3>{native.slice(3).map(fieldButton)}</>}
        </div>
        <div className={styles.choices}>
          <div className={styles.search}>
            <Search size={15} aria-hidden="true" />
            <input type="search" maxLength={160} value={keyword} aria-label={"搜索" + (field?.label ?? "筛选项")}
              placeholder={"搜索" + (field?.label ?? "筛选项")} onChange={e => setKeyword(e.target.value)}
              onKeyDown={e => {
                if (e.nativeEvent.isComposing) return;
                if (e.key === "Escape" && keyword) { e.stopPropagation(); e.preventDefault(); setKeyword(""); }
                if (e.key === "Enter" && visible.length === 1) { e.preventDefault(); toggle(visible[0].value); }
              }} />
          </div>
          <div className={styles.summary}>
            <span>已选 {selected.values.length + Number(selected.empty)} 项</span>
            {data && !data.hasMore && visible.length > 0 && <button type="button" className={styles.link}
              disabled={atFieldLimit || union.length > 100 || allChecked}
              onClick={() => choose(union, selected.empty || showEmpty)}>{keyword.trim() ? "全选匹配项" : "全选"}</button>}
            <button type="button" className={styles.link} disabled={!selected.values.length && !selected.empty}
              onClick={() => choose([], false)}>清空此列</button>
          </div>
          <div className={styles.list} key={active + keyword} role="group" aria-label={field?.label ?? "选项"}>
            {!field && !custom.loading && <p role="status">此字段不可用，请清空此列或选择其他字段。</p>}
            {error && <p role="alert">{error} <button className={styles.link} type="button" onClick={retry}>重试</button></p>}
            {!data && !error && (field || custom.loading) && <p role="status">正在读取筛选项…</p>}
            {data && <>
              {showEmpty && <label className={styles.option}>
                <input type="checkbox" checked={selected.empty} disabled={atFieldLimit}
                  onChange={e => choose(selected.values, e.target.checked)} />
                <span>（空白）</span><small>{data.missing.toLocaleString("zh-CN")}</small>
              </label>}
              {hidden.map(v => option(v, labels.get(labelKey(active, v)) ?? v))}
              {visible.map(o => option(o.value, o.label, o.count))}
              {data.hasMore && <p role="status">已显示前 {visible.length} 项。请搜索更具体的内容。</p>}
              {!visible.length && (keyword.trim() || !data.missing) && <p role="status">没有符合条件的值
                {(keyword || draft.length > 0) && <>　<button type="button" className={styles.link} onClick={reset}>{keyword ? "清空搜索" : "重置条件"}</button></>}
              </p>}
            </>}
          </div>
          {(atFieldLimit || atValueLimit) && <p role="status">{atFieldLimit ? "最多筛选 12 个字段。" : "每个字段最多勾选 100 项。"}</p>}
        </div>
      </div>
      <div className={styles.footer}>
        <button type="button" className={styles.link} onClick={() => { setDraft([]); setKeyword(""); }}>重置</button>
        <span>同列满足任一项，不同列需同时满足</span>
        <button type="button" className="icon-text-btn" onClick={close}>取消</button>
        <button type="button" className="primary-btn" onClick={() => { onChange(draft); close(); }}>应用筛选</button>
      </div>
    </BusinessFormModal>}
  </>;
}
