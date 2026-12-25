"use client";

import { useEffect, useRef, useState } from "react";
import { ArrowLeft, FileUp, RefreshCw } from "lucide-react";
import type { GrowthProps } from "../../lib/growth-types";
import {
  dates, entities, fields, orderStatuses, phases, requiredFields, states, suggestField, targets, type Batch, type Config,
  originalLine, type CsvKind, type Entity, type Job, type MigrationIndex, type SheetRule, type StatusRule,
} from "../../lib/growth-migration-config";
import { csvHeaders, csvPacketForm, splitLocalCsv, type CsvPlan } from "../../lib/growth-migration-csv";
import css from "./MigrationPanel.module.css";

type Mutation = (action: string, extra?: Record<string, unknown>) => void;
type Preview = {
  rows: { row: number; sheet: string; file: string; entity: Entity; externalKey: string; preview: Record<string, string> }[];
  page: number; pages: number;
};
const message = (e: unknown) => e instanceof Error ? e.message : "读取失败，请刷新进度";
const number = (n: number) => n.toLocaleString("zh-CN");
const jobPath = (url: string, id: string) => url + "&id=" + encodeURIComponent(id);
async function request<T>(url: string, signal: AbortSignal, body?: FormData | Record<string, unknown>): Promise<T> {
  const form = body instanceof FormData;
  const response = await fetch(url, {
    signal, method: body ? "POST" : "GET", cache: "no-store",
    headers: !body || form ? undefined : { "Content-Type": "application/json" },
    body: !body || form ? body : JSON.stringify(body),
  });
  const result = await response.json().catch(() => null);
  if (!response.ok || !result) throw new Error(result?.error || "连接中断，请刷新后核对本批进度");
  return result;
}

