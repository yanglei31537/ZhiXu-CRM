"use client";

import { useState } from "react";
import type { PendingOperationRecovery, RecoveredOperation } from "./usePendingOperationRecovery";
import styles from "./PendingOperationRecoveryNotice.module.css";

type Props = {
  recovery: PendingOperationRecovery;
  activeRequestId?: string; excludePendingId?: string; busy?: boolean;
  onOpenTarget?: (target: NonNullable<RecoveredOperation["target"]>) => void;
};
const ACTION_LABELS: Record<string, string> = { bind_product: "关联销售商品", ship: "销售出库", reserve_stock: "预占销售库存", release_stock: "释放销售预占", create_account: "新建资金账户", create_bill: "确认往来账单", pay: "登记收付款", refund: "登记实际退款", reverse_payment: "冲销收付款", reverse_refund: "冲销退款", cancel_bill: "撤销账单", create: "新增仓储位置", update: "修改仓储位置", archive: "停用仓储位置", restore: "启用仓储位置" };

export default function PendingOperationRecoveryNotice({ recovery, activeRequestId, excludePendingId, busy = false, onOpenTarget }: Props) {
  const [confirmStop, setConfirmStop] = useState<string | null>(null);
  const hidden = activeRequestId ?? excludePendingId;
  const pending = recovery.pending.filter(marker => marker.requestId !== hidden);
  const pendingIds = new Set(pending.map(marker => marker.requestId));
  const outcomes = Object.entries(recovery.outcomes).filter(([id, outcome]) => id !== hidden && !pendingIds.has(id) && outcome.result?.state !== "unresolved");
  const blocked = busy || !!recovery.busyRequestId;
  if (!recovery.ready) return <aside className={styles.notice} role="status">正在读取本账号在当前公司的提交凭据，请稍候再开始新操作。</aside>;
  if (!pending.length && !recovery.error && !outcomes.length) return null;
  return <aside className={styles.notice} aria-label="待确认操作恢复">
    <h3>核对之前的提交</h3>
    <p>这里仅保存请求编号，不保存金额、业务明细或密码。核对不会重新提交原业务。</p>
    {recovery.error && <div className={styles.error} role="alert">{recovery.error}<button type="button" disabled={blocked} onClick={() => recovery.refresh()}>重新读取凭据</button></div>}
    {pending.map(marker => { const outcome = recovery.outcomes[marker.requestId], terminal = outcome?.result && outcome.result.state !== "unresolved"; return <section className={styles.entry} key={marker.requestId}>
      <strong>{ACTION_LABELS[marker.action] || "业务操作"}</strong><span className={styles.identifier}>请求编号：{marker.requestId}</span><span className={styles.identifier}>开始时间：{marker.startedAt}</span>
      {outcome?.error && <p className={styles.error} role="alert">{outcome.error}</p>}
      {outcome?.result?.state === "unresolved" && <p role="status">尚不能确认结果：请求可能仍在处理中或尚未到达。请稍后核对，不要重新登记。</p>}
      {terminal && <p role="status">{outcome.result!.state === "committed" ? "服务器已确认执行成功" : "服务器已确认安全终止尚未执行的请求"}；仍需完成本地凭据清理。</p>}
      <div className={styles.actions}><button type="button" disabled={blocked} onClick={() => { setConfirmStop(null); void recovery.lookup(marker.requestId); }}>{recovery.busyRequestId === marker.requestId ? "正在核对…" : terminal ? "重试核对并清理凭据" : "查询原操作结果"}</button>
        {!terminal && <button type="button" disabled={blocked} onClick={() => setConfirmStop(marker.requestId)}>安全终止尚未执行的请求</button>}</div>
      {confirmStop === marker.requestId && !terminal && <div className={styles.confirm} role="alert"><p>仅阻止这个请求尚未执行的内容；不会删除、撤销或冲销已经登记的业务。如果原请求已经成功，将只返回成功结果。</p><div className={styles.actions}><button type="button" disabled={blocked} onClick={() => { setConfirmStop(null); void recovery.stop(marker.requestId, { confirmed: true }); }}>确认安全终止</button><button type="button" disabled={blocked} onClick={() => setConfirmStop(null)}>继续等待并核对</button></div></div>}
    </section>; })}
    {outcomes.map(([id, outcome]) => <section className={styles.entry} key={id}><strong>{outcome.result?.state === "committed" ? "原操作已执行成功，未重复提交" : "原请求已安全终止，未执行内容不会再登记"}</strong><span className={styles.identifier}>请求编号：{id}</span>{outcome.error && <p className={styles.error} role="alert">{outcome.error}</p>}{outcome.result?.state === "committed" && !outcome.result.canReadTarget && <p>已确认执行结果；当前账号无权查看关联业务详情。</p>}{outcome.result?.canReadTarget && outcome.result.target && onOpenTarget && <button type="button" disabled={blocked} onClick={() => onOpenTarget(outcome.result!.target!)}>查看关联记录</button>}</section>)}
    {pending.length > 0 && <small>其他浏览器标签页也可能存在操作；这里不提供跨标签页的强制互斥。全部结果核对完成前，请勿重新登记同一业务。</small>}
  </aside>;
}
