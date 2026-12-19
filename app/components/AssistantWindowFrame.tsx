"use client";

import { useEffect, useRef, type PointerEvent, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import { Bot, Minus, X } from "lucide-react";
import styles from "./AiAssistant.module.css";
import frame from "./AssistantWindow.module.css";

type FrameProps = {
  panel: RefObject<HTMLElement | null>;
  standalone?: boolean;
  minimized: boolean;
  onMinimize: () => void;
  onRestore: () => void;
  onClose: () => void;
  children: ReactNode;
};

// A blocked popup still leaves the business form usable. The fallback is
// portalled outside the top bar, without a backdrop, inert content or focus trap.
function place(panel: HTMLElement, left: number, top: number) {
  const caption = document.documentElement.dataset.desktopChrome === "overlay" ? 44 : 0;
  panel.style.left = Math.max(0, Math.min(left, window.innerWidth - panel.offsetWidth)) + "px";
  panel.style.top = Math.max(caption, Math.min(top, window.innerHeight - panel.offsetHeight)) + "px";
  panel.style.right = "auto";
}

export default function AssistantWindowFrame({ panel, standalone, minimized, onMinimize, onRestore, onClose, children }: FrameProps) {
  const drag = useRef<{ pointerId: number; x: number; y: number } | null>(null);
  useEffect(() => {
    const current = panel.current;
    if (standalone || !current || minimized) return;
    current.focus({ preventScroll: true });
    const fit = () => place(current, current.offsetLeft, current.offsetTop);
    const observer = new ResizeObserver(fit);
    observer.observe(current);
    window.addEventListener("resize", fit);
    return () => { observer.disconnect(); window.removeEventListener("resize", fit); };
  }, [panel, standalone, minimized]);

  function start(event: PointerEvent<HTMLElement>) {
    if (standalone || !panel.current || !event.isPrimary || event.button !== 0 || (event.target as Element).closest("button")) return;
    const rect = panel.current.getBoundingClientRect();
    event.currentTarget.setPointerCapture(event.pointerId);
    drag.current = { pointerId: event.pointerId, x: event.clientX - rect.left, y: event.clientY - rect.top };
  }
  function move(event: PointerEvent<HTMLElement>) {
    if (!panel.current || drag.current?.pointerId !== event.pointerId) return;
    place(panel.current, event.clientX - drag.current.x, event.clientY - drag.current.y);
  }

  const content = <section ref={panel} className={`${styles.panel} ${standalone ? frame.document : frame.floating}`}
    role={standalone ? "main" : "dialog"} aria-labelledby="ai-assistant-title" tabIndex={-1} hidden={minimized}
    onKeyDown={event => {
      if (!standalone && event.key === "Escape" && !event.defaultPrevented) { event.preventDefault(); onMinimize(); }
    }}>
    <header className={styles.header} onPointerDown={start} onPointerMove={move} onLostPointerCapture={() => { drag.current = null; }}>
      <div className={styles.mark}><Bot size={23} /></div>
      <div><h2 id="ai-assistant-title">智序 AI 助手</h2><p>{standalone ? "查业务 · 做分析 · 确认后办理" : "拖动此处移动 · 拖动右下角缩放"}</p></div>
      {!standalone && <div className={frame.actions}>
        <button type="button" aria-label="最小化 AI 助手" title="最小化" onClick={onMinimize}><Minus size={18} /></button>
        <button type="button" aria-label="关闭 AI 助手" title="关闭" onClick={onClose}><X size={18} /></button>
      </div>}
    </header>
    {children}
  </section>;
  if (standalone) return content;
  return createPortal(<>
    {content}
    {minimized && <button type="button" className={frame.restore} onClick={onRestore}><Bot size={18} />还原 AI 助手</button>}
  </>, document.body);
}
