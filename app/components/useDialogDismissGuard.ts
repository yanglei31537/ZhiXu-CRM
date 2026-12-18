"use client";

import { useRef, type FormEvent, type MouseEvent } from "react";

/** User dismissal is guarded; a successful save may still close via its original callback. */
export function useDialogDismissGuard({ busy, onClose }: { busy: boolean; onClose: () => void }) {
  const dirty = useRef(false);

  function canDismiss() {
    if (busy) return false;
    if (dirty.current && !window.confirm("当前表单有未保存内容，确定放弃并返回吗？")) return false;
    dirty.current = false;
    return true;
  }

  function onChangeCapture(event: FormEvent<HTMLDivElement>) {
    // React portal events bubble through ancestors, but a child dialog owns its form.
    if (!event.currentTarget.contains(event.target as Node)) return;
    const target = event.target as Element;
    if (target.closest("form") && !target.closest('[data-workspace-filter],input[type="search"],[readonly],:disabled')) dirty.current = true;
  }

  function onClickCapture(event: MouseEvent<HTMLDivElement>) {
    if (!event.currentTarget.contains(event.target as Node)) return;
    const target = event.target as Element;
    if (target.closest(":disabled")) { event.preventDefault(); event.stopPropagation(); return; }
    const navigates = target.closest("[data-dialog-navigation]") && target.closest("button");
    if ((target.closest("[data-dialog-dismiss]") || navigates) && !canDismiss()) {
      event.preventDefault(); event.stopPropagation(); return;
    }
    if (target.closest("[data-dirty-action]")) dirty.current = true;
  }

  return {
    markClean: () => { dirty.current = false; },
    requestClose: () => { if (canDismiss()) onClose(); },
    captureProps: { "data-business-dialog": "true", "data-busy": String(busy), onChangeCapture, onClickCapture },
  };
}
