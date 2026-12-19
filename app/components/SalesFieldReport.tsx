import type { FieldReport } from "../../lib/report-sales-fields";
import { ruleLabels } from "../../lib/sales-field-rules";
export default function SalesFieldReport({data}:{data:FieldReport}) {
  if (data.warning) return <div className="form-error" role="alert">{data.warning}</div>;
  if (!data.metrics.length) return null;
  return <article className="panel">
    <div className="panel-title"><h2>销售自定义统计</h2><span className="muted">按开单时的字段版本分别统计</span></div>
    <p className="muted">基数为含税成交额，退货另列。每个字段和明细分别计算，同一笔销售可出现在多组中，请勿跨组累加。比例结果按笔取整到分。</p>
    <div className="data-table-wrap" style={{maxHeight:410}}><table className="data-table">
      <thead><tr><th>期间</th><th>对象</th><th>字段</th><th>用途</th><th>选项</th><th>笔 / 行</th><th>对应销售额（元）</th><th>计算结果</th></tr></thead>
      <tbody>{data.metrics.map(row=><tr key={JSON.stringify([row.period,row.scope,row.fieldKey,row.revision,row.category])}>
        <td>{row.period}</td><td>{row.scope}</td><td title={row.fieldKey}>{row.label} · v{row.revision}</td>
        <td>{ruleLabels[row.kind]}</td><td>{row.category||"—"}</td><td>{row.count}</td><td>{row.sales}</td>
        <td>{row.result?row.result+(row.kind==="ratio"?" 元":""):"—"}</td></tr>)}</tbody>
    </table></div>
  </article>;
}
