"use client";

import type { HTMLAttributes } from "react";
import ModalLayer from "./ModalLayer";
import { useDialogDismissGuard } from "./useDialogDismissGuard";
export { notifyWorkspaceFormSaved } from "./ModalLayer";

/** For legacy dialogs only; dialogs with their own guards continue using ModalLayer. */
export default function GuardedModalLayer({ busy = false, onClose, onKeyDown, onChangeCapture, onClickCapture, ...props }: HTMLAttributes<HTMLDivElement> & { busy?: boolean; onClose: () => void }) {
  const guard = useDialogDismissGuard({ busy, onClose });
  return <ModalLayer {...props} {...guard.captureProps} onFormSaved={guard.markClean}
    onChangeCapture={event => { guard.captureProps.onChangeCapture(event); onChangeCapture?.(event); }}
    onClickCapture={event => { guard.captureProps.onClickCapture(event); if (!event.isPropagationStopped()) onClickCapture?.(event); }}
    onKeyDown={event => { if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); guard.requestClose(); } else onKeyDown?.(event); }} />;
}