type SavePackets = (plan: CsvPlan, provider: string, version: string) => void;
function LargeCsv({ disabled, provider, version, save }: { disabled: boolean; provider: string; version: string; save: SavePackets }) {
  const [file, setFile] = useState<File>(), [columns, setColumns] = useState<string[]>([]);
  const [kind, setKind] = useState<CsvKind | "">(""), [identity, setIdentity] = useState(""), [grossField, setGross] = useState("");
  const [plan, setPlan] = useState<CsvPlan>(), [error, setError] = useState(""), [progress, setProgress] = useState<number>();
  const operation = useRef<AbortController | null>(null);
  useEffect(() => () => operation.current?.abort(), []);
  const locked = disabled || progress !== undefined;
  async function pick(next?: File) {
    operation.current?.abort();
    setFile(next); setPlan(undefined); setColumns([]); setIdentity(""); setGross(""); setError("");
    if (!next) return;
    const ctl = new AbortController();
    operation.current = ctl;
    try {
      const headers = await csvHeaders(next, ctl.signal);
      if (!ctl.signal.aborted) setColumns(headers);
    } catch (e) { if (!ctl.signal.aborted) setError(message(e)); }
  }
  async function split() {
    if (!file || !kind || locked) return;
    const ctl = new AbortController();
    operation.current = ctl;
    setError(""); setProgress(0); setPlan(undefined);
    try {
      const next = await splitLocalCsv(file, { entity: kind, identity, grossField: kind === "order_item" ? grossField : "" },
        ctl.signal, bytes => setProgress(Math.round(100 * bytes / file.size)));
      if (!ctl.signal.aborted) setPlan(next);
    } catch (e) { if (!ctl.signal.aborted) setError(message(e)); }
    finally { if (!ctl.signal.aborted) setProgress(undefined); }
  }
  return <>
    <span className={css.note}>UTF-8 CSV，最多 128 MiB、50 万行、99 列。只处理一种档案或包含完整订单信息的明细表。双表订单请用普通上传。</span>
    <input disabled={locked} aria-label="选择本机大 CSV" type="file" accept=".csv" onChange={e => pick(e.target.files?.[0])} />
    <div className={css.grid}>
      <label>数据类型<select disabled={locked} value={kind} onChange={e => { setKind(e.target.value as CsvKind); setIdentity(""); setGross(""); setPlan(undefined); }}>
        <option value="">请选择</option>{Object.entries(entities).filter(([key]) => key !== "order").map(([k,v]) => <option key={k} value={k}>{v}</option>)}
      </select></label>
      <label>{kind === "order_item" ? "整张原单的唯一键" : "档案唯一编码"}<select disabled={locked || !kind} value={identity} onChange={e => { setIdentity(e.target.value); setPlan(undefined); }}>
        <option value="">请选择来源列</option>{columns.map(h => <option key={h}>{h}</option>)}
      </select></label>
      {kind === "order_item" && <label>明细含税金额<select disabled={locked} value={grossField} onChange={e => { setGross(e.target.value); setPlan(undefined); }}>
        <option value="">请选择金额列</option>{columns.map(h => <option key={h}>{h}</option>)}
      </select></label>}
    </div>
    <div className={css.row}>
      <button type="button" disabled={locked || !identity || (kind === "order_item" && !grossField)} onClick={split}>在本机检查并分包</button>
      {progress !== undefined && <><span role="status">已读取 {progress}%</span>
        <button type="button" onClick={() => { operation.current?.abort(); setProgress(undefined); }}>停止分包</button></>}
    </div>
    {error && <div className={css.alert} role="alert">{error}</div>}
    {plan && <>
      <div role="status"><strong>{number(plan.total)} 行，分为 {plan.packets.length} 包</strong>
        {plan.gross && " · " + number(plan.groups) + " 张原单 · 含税 ¥" + plan.gross} · 仅在本机分包，尚未入库</div>
      <div className={css.note}>逐包保存为待核对任务，先核对第 1 包，后续包可复用模板。中断后可重新选取相同文件和配置，已登记的包会自动匹配。</div>
      <div className={css.row}><button type="button" className={css.primary} disabled={locked || !provider.trim() || !version.trim()} onClick={() => save(plan, provider, version)}>
        保存为待核对任务</button>{(!provider.trim() || !version.trim()) && "请先填写来源账套和导出版本"}</div>
    </>}
  </>;
}

function Upload({ index, disabled, submit, save }: { index: MigrationIndex; disabled: boolean; submit: (form: FormData) => void; save: SavePackets }) {
  const [provider, setProvider] = useState(""), [version, setVersion] = useState("");
  const [template, choose] = useState("");
  const [large, setLarge] = useState(false);
  return <form className={css.block} onSubmit={event => {
    event.preventDefault();
    if (!large) submit(new FormData(event.currentTarget));
  }}>
    <div className={css.row}><strong>导入旧系统数据</strong><span className={css.note}>仅在本地识别，审批后分批写入</span></div>
    <div className={css.grid}>
      <label>已确认模板<select value={template} disabled={disabled} onChange={e => {
        const i = e.target.value;
        choose(i);
        setProvider(i ? index.templates[Number(i)].provider : "");
        setVersion(i ? index.templates[Number(i)].version : "");
      }}>
        <option value="">新来源或新版本</option>
        {index.templates.map((item, i) => <option value={i} key={i}>{item.provider} · {item.version}（第 {item.revision} 版）</option>)}
      </select></label>
      <label>来源系统和账套<input disabled={disabled} name="provider" value={provider} maxLength={100} required placeholder="如 旧 ERP · 华东账套"
        onChange={e => { choose(""); setProvider(e.target.value); }} /></label>
      <label>导出版本<input disabled={disabled} name="version" value={version} maxLength={60} required placeholder="如 2024 版"
        onChange={e => { choose(""); setVersion(e.target.value); }} /></label>
    </div>
    <div className={css.row}>
      <button type="button" disabled={disabled} aria-pressed={!large} className={!large ? css.primary : undefined} onClick={() => setLarge(false)}>普通上传</button>
      <button type="button" disabled={disabled} aria-pressed={large} className={large ? css.primary : undefined} onClick={() => setLarge(true)}>本机大 CSV 分包</button>
    </div>
    {large ? <LargeCsv disabled={disabled} provider={provider} version={version} save={save} /> : <>
    <div className={css.row}>
      <input aria-label="选择本地迁移文件" type="file" name="file" required accept=".zip,.xlsx,.csv,.json" />
      <button className={css.primary} disabled={disabled} type="submit"><FileUp size={16} />读取文件</button>
    </div>
    <div className={css.note}>可用 ZIP 打包客户组、客户、商品和历史订单，或单传 XLSX、CSV、JSON。重复导出请保留文件名和表名。</div>
    </>}
    <details><summary>文件限制与导入顺序</summary>
      <p>每包最多 20 个文件、40 张表，压缩前后均不超过 20 MiB。每表最多 2,000 行、100 列，每文件 5,000 行，整包最多 2 万行、50 万个单元格。超过时请按完整原单分包。</p>
      <p>先客户组，再客户、商品、订单。每阶段独立审批。历史订单只做归档，不改变库存、回款或开票记录。请将订单状态转换为系统支持的值，保留稳定的来源单号和明细键。</p>
    </details>
  </form>;
}

