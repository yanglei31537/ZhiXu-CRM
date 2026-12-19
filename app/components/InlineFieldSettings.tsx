"use client";

import { createContext, useContext, useEffect, useState, type FormEvent, type ReactNode } from "react";
import { Plus, Settings2 } from "lucide-react";
import BusinessFormModal from "./BusinessFormModal";
import SalesRuleEditor, { submittedRule } from "./SalesRuleEditor";
import type { SalesFieldRule } from "../../lib/sales-field-rules";
import styles from "./InlineFieldSettings.module.css";

type Scope = {companyId:number;canManage:boolean};
const Context = createContext<Scope | null>(null);
export function FieldScope({companyId,canManage,children}:Scope & {children:ReactNode}) {
  useEffect(()=>{
    if (typeof BroadcastChannel !== "function") return;
    const bus = new BroadcastChannel("zhixu:custom-fields:"+companyId);
    bus.onmessage = event => {
      if (typeof event.data === "string") window.dispatchEvent(new CustomEvent("zhixu:custom-fields-changed",{detail:{companyId, entityType:event.data}}));
    };
    return ()=>bus.close();
  },[companyId]);
  return <Context.Provider value={{companyId,canManage}}>{children}</Context.Provider>;
}
export function notifyFieldChange(companyId:number,entityType:string) {
  window.dispatchEvent(new CustomEvent("zhixu:custom-fields-changed",{detail:{companyId,entityType}}));
  if (typeof BroadcastChannel !== "function") return;
  const bus = new BroadcastChannel("zhixu:custom-fields:"+companyId);
  bus.postMessage(entityType);
  bus.close();
}
const entityNames:Record<string,string> = {
  invoice_request:"开票申请",migration_project:"迁移项目",intake_review:"采集任务",
  customer_group:"客户公司",customer:"采购主体",customer_org_unit:"客户部门",supplier:"供应商",product:"商品",
  product_category:"商品分类",product_brand:"商品品牌",order:"销售订单",order_item:"订单明细",quotation:"销售报价",quotation_item:"报价明细",
  company_department:"本公司部门",employee:"员工",warehouse:"仓库",warehouse_location:"仓储位置",
  inventory_document:"库存单据",inventory_document_line:"库存单据明细",stocktake:"库存盘点",opening:"库存期初",transfer:"库存调拨",
  contact:"联系人",opportunity:"商机",activity:"跟进记录",purchase_order:"采购订单",purchase_receipt:"采购收货",
  production_bom:"物料清单",production_work:"生产工单",cash_account:"资金账户",settlement_bill:"应收应付",
  settlement_payment:"收付款",shipment:"销售发货",reservation:"销售预占",sales_return:"销售退货",purchase_return:"采购退货",
};
const typeNames:Record<string,string> = {text:"文本",number:"数字",date:"日期",datetime:"日期时间",boolean:"是 / 否",select:"单选",multi_select:"多选"};
type Field = {
  id:number; revision:number; label:string; dataType:string; required:boolean; options:string[]; aiAliases:string[]; status:string;
  sortOrder:number; fieldKey:string; validation?:{calculation?:SalesFieldRule};
};
type Change = { action:"rename"|"archive"|"restore";field:Field };
type Props = { companyId?:number;entityType:string;label?:string;onChanged?:()=>void };
export function FieldSetupButton({companyId,entityType,label="自定义字段",onChanged}:Props) {
  const scope = useContext(Context);
  const [open,setOpen] = useState(false);
  if (!scope?.canManage || !entityType || (companyId && companyId!==scope.companyId)) return null;
  return <>
    <button type="button" className={"icon-text-btn "+styles.trigger} onClick={event=>{event.stopPropagation();setOpen(true);}}
      title={"设置"+(entityNames[entityType]||"本页")+"字段"}>
      {label==="列设置" ? <Settings2 size={15}/> : <Plus size={15}/>}{label}
    </button>
    {open && <FieldManager key={scope.companyId+":"+entityType} companyId={scope.companyId} entityType={entityType}
      onChanged={onChanged} close={()=>setOpen(false)} />}
  </>;
}

