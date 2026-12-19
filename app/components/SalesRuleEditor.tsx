"use client";

import { useState } from "react";
import { ruleChoices, ruleLabels, type RuleKind, type SalesFieldRule } from "../../lib/sales-field-rules";

export function submittedRule(form: FormData) {
  if (!form.has("ruleKind")) return {};
  return {calculation:{kind:String(form.get("ruleKind")), ...(form.has("ruleMatch") ? {match:String(form.get("ruleMatch"))} : {})}};
}
export default function SalesRuleEditor({entity,type,options,initial}:{
  entity:string;type:string;options:string[];initial?:SalesFieldRule;
}) {
  const [kind,setKind] = useState<RuleKind>(initial?.kind ?? "record");
  const choices = ruleChoices(entity,type);
  if (!["order","order_item"].includes(entity)) return <small className="wide muted">此对象的自定义字段用于记录资料。销售统计规则适用于订单和订单明细。</small>;
  return <>
    <label className="wide"><span>参与计算</span>
      <select name="ruleKind" value={kind} onChange={e=>setKind(e.target.value as RuleKind)}>
        {choices.map(key=><option key={key} value={key}>{ruleLabels[key]}</option>)}
      </select>
      <small className="muted">{kind === "credit" ? "命中时开单必须填到期日，整单只生成一笔应收。收款时再记实际流水。"
        : kind === "group" ? "各选项分别统计，销售总额只计算一次。"
        : kind === "sum" ? "按原单位单独合计，例如安装工时。不会加进销售额或收款。"
        : kind === "ratio" ? "填 3 代表 3%。比如含税 1,000 元，计算结果为 30 元。仅供统计，不自动付款。"
        : "数字可求和或按比例计算，单选和是非可分类，订单还可设为赊销触发条件。"}</small>
    </label>
    {kind==="credit" && type==="select" && <label className="wide"><span>以下选项代表赊销 *</span>
      <select name="ruleMatch" required defaultValue={initial?.match ?? ""}><option value="">请选择一个已填写的选项</option>
        {options.map(option=><option key={option} value={option}>{option}</option>)}</select></label>}
    {kind==="credit" && type==="boolean" && <small className="wide muted">选择“是”时确认应收。</small>}
    <small className="wide muted">保存后用于手工新建的销售单。{entity==="order" && (kind==="group" || kind==="credit") && "选项会出现在订单管理的“按业务开单”中。"}已入库的单据保留下单时的规则。</small>
  </>;
}
