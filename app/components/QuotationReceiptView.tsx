"use client";

import { useState } from "react";
import { decisions, displayTax, type Decision, type ReceiptSnapshot } from "../../lib/quotation-receipts";
import styles from "./ReceiptsPanel.module.css";

export function ReceiptView({ snapshot: q }: { snapshot: ReceiptSnapshot }) {
  return <article className={styles.sheet}>
    <div className={styles.between}><strong>{q.seller}</strong><span>{q.quoteNumber} · v{q.revision}</span></div>
    <div className={styles.row}><span>客户　{q.customerName}</span><span>报价日期　{q.quoteDate}</span><span>有效期至　{q.validUntil}</span></div>
    <div className={styles.scroll} tabIndex={0} role="region" aria-label="商品明细，可横向滚动">
      <table><thead><tr><th>商品 / 规格</th><th>数量</th><th>单位</th><th>含税单价</th><th>税率</th><th>未税金额</th><th>税额</th><th>价税合计</th></tr></thead>
        <tbody>{q.lines.map(l => <tr key={l.lineNumber}>
          <td><strong>{l.productName}</strong><p>{l.productCode}　{l.specification}</p>{l.notes && <p className={styles.text}>{l.notes}</p>}</td>
          <td>{l.quantity}</td><td>{l.unit}</td><td>{l.unitPrice}</td><td>{displayTax(l.taxRate)}</td>
          <td>{l.amountExcludingTax}</td><td>{l.taxAmount}</td><td>{l.amountIncludingTax}</td>
        </tr>)}</tbody>
      </table>
    </div>
    <div className={styles.row}><span>未税 ¥{q.amountExcludingTax}</span><span>税额 ¥{q.taxAmount}</span>
      <strong className={styles.total}>价税合计 ¥{q.amountIncludingTax}</strong><span>人民币</span></div>
    {q.notes && <section><strong>报价条款 / 备注</strong><p className={styles.text}>{q.notes}</p></section>}
  </article>;
}

export type ReplyInput = { decision: Decision; respondent: string; memo: string };
export function ReceiptReply({ offline = false, busy, onSubmit }: {
  offline?: boolean; busy: boolean; onSubmit: (input: ReplyInput) => void;
}) {
  const [choice, setChoice] = useState<Decision | "">("");
  const [name, setName] = useState(""), [memo, setMemo] = useState("");
  const needsMemo = offline || choice === "revise";
  return <form className={styles.stack} onSubmit={e => {
    e.preventDefault();
    if (!busy && choice && name.trim() && (!needsMemo || memo.trim())) onSubmit({ decision: choice, respondent: name, memo });
  }}>
    <fieldset className={styles.stack} disabled={busy}>
      <legend>{offline ? "客户线下回复" : "请选择回复"}</legend>
      <div className={styles.row}>{(Object.keys(decisions) as Decision[]).map(value =>
        <label key={value} className={styles.choice}><input type="radio" name="receiptChoice" checked={choice === value}
          onChange={() => setChoice(value)} required />{decisions[value]}</label>)}</div>
      <label className={styles.stack}>{offline ? "客户回复人" : "您的姓名或称呼"}
        <input autoComplete="off" required value={name} maxLength={80} onChange={e => setName(e.target.value)} /></label>
      <label className={styles.stack}>{offline ? "回执来源及说明（填写渠道、日期和凭据编号）" : needsMemo ? "请说明需要调整的内容" : "说明（选填）"}
        <textarea rows={3} required={needsMemo} maxLength={500} value={memo} onChange={e => setMemo(e.target.value)} /></label>
      <label className={styles.choice}><input type="checkbox" required key={choice} />
        {offline ? "已核对该版本内容和线下凭据，确认登记" : "我已核对报价内容和回复选项，确认提交"}</label>
      <p className={styles.hint}>仅记录一次回复，提交后不能更改。系统不核验身份，不提供电子签章，不会自动生成订单或发起收付款。</p>
      <div><button className={styles.primary} type="submit" disabled={busy || !choice || !name.trim() || (needsMemo && !memo.trim())}>
        {busy ? "正在提交…" : offline ? "登记线下回执" : choice ? "提交 · " + decisions[choice] : "提交回复"}
      </button></div>
    </fieldset>
  </form>;
}
