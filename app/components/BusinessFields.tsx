"use client";

import { useEffect, useState } from "react";
import CustomFieldValuesEditor, { customValuesFromForm, useCustomFieldDefinitions, type CustomValueField } from "./CustomFieldValuesEditor";

type Values = Record<string,unknown>;
type Records = Record<string,Values>;
type Props = {companyId:number;entityType:string;recordId?:number|string};
const prefix = "business_field_";
export function businessFieldPayload(form?:HTMLFormElement|null):{businessFields?:Values} {
  const meta = form?.querySelector<HTMLElement>("[data-business-field-schema]");
  if (!form || !meta) return {};
  const schema = meta.dataset.businessFieldSchema;
  if (!schema) throw new Error("请等待自定义字段加载完成，或重试后再提交");
  const fields = JSON.parse(schema) as CustomValueField[];
  if (!fields.length) return {};
  return {businessFields:customValuesFromForm(new FormData(form),fields,prefix)};
}

export function useBusinessValues(companyId:number,entityType:string,ids:(string|number)[]) {
  const key = ids.length ? JSON.stringify({companyId,entityType,ids:[...new Set(ids)]}) : "";
  const [attempt,retry] = useState(0);
  const [state,setState] = useState<{key:string;values:Records;error:string}>({key:"",values:{},error:""});
  useEffect(()=>{
    if (!key) return;
    const controller = new AbortController();
    fetch("/api/custom-fields/values",{method:"POST",credentials:"same-origin",headers:{"Content-Type":"application/json"},body:key,signal:controller.signal})
      .then(async response=>{
        const data = await response.json();
        if (!response.ok) throw new Error(data.error||"自定义字段读取失败");
        if (!controller.signal.aborted) setState({key,values:data.values,error:""});
      }).catch(reason=>{if (!controller.signal.aborted) setState({key,values:{},error:reason.message});});
    return ()=>controller.abort();
  },[key,attempt]);
  return {loading:!!key && state.key!==key,values:key && key===state.key?state.values:{},error:key===state.key?state.error:"",
    retry:()=>retry(n=>n+1)};
}

export function BusinessFields({companyId,entityType,recordId,onReadyChange}:Props & {onReadyChange?:(ready:boolean)=>void}) {
  const defs = useCustomFieldDefinitions(companyId,entityType);
  const data = useBusinessValues(companyId,entityType,recordId && defs.fields.length?[recordId]:[]);
  const ready = defs.ready && !data.loading && !data.error;
  useEffect(() => { onReadyChange?.(ready); }, [ready, onReadyChange]);
  return <div data-business-field-schema={ready?JSON.stringify(defs.fields.map(({fieldKey,dataType})=>({fieldKey,dataType}))):""}>
    <CustomFieldValuesEditor {...defs} loading={defs.loading||data.loading} error={defs.error||data.error}
      onRetry={data.error?data.retry:defs.retry} prefix={prefix} values={recordId?data.values[recordId]:{}}/>
  </div>;
}

export function BusinessValues({companyId,entityType,recordId}:Props) {
  const defs = useCustomFieldDefinitions(companyId,entityType,!!recordId);
  const data = useBusinessValues(companyId,entityType,recordId && defs.fields.length?[recordId]:[]);
  if (data.error||defs.error) return <button type="button" className="text-btn" onClick={data.error?data.retry:defs.retry}>自定义资料加载失败，重试</button>;
  if (!recordId || !defs.fields.length || data.loading) return null;
  const values = data.values[recordId] || {};
  return <div className="form-grid">{defs.fields.map(f=>{
    const v=values[f.fieldKey];
    return <div key={f.fieldKey}><small className="muted">{f.label}</small>
      <div>{Array.isArray(v)?v.join("、"):typeof v==="boolean"?v?"是":"否":String(v??"—")}</div></div>;
  })}</div>;
}
