"use client";

import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { ArrowDown, ArrowUp, ArrowUpRight, Check, Plus, RefreshCw, Trash2 } from "lucide-react";
import { businessToday } from "../../lib/business-date";
import {
  calculateModuleAmount, MODULE_GROUPS, type BusinessModule, type ModuleDefinition,
  type ModuleDetail, type ModuleField, type ModuleList, type ModuleMode, type ModuleRecord,
} from "../../lib/custom-modules";
import ConfigurableDataTable, {type TableColumn} from "./ConfigurableDataTable";
import BusinessFormModal from "./BusinessFormModal";
import s from "./CustomModules.module.css";

type Props = { companyId: number; moduleId?: number; onOpen: (id?: number) => void; onChanged: () => void };
type Formula = NonNullable<ModuleDefinition["calculation"]>;
type Values = ModuleRecord["values"];
type Submit = (payload: Record<string, unknown>, message: string) => void;
type FormProps = { busy: boolean; error: string; close: () => void; submit: Submit };
type Dialog =
  | { kind: "design"; editing?: BusinessModule; preset?: ModuleDefinition; appendField?:boolean }
  | { kind: "lifecycle"; item: BusinessModule }
  | { kind: "add"; item: BusinessModule; requestId: string }
  | { kind: "detail"; item: BusinessModule; record: ModuleRecord };

const modes = { record: "仅登记", stat: "数值汇总", receivable: "应收账款", payable: "应付账款" };
const types = { text: "短文本", textarea: "多行文本", number: "数字", date: "日期", select: "单选列表", boolean: "是或否" };
const symbols = { value: "直接取值", add: "＋ 加", subtract: "－ 减", multiply: "× 乘" };
const statuses = { recorded: "已登记", pending: "待审核", posted: "已入账", void: "已作废" };
const billStatuses: Record<string, string> = { open: "未结清", partial: "部分结清", settled: "已结清", refund_due: "待退款", cancelled: "已取消" };
const pageSize = 20;
const financial = (mode: ModuleMode) => mode === "receivable" || mode === "payable";
const display = (value: string | boolean | null | undefined) =>
  typeof value === "boolean" ? (value ? "是" : "否") : value || "—";
const formulaText = (definition: ModuleDefinition) => {
  const rule = definition.calculation;
  if (!rule) return "";
  const named = (key?: string) => definition.fields.find(f => f.key === key)?.label || "待选字段";
  return rule.op === "value" ? named(rule.left) : `${named(rule.left)} ${symbols[rule.op][0]} ${named(rule.right)}`;
};
const amountText = (mode: ModuleMode, amount: string | null) =>
  amount == null ? "—" : (financial(mode) ? `¥${amount.replace(/(\.\d\d)00$/, "$1")}` : amount);

function newField(type: ModuleField["type"] = "text", label = "", required = false): ModuleField {
  return { key: "f_" + crypto.randomUUID().replaceAll("-", ""), label, type, required };
}

function copyDesign(item: BusinessModule): ModuleDefinition {
  const { group, description, fields, mode, calculation } = item;
  return { name: "", access: "managers", group, description, fields, mode, calculation };
}

function startingPoint(preset?: "repair" | "cost"): ModuleDefinition {
  const base: ModuleDefinition = { name: "", group: "sales", description: "", access: "managers", fields: [], mode: "record" };
  if (preset === "repair") return {
    ...base, name: "返修登记", description: "每次处理后，按设备编号登记进度。",
    fields: [newField("text", "设备编号", true), newField("date", "预计交付日"),
      { ...newField("select", "处理进度", true), options: ["待检测", "维修中", "已交付"] }, newField("textarea", "问题说明")],
  };
  if (preset === "cost") {
    const count = newField("number", "加工数量", true), price = newField("number", "加工单价", true);
    return {
      ...base, name: "外协加工费", group: "purchase", mode: "payable",
      fields: [newField("text", "加工项目", true), count, price, newField("textarea", "备注")],
      calculation: { left: count.key, op: "multiply", right: price.key },
    };
  }
  return { ...base, fields: [newField("text", "", true)] };
}

