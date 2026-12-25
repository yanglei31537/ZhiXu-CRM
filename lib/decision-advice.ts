import { reasonLabels, type DecisionReport } from "./decision-model";

// A closed vocabulary keeps arbitrary CRM text, identifiers, dates and money
// away from the language model. The numerical result never depends on its reply.
export function comparisonPrompt(r:DecisionReport) {
  const compare=(a:string|null,b:string|null)=>a===null||b===null?"资料不全":
    BigInt(b)>BigInt(a)?"较高":BigInt(b)<BigInt(a)?"较低":"相同";
  const risks=(keys:(keyof typeof reasonLabels)[])=>keys.map(k=>reasonLabels[k]).join("、")||"未触发已列规则";
  return [
    "你是经营复核员。只收到两个假设方案的定性比较，没有客户身份、金额和原始单据。",
    "用中文给出至多三条可核实的追问和谈判次序，限180字。不虚构数字、事实、审批结论或承诺，不执行操作。",
    "A 风险："+risks(r.a.flags)+"。B 风险："+risks(r.b.flags)+"。",
    "B 相比 A，预计毛利"+compare(r.a.profit,r.b.profit)+"，补货付款"+compare(r.a.spent,r.b.spent)+
      "，最低期初资金需求"+compare(r.a.cash?.need??null,r.b.cash?.need??null)+"。",
    r.conditions.opening===""?"未填期初资金，无法判断实际缺口。":"已填假设的期初资金。",
    r.alternative?"可讨论条件："+[
      r.alternative.plan.delivery>r.conditions.b.delivery?"等在途到货再交付":"",
      r.alternative.plan.advance>r.conditions.b.advance?"增加预收":"",
    ].filter(Boolean).join("，")+"。变更后仍需关注："+risks(r.alternative.flags)+"。":"没有自动推导的替代条件。",
  ].join("\n");
}