function Mapping({ job, disabled, act }: { job: Job; disabled: boolean; act: Mutation }) {
  const [config, setConfig] = useState(job.config);
  const segment = job.manifest.segment;
  const hasOrders = config.rules.some(rule => rule.entity === "order" || rule.entity === "order_item");
  const patch = (index: number, change: Partial<SheetRule>) => setConfig(old => ({
    ...old, rules: old.rules.map((rule, i) => segment || i === index ? { ...rule, ...change } : rule),
  }));
  const setStatus = (index: number, change: Partial<StatusRule>) => setConfig(old => ({
    ...old, statuses: old.statuses.map((item, i) => i === index ? { ...item, ...change } : item),
  }));
  return <fieldset className={css.block} disabled={disabled}>
    <strong>{job.previousRevision ? "已套用第 " + job.previousRevision + " 版模板，展开查看变动" : "首次导入，请核对表头含义"}</strong>
    <span className={css.note}>本地按表名和列名预填。无法识别的列请手动选择目标或明确忽略。</span>
    {job.manifest.warnings.map((w,i) => <div key={i} className={css.alert}>{w}</div>)}
    {segment && <span className={css.note}>本包共 {config.rules.length} 张同结构分表，以下设置一次应用到全部分表。归组列和对账列已锁定。</span>}
    {config.rules.slice(0, segment ? 1 : undefined).map((rule, index) => {
      const sheet = job.manifest.sheets[index], changes = job.changes[index], labels = job.manifest.files[sheet.file];
      const selected = rule.entity;
      return <details key={rule.key} open={changes.length > 0} className={css.sheet}>
        <summary>{segment?.name || labels.name + " / " + sheet.name} · {number(segment?.rows || sheet.count)} 行 · {selected ? entities[selected] : "请选择类型"} · {changes.length ? "待核对" : "已匹配"}</summary>
        {changes.length > 0 && changes[0] !== "新表" && <p className={css.alert}>{changes.join("，")}</p>}
        <div className={css.grid}>
          <label>工作表类型<select disabled={!!segment} value={selected} onChange={e => {
            const entity = e.target.value as Entity;
            patch(index, { entity, date: "", mapping: Object.fromEntries(sheet.headers.map(h => [h, suggestField(entity, h)])) });
          }}><option value="">请选择</option>{Object.entries(entities).map(([k,v]) => <option key={k} value={k}>{v}</option>)}</select></label>
          {Object.values(rule.mapping).includes("orderDate") && <label>来源日期格式<select value={rule.date} onChange={e => patch(index, { date: e.target.value as SheetRule["date"] })}>
            <option value="">请选择</option>{Object.entries(dates).filter(([k]) => k !== "excel" || sheet.excelDateSystem).map(([k,v]) => <option key={k} value={k}>{v}</option>)}
          </select></label>}
        </div>
        {selected && <>
          <div className={css.note}>必填字段包括 {requiredFields[selected].map(k => fields[k]).join("、")}</div>
          <div className={css.grid}>{sheet.headers.filter(h => !segment || h !== originalLine).map(header => <label key={header} className={!rule.mapping[header] || changes.includes("新增 " + header) ? css.pending : undefined}>
            {header}<select disabled={header === segment?.identity || header === segment?.grossField} value={rule.mapping[header]} onChange={e => patch(index, { mapping: { ...rule.mapping, [header]: e.target.value } })}>
              <option value="">请选择</option><option value="-">忽略这列</option>
              {targets[selected].map(k => <option key={k} value={k}>{fields[k]}</option>)}
            </select>
          </label>)}</div>
        </>}
      </details>;
    })}
    {hasOrders && <>
      <div className={css.grid}>
        <label>订单关联方式<select value={config.relation} onChange={e => setConfig({ ...config, relation: e.target.value as Config["relation"] })}>
          <option value="">请选择</option><option value="joined">按来源订单键关联头、明细</option><option value="flat">仅明细，每行含订单信息</option>
        </select></label>
        <label>来源币种<select value={config.currency} onChange={e => setConfig({ ...config, currency: e.target.value as Config["currency"] })}>
          <option value="">待确认</option><option value="CNY">人民币 CNY</option>
        </select></label>
        <label>单价口径<select value={config.priceBasis} onChange={e => setConfig({ ...config, priceBasis: e.target.value as Config["priceBasis"] })}>
          <option value="">待确认</option><option value="tax_inclusive">含税单价</option>
        </select></label>
      </div>
      <span className={css.note}>来源订单键优先，空缺时取原单号。明细键可用来源行号。税率用 0 至 1 的小数。单价、税额、总额不自动换算。</span>
      <details className={css.sheet}>
        <summary>订单、开票、回款状态对照 · 已保存 {config.statuses.length} 项</summary>
        <p>如果旧系统使用自有状态名称或编号，请逐项指定含义。标准值原样保留，未识别的状态会阻止归档。</p>
        {config.statuses.map((item, i) => <div key={i} className={css.grid}>
          <label>状态字段<select value={item.field} onChange={e => setStatus(i, { field: e.target.value as StatusRule["field"], target: "" })}>
            {Object.keys(orderStatuses).map(field => <option key={field} value={field}>{field === "status" ? "订单状态" : fields[field]}</option>)}
          </select></label>
          <label>旧系统状态<input maxLength={40} value={item.source} onChange={e => setStatus(i, { source: e.target.value })} /></label>
          <label>目标状态<select value={item.target} onChange={e => setStatus(i, { target: e.target.value })}>
            <option value="">请选择</option>{Object.entries(orderStatuses[item.field]).map(([code,label]) => <option key={code} value={code}>{label} · {code}</option>)}
          </select></label>
          <button onClick={() => setConfig({ ...config, statuses: config.statuses.filter((_, j) => j !== i) })}>移除这项</button>
        </div>)}
        <button disabled={config.statuses.length >= 80} onClick={() => setConfig({ ...config, statuses: [...config.statuses, { field: "status", source: "", target: "" }] })}>增加状态对照</button>
      </details>
    </>}
    <label className={css.check}><input type="checkbox" checked={config.reuseLinked} onChange={e => setConfig({ ...config, reuseLinked: e.target.checked })} />
      可复用同一来源已绑定且字段一致的档案，保留现有内容</label>
    <div className={css.row}><button className={css.primary} onClick={() => act("confirm", { config, templateRevision: job.previousRevision, confirmed: true })}>
      确认并保存模板，开始校验</button></div>
  </fieldset>;
}

