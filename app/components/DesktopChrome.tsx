"use client";

import { useLayoutEffect, useSyncExternalStore } from "react";
import { openWorkspaceHome } from "../../lib/desktop-window";
import "./DesktopChrome.css";

function supportsWindowChrome() {
  if (typeof window === "undefined") return false;
  const bridge = window.zhixuDesktop;
  return bridge?.isDesktop === true && bridge.windowChrome?.style === "overlay" && bridge.windowChrome.height === 44;
}

export function desktopPageTitle(title: string) {
  return title.split(/\s*[·|｜—–]\s*|\s+-\s+/u)
    .map(part => part.trim())
    .filter(part => part && !/^(智序(?:企业管理系统|企业生产管理平台)?|ZhiXu)$/iu.test(part))
    .join(" · ");
}

function chromeSnapshot() {
  return supportsWindowChrome() ? desktopPageTitle(document.title) : null;
}

function subscribeTitle(onChange: () => void) {
  if (!supportsWindowChrome()) return () => {};
  // Observe the head, not only the current <title>: Next can replace that node.
  const observer = new MutationObserver(onChange);
  observer.observe(document.head, { childList: true, subtree: true, characterData: true });
  return () => observer.disconnect();
}

const serverSnapshot = () => null;

/** Native controls are supplied by Electron's Window Controls Overlay, not HTML buttons. */
export default function DesktopChrome() {
  const title = useSyncExternalStore(subscribeTitle, chromeSnapshot, serverSnapshot);
  const enabled = title !== null;
  useLayoutEffect(() => {
    if (!enabled) return;
    const root = document.documentElement;
    root.setAttribute("data-desktop-chrome", "overlay");
    return () => root.removeAttribute("data-desktop-chrome");
  }, [enabled]);

  if (!enabled) return null;
  return <header className="desktop-chrome" aria-label="智序桌面标题栏">
    <div className="desktop-chrome-drag-region">
      <button type="button" className="desktop-chrome-home" title="返回工作台" aria-label="智序，返回工作台"
        onClick={() => void openWorkspaceHome().then(result => { if (!result.opened) window.alert(result.reason); })}>
        <span className="desktop-chrome-icon" aria-hidden="true" />
        <strong className="desktop-chrome-brand">智序<span> CRM</span></strong>
      </button>
      {title && <><span className="desktop-chrome-divider" aria-hidden="true" /><span className="desktop-chrome-title" title={title}>{title}</span></>}
    </div>
  </header>;
}
