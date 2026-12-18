"use client";

import { useEffect, useRef, useState } from "react";
import { ClipboardCheck, X } from "lucide-react";
import GuardedModalLayer from "./GuardedModalLayer";
import { notifyWorkspaceNavigation } from "./ModalLayer";
import PendingOperationRecoveryNotice from "./PendingOperationRecoveryNotice";
import { usePendingOperationRecovery, type PendingOperationRecovery, type RecoveredOperation } from "./usePendingOperationRecovery";
import styles from "./GlobalPendingOperationRecovery.module.css";

type RecoveryTarget = NonNullable<RecoveredOperation["target"]>;
export type GlobalRecoveryTarget = RecoveryTarget;
type Props = {
  currentUserId: number; companyId: number; permissions: readonly string[];
  onOpenTarget?: (target: GlobalRecoveryTarget) => boolean | void;
};

function canOpen(target: RecoveryTarget, permissions: readonly string[]) {
  if (target.kind === "warehouse_location") return permissions.includes("inventory.read");
  return target.kind === "order"
    ? permissions.includes("orders.read") && permissions.includes("inventory.read")
    : permissions.includes("finance.read");
}

/** A prior receipt does not grant access after the user's permissions change. */
function permittedView(recovery: PendingOperationRecovery, permissions: readonly string[]): PendingOperationRecovery {
  return { ...recovery, outcomes: Object.fromEntries(Object.entries(recovery.outcomes).map(([key, outcome]) => {
    const result = outcome.result;
    if (!result?.target || canOpen(result.target, permissions)) return [key, outcome];
    const restricted: RecoveredOperation = { companyId: result.companyId, module: result.module, requestId: result.requestId, state: result.state, operationAction: result.operationAction, canReadTarget: false };
    return [key, { ...outcome, result: restricted }];
  })) };
}

function ModuleRecovery({ title, recovery, busy, onOpenTarget }: { title: string; recovery: PendingOperationRecovery; busy: boolean; onOpenTarget: (target: RecoveryTarget) => void }) {
  const pendingIds = new Set(recovery.pending.map(marker => marker.requestId));
  const accountResults = Object.entries(recovery.outcomes).filter(([id, outcome]) => !pendingIds.has(id) && outcome.result?.canReadTarget && outcome.result.target?.kind === "cash_account");
  const accountIds = new Set(accountResults.map(([id]) => id));
  const noticeView = { ...recovery, outcomes: Object.fromEntries(Object.entries(recovery.outcomes).filter(([id]) => !accountIds.has(id))) };
  const hasResults = recovery.pending.length || recovery.error || Object.keys(recovery.outcomes).length;
  return <section className={styles.module} aria-label={title}>
    <h3>{title}</h3>
    <PendingOperationRecoveryNotice recovery={noticeView} busy={busy} onOpenTarget={onOpenTarget} />
    {accountResults.map(([id, outcome]) => <div className={styles.confirmed} key={id} role="status"><strong>资金账户已创建成功，未重复提交</strong><span>请求编号：{id}</span><p>可打开“财务 → 资金账户”核对原账户。</p><button type="button" className="secondary-button" disabled={busy} onClick={() => onOpenTarget(outcome.result!.target!)}>查看资金账户</button>{outcome.error && <p role="alert">{outcome.error}</p>}</div>)}
    {recovery.ready && !hasResults && <p className={styles.empty}>本账号在当前公司没有待核对的{title}操作。</p>}
  </section>;
}