function PreviewRows({ url, sequence, close }: { url: string; sequence: number; close: () => void }) {
  const [page, setPage] = useState(1);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    const ctl = new AbortController();
    request<Preview>(url + "&batch=" + sequence + "&page=" + page, ctl.signal)
      .then(value => { if (!ctl.signal.aborted) setPreview(value); })
      .catch(e => { if (!ctl.signal.aborted) setError(message(e)); });
    return () => ctl.abort();
  }, [url, page, sequence]);
  return <div className={css.block}>
    <div className={css.row}><strong>第 {sequence} 批 · 标准字段（隐藏联系方式及税务、银行资料）</strong><button onClick={close}>收起</button></div>
    {error ? <p role="alert">{error}</p> : preview?.page !== page ? <p role="status">正在读取…</p> : <>
      <div className={css.scroll}><table><thead><tr><th>来源位置</th><th>来源键</th><th>映射内容</th></tr></thead>
        <tbody>{preview.rows.map((row,i) => <tr key={i}><td>{row.file} / {row.sheet} · {row.row} 行</td><td>{row.externalKey}</td>
          <td>{Object.entries(row.preview).map(([k,v]) => fields[k] + " " + String(v ?? "空")).join(" · ")}</td></tr>)}</tbody>
      </table></div>
      <div className={css.row}><button disabled={page === 1} onClick={() => setPage(page - 1)}>上一页</button>
        {page} / {preview.pages}<button disabled={page === preview.pages} onClick={() => setPage(page + 1)}>下一页</button></div>
    </>}
  </div>;
}

