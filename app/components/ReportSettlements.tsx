import type { ReportSettlementsData } from "../../lib/report-settlements";
import styles from "./ReportSettlements.module.css";

function money(value: string) {
  const [whole, fraction] = value.split(".");
  return "¥" + whole.replace(/\B(?=(\d{3})+(?!\d))/g, ",") + "." + fraction;
}

function Amount({ title, value }: { title: string; value: string }) {
  return <div><dt>{title}</dt><dd>{money(value)}</dd></div>;
}

export default function ReportSettlements({ data }: { data: ReportSettlementsData }) {
  return <article className="panel" aria-label="资金与账款">
    <div className="panel-title">
      <div><span className="eyebrow">全公司 · 人民币</span><h2>资金与账款</h2></div>
      <div className={styles.total}><span>本期净流入</span><strong>{money(data.netMovement)}</strong></div>
    </div>
    <div className={styles.columns}>
      <section>
        <h3>本期收付 <span>{data.dateFrom} 至 {data.dateTo}</span></h3>
        <dl>
          <Amount title="资金流入" value={data.inflow} />
          <Amount title="资金流出" value={data.outflow} />
          <Amount title="销售净回款" value={data.salesNetReceipts} />
          <Amount title="采购净付款" value={data.purchaseNetPayments} />
          <Amount title="自定义功能净收款" value={data.moduleNetReceipts} />
          <Amount title="自定义功能净付款" value={data.moduleNetPayments} />
        </dl>
      </section>
      <section>
        <h3>期末往来 <span>截至 {data.dateTo}</span></h3>
        <dl>
          <Amount title="应收未收" value={data.receivable} />
          <Amount title="应付未付" value={data.payable} />
          <Amount title="待退客户" value={data.refundToCustomers} />
          <Amount title="供应商待退回" value={data.refundFromSuppliers} />
        </dl>
      </section>
    </div>
    <p className={styles.note}>收付按登记的业务日期统计，含退款和冲销。赊销、赊购确认账单后计入往来，自定义功能应收应付在审核后计入。实际收付才记入流水。期末含以前期间未结账款，已扣分摊的退货金额。</p>
    <p className={styles.note}>历史余额按现有记录回算。撤销无单独业务日期，按账单最后更新日（北京时间）估算，补录会影响以往报表。</p>
  </article>;
}
