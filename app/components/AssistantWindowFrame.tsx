"use client";

import type { ReactNode, RefObject } from "react";
import { useFloatingPanel } from "./useFloatingPanel";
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

export default function AssistantWindowFrame({ panel, standalone, minimized, onMinimize, onRestore, onClose, children }: FrameProps) {
  const drag = useFloatingPanel(panel, standalone, minimized);
  const content = <section ref={panel} className={`${styles.panel} ${standalone ? frame.document : frame.floating}`}
    role={standalone ? "main" : "dialog"} aria-labelledby="ai-assistant-title" tabIndex={-1} hidden={minimized}
    onKeyDown={event => {
      if (!standalone && event.key === "Escape" && !event.defaultPrevented) { event.preventDefault(); onMinimize(); }
    }}>
    <header className={styles.header} {...drag}>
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