function total(batches: Batch[], field: "amountIncludingTax" | "amountExcludingTax" | "taxAmount") {
  const cents = batches.reduce((n,b) => n + BigInt((b.report[field] || "0.00").replace(".", "")), BigInt(0)).toString().padStart(3, "0");
  return cents.slice(0, -2) + "." + cents.slice(-2);
}

function Results({ job, url, onOpen, canInspect }: { job: Job; url: string; onOpen: GrowthProps["onOpen"]; canInspect: boolean }) {
  const [sequence, setSequence] = useState<number>();
  const done = job.batches.filter(batch => batch.state === "committed");
  const written = done.reduce((n,b) => n + b.rowCount, 0);
  const reused = done.reduce((n,b) => n + (b.report.reused || 0), 0);
  const orders = job.batches.filter(batch => batch.phase === "orders" && ["committed", "ready"].includes(batch.state));
  const labels = { pending: "待校验", ready: "通过", blocked: "待修正", committed: "已入库" };
  return <div className={css.block}>
    <div className={css.row}><strong>已提交 {number(written)} / {number(job.count)} 行</strong>
      <span>新增来源行 {number(written - reused)} · 复用 {number(reused)} · 未提交 {number(job.count - written)}</span>
    </div>
    <progress value={written} max={job.count} />
    {orders.length > 0 && <div className={css.note}>已通过及已归档的订单合计　未税 ¥{total(orders, "amountExcludingTax")}　税额 ¥{total(orders, "taxAmount")}　含税 ¥{total(orders, "amountIncludingTax")}</div>}
    {job.batches.filter(b => b.state === "blocked").map(b => <div key={b.sequence} className={css.alert} role="alert">
      <strong>第 {b.sequence} 批未提交，发现 {b.report.issueCount} 个问题</strong>
      {b.report.issues.map((item,i) => <div key={i}>{item}</div>)}{b.report.issueCount > 10 && "仅列前 10 项"}
    </div>)}
    <div className={css.scroll}><table><thead><tr><th>批次</th><th>内容</th><th>来源行数</th><th>状态</th><th>对账</th><th>核对</th></tr></thead>
      <tbody>{job.batches.map(b => <tr key={b.sequence}>
        <td>{b.sequence}</td><td>{phases[b.phase]}</td><td>{number(b.rowCount)}</td><td>{labels[b.state]}</td>
        <td>{b.report.orders ? <>
          {b.report.orders} 原单 / {b.report.lines} 明细 → {b.report.outputs} 子单 · 含税 ¥{b.report.amountIncludingTax}
          {b.report.splits?.map((s,i) => <div key={i}>{s}</div>)}
          {onOpen && b.report.ids?.map(id => <button key={id} className={css.link} onClick={() => onOpen("order", id)}>订单 #{id}</button>)}
        </> : b.report.reused != null ? "复用 " + b.report.reused + " 行" : "—"}</td>
        <td>{canInspect ? <button className={css.link} onClick={() => setSequence(b.sequence)}>查看字段</button> : "—"}</td>
      </tr>)}</tbody>
    </table></div>
    {sequence && <PreviewRows key={sequence} sequence={sequence} url={url} close={() => setSequence(undefined)} />}
  </div>;
}

function Controls({ job, act, pending, currentUserId, permissions }: GrowthProps & { job: Job; act: Mutation; pending: boolean }) {
  const [confirmed, setConfirmed] = useState(false);
  const [reason, setReason] = useState("");
  const [cancelling, setCancelling] = useState(false);
  const hasCommitted = job.batches.some(b => b.state === "committed");
  const order = job.phase === "orders", analyze = permissions.includes("migrations.analyze");
  const write = permissions.includes("migrations.commit") && (order ? permissions.includes("orders.write") && permissions.includes("records.correct")
    : job.phase === "product" ? permissions.includes("products.write") && permissions.includes("products.import") : permissions.includes("customers.write"));
  if (job.state === "complete" || job.state === "cancelled") return null;
  return <fieldset disabled={pending} className={css.block}>
    {job.state === "review" && (write ? <>
      <label className={css.check}><input type="checkbox" checked={confirmed} onChange={e => setConfirmed(e.target.checked)} />
        {order ? "已核对完整原单、人民币含税单价、全部金额及按客户、部门和税率拆单的结果，仅做归档" : "已核对本阶段全部档案的来源键、内容及复用结果"}</label>
      <div className={css.row}><input aria-label="核对依据" placeholder="填写核对依据，至少 4 字" value={reason} onChange={e => setReason(e.target.value)} maxLength={500} />
        <button className={css.primary} disabled={!confirmed || reason.trim().length < 4} onClick={() => act("approve", { reason, confirmed })}>审批本阶段</button></div>
    </> : <span>等待具备迁移提交和对应业务权限的管理员审批。</span>)}
    {job.state === "approved" && (write && currentUserId === job.approvedBy ?
      <div className={css.row}><button className={css.primary} onClick={() => act("commit")}>写入本阶段剩余批次</button>
        <span>每批单独提交，已提交的批次会保留。</span></div> : <span>请由本次审批人继续写入。</span>)}
    {job.state === "blocked" && <div className={css.note}>{hasCommitted ? "已提交的批次会保留。若需修改来源，请另传修正包。" : "可重新核对字段。如需更换数据，请先终止此次迁移。"}</div>}
    <div className={css.row}>
      {analyze && job.state === "validating" && <button className={css.primary} onClick={() => act("validate")}>继续分批校验</button>}
      {analyze && job.state === "blocked" && <button onClick={() => act("retry")}>重新校验未提交批次</button>}
      {analyze && !hasCommitted && ["review","blocked","validating"].includes(job.state) && <button onClick={() => act("remap")}>重新核对模板</button>}
      {(job.state === "approved" ? write : analyze) && (cancelling ? <>
        <span>仅终止未提交部分，保留已入库结果与记录。</span>
        <button onClick={() => act("cancel")}>确认终止</button><button onClick={() => setCancelling(false)}>返回</button>
      </> : <button className={css.link} onClick={() => setCancelling(true)}>终止任务</button>)}
    </div>
  </fieldset>;
}

function Workspace(props: GrowthProps) {
  const { companyId, permissions, onOpen, onChanged } = props;
  const url = "/api/growth/migration?companyId=" + companyId;
  const [index, setIndex] = useState<MigrationIndex>();
  const [job, setJob] = useState<Job>();
  // Only connect tasks returned by one upload. Names and row counts can collide
  // across different files, and must never be used to guess the next task.
  const [registered, setRegistered] = useState<string[]>([]);
  const ix = job ? registered.indexOf(job.id) : -1;
  const nextPacket = job?.state === "complete" && ix >= 0 ? registered[ix + 1] : undefined;
  const [status, setStatus] = useState("正在读取…"), [error, setError] = useState(""), [note, setNote] = useState("");
  const active = useRef<AbortController | null>(null), paused = useRef(false);
  const create = permissions.includes("migrations.create") && permissions.includes("migrations.analyze");
  const pending = Boolean(status);

  useEffect(() => {
    const ctl = new AbortController();
    active.current = ctl;
    request<MigrationIndex>(url, ctl.signal).then(data => { if (!ctl.signal.aborted) setIndex(data); })
      .catch(e => { if (!ctl.signal.aborted) setError(message(e)); })
      .finally(() => { if (!ctl.signal.aborted) { active.current = null; setStatus(""); } });
    return () => { ctl.abort(); active.current?.abort(); };
  }, [url]);

  async function run(work: (signal: AbortSignal) => Promise<void>) {
    if (active.current) return;
    const ctl = new AbortController();
    active.current = ctl; paused.current = false;
    setError(""); setNote(""); setStatus("正在处理…");
    try { await work(ctl.signal); }
    catch (e) { if (!ctl.signal.aborted) setError(message(e)); }
    finally { if (!ctl.signal.aborted) { active.current = null; setStatus(""); } }
  }

  const show = (id?: string) => run(async signal => {
    if (id) setJob(await request<Job>(jobPath(url, id), signal));
    else { setIndex(await request<MigrationIndex>(url, signal)); setJob(undefined); }
  });
  const upload = (form: FormData) => run(async signal => {
    const result = await request<{id: string; existing: boolean}>(url, signal, form);
    setJob(await request<Job>(jobPath(url, result.id), signal));
    if (result.existing) setNote("同一来源和版本已上传相同内容，已打开原任务。");
  });
  const save: SavePackets = (plan, provider, version) => run(async signal => {
    const taskIds: string[] = [];
    let count = 0, existing = 0;
    try {
      for (const [i] of plan.packets.entries()) {
        if (signal.aborted || paused.current) break;
        setStatus("正在登记分包 · 第 " + (i + 1) + " / " + plan.packets.length + " 批");
        const body = await csvPacketForm(plan, i, provider, version);
        const result = await request<{ id: string; existing: boolean }>(url, signal, body);
        taskIds.push(result.id);
        count++;
        if (result.existing) existing++;
      }
    } finally {
      if (!signal.aborted) {
        setRegistered(taskIds);
        setNote("已登记 " + count + " / " + plan.packets.length + " 包，其中 " + existing + " 包匹配已有任务。本次登记未写入业务数据。");
        setIndex(await request<MigrationIndex>(url, signal));
      }
    }
    if (!signal.aborted && taskIds.length && !paused.current) setJob(await request<Job>(jobPath(url, taskIds[0]), signal));
  });
  const act: Mutation = (action, extra = {}) => run(async signal => {
    if (!job) return;
    const endpoint = jobPath(url, job.id);
    let revision = job.revision, next = action, n = 0;
    do {
      if (next === "validate" || next === "commit") {
        n++;
        setStatus((next === "commit" ? "正在写入" : "正在校验") + " · 本次第 " + n + " 批");
      }
      const response = await request<Pick<Job, "state" | "revision">>(url, signal, { id: job.id, revision, action: next, ...(next === action ? extra : {}) });
      revision = response.revision;
      if (response.state === "validating" && action !== "commit") next = "validate";
      else if (response.state !== "approved" || action !== "commit") break;
    } while (!signal.aborted && !paused.current);
    if (signal.aborted) return;
    const updated = await request<Job>(endpoint, signal);
    setJob(updated);
    if (paused.current) setNote("已在当前批次结束后暂停，可从这里继续。");
    if (action === "commit" && !signal.aborted) await onChanged?.();
  });
  return <div className={css.root}>
    <div className={css.row}>
      {job ? <><button disabled={pending} onClick={() => show()}><ArrowLeft size={15} />任务列表</button>
        <strong>{job.provider} · {job.version} · {number(job.count)} 行</strong>
        <span>{job.phase && phases[job.phase] + " · "}{states[job.state]}</span></> : <strong>本地迁移 · 来源模板</strong>}
      {nextPacket && <button className={css.primary} disabled={pending} onClick={() => show(nextPacket)}>
        打开下一包 · 第 {ix + 2} 包</button>}
      <button disabled={pending} onClick={() => show(job?.id)}><RefreshCw size={14} />刷新</button>
    </div>
    {error && <div className={css.alert} role="alert">{error}</div>}
    {note && <div className={css.note} role="status">{note}</div>}
    {status && <div className={css.row} role="status">{status}
      {status.includes("批") && <button onClick={() => { paused.current = true; setStatus("当前批次完成后暂停…"); }}>本批后暂停</button>}
    </div>}
    {job ? <>
      {job.manifest.segment && <div className={css.note}>{job.manifest.segment.name} · 第 {job.manifest.segment.part} / {job.manifest.segment.parts} 包 · 原文件 {number(job.manifest.segment.total)} 行
        {job.manifest.segment.gross && " · 本包 " + number(job.manifest.segment.groups) + " 张原单，含税 ¥" + job.manifest.segment.gross}</div>}
      {job.state === "mapping" && <Mapping key={"mapping/" + job.id + "/" + job.previousRevision} job={job} disabled={pending || !create} act={act} />}
      {job.batches.length > 0 && <Results job={job} url={jobPath(url, job.id)} onOpen={onOpen}
        canInspect={permissions.includes("migrations.analyze") || permissions.includes("migrations.commit")} />}
      <Controls {...props} key={"controls/" + job.id + "/" + job.revision} job={job} act={act} pending={pending} />
    </> : index ? <>
      {create && <Upload index={index} submit={upload} save={save} disabled={pending} />}
      <div className={css.block}>
        <strong>迁移任务 · 未完成的排在前面</strong>
        {!index.jobs.length ? <div className={css.note}>暂无任务。上传文件后可以在这里继续处理。</div> :
          <div className={css.scroll}><table><thead><tr><th>来源 / 版本</th><th>来源行数</th><th>当前阶段</th><th>最近操作</th><th>操作</th></tr></thead>
            <tbody>{index.jobs.map(item => <tr key={item.id}><td>{item.provider} · {item.version}
              {item.segment && <div className={css.note}>{item.segment.name} · 第 {item.segment.part} / {item.segment.parts} 包</div>}</td><td>{number(item.count)}</td>
              <td>{item.phase && phases[item.phase] + " · "}{states[item.state]}</td><td>{new Date(item.updated).toLocaleString("zh-CN")}</td>
              <td><button disabled={pending} className={css.link} onClick={() => show(item.id)}>{["complete", "cancelled"].includes(item.state) ? "查看结果" : "打开任务"}</button></td></tr>)}</tbody>
          </table></div>}
      </div>
    </> : null}
  </div>;
}
export default function MigrationPanel(props: GrowthProps) {
  return <Workspace key={[props.companyId, props.currentUserId, ...props.permissions].join("/")} {...props} />;
}
