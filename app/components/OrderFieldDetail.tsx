"use client";

import { useEffect, useState } from "react";
import { ruleLabels, type RuleKind } from "../../lib/sales-field-rules";

type Props = { companyId: number; orderId: number };
type Detail = Props & {
  fields: { scope: string; label: string; kind: RuleKind; revision: number; text: string; calculated: string | null; matched: boolean }[];
  creditSale: boolean;
  receivables: { billNumber: string; amount: string; dueDate: string | null; remaining: string; refundDue: string }[] | null;
};

export default function OrderFieldDetail(props: Props) {
  return <OrderFields key={props.companyId + ":" + props.orderId} {...props} />;
}

function OrderFields({ companyId, orderId }: Props) {
  const [data, setData] = useState<Detail | null>(null);
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    fetch("/api/orders/" + orderId + "/fields?companyId=" + companyId, {
      signal: controller.signal, cache: "no-store", credentials: "same-origin", redirect: "error",
    }).then(async response => {
      if (controller.signal.aborted) return;
      if (response.status === 401) window.dispatchEvent(new Event("zhixu-auth-expired"));
      if (!response.ok) throw new Error();
      const result: Detail = await response.json();
      if (result.companyId !== companyId || result.orderId !== orderId || !Array.isArray(result.fields)
        || (result.receivables !== null && !Array.isArray(result.receivables))) throw new Error();
      if (!controller.signal.aborted) setData(result);
    }).catch(() => {
      if (!controller.signal.aborted) setError("订单自定义字段与赊销信息未能加载。");
    });
    return () => controller.abort();
  }, [companyId, orderId, attempt]);

  if (error) return <p role="alert" className="form-error">{error}<button type="button" className="button-link"
    onClick={() => { setError(""); setAttempt(n => n + 1); }}>重试</button></p>;
  if (!data) return <p role="status" className="muted">正在核对订单字段…</p>;
  if (!data.fields.length && !data.creditSale) return null;
  return <section aria-label="销售自定义字段与赊销" style={{ marginBottom: 16 }}>
    {data.creditSale && <div className="validation-box"><div>
      <strong>赊销挂账 · 下单时已确认应收</strong>
      <span>收款需在往来台账另行登记。</span>
      {data.receivables?.length === 0 && <span>当前没有有效应收账单，请到往来台账核对撤销记录。</span>}
      {data.receivables?.map(bill => <span key={bill.billNumber}>
        {bill.billNumber} · 原额 ¥{bill.amount} · 到期 {bill.dueDate || "未指定"} · 未收 ¥{bill.remaining}
        {bill.refundDue !== "0.00" && " · 待退 ¥" + bill.refundDue}
      </span>)}
    </div></div>}
    {data.fields.length > 0 && <details open={data.fields.length <= 6} style={{ marginTop: 12 }}>
      <summary style={{ cursor: "pointer", fontSize: 13, fontWeight: 600 }}>销售自定义字段 · {data.fields.length} 项</summary>
      <p className="muted">按开单时的字段定义展示。比例按已保存的整单或对应行含税金额试算，不改变成交额。</p>
      <div className="data-table-wrap" style={{ maxHeight: 275, overflow: "auto" }}>
        <table className="data-table" style={{ minWidth: 560 }}><thead><tr>
          <th>范围</th><th>字段</th><th>已保存的值</th><th>用途</th><th>试算金额</th>
        </tr></thead><tbody>{data.fields.map((field, index) => <tr key={index}>
          <td style={{ whiteSpace: "normal", overflowWrap: "anywhere" }}>{field.scope}</td>
          <td style={{ whiteSpace: "normal", overflowWrap: "anywhere" }}>{field.label} <small className="muted">V{field.revision}</small></td>
          <td style={{ maxWidth: 260, whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}><strong>{field.text}</strong></td>
          <td style={{ whiteSpace: "normal" }}>{field.matched ? "已匹配赊销" : ruleLabels[field.kind]}</td>
          <td>{field.calculated === null ? "—" : "¥" + field.calculated}</td>
        </tr>)}</tbody></table>
      </div>
    </details>}
  </section>;
}
