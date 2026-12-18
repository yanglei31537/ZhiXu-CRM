"use client";
import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { X } from "lucide-react";
import ModalLayer from "./ModalLayer";
import styles from "./BusinessFormModal.module.css";

type Props = { title: string; busy: boolean; onClose: () => void; children: ReactNode; cardClassName?: string; titleClassName?: string; discardMessage?: string };

/** Async in-app discard confirmation. Mark cancel/back controls with data-dialog-dismiss. */
export default function BusinessFormModal({ title, busy, onClose, children, cardClassName = "", titleClassName = "", discardMessage = "当前填写的内容还没有保存。继续编辑可保留输入；放弃后不会提交业务操作。" }: Props) {
  type DismissAction = { button: HTMLButtonElement; layer: HTMLDivElement } | { close: true };
  const dirty = useRef(false), pending = useRef<DismissAction | null>(null), accepted = useRef<DismissAction | null>(null);
  const restoreFocus = useRef<HTMLElement | null>(null), current = useRef({ live: false, busy, onClose });
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  useLayoutEffect(() => { current.current = { live: true, busy, onClose }; }, [busy, onClose]);
  useLayoutEffect(() => () => { current.current.live = false; pending.current = null; accepted.current = null; restoreFocus.current = null; }, []);
  // Resume the original cancel/back action only after React has removed `inert`.
  // Replaying the button preserves its original handler rather than guessing its intent.
  useLayoutEffect(() => {
    if (confirmDiscard || !current.current.live) return;
    const action = accepted.current; accepted.current = null;
    if (action && !current.current.busy) {
      if ("close" in action) current.current.onClose();
      else if (action.button.isConnected && action.layer.contains(action.button) && !action.button.matches(":disabled")) action.button.click();
    } else if (restoreFocus.current?.isConnected && !current.current.busy) restoreFocus.current.focus({ preventScroll: true });
    restoreFocus.current = null;
  }, [confirmDiscard]);
  function askDiscard(action: DismissAction) {
    if (!current.current.live || current.current.busy || pending.current) return;
    pending.current = action; setConfirmDiscard(true);
  }
  function continueEditing() {
    if (!current.current.live) return;
    const action = pending.current; pending.current = null; accepted.current = null;
    if (action && "button" in action) restoreFocus.current = action.button;
    setConfirmDiscard(false);
  }
  function discard() {
    if (!current.current.live || current.current.busy || !pending.current) return;
    accepted.current = pending.current; pending.current = null; dirty.current = false; setConfirmDiscard(false);
  }
  return <ModalLayer data-business-dialog="true" data-busy={String(busy)} onFormSaved={() => { dirty.current = false; pending.current = null; accepted.current = null; setConfirmDiscard(false); }} className="modal-layer" role="dialog" aria-modal="true" aria-label={title}
    onChangeCapture={event => {
      if (!event.currentTarget.contains(event.target as Node)) return;
      const target = event.target as Element;
      if (target.closest("form") && !target.closest('[data-workspace-filter],input[type="search"],[readonly],:disabled')) dirty.current = true;
    }}
    onClickCapture={event => {
      if (!event.currentTarget.contains(event.target as Node)) return;
      const target = event.target as Element;
      if (target.closest("[data-business-discard-confirmation]")) return;
      if (target.closest(":disabled") || pending.current) { event.preventDefault(); event.stopPropagation(); return; }
      const button = target.closest<HTMLButtonElement>("button[data-dialog-dismiss],button[data-dialog-navigation]");
      if (button && (current.current.busy || dirty.current)) {
        event.preventDefault(); event.stopPropagation();
        if (!current.current.busy) askDiscard({ button, layer: event.currentTarget });
        return;
      }
      if (target.closest("[data-dirty-action]")) dirty.current = true;
    }}
    onKeyDown={event => {
      if (event.key !== "Escape") return;
      event.preventDefault(); event.stopPropagation();
      if (pending.current) { continueEditing(); return; }
      if (!current.current.live || current.current.busy) return;
      if (dirty.current) askDiscard({ close: true }); else current.current.onClose();
    }}>
    <button className="modal-backdrop" aria-label="关闭弹窗" disabled={busy || confirmDiscard} data-dialog-dismiss onClick={onClose} />
    <div className={`modal-card ${cardClassName}`} tabIndex={-1} inert={confirmDiscard} aria-hidden={confirmDiscard || undefined}><div className={`panel-title ${titleClassName}`}><h2>{title}</h2><button className="icon-only" type="button" aria-label="关闭" disabled={busy} data-dialog-dismiss onClick={onClose}><X size={19} /></button></div>{children}</div>
    {confirmDiscard && <div className={styles.discardOverlay} data-business-discard-confirmation>
      <button className={styles.discardBackdrop} type="button" tabIndex={-1} aria-label="继续编辑，不放弃草稿" onClick={continueEditing} />
      <section className={styles.discardCard} role="alertdialog" aria-modal="true" aria-label="放弃未保存内容？">
        <h3>放弃未保存内容？</h3><p>{discardMessage}</p>
        <div className={styles.discardActions}><button className="secondary-btn" type="button" autoFocus onClick={continueEditing}>继续编辑</button><button className="danger-btn" type="button" disabled={busy} onClick={discard}>放弃并返回</button></div>
      </section>
    </div>}
  </ModalLayer>;
}
