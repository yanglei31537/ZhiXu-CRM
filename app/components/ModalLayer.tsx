"use client";
import { createPortal } from "react-dom";
import { useLayoutEffect, useRef, type HTMLAttributes } from "react";

const layers: HTMLDivElement[] = [];
let navigationEpoch = 0;
/** An accepted business jump must not restore focus into the window it just left. */
export function notifyWorkspaceNavigation() { navigationEpoch += 1; }
const focusableSelector = 'button:not(:disabled):not(.modal-backdrop),input:not(:disabled):not([type="hidden"]),select:not(:disabled),textarea:not(:disabled),a[href],[tabindex]:not([tabindex="-1"])';
function topLayer() { return layers.filter(layer => layer.isConnected).at(-1); }
function focusables(layer: HTMLElement) { return Array.from(layer.querySelectorAll<HTMLElement>(focusableSelector)).filter(node => node.tabIndex >= 0 && node.getClientRects().length > 0 && !node.closest('[hidden],[inert],[aria-hidden="true"]')); }
function focusFirst(layer: HTMLDivElement) {
  const nodes = focusables(layer);
  const input = nodes.find(node => node.matches("input,select,textarea"));
  (input ?? nodes[0] ?? layer).focus({ preventScroll: true });
}

export function notifyWorkspaceFormSaved(form: HTMLFormElement) {
  form.dispatchEvent(new CustomEvent("zhixu:workspace-form-saved", { bubbles: true }));
}

/** Business dialogs must stay above the desktop, not be clipped by a movable window. */
export default function ModalLayer({ children, onKeyDown, onFormSaved, ...props }: HTMLAttributes<HTMLDivElement> & { onFormSaved?: () => void }) {
  const element = useRef<HTMLDivElement>(null);
  const returnFocus = useRef<HTMLElement | null>(null);
  const savedCallback = useRef(onFormSaved);
  useLayoutEffect(() => { savedCallback.current = onFormSaved; }, [onFormSaved]);
  useLayoutEffect(() => {
    const layer = element.current; if (!layer) return;
    const focused = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (focused && !layer.contains(focused)) returnFocus.current = focused;
    const previous = returnFocus.current;
    const openedAtNavigationEpoch = navigationEpoch;
    layers.push(layer);
    if (!layer.contains(document.activeElement)) focusFirst(layer);
    const keepFocus = (event: FocusEvent) => {
      if (topLayer() === layer && event.target instanceof Node && !layer.contains(event.target)) focusFirst(layer);
    };
    const saved = (event: Event) => { if (event.target instanceof HTMLFormElement && layer.contains(event.target)) savedCallback.current?.(); };
    document.addEventListener("focusin", keepFocus);
    layer.addEventListener("zhixu:workspace-form-saved", saved);
    return () => {
      const ownedFocus = layer.contains(document.activeElement) || document.activeElement === document.body;
      const index = layers.indexOf(layer); if (index >= 0) layers.splice(index, 1);
      document.removeEventListener("focusin", keepFocus);
      layer.removeEventListener("zhixu:workspace-form-saved", saved);
      // StrictMode replays setup/cleanup while the same dialog is still mounted.
      // Restoring the trigger in that interval reactivates its old Dockview window.
      // Defer restoration until we know this is an actual close, not a replay.
      if (ownedFocus) queueMicrotask(() => {
        if (layers.includes(layer) || navigationEpoch !== openedAtNavigationEpoch) return;
        const current = document.activeElement;
        if (current instanceof HTMLElement && current.isConnected && current !== document.body && !layer.contains(current)) return;
        const remaining = topLayer();
        const canRestore = previous?.isConnected && previous.getClientRects().length > 0 && !previous.closest('[hidden],[inert]');
        if (remaining) {
          if (canRestore && remaining.contains(previous)) previous.focus({ preventScroll: true });
          else focusFirst(remaining);
        } else if (canRestore) previous.focus({ preventScroll: true });
      });
    };
  }, []);
  if (typeof document === "undefined") return null;
  return createPortal(<div {...props} ref={element} tabIndex={props.tabIndex ?? -1} onKeyDown={event => {
    const layer = element.current;
    if (!layer || topLayer() !== layer) return;
    // Existing CRM/quotation keyboard handlers keep their own contract. They run
    // first, and a handled Tab/Escape is never trapped or confirmed a second time.
    onKeyDown?.(event);
    if (event.defaultPrevented || event.key !== "Tab") return;
    const nodes = focusables(layer), first = nodes[0], last = nodes.at(-1);
    if (!first) { event.preventDefault(); layer.focus(); return; }
    if (event.shiftKey && (document.activeElement === first || document.activeElement === layer)) { event.preventDefault(); last?.focus(); }
    else if (!event.shiftKey && (document.activeElement === last || document.activeElement === layer)) { event.preventDefault(); first.focus(); }
  }}>{children}</div>, document.body);
}