async function request<T>(suffix: string, init: RequestInit): Promise<T> {
  const res = await fetch(`/api/custom-modules${suffix}`, { cache: "no-store", credentials: "same-origin", ...init });
  if (res.status === 401 && !init.signal?.aborted) window.dispatchEvent(new Event("zhixu-auth-expired"));
  const data = await res.json().catch(() => null);
  if (!res.ok || !data) throw new Error(data?.error || `请求失败（${res.status}）`);
  return data;
}

function Footer({ error, busy, close, children }: Pick<FormProps, "busy" | "close" | "error"> & { children: ReactNode }) {
  return <div className={s.footer}>
    {error && <span role="alert">{error}</span>}
    <button type="button" className="secondary-btn" data-dialog-dismiss disabled={busy} onClick={close}>返回</button>
    {children}
  </div>;
}

function EntryFields({ definition, values, change, preview = false }: {
  definition: ModuleDefinition; values: Values; change: (next: Values) => void; preview?: boolean;
}) {
  const date = businessToday(), { mode } = definition;
  const [day, setDay] = useState(date);
  let amount: string | null = null, problem = "";
  if (mode !== "record") {
    try { amount = calculateModuleAmount(definition, values); }
    catch (e) { const { left, right } = definition.calculation ?? {};
      if (left && values[left] && (!right || values[right]) && e instanceof Error) problem = e.message; }
  }
  return <div className={s.grid}>
    <label>业务日期 *<input type="date" name="businessDate" required max={date} value={day} onChange={e => setDay(e.target.value)} /></label>
    {financial(mode) && <>
      <label>到期日 *<input type="date" name="dueDate" required min={day} /></label>
      <label className={s.wide}>往来单位或个人 *<input name="partyName" maxLength={100} required placeholder={mode === "receivable" ? "向谁收款" : "向谁付款"} /></label>
    </>}
    {definition.fields.map((f, index) => {
      const value = values[f.key];
      const patch = (v: string | boolean) => change({ ...values, [f.key]: v });
      const props = { required: f.required, value: String(value ?? ""), onChange: (e: { target: { value: string } }) => patch(e.target.value) };
      return <label key={f.key} className={f.type === "textarea" ? s.wide : undefined}>
        {(f.label || `字段 ${index + 1}`) + (f.required ? " *" : "")}
        {f.type === "textarea" ? <textarea {...props} rows={3} maxLength={2000} />
          : f.type === "select" ? <select {...props}><option value="">请选择</option>{f.options?.map((v, i) => <option value={v} key={i}>{v}</option>)}</select>
          : f.type === "boolean" ? <select {...props} onChange={e => patch(e.target.value === "" ? "" : e.target.value === "true")}>
            <option value="">请选择</option><option value="true">是</option><option value="false">否</option>
          </select>
          : f.type === "number" ? <input {...props} inputMode="decimal" maxLength={22} placeholder="最多 4 位小数" />
          : <input {...props} type={f.type} maxLength={200} />}
      </label>;
    })}
    {mode !== "record" && <div className={`${s.wide} ${s.result}`} aria-live="polite">
      <div>{modes[mode]} · {formulaText(definition)}</div>
      <strong>{amountText(mode, amount)}</strong>
      {!preview && problem && <small>{problem}</small>}
    </div>}
  </div>;
}

