"use client";

import { useEffect, useRef, type ReactNode } from "react";
import { AppWindow, ExternalLink } from "lucide-react";
import { openWorkspaceHome } from "../../lib/desktop-window";
import "./NativeBusinessWorkspace.css";

type Props = { children: ReactNode; label: string; moduleId?: string; companyName: string; standalone: boolean; tools?: ReactNode; onOpenWindow?: () => void; notice?: string; onRetry?: () => void; onOpenInline?: () => void };

/** A complete document per native window: modals, focus and exports stay in their own window. */
export default function NativeBusinessWorkspace({ children, label, moduleId, companyName, standalone, tools, onOpenWindow, notice, onRetry, onOpenInline }: Props) {
  const dirtyForms = useRef(new Set<HTMLFormElement>());
  useEffect(() => {
    const busy = () => Boolean(document.querySelector('.modal-layer[data-busy="true"]'));
    const edited = () => [...dirtyForms.current].some(form => form.isConnected);
    const markDirty = (event: Event) => {
      const input = event.target;
      if (!(input instanceof Element)) return;
      const form = input.closest('form');
      if (form && !input.closest('[data-workspace-filter]') && !(input instanceof HTMLInputElement && input.type === 'search')) dirtyForms.current.add(form);
    };
    const action = (event: Event) => { if (event.target instanceof Element && event.target.closest('[data-dirty-action]')) markDirty(event); };
    const saved = (event: Event) => { if (event.target instanceof HTMLFormElement) dirtyForms.current.delete(event.target); };
    const unload = (event: BeforeUnloadEvent) => { if (busy() || edited()) { event.preventDefault(); event.returnValue = ''; } };
    const leave = (event: Event) => {
      if (busy()) { event.preventDefault(); return; }
      if (edited() && !window.confirm('当前窗口有未保存的内容，继续将放弃这些内容。是否继续？')) event.preventDefault();
    };
    document.addEventListener('change', markDirty, true);
    document.addEventListener('input', markDirty, true);
    document.addEventListener('click', action, true);
    document.addEventListener('reset', saved, true);
    document.addEventListener('zhixu:workspace-form-saved', saved);
    window.addEventListener('beforeunload', unload);
    window.addEventListener('zhixu:workspace-before-leave', leave);
    return () => {
      document.removeEventListener('change', markDirty, true);
      document.removeEventListener('input', markDirty, true);
      document.removeEventListener('click', action, true);
      document.removeEventListener('reset', saved, true);
      document.removeEventListener('zhixu:workspace-form-saved', saved);
      window.removeEventListener('beforeunload', unload);
      window.removeEventListener('zhixu:workspace-before-leave', leave);
    };
  }, []);
  useEffect(() => {
    const previous = document.title;
    document.title = `${label} · ${companyName} · 智序`;
    return () => { document.title = previous; };
  }, [label, companyName]);
  return <section className={`native-business-workspace ${standalone ? 'is-standalone' : ''}`} aria-label={standalone ? `${label}独立业务窗口` : '业务工作台'}>
    <header className="native-business-heading">
      <div className="native-business-identity">
        {standalone ? <button type="button" className="native-workspace-home" title="返回工作台" aria-label="智序，返回工作台"
          onClick={() => void openWorkspaceHome().then(result => { if (!result.opened) window.alert(result.reason); })}>智序</button> : <AppWindow size={18} />}
        <strong>{label}</strong><span>{companyName}</span>
      </div>
      {!standalone && onOpenWindow && <button type="button" onClick={onOpenWindow}><ExternalLink size={15} />在独立窗口打开</button>}
      {standalone && tools && <div className="native-business-tools">{tools}</div>}
    </header>
    {notice && <div className="native-window-notice" role="status"><span>{notice}</span>{onRetry && <button type="button" onClick={onRetry}>重试打开</button>}{onOpenInline && <button type="button" onClick={onOpenInline}>当前页打开</button>}</div>}
    <div className="native-business-body" data-workspace-page={moduleId ?? label}>{children}</div>
  </section>;
}