async function send(url:string,init:RequestInit={}) {
  const response = await fetch(url,{...init,credentials:"same-origin",cache:"no-store"});
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || "字段操作失败");
  return result;
}
function FieldManager({companyId,entityType,onChanged,close}:Props & {companyId:number;close:()=>void}) {
  const [fields,setFields] = useState<Field[]|null>(null);
  const [attempt,reload] = useState(0);
  const [archived,setArchived] = useState(false);
  const [change,setChange] = useState<Change|null>(null);
  const [dataType,setType] = useState("text");
  const [options,setOptions] = useState("");
  const [busy,setBusy] = useState(false);
  const [error,setError] = useState("");
  const title = (entityNames[entityType]||"业务")+" · 自定义字段";
  useEffect(()=>{
    const controller = new AbortController();
    send("/api/custom-fields?companyId="+companyId+"&entityType="+encodeURIComponent(entityType)+"&includeArchived=1",{signal:controller.signal})
      .then(result=>{if (!controller.signal.aborted) setFields(result.fields);})
      .catch(reason=>{if (!controller.signal.aborted) setError(reason.message);});
    return ()=>controller.abort();
  },[companyId,entityType,attempt]);
  const edit = change?.field;
  const lifecycle = change?.action==="archive" || change?.action==="restore";
  const choices = [...new Set(options.split(/[，,]/).map(v=>v.trim()).filter(Boolean))];
  function select(next:Change|null) {
    setChange(next);setError("");setType(next?.field.dataType??"text");setOptions(next?.field.options.join("，")??"");
  }
  async function save(e:FormEvent<HTMLFormElement>) {
    e.preventDefault(); e.stopPropagation();
    if (busy || !fields) return;
    const form = new FormData(e.currentTarget);
    const label = String(form.get("label")||"").trim();
    if (!lifecycle && fields.some(f=>f.id!==edit?.id && f.label.trim()===label)) {
      setError("该字段名称已存在，请换一个名称或恢复已归档字段。");return;
    }
    setBusy(true);setError("");
    const method = !edit ? "POST" : !lifecycle ? "PUT" : change?.action==="restore" ? "PATCH":"DELETE";
    const payload = !edit ? {
      entityType, label, dataType, fieldKey:form.get("fieldKey")||"", required:form.has("required"),
      ...submittedRule(form), aiAliases:String(form.get("aiAliases")||"").split(/[，,]/).map(v=>v.trim()).filter(Boolean),
      ...(["select","multi_select"].includes(dataType)?{options:choices}:{}),
    } : { revision: edit.revision, ...(lifecycle ? { reason:form.get("reason"), ...(method==="PATCH"?{action:"restore"}:{}) }
      : {label,sortOrder:Number(form.get("sortOrder")),...submittedRule(form)}) };
    try {
      await send("/api/custom-fields"+(edit?"/"+edit.id:""),{ method, headers:{"Content-Type":"application/json"},body:JSON.stringify({companyId,...payload}) });
      notifyFieldChange(companyId,entityType); onChanged?.(); close();
    } catch(reason) { setError(reason instanceof Error?reason.message:"字段操作失败"); }
    finally { setBusy(false); }
  }
  return <BusinessFormModal title={title} busy={busy} onClose={close} cardClassName={styles.dialog}>
    <div className={styles.scope} onKeyDown={e=>e.stopPropagation()} onClick={e=>e.stopPropagation()}>
      <div className={styles.tools}>
        <button type="button" className="icon-text-btn" disabled={busy} onClick={()=>select(null)}><Plus size={15}/>新增字段</button>
        <button type="button" className="text-btn" disabled={busy} onClick={()=>setArchived(v=>!v)}>{archived?"隐藏已归档":"显示已归档"}</button>
      </div>
      <div className={styles.list}>{fields?.filter(f=>archived || f.status==="active").map(f=><div key={f.id}>
        <strong>{f.label}</strong><span>{typeNames[f.dataType]}{f.required?" · 必填":""}{f.status==="archived"?" · 已归档":""}</span>
        {f.status==="active" && <button type="button" disabled={busy} className="text-btn" onClick={()=>select({action:"rename",field:f})}>编辑</button>}
        <button type="button" disabled={busy} className="text-btn" onClick={()=>select({action:f.status==="active"?"archive":"restore",field:f})}>{f.status==="active"?"归档":"恢复"}</button>
      </div>)}</div>
      {fields ? <form key={change?change.action+edit?.id:"new"} onSubmit={save}>
        <fieldset className={styles.body} disabled={busy}>
          {lifecycle ? <>
            <strong>{change?.action==="archive"?"归档":"恢复"}「{edit?.label}」</strong>
            <p>归档后隐藏字段，历史值仍然保留。恢复后可重新查看。</p>
            <label>操作原因 *<input required name="reason" minLength={2} maxLength={200}/></label>
          </> : <>
            <div className="form-grid">
              <label><span>字段名称 *</span><input required name="label" defaultValue={edit?.label} maxLength={100} placeholder="例如，项目编号"/></label>
              <label><span>数据类型 *</span><select name="dataType" disabled={!!edit} value={dataType} onChange={e=>setType(e.target.value)}>
                {Object.entries(typeNames).map(([key,value])=><option key={key} value={key}>{value}</option>)}
              </select></label>
              {["select","multi_select"].includes(dataType) && <label className="wide"><span>可选项 *</span><input name="options" readOnly={!!edit} required value={options} onChange={e=>setOptions(e.target.value)} maxLength={4000} placeholder="用逗号分开，例如 样品，量产"/></label>}
              {edit && <label>显示顺序<input name="sortOrder" type="number" defaultValue={edit.sortOrder} min={0}/></label>}
              {["order","order_item"].includes(entityType) && <SalesRuleEditor key={dataType} entity={entityType} type={dataType} options={choices} initial={edit?.validation?.calculation}/>}
            </div>
            {!edit && <>
              <label className={styles.required}><input type="checkbox" name="required"/>必填字段</label>
              <details><summary>高级设置</summary><div className="form-grid">
                <label>字段键<input name="fieldKey" pattern="[a-z][a-z0-9_]{0,63}" placeholder="留空自动生成"/></label>
                <label>AI 导入别名<input name="aiAliases" maxLength={1000} placeholder="多个名称用逗号分开"/></label>
              </div></details>
            </>}
          </>}
          <small>字段设置属于当前公司，并对有权限的同事生效。个人列显示偏好单独保存。</small>
        </fieldset>
        {error && <p className="form-error" role="alert">{error}</p>}
        <footer className={styles.tools}><button type="button" data-dialog-dismiss className="secondary-btn" disabled={busy} onClick={close}>取消</button>
          <button className="primary-btn" type="submit" disabled={busy}>{busy?"正在保存…":!edit?"添加字段":change?.action==="restore"?"确认恢复":lifecycle?"确认归档":"保存更改"}</button></footer>
      </form> : error ? <p role="alert">{error} <button type="button" onClick={()=>{setError("");reload(n=>n+1);}}>重试</button></p> : <p>正在读取字段…</p>}
    </div>
  </BusinessFormModal>;
}
