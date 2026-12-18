"use client";

import { useEffect, useRef, useState } from "react";
import { ArrowLeft, ChevronLeft, ChevronRight, Download, FileSpreadsheet, Layers, LoaderCircle, Search, UploadCloud } from "lucide-react";
import { sheetChunk, sheetCsv } from "../../lib/sheet-batches";
import styles from "./SheetDesk.module.css";

type Project = { id: string; name: string; modules: { value: string; label: string }[] };
type Meta = { name: string; headers: string[]; rows: number };
type Opened = { id: string; sheets: Meta[]; elapsedMs: number; file: string };
type Filter = { sheet: number; q: string; column: number | null; amount: number | null; multiplier: number | null; group: number | null; offset: number };
type Stats = { sum: string; min: string | null; max: string | null; valid: number; invalid: number; blank: number;
  groupCount: number; groups: { name: string; sum: string; count: number }[] };
type View = { total: number; rows: { index: number; values: string[] }[]; summary: Stats | null };
const first: Filter = { sheet: 0, q: "", column: null, amount: null, multiplier: null, group: null, offset: 0 };
const pageSize = 15;
const pretty = (n: number) => n.toLocaleString("zh-CN");
const message = (e: unknown) => e instanceof Error ? e.message : "处理失败，请重新打开文件";
const option = (v: string) => v === "" ? null : Number(v);

async function payload<T>(response: Response): Promise<T> {
  if (response.status === 401) window.dispatchEvent(new Event("zhixu-auth-expired"));
  const data = await response.json().catch(() => null);
  if (!response.ok || !data) throw new Error(data?.error ?? "请求失败，请稍后重试");
  return data as T;
}