function Workspace({ currentUserId, companyId, permissions, onOpenTarget }: Props) {
  const [open, setOpen] = useState(false);
  // Never gate recovery by business read permissions, and never replay a business payload here.
  const sales = usePendingOperationRecovery({ userId: currentUserId, companyId, module: "sales_fulfillment" });
  const settlements = usePendingOperationRecovery({ userId: currentUserId, companyId, module: "settlements" });
  const locations = usePendingOperationRecovery({ userId: currentUserId, companyId, module: "warehouse_locations" });
  const live = useRef(false);
  const latest = useRef({ permissions, onOpenTarget, sales, settlements, locations });
  useEffect(() => { live.current = true; return () => { live.current = false; }; }, []);
  useEffect(() => { latest.current = { permissions, onOpenTarget, sales, settlements, locations }; }, [permissions, onOpenTarget, sales, settlements, locations]);
  const busy = !!sales.busyRequestId || !!settlements.busyRequestId || !!locations.busyRequestId;
  const count = sales.pending.length + settlements.pending.length + locations.pending.length;
  const unavailable = !!sales.error || !!settlements.error || !!locations.error;
  const ready = sales.ready && settlements.ready && locations.ready;
  function dismiss() {
    if (live.current && !latest.current.sales.busyRequestId && !latest.current.settlements.busyRequestId && !latest.current.locations.busyRequestId) setOpen(false);
  }
  function openTarget(target: RecoveryTarget) {
    const current = latest.current;
    if (!live.current || current.sales.busyRequestId || current.settlements.busyRequestId || current.locations.busyRequestId || !canOpen(target, current.permissions) || !current.onOpenTarget) return;
    const verified = [...Object.values(current.sales.outcomes), ...Object.values(current.settlements.outcomes), ...Object.values(current.locations.outcomes)].some(outcome => outcome.result?.state === "committed" && outcome.result.canReadTarget && outcome.result.companyId === companyId && outcome.result.target?.kind === target.kind && outcome.result.target.id === target.id);
    if (!verified || current.onOpenTarget(target as GlobalRecoveryTarget) === false) return;
    notifyWorkspaceNavigation(); setOpen(false);
  }
  return <>
    <button type="button" className={styles.trigger} onClick={() => setOpen(true)} aria-haspopup="dialog" aria-expanded={open} title="核对本账号在当前公司的销售、收付款与仓储位置提交"><ClipboardCheck size={17} /><span>待核对操作</span><span className={styles.badge} data-warning={unavailable || count > 0} aria-live="polite">{unavailable ? "!" : !ready ? "…" : count}</span></button>
    {open && <GuardedModalLayer className={`modal-layer ${styles.layer}`} busy={busy} onClose={dismiss}>
      <button type="button" className="modal-backdrop" data-dialog-dismiss aria-label="关闭待核对操作" disabled={busy} onClick={dismiss} />
      <section className={`modal-card ${styles.dialog}`} role="dialog" aria-modal="true" aria-label="本人待核对操作">
        <div className={`panel-title ${styles.heading}`}><div><h2>本人待核对操作</h2><p>仅当前账号、当前公司；核对不会再次提交业务。</p></div><button type="button" className="icon-only" data-dialog-dismiss disabled={busy} onClick={dismiss} aria-label="关闭待核对操作"><X size={19} /></button></div>
        <div className={styles.body}>
          <ModuleRecovery title="销售履约" recovery={permittedView(sales, permissions)} busy={busy} onOpenTarget={openTarget} />
          <ModuleRecovery title="收付款" recovery={permittedView(settlements, permissions)} busy={busy} onOpenTarget={openTarget} />
          <ModuleRecovery title="仓储位置" recovery={permittedView(locations, permissions)} busy={busy} onOpenTarget={openTarget} />
          <p className={styles.limit}>此入口只处理本浏览器保存的原请求凭据。不保存、补造或重放原业务明细。其他设备或已清除浏览器存储的请求，请联系管理员核对实际记录。</p>
        </div>
        <div className={styles.footer}><button type="button" className="secondary-button" data-dialog-dismiss disabled={busy} onClick={dismiss}>关闭</button></div>
      </section>
    </GuardedModalLayer>}
  </>;
}

export default function GlobalPendingOperationRecovery(props: Props) {
  // Permission changes retain identifiers; identity/company changes discard only the in-memory view.
  return <Workspace {...props} key={`${props.currentUserId}:${props.companyId}`} />;
}
