"use client";
import { useEffect } from "react";
import { salesPresets, type SalesPreset } from "../../lib/sales-field-rules";
import { useCustomFieldDefinitions } from "./CustomFieldValuesEditor";

export default function SalesPresetPicker({companyId, onChoose, canBill}:{
  companyId:number;onChoose:(preset:SalesPreset)=>void;canBill:boolean;
}) {
  const fields=useCustomFieldDefinitions(companyId,"order");
  const options=salesPresets(fields.fields);
  const reload=fields.retry;
  useEffect(()=>{
    // Definitions may have changed in a second desktop window.
    function refresh() { reload(); }
    window.addEventListener("focus",refresh);
    return ()=>window.removeEventListener("focus",refresh);
  },[reload]);
  if (!options.length) return null;
  return <select aria-label="按业务开单" title="使用公司自定义的销售分类和赊销规则" value=""
    style={{maxWidth:210,minHeight:34,padding:"0 10px",border:"1px solid var(--line, #dadbd7)",background:"white",fontSize:13}}
    onChange={e=>{if(e.target.value!=="") onChoose(options[Number(e.target.value)]);}}>
    <option value="" disabled>按业务开单</option>
    {options.map((preset,index)=><option key={index} value={index} disabled={preset.credit&&!canBill}>
      {preset.label} · {preset.option===true?"是":preset.option}{preset.credit?(canBill?"（挂应收）":"（需收付款权限）"):""}
    </option>)}
  </select>;
}