function Designer({ editing, preset, appendField, ...form }: Extract<Dialog, { kind: "design" }> & FormProps) {
  const { submit, busy, close } = form;
  const [draft, setDraft] = useState<ModuleDefinition>(() => {
    if (!editing) return preset ?? startingPoint();
    const { name, group, description, access, fields, mode, calculation } = editing;
    return { name, group, description, access, fields:appendField && fields.length<32 ? [...fields,newField()] : fields, mode, calculation };
  });
  const numbers = draft.fields.filter(f => f.type === "number");
  const calc = draft.calculation ?? { left: "", op: "value" as const };
  function update(patch: Partial<ModuleDefinition>) {
    const next = { ...draft, ...patch };
    if (next.mode !== "record") {
      const keys = next.fields.filter(f => f.type === "number").map(f => f.key);
      const { left, right, op } = next.calculation ?? { left: keys[0], op: "value" };
      next.calculation = {
        left: keys.includes(left) ? left : "", op,
        ...(op === "value" ? {} : { right: right && keys.includes(right) ? right : "" }),
      };
      next.fields = next.fields.map(f => [next.calculation?.left, next.calculation?.right].includes(f.key) ? { ...f, required: true } : f);
    } else delete next.calculation;
    setDraft(next);
  }
  function field(index: number, patch: Partial<ModuleField>) {
    const fields = [...draft.fields];
    const next = { ...fields[index], ...patch };
    if (next.type !== "select") delete next.options;
    fields[index] = next;
    update({ fields });
  }
  function move(index: number, delta: number) {
    const fields = [...draft.fields];
    fields.splice(index + delta, 0, ...fields.splice(index, 1));
    update({ fields });
  }
  const choices = <><option value="">选择数字字段</option>{numbers.map((f, i) => <option key={f.key} value={f.key}>{f.label || `数字字段 ${i + 1}`}</option>)}</>;
  function save(e: FormEvent) {
    e.preventDefault();
    const definition = { ...draft, fields: draft.fields.map(f => f.type === "select"
      ? { ...f, options: f.options?.map(v => v.trim()).filter(Boolean) } : f) };
    submit(editing ? { action: "update", moduleId: editing.id, revision: editing.revision, definition } : { action: "create", definition },
      `已保存。可从「${MODULE_GROUPS[draft.group]}」打开「${draft.name}」。`);
  }

  return <BusinessFormModal title={editing ? "编辑功能" : "新建功能"} busy={busy} onClose={close} cardClassName={s.designer}>
    <form onSubmit={save} className={s.frame}>
      <div className={s.columns}>
        <fieldset className={s.settings} disabled={busy}>
          <h3>菜单与权限</h3>
          <div className={s.grid}>
            <label>功能名称 *<input required maxLength={32} value={draft.name} onChange={e => update({ name: e.target.value })} placeholder="例如，设备巡检" /></label>
            <label>所属栏目<select value={draft.group} onChange={e => update({ group: e.target.value as ModuleDefinition["group"] })}>
              {Object.entries(MODULE_GROUPS).map(([key, label]) => <option value={key} key={key}>{label}</option>)}
            </select></label>
            <label>使用权限<select value={draft.access} onChange={e => update({ access: e.target.value as ModuleDefinition["access"] })}>
              <option value="managers">仅自定义功能管理员</option><option value="team">跟随所属栏目的读写权限</option>
            </select></label>
            <label>使用说明<input maxLength={200} value={draft.description} placeholder="告诉同事什么时候用" onChange={e => update({ description: e.target.value })} /></label>
          </div>
          {draft.access === "team" && <p>跟随{{
            sales:"订单",purchase:"供应商",inventory:"库存",production:"库存（还需商品查看权限）",
            "master-data":"商品",finance:"财务查看和收付款",hr:"员工档案",data:"自定义字段",
          }[draft.group]}权限。有查看权限的同事可以查看本功能全部记录。</p>}
          <div className={s.row}><h3>录入字段 · {draft.fields.length} / 32</h3>
            <button className="icon-text-btn" type="button" disabled={draft.fields.length >= 32} data-dirty-action
              onClick={() => update({ fields: [...draft.fields, newField()] })}><Plus size={14} />添加字段</button>
          </div>
          <div className={s.fieldList}>
            {draft.fields.map((f, i) => {
              const fixed = draft.mode !== "record" && [calc.left, calc.right].includes(f.key);
              return <div key={f.key} className={s.fieldRow}>
                <input aria-label={`第 ${i + 1} 个字段名称`} maxLength={32} placeholder={`字段名称 ${i + 1}`} required value={f.label} onChange={e => field(i, { label: e.target.value })} />
                <select aria-label={`第 ${i + 1} 个字段类型`} value={f.type} onChange={e => field(i, { type: e.target.value as ModuleField["type"] })}>
                  {Object.entries(types).map(([id, label]) => <option value={id} key={id}>{label}</option>)}
                </select>
                <label className={s.check} title={fixed ? "计算用的字段必须填写" : undefined}>
                  <input type="checkbox" checked={f.required} disabled={fixed} onChange={e => field(i, { required: e.target.checked })} />必填
                </label>
                <div className={s.tools}>
                  <button type="button" title="上移" aria-label={`上移字段 ${i + 1}`} data-dirty-action disabled={i === 0} onClick={() => move(i, -1)}><ArrowUp size={15} /></button>
                  <button type="button" title="下移" aria-label={`下移字段 ${i + 1}`} data-dirty-action disabled={i === draft.fields.length - 1} onClick={() => move(i, 1)}><ArrowDown size={15} /></button>
                  <button type="button" title="移除" aria-label={`移除字段 ${i + 1}`} data-dirty-action disabled={draft.fields.length === 1}
                    onClick={() => update({ fields: draft.fields.filter(item => item.key !== f.key) })}><Trash2 size={15} /></button>
                </div>
                {f.type === "select" && <input className={s.wide} aria-label={`第 ${i + 1} 个字段选项`} required placeholder="用逗号分隔 2 至 40 项，例如 红色，蓝色"
                  value={f.options?.join("，") ?? ""} onChange={e => field(i, { options: e.target.value.split(/[,，]/) })} />}
              </div>;
            })}
          </div>
          <h3>如何参与业务</h3>
          <div className={s.modes}>
            {(Object.keys(modes) as ModuleMode[]).map(mode => <label key={mode} data-current={draft.mode === mode}>
              <input type="radio" name="mode" value={mode} checked={draft.mode === mode} onChange={() => update({ mode })} />{modes[mode]}
            </label>)}
          </div>
          {draft.mode !== "record" && <>
            {!numbers.length && <p>请在上面添加至少一个数字字段，再选择计算方式。</p>}
            <div className={s.formula}>
              <select required aria-label="第一个数字字段" value={calc.left} onChange={e => update({ calculation: { ...calc, left: e.target.value } })}>{choices}</select>
              <select aria-label="计算方式" value={calc.op} onChange={e => update({ calculation: { ...calc, op: e.target.value as Formula["op"] } })}>
                {Object.entries(symbols).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
              </select>
              {calc.op !== "value" && <select required aria-label="第二个数字字段" value={calc.right || ""} onChange={e => update({ calculation: { ...calc, right: e.target.value } })}>{choices}</select>}
            </div>
          </>}
          <p>{draft.mode === "record" ? "逐条留档，不生成账款。" : draft.mode === "stat"
            ? "按业务日期汇总计算结果，可统计数量、工时等。计算字段自动设为必填。"
            : "计算字段自动设为必填。每笔填写往来方和到期日，审核后生成账款。审核人须能打开此功能，并有财务查看和收付款权限。"}</p>
          {editing && <p>历史记录保留原表单和计算方式。调整权限或移动栏目可能改变谁能查看历史记录。</p>}
        </fieldset>
        <aside className={s.preview}>
          <h3>表单预览</h3>
          <div className={s.path}>{MODULE_GROUPS[draft.group]} / {draft.name || "功能名称"}</div>
          {draft.description && <p>{draft.description}</p>}
          <fieldset disabled><EntryFields definition={draft} values={{}} change={() => {}} preview /></fieldset>
        </aside>
      </div>
      <Footer {...form}><button type="submit" className="primary-btn" disabled={busy}>
        {busy ? "保存中…" : editing ? "保存更改" : "创建并显示在菜单"}
      </button></Footer>
    </form>
  </BusinessFormModal>;
}

function AddDialog({ item, requestId, ...form }: Extract<Dialog, { kind: "add" }> & FormProps) {
  const [values, setValues] = useState<Values>({});
  const { busy, close, submit } = form;
  const settlement = financial(item.mode);
  function save(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const data = new FormData(e.currentTarget);
    submit({
      action: "add", moduleId: item.id, revision: item.revision, requestId, businessDate: data.get("businessDate"),
      values: Object.fromEntries(Object.entries(values).filter(([, v]) => v !== "")),
      ...(settlement ? { partyName: data.get("partyName"), dueDate: data.get("dueDate") } : {}),
    }, settlement ? "已提交，财务审核后生成账款。" : "已保存记录。");
  }
  return <BusinessFormModal title={`新增记录 · ${item.name}`} busy={busy} onClose={close} cardClassName={s.modal}>
    <form onSubmit={save} className={s.frame}>
      <fieldset disabled={busy} className={s.body}>
        {item.description && <p>{item.description}</p>}
        <EntryFields definition={item} values={values} change={setValues} />
        {settlement && <p>金额应大于零。此操作只提交审核，财务确认后生成{modes[item.mode]}。</p>}
      </fieldset>
      <Footer {...form}><button type="submit" className="primary-btn" disabled={busy}>{busy ? "提交中…" : settlement ? "提交审核" : "保存记录"}</button></Footer>
    </form>
  </BusinessFormModal>;
}

function RecordDialog({ item, record, ...form }: Extract<Dialog, { kind: "detail" }> & FormProps) {
  const { busy, close, submit } = form;
  const [confirm, setConfirm] = useState<"approve" | "void" | null>(null);
  const { definition: def, status } = record;
  const approve = item.status === "active" && item.canApprove && status === "pending";
  const cancel = item.status === "active" && item.canWrite && (status === "pending" || status === "recorded");
  const amount = amountText(def.mode, record.amount);
  const finish = (action: "approve" | "void") => submit({ action, moduleId: item.id, recordId: record.id },
    action === "approve" ? `审核通过，已生成${modes[def.mode]}。请前往财务办理收付款。` : "记录已作废。");
  return <BusinessFormModal title={`${def.name} · ${statuses[status]}`} busy={busy} onClose={close} cardClassName={s.modal}>
    <div className={s.frame}>
      <div className={s.body}>
        <p>{record.number}　表单版本 {record.revision}</p>
        <dl className={s.details}>
          <dt>业务日期</dt><dd>{record.businessDate}</dd>
          {financial(def.mode) && <><dt>往来方</dt><dd>{record.partyName}</dd><dt>到期日</dt><dd>{record.dueDate}</dd></>}
          {def.fields.map(f => <div key={f.key}><dt>{f.label}</dt><dd>{display(record.values[f.key])}</dd></div>)}
          {def.mode !== "record" && <><dt>计算方式</dt><dd>{formulaText(def)}</dd><dt>{modes[def.mode]}</dt><dd><b>{amount}</b></dd></>}
          {record.billNumber && <><dt>账款编号</dt><dd>{record.billNumber}　{billStatuses[record.billStatus ?? ""] || ""}</dd></>}
        </dl>
        {status === "pending" && <p>按提交时的表单和金额审核。通过后生成账款，实际收付款在财务办理。</p>}
        {record.billNumber && <p>已关联账款，请在财务中按账款编号查看后续收付情况。</p>}
      </div>
      {confirm && <div className={s.warning} role="alert">
        {confirm === "approve" ? `确认为「${record.partyName}」生成${modes[def.mode]} ${amount}？通过后不能在此作废。`
          : "作废后保留记录，不再参与汇总或审核。此操作无法撤销。"}
      </div>}
      <Footer {...form}>
        {confirm ? <>
          <button className="text-btn" type="button" disabled={busy} onClick={() => setConfirm(null)}>取消操作</button>
          <button className={confirm === "approve" ? "primary-btn" : "danger-btn"} type="button" disabled={busy}
            onClick={event => { if (event.detail < 2) finish(confirm); }}>{busy ? "处理中…" : confirm === "approve" ? "确认生成账款" : "确认作废"}</button>
        </> : <>
          {cancel && <button className="text-btn" disabled={busy} onClick={() => setConfirm("void")}>作废</button>}
          {approve && <button className="primary-btn" disabled={busy} onClick={() => setConfirm("approve")}>审核入账</button>}
        </>}
      </Footer>
    </div>
  </BusinessFormModal>;
}

function LifecycleDialog({ item, ...form }: Extract<Dialog, { kind: "lifecycle" }> & FormProps) {
  const { busy, close, submit } = form;
  const archive = item.status === "active", verb = archive ? "归档" : "恢复";
  return <BusinessFormModal title={`${verb}「${item.name}」`} busy={busy} onClose={close} cardClassName={s.modal}>
    <div className={s.frame}>
      <p>{archive ? "请先处理全部待审核记录。归档后移除菜单入口，停止新增和审核。原记录及已生成的账款保留，可随时恢复。"
        : `恢复后会重新出现在「${MODULE_GROUPS[item.group]}」，并沿用原有权限和计算方式。`}</p>
      <Footer {...form}>
        <button type="button" disabled={busy} className="primary-btn" onClick={() => submit({
          action: archive ? "archive" : "restore", moduleId: item.id, revision: item.revision,
        }, `已${verb}「${item.name}」。`)}>确认{verb}</button>
      </Footer>
    </div>
  </BusinessFormModal>;
}

type PageActions = { open: Props["onOpen"]; show: (dialog: Dialog) => void; refresh: () => void };

function Directory({ modules, canManage, open, show, refresh }: ModuleList & PageActions) {
  const [archived, setArchived] = useState(false);
  const [query, setQuery] = useState("");
  const matches = modules.filter(item => (item.status === "archived") === archived &&
    [item.name, MODULE_GROUPS[item.group], item.description].some(t => t.toLowerCase().includes(query.trim().toLowerCase())));
  const nArchived = modules.filter(item => item.status === "archived").length;
  return <>
    <header className={s.heading}>
      <div><h1>自定义功能</h1><p>{canManage ? "创建菜单入口，设计录入表单，并决定如何汇总或结算。" : "打开企业为你配置的业务功能。"}</p></div>
      {canManage && <button className="primary-btn" onClick={() => show({ kind: "design" })}><Plus size={17} />新建功能</button>}
    </header>
    <section className={s.box}>
      <div className={s.bar}>
        <button className={s.tab} aria-pressed={!archived} onClick={() => setArchived(false)}>使用中 {modules.length - nArchived}</button>
        {(canManage || nArchived > 0) && <button className={s.tab} aria-pressed={archived} onClick={() => setArchived(true)}>已归档 {nArchived}</button>}
        <input type="search" aria-label="搜索功能" value={query} onChange={e => setQuery(e.target.value)} placeholder="搜索功能或栏目" />
        <button className="icon-text-btn" onClick={refresh}><RefreshCw size={14} />刷新</button>
      </div>
      {matches.length === 0 ? <div className={s.empty}>
        {query ? "没有匹配的功能" : archived ? "暂无归档功能" : canManage ? "点击「新建功能」从空白开始，或选用下方样例。" : "暂无可用功能"}
      </div> : <div className={s.scroll}><table>
        <thead><tr><th>功能名称</th><th>所属栏目</th><th>字段</th><th>业务用途</th><th>使用权限</th><th>操作</th></tr></thead>
        <tbody>{matches.map(m => <tr key={m.id}>
          <td><button className={s.link} onClick={() => open(m.id)}>{m.name}<ArrowUpRight size={14} /></button>
            {m.description && <small title={m.description}>{m.description}</small>}</td>
          <td>{MODULE_GROUPS[m.group]}</td><td>{m.fields.length} 项</td>
          <td>{modes[m.mode]}{m.calculation && <small>{formulaText(m)}</small>}</td>
          <td>{m.access === "team" ? "跟随栏目" : "仅管理员"}</td>
          <td><div className={s.actions}>
            <button className="text-btn" onClick={() => open(m.id)}>{archived ? "历史记录" : "打开"}</button>
            {canManage && <>
              {!archived && <button className="text-btn" onClick={() => show({ kind: "design", editing: m })}>编辑</button>}
              <button className="text-btn" title="仅复制设计，不带入记录。新功能默认仅管理员可见。"
                onClick={() => show({ kind: "design", preset: copyDesign(m) })}>复制设计</button>
              <button className="text-btn" onClick={() => show({ kind: "lifecycle", item: m })}>{archived ? "恢复" : "归档"}</button>
            </>}
          </div></td>
        </tr>)}</tbody>
      </table></div>}
    </section>
    {canManage && !archived && <div className={s.presets}>
      <div><b>从样例开始</b><p>可修改全部设置，保存后才会生效。</p></div>
      <button type="button" onClick={() => show({ kind: "design", preset: startingPoint("repair") })}>返修登记 <span>仅登记</span></button>
      <button type="button" onClick={() => show({ kind: "design", preset: startingPoint("cost") })}>外协加工费 <span>数量 × 单价，审核后应付</span></button>
    </div>}
  </>;
}

type Filter = { pending?: boolean; from: string; to: string; page: number };
const initialFilter: Filter = { from: "", to: "", page: 1 };

function Records({ module: item, total, pending, summary, records, open, show, refresh, filter, change, canManage }: ModuleDetail & PageActions & {
  filter: Filter; change: (filter: Filter) => void;
}) {
  const [from, setFrom] = useState(filter.from), [to, setTo] = useState(filter.to);
  const pages = Math.max(1, Math.ceil(total / pageSize));
  const archived = item.status === "archived";
  const setup = canManage && !archived ? <button type="button" className="icon-text-btn"
    onClick={()=>show({kind:"design", editing:item, appendField:true})}><Plus size={15}/>自定义字段</button> : undefined;
  const columns:TableColumn<ModuleRecord>[]=[
    {key:"number",label:"业务日期 / 编号",defaultWidth:168,render:r=><>{r.businessDate}<small className="block-small">{r.number} · 版本 {r.revision}</small></>},
    ...item.fields.map((f):TableColumn<ModuleRecord>=>({key:"field:"+f.key,label:f.label,defaultWidth:146,render:r=>{
      const then = r.definition.fields.find(field=>field.key===f.key);
      if (!then) return "—";
      return <>{display(r.values[f.key])}{then.label!==f.label && <small className="block-small">原字段 · {then.label}</small>}</>;
    }})),
    {key:"party",label:"往来方",defaultWidth:156,defaultHidden:!financial(item.mode),render:r=>display(r.partyName)},
    {key:"calculation",label:"计算结果",defaultWidth:138,defaultHidden:item.mode==="record",render:r=><>{amountText(r.definition.mode,r.amount)}<small className="block-small">{modes[r.definition.mode]}</small></>},
    {key:"state",label:"状态",defaultWidth:104,render:r=><><b data-status={r.status}>{statuses[r.status]}</b>{r.billStatus&&<small className="block-small">{billStatuses[r.billStatus]}</small>}</>},
    {key:"actions",label:"操作",defaultWidth:136,requiredVisible:true,render:r=><button type="button" className="text-btn" onClick={()=>show({kind:"detail",item,record:r})}>{r.status==="pending"&&item.canApprove&&!archived?"查看并审核":"查看详情"}</button>},
  ];
  return <>
    <header className={s.heading}>
      <div><button type="button" className={s.back} onClick={() => open()}>← 自定义功能</button>
        <h1>{item.name}</h1><p>{MODULE_GROUPS[item.group]} · {modes[item.mode]}{item.calculation && ` · ${formulaText(item)}`}{item.description && `　${item.description}`}</p>
      </div>
      <div className={s.actions}>
        {canManage && !archived && <button className="secondary-btn" onClick={() => show({ kind: "design", editing: item })}>编辑功能</button>}
        {item.canWrite && !archived && <button className="primary-btn" onClick={() => show({ kind: "add", item, requestId: crypto.randomUUID() })}><Plus size={16} />新增记录</button>}
      </div>
    </header>
    {archived && <div className={s.warning}>此功能已归档，仅可查看历史记录。</div>}
    <section className={s.box}>
      <form className={s.bar} data-workspace-filter onSubmit={e => { e.preventDefault(); change({ from, to, pending: filter.pending, page: 1 }); }}>
        <label>业务日期<input type="date" aria-label="开始日期" value={from} max={to} onChange={e => setFrom(e.target.value)} /></label>
        <label>至<input type="date" aria-label="截止日期" value={to} min={from} onChange={e => setTo(e.target.value)} /></label>
        <button type="submit" className="icon-text-btn">筛选</button>
        <button type="button" className="text-btn" onClick={() => { setFrom(""); setTo(""); change(initialFilter); }}>重置</button>
        {(pending > 0 || filter.pending) && <button type="button" className={s.tab} aria-pressed={!!filter.pending}
          onClick={() => change({ ...filter, pending: !filter.pending, page: 1 })}>{filter.pending ? "显示全部" : "待审核 " + pending}</button>}
        <button type="button" className="icon-text-btn" onClick={refresh}><RefreshCw size={14} />刷新</button>
      </form>
      {!filter.pending && summary.length > 0 && <div className={s.summary}>
        {summary.map(stat => <span key={stat.revision}>版本 {stat.revision} · {modes[stat.mode]} {stat.count} 条
          {stat.mode !== "record" && <b>{amountText(stat.mode, stat.amount)}</b>}
        </span>)}<small>按业务日期汇总有效记录，账款只计已入账金额。</small>
      </div>}
      <ConfigurableDataTable<ModuleRecord> tableId={"custom-module."+item.id} tableLabel={item.name}
        empty={filter.pending ? "没有待审核记录" : filter.from || filter.to ? "所选日期内没有记录" : "暂无业务记录"}
        fieldSetup={setup} rows={records} columns={columns} rowKey="id"/>
      <div className={s.pagination}>共 {total} 条
        <button className="icon-text-btn" disabled={filter.page <= 1} onClick={() => change({ ...filter, page: filter.page - 1 })}>上一页</button>
        {filter.page} / {pages}
        <button className="icon-text-btn" disabled={filter.page >= pages} onClick={() => change({ ...filter, page: filter.page + 1 })}>下一页</button>
      </div>
    </section>
  </>;
}

function ModuleWorkspace({ companyId, moduleId, onOpen, onChanged }: Props) {
  const [result, setResult] = useState<ModuleList | ModuleDetail | null>(null);
  const [filter, setFilter] = useState(initialFilter);
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const [version, setVersion] = useState(0);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [notice, setNotice] = useState<{ message: string; id?: number } | null>(null);
  const [busy, setBusy] = useState(false), [error, setError] = useState("");
  const inFlight = useRef(false);
  const mounted = useRef(false);
  const refresh = () => setVersion(n => n + 1);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  useEffect(() => {
    if (dialog) return;
    window.addEventListener("focus", refresh);
    return () => window.removeEventListener("focus", refresh);
  }, [dialog]);
  useEffect(() => {
    const controller = new AbortController();
    const params = new URLSearchParams({ companyId: String(companyId) });
    if (moduleId != null) {
      params.set("moduleId", String(moduleId));
      params.set("pageSize", String(pageSize));
      params.set("page", String(filter.page));
      if (filter.pending) params.set("pending","1");
      if (filter.from) params.set("from", filter.from);
      if (filter.to) params.set("to", filter.to);
    }
    const timer = window.setTimeout(async () => {
      setLoading(true);
      setLoadError("");
      try {
        const data = await request<ModuleList | ModuleDetail>("?" + params.toString(), { signal: controller.signal });
        if (!controller.signal.aborted) setResult(data);
      } catch (reason) {
        if (!controller.signal.aborted) {
          setResult(null);
          setLoadError(reason instanceof Error ? reason.message : "未能加载自定义功能");
        }
      } finally { if (!controller.signal.aborted) setLoading(false); }
    }, 0);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [companyId, moduleId, version, filter]);

  const show = (next: Dialog) => { setDialog(next); setError(""); setNotice(null); };
  const close = () => { if (!inFlight.current) setDialog(null); };
  const submit: Submit = async (payload, message) => {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setError("");
    try {
      const saved = await request<{ id?: number }>("", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...payload, companyId }),
      });
      if (!mounted.current) return;
      setNotice({ message, id: payload.action === "create" ? saved.id : undefined });
      setDialog(null);
      if (payload.action === "add") setFilter(initialFilter);
      refresh();
      if (["create", "archive", "restore", "update"].includes(String(payload.action))) onChanged();
    } catch (reason) {
      if (mounted.current) setError(reason instanceof Error ? reason.message : "操作未完成，请重试");
    } finally {
      inFlight.current = false;
      if (mounted.current) setBusy(false);
    }
  };
  const actions = { open: onOpen, show, refresh };
  const form = { busy, error, close, submit };
  return <section className={s.workspace} aria-busy={loading}>
    {notice && <div role="status" className={s.notice}><Check size={15} />{notice.message}
      {notice.id != null && <button className="text-btn" onClick={() => onOpen(notice.id)}>立即打开</button>}
    </div>}
    {loadError && <div role="alert" className={s.warning}>
      {loadError} <button className="text-btn" onClick={refresh}>重试</button>
      {moduleId != null && <button className="text-btn" onClick={() => onOpen()}>返回自定义功能</button>}
    </div>}
    {loading && !result && <p role="status">正在加载…</p>}
    {result && ("modules" in result
      ? <Directory {...result} {...actions} />
      : <Records {...result} {...actions} key={filter.from + filter.to} filter={filter} change={setFilter} />)}
    {dialog?.kind === "design" && <Designer {...dialog} {...form} />}
    {dialog?.kind === "lifecycle" && <LifecycleDialog {...dialog} {...form} />}
    {dialog?.kind === "add" && <AddDialog {...dialog} {...form} />}
    {dialog?.kind === "detail" && <RecordDialog {...dialog} {...form} />}
  </section>;
}

export function CustomModulesPage(props: Props) {
  return <ModuleWorkspace key={`${props.companyId}:${props.moduleId ?? "list"}`} {...props} />;
}