export default function SheetDesk({ companyId, project, onExit }: {
  companyId: number; project: Project | null; onExit: () => void;
}) {
  const url = "/api/sheets?companyId=" + companyId;
  const active = useRef("");
  const controller = useRef<AbortController | null>(null);
  const [opened, setOpened] = useState<Opened | null>(null);
  const [filter, setFilter] = useState(first);
  const [search, setSearch] = useState("");
  const [view, setView] = useState<View | null>(null);
  const [elapsed, setElapsed] = useState(0);
  const [task, setTask] = useState("");
  const [error, setError] = useState("");
  const [note, setNote] = useState("");
  const [register, setRegister] = useState(false);
  const [moduleName, setModuleName] = useState("");
  const [chunkSize, setChunkSize] = useState(2000);
  const [startAt, setStartAt] = useState(0);
  const stop = useRef(false);
  const busy = !!task;
  const sheet = opened?.sheets[filter.sheet];
  const stats = view?.summary;
  const pages = Math.ceil((view?.total ?? 0) / pageSize);
  const current = Math.floor(filter.offset / pageSize) + 1;
  useEffect(() => () => {
    stop.current = true;
    controller.current?.abort();
    if (active.current) void fetch(url, { method: "DELETE", headers: { "x-sheet-id": active.current }, keepalive: true }).catch(() => {});
  }, [url]);

  async function request<T>(params: Record<string, unknown>) {
    const response = await fetch(url, { method: "PUT", headers: { "content-type": "application/json", "x-sheet-id": active.current },
      body: JSON.stringify(params), signal: controller.current?.signal });
    return payload<{ result: T; elapsedMs: number }>(response);
  }
  async function run(label: string, action: () => Promise<void>) {
    if (controller.current) return;
    controller.current = new AbortController();
    setError(""); setNote(""); setTask(label); stop.current = false;
    try { await action(); } catch (e) { setError(message(e)); }
    finally { controller.current = null; setTask(""); }
  }
  async function refresh(next: Filter) {
    const data = await request<View>({ op: "query", ...next, limit: pageSize });
    setFilter(next); setSearch(next.q); setView(data.result); setElapsed(data.elapsedMs);
  }
  function apply(patch: Partial<Filter>) {
    void run("正在计算", () => refresh({ ...filter, q: search.trim(), offset: 0, ...patch }));
  }
  async function release() {
    if (active.current) await fetch(url, { method: "DELETE", headers: { "x-sheet-id": active.current } }).catch(() => {});
    active.current = "";
    setOpened(null); setFilter(first); setSearch(""); setView(null); setRegister(false); setStartAt(0);
  }
  function open(file: File) {
    void run("正在读取工作表", async () => {
      const format = file.name.split(".").pop()?.toLowerCase();
      if (!format || !["csv", "xlsx"].includes(format)) throw new Error("请选择 XLSX 或 UTF-8 CSV 文件");
      if (!file.size || file.size > 32 * 1024 * 1024) throw new Error("文件应非空并且不超过 32 MiB");
      const response = await fetch(url + "&format=" + format, { method: "POST", body: file, signal: controller.current?.signal });
      const data = await payload<Opened>(response);
      active.current = data.id;
      setOpened({ ...data, file: file.name });
      try { await refresh(first); } catch (error) { await release(); throw error; }
    });
  }
  function download() {
    if (!sheet || !view || !opened || !view.total) return;
    void run("准备导出", async () => {
      const blobs = [new Blob(["\uFEFF", sheetCsv([sheet.headers])])];
      let size = blobs[0].size;
      for (let offset = 0; offset < view.total;) {
        setTask("正在导出 " + pretty(offset) + " / " + pretty(view.total));
        const { result } = await request<{ rows: string[][] }>({ op: "export", sheet: filter.sheet, q: filter.q, column: filter.column, offset, limit: 250 });
        if (!result.rows.length) throw new Error("导出数据不完整，请重试");
        const blob = new Blob([sheetCsv(result.rows)]);
        size += blob.size;
        if (size > 96 * 1024 * 1024) throw new Error("导出超过 96 MiB，请缩小搜索范围");
        blobs.push(blob); offset += result.rows.length;
        if (stop.current) return;
      }
      const link = document.createElement("a");
      link.download = opened.file.replace(/\.[^.]+$/, "") + "-" + sheet.name + "-筛选.csv";
      link.href = URL.createObjectURL(new Blob(blobs, { type: "text/csv;charset=utf-8" }));
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 30_000);
      setNote("已生成 " + pretty(view.total) + " 行 CSV。编码和账号列请在 Excel 中按文本导入。");
    });
  }
  function submitBatches() {
    if (!project || !sheet || !opened || !moduleName || filter.q || startAt >= sheet.rows) return;
    void run("正在登记", async () => {
      let count = 0, skipped = 0;
      for (let offset = startAt; offset < sheet.rows;) {
        const n = Math.min(chunkSize, sheet.rows - offset);
        setTask("登记数据行 " + pretty(offset + 1) + " – " + pretty(offset + n));
        const { result } = await request<{ rows: string[][] }>({ op: "batch", sheet: filter.sheet, offset, limit: n });
        if (result.rows.length !== n || stop.current) {
          if (stop.current) break;
          throw new Error("批次行数不完整，已暂停登记");
        }
        const body = new FormData();
        body.set("companyId", String(companyId)); body.set("module", moduleName); body.set("sortOrder", String(offset));
        const filename = opened.file.replace(/\.[^.]+$/, "") + "-" + sheet.name + "-" + (offset + 1) + "-" + (offset + n) + ".json";
        body.set("file", sheetChunk(sheet.name, sheet.headers, result.rows, offset), filename);
        const response = await fetch("/api/migrations/projects/" + encodeURIComponent(project.id) + "/files", { method: "POST", body, signal: controller.current?.signal });
        const reply = await response.json().catch(() => null);
        if (response.ok && reply?.file?.id) count++;
        else if (response.status === 409 && reply?.code === "duplicate_file" && reply?.existingProjectId === project.id) skipped++;
        else throw new Error("已暂停在第 " + (offset + 1) + " 行。" + (reply?.error || "请检查网络后重试"));
        offset += n; setStartAt(offset);
        if (stop.current) break;
      }
      setNote("本次登记 " + count + " 批，已跳过同项目的 " + skipped + " 个重复批次。请返回项目继续分析和审核。");
    });
  }

  const options = sheet?.headers.map((name, i) => <option key={i} value={i}>{name}</option>);
  return <div className={styles.desk}>
    <header className={styles.title}>
      <div><span className="eyebrow">数据中心</span><h1>大表处理</h1></div>
      <button className="secondary-btn" disabled={busy} onClick={onExit}><ArrowLeft size={15} />返回项目</button>
    </header>

    {!opened && <div className={styles.empty}>
      <FileSpreadsheet size={40} strokeWidth={1.5} />
      <h2>打开一份 Excel 或 CSV</h2>
      <p>搜索整张表，按客户、商品或部门核对金额，再导出匹配行或分批登记。</p>
      <label className={"primary-btn " + styles.picker}><UploadCloud size={17} />选择大表
        <input type="file" aria-label="选择大表" accept=".xlsx,.csv" disabled={busy} onChange={event => {
          const file = event.currentTarget.files?.[0]; event.currentTarget.value = ""; if (file) open(file);
        }} />
      </label>
      <small>XLSX 或 UTF-8 CSV · 最大 32 MiB · 合计 10 万行、200 万格 · 每表 100 列</small>
      <small>第一行为表头，公式请先粘贴为值。打开、搜索和汇总只使用本机服务内存，闲置 10 分钟自动释放。</small>
    </div>}

    {opened && sheet && <section className={styles.box}>
      <div className={styles.row}>
        <FileSpreadsheet size={23} color="#10845a" />
        <div className={styles.filename}><strong>{opened.file}</strong><small>Rust · 读取 {pretty(opened.elapsedMs)} ms · {pretty(sheet.rows)} 行 · {sheet.headers.length} 列</small></div>
        <select aria-label="工作表" value={filter.sheet} disabled={busy} onChange={e => {
          setStartAt(0); setRegister(false); apply({ ...first, sheet: Number(e.target.value) });
        }}>{opened.sheets.map((item, i) => <option value={i} key={i}>{item.name}</option>)}</select>
        <button className="secondary-btn" disabled={busy} onClick={() => void run("关闭文件", release)}>更换文件</button>
        <button className="secondary-btn" disabled={busy || !view?.total} onClick={download}><Download size={15} />导出筛选</button>
        <button className="primary-btn" disabled={busy} onClick={() => setRegister(!register)}><Layers size={15} />分批登记</button>
      </div>
      {register && <div className={styles.plan}>
        {!project ? <p>请先返回项目，创建或选中允许登记的项目，再打开大表。</p> :
        filter.q ? <p>分批登记使用整张工作表。请先清空搜索条件，或直接导出筛选结果。</p> : <>
          <strong>{project.name}</strong>
          <div className={styles.row}>
            <select aria-label="登记模块" disabled={busy || startAt > 0} value={moduleName} onChange={e => setModuleName(e.target.value)}>
              <option value="">选择登记模块</option>{project.modules.map(m => <option value={m.value} key={m.value}>{m.label}</option>)}
            </select>
            <select aria-label="每批行数" disabled={busy} value={chunkSize} onChange={e => setChunkSize(Number(e.target.value))}>
              {[2000, 1000, 500, 100, 20].map(n => <option key={n} value={n}>每批 {pretty(n)} 行</option>)}
            </select>
            <small>已处理 {pretty(startAt)} / {pretty(sheet.rows)} 行</small>
            {busy ? <button className="secondary-btn" onClick={() => { stop.current = true; }}>暂停登记</button> :
              <button className="primary-btn" disabled={!moduleName || startAt >= sheet.rows} onClick={submitBatches}>
                {startAt >= sheet.rows ? "登记完成" : startAt ? "继续登记" : "确认登记 " + Math.ceil(sheet.rows / chunkSize) + " 批"}
              </button>}
          </div>
          <p>仅将当前整张表按原顺序登记为 JSON 批次，保存在选中项目中。后续仍需分析、审核和确认入库。跨行订单请先核对批次边界。</p>
        </>}
      </div>}
      <div className={styles.filters}>
        <form onSubmit={e => { e.preventDefault(); apply({}); }}>
          <label>搜索范围<select aria-label="搜索范围" disabled={busy} value={filter.column ?? ""} onChange={e => apply({ column: option(e.target.value) })}><option value="">全部列</option>{options}</select></label>
          <label className={styles.grow}>关键词<input type="search" value={search} maxLength={160} disabled={busy} onChange={e => setSearch(e.target.value)} placeholder="多个关键词用空格分隔" /></label>
          <button className="primary-btn" disabled={busy}><Search size={15} />搜索</button>
          <button type="button" className="secondary-btn" disabled={busy} onClick={() => apply({ q: "", column: null })}>清空</button>
        </form>
        <label>求和列<select aria-label="求和列" disabled={busy} value={filter.amount ?? ""} onChange={e => {
          const amount = option(e.target.value); apply({ amount, group: amount == null ? null : filter.group, multiplier: amount == null ? null : filter.multiplier });
        }}><option value="">选择数值列</option>{options}</select></label>
        <label>乘以<select aria-label="乘以" disabled={busy || filter.amount === null} value={filter.multiplier ?? ""} onChange={e => apply({ multiplier: option(e.target.value) })}><option value="">不相乘</option>{options}</select></label>
        <label>分组列<select aria-label="分组列" disabled={busy || filter.amount === null} value={filter.group ?? ""} onChange={e => apply({ group: option(e.target.value) })}><option value="">不分组</option>{options}</select></label>
      </div>
      {stats && <div className={styles.stats}>
        {[[sheet.headers[filter.amount!] + (filter.multiplier === null ? "合计" : " × " + sheet.headers[filter.multiplier] + " 合计"),stats.sum],["最小值",stats.min ?? "—"],["最大值",stats.max ?? "—"],["有效 / 空白 / 无效",[stats.valid,stats.blank,stats.invalid].map(pretty).join(" / ")]].map(([title,value]) =>
          <div key={title}><small>{title}</small><strong>{value}</strong></div>)}
      </div>}
      {stats && filter.multiplier !== null && <small>每行相乘后四舍五入到分，再汇总。导出及登记均保留原列。</small>}
      {stats && (stats.invalid > 0 || stats.blank > 0) && <p className={styles.warn}>空白和无效数值未参与汇总。最多支持 6 位小数，请核对数据。</p>}
      {stats && stats.groups.length > 0 && <details className={styles.groups} open>
        <summary>按{sheet.headers[filter.group!]}汇总 · {pretty(stats.groupCount)} 组，按金额显示前 30 组</summary>
        <div>{stats.groups.map((item,i) => <span key={i}>{item.name || "未填写"} <small>{pretty(item.count)} 行</small><b>{item.sum}</b></span>)}</div>
      </details>}
    </section>}

    {task && <div role="status" className={styles.status}><LoaderCircle className="data-migration-spinner" size={16}/>{task}</div>}
    {error && <div role="alert" className={styles.warn}>{error}</div>}
    {note && <div role="status" className={styles.status}>{note}</div>}
    {view && sheet && <section className={styles.box}>
      <div className={styles.row}>
        <strong>匹配 {pretty(view.total)} 行</strong>
        <small className={styles.grow}>{pretty(elapsed)} ms · 数据序号不含表头和空行{filter.q && " · 当前搜索「" + filter.q + "」"}</small>
        <button className="secondary-btn" aria-label="上一页" disabled={busy || current <= 1} onClick={() => apply({ offset: filter.offset - pageSize, q: filter.q })}><ChevronLeft size={15}/></button>
        <small>{current} / {Math.max(pages, 1)}</small>
        <button className="secondary-btn" aria-label="下一页" disabled={busy || current >= pages} onClick={() => apply({ offset: filter.offset + pageSize, q: filter.q })}><ChevronRight size={15}/></button>
      </div>
      <div className={styles.scroll}><table aria-label="大表预览">
        <thead><tr><th>数据序号</th>{sheet.headers.map((h,i) => <th key={i}>{h}</th>)}</tr></thead>
        <tbody>{view.rows.map(row => <tr key={row.index}><td>{pretty(row.index + 1)}</td>{row.values.map((v,i) =>
          <td title={v} key={i} className={i === filter.amount ? styles.number : ""}>{v}</td>)}</tr>)}</tbody>
      </table>{view.total === 0 && <p>没有匹配的数据，请调整搜索词。</p>}</div>
    </section>}
  </div>;
}
