"use client";
import { useEffect, useRef, useState } from "react";
import ConfigurableDataTable from "./ConfigurableDataTable";
import { FinancePager, useFinanceRead } from "./FinanceWorkspaceViews";
import type { SettlementBillCredit, SettlementBillCreditsResponse } from "../../lib/settlement-bills-types";
import type { SettlementPaymentRecord, SettlementPaymentsList } from "../../lib/settlement-payments-types";
import { accountLedgerEventLabel, accountLedgerMoney } from "../../lib/settlement-account-ledger-model";
import { settlementReturnTarget, type SourceTarget } from "../../lib/business-source-navigation";
import styles from "./FinanceWorkspaceViews.module.css";
type Props = { companyId: number; billId: number; revision: number; direction: "receivable" | "payable"; permissions: string[]; canReverse: boolean; onReverse: (payment: SettlementPaymentRecord) => void; onOpenSource?: (target: SourceTarget) => boolean | void };
export default function SettlementBillEntries(props: Props) { return <Entries key={JSON.stringify([props.companyId, props.billId, props.revision, [...props.permissions].sort()])} {...props} />; }
function Entries({ companyId, billId, revision, direction, permissions, canReverse, onReverse, onOpenSource }: Props) {
  const [paymentPage, setPaymentPage] = useState(1), [paymentSize, setPaymentSize] = useState(20), [creditPage, setCreditPage] = useState(1), [creditSize, setCreditSize] = useState(20), [retry, setRetry] = useState(0);
  const canRead = permissions.includes("finance.read"), scope = JSON.stringify([companyId, billId, revision, [...permissions].sort()]);
  const payments = useFinanceRead<SettlementPaymentsList>(canRead ? `/api/settlement-payments?companyId=${companyId}&billId=${billId}&page=${paymentPage}&pageSize=${paymentSize}` : null, scope, retry, value => {
    if (value?.companyId !== companyId || (value as SettlementPaymentsList & { billRevision?: number }).billRevision !== revision || value.page !== paymentPage || value.pageSize !== paymentSize || value.filters?.billId !== billId || !Number.isSafeInteger(value.total) || value.total < 0 || !Array.isArray(value.rows) || value.rows.length > paymentSize || value.rows.some(row => row.billId !== billId || row.direction !== direction || !Number.isSafeInteger(row.id) || !["payment", "refund", "reversal", "refund_reversal"].includes(row.eventType) || typeof row.amount !== "string" || !/^\d+\.\d{2}$/.test(row.amount) || typeof row.reversed !== "boolean")) throw new Error("账单或收付款明细已更新，请点击上方“刷新详情”后核对");
    return value;
  });
  const credits = useFinanceRead<SettlementBillCreditsResponse>(canRead ? `/api/settlement-bills?companyId=${companyId}&id=${billId}&section=credits&page=${creditPage}&pageSize=${creditSize}` : null, scope, retry, value => {
    if (value?.companyId !== companyId || value.billId !== billId || value.billRevision !== revision || value.page !== creditPage || value.pageSize !== creditSize || !Number.isSafeInteger(value.total) || value.total < 0 || !Array.isArray(value.credits) || value.credits.length > creditSize || value.credits.some(row => !Number.isSafeInteger(row.returnId) || !Number.isSafeInteger(row.allocationId) || typeof row.amount !== "string" || !/^\d+(?:\.\d{1,2})?$/.test(row.amount))) throw new Error("退货抵减明细版本已变化，请刷新账单核对"); return value;
  });
  const actions = useRef({ live: false, canRead, canReverse, payments: payments.data?.rows ?? [], credits: credits.data?.credits ?? [], onReverse, onOpenSource });
  useEffect(() => { actions.current = { live: true, canRead, canReverse, payments: payments.data?.rows ?? [], credits: credits.data?.credits ?? [], onReverse, onOpenSource }; return () => { actions.current.live = false; }; }, [canRead, canReverse, payments.data, credits.data, onReverse, onOpenSource]);
  function reverse(id: number) { const current = actions.current, row = current.payments.find(item => item.id === id); if (current.live && current.canRead && current.canReverse && row && !row.reversed && ["payment", "refund"].includes(row.eventType)) current.onReverse(row); }
  function openReturn(allocationId: number) { const current = actions.current, row = current.credits.find(item => item.allocationId === allocationId); if (!current.live || !current.canRead || !row || !current.onOpenSource) return; const target = settlementReturnTarget(row, permissions); if (target) current.onOpenSource(target); }
  if (!canRead) return null;
  return <div className={styles.stack}>
    <section><h3>退货信用抵减 · {credits.data?.total ?? "—"} 笔</h3>{credits.error ? <p role="alert">{credits.error}<button onClick={() => setRetry(value => value + 1)}>重试</button></p> : <ConfigurableDataTable<SettlementBillCredit> tableId="settlements.bill-credits" tableLabel="本账单分配的退货抵减" rows={credits.data?.credits ?? []} rowKey="allocationId" loading={credits.loading} empty="尚无分配到此账单的退货信用" columns={[
      { key: "number", label: "信用单号", defaultWidth: 190, requiredVisible: true, render: row => row.creditNumber },
      { key: "source", label: "来源退货", defaultWidth: 160, render: row => { const target = settlementReturnTarget(row, permissions); return target && onOpenSource ? <button className={styles.link} onClick={() => openReturn(row.allocationId)}>退货 #{row.returnId}</button> : `退货 #${row.returnId}`; } },
      { key: "date", label: "业务日期", defaultWidth: 140, render: row => row.businessDate },
      { key: "amount", label: "分配到本账单金额", defaultWidth: 190, render: row => accountLedgerMoney(row.amount) },
      { key: "reason", label: "原因", defaultWidth: 230, render: row => row.reason },
    ]} />}<FinancePager key={`credit:${creditPage}:${creditSize}`} page={creditPage} pageSize={creditSize} total={credits.data?.total ?? 0} loading={credits.loading} onPage={setCreditPage} onSize={size => { setCreditSize(size); setCreditPage(1); }} /></section>
    <section><h3>收付款、退款与冲销记录 · {payments.data?.total ?? "—"} 笔</h3>{payments.error ? <p role="alert">{payments.error}<button onClick={() => setRetry(value => value + 1)}>重试</button></p> : <ConfigurableDataTable<SettlementPaymentRecord> tableId="settlements.bill-payments" customEntityType="settlement_payment" tableLabel="账单收付款登记" rows={payments.data?.rows ?? []} rowKey="id" loading={payments.loading} empty="尚无收付款登记" columns={[
      { key: "id", label: "记录编号", defaultWidth: 120, requiredVisible: true, render: row => `#${row.id}` },
      { key: "date", label: "业务日期", defaultWidth: 130, render: row => row.businessDate },
      { key: "type", label: "类型", defaultWidth: 140, render: row => accountLedgerEventLabel(row) },
      { key: "account", label: "资金账户", defaultWidth: 180, render: row => row.accountName },
      { key: "amount", label: "原登记金额", defaultWidth: 150, render: row => accountLedgerMoney(row.amount) },
      { key: "status", label: "当前状态", defaultWidth: 130, render: row => row.reversed ? "已被冲销" : "未被冲销" },
      { key: "reference", label: "参考号 / 原因", defaultWidth: 240, render: row => [row.reference, row.reason, row.notes].filter(Boolean).join(" / ") || "—" },
      { key: "actor", label: "登记人", defaultWidth: 120, render: row => row.createdBy },
      { key: "actions", label: "操作", defaultWidth: 120, requiredVisible: true, allowFreeze: false, render: row => canReverse && ["payment", "refund"].includes(row.eventType) && !row.reversed ? <button className={styles.link} onClick={() => reverse(row.id)}>{row.eventType === "refund" ? "冲销退款" : "冲销此登记"}</button> : "—" },
    ]} />}<FinancePager key={`payment:${paymentPage}:${paymentSize}`} page={paymentPage} pageSize={paymentSize} total={payments.data?.total ?? 0} loading={payments.loading} onPage={setPaymentPage} onSize={size => { setPaymentSize(size); setPaymentPage(1); }} /></section>
  </div>;
}
