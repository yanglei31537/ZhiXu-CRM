"use client";

import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { DockviewReact, themeLight, type DockviewApi, type DockviewReadyEvent, type IDockviewPanelProps, type IDockviewPanelHeaderProps, type IDockviewHeaderActionsProps, type IDockviewPanel } from "dockview-react";
import { AppWindow, Columns2, Layers3, Maximize2, Minimize2, Minus, Monitor, X } from "lucide-react";
import { arrangeWorkspaceWindows, fitWorkspaceWindow, readWorkspaceLayout, WORKSPACE_MIN_WIDTH, WORKSPACE_MIN_HEIGHT, type WorkspaceWindow } from "../../lib/workspace-layout";
import "dockview-react/dist/styles/dockview.css";
import "./DesktopWorkspace.css";
import { notifyWorkspaceNavigation } from "./ModalLayer";

export type WorkspaceEntry = { id: string; label: string; domain: string; icon: ReactNode };
type Props = { entries: WorkspaceEntry[]; storageKey: string; request: { id: string; token: number }; onActive: (id: string) => void; renderPage: (id: string) => ReactNode };
type WindowItem = { id: string; label: string; minimized: boolean };
type Host = { entries: WorkspaceEntry[]; renderPage: Props["renderPage"]; close: (id: string) => void; minimize: (id: string) => void; maximize: (id: string) => void; maximized: Set<string>; markDirty: (form: HTMLFormElement, id: string) => void; markClean: (form: HTMLFormElement) => void };
const HostContext = createContext<Host | null>(null);
function useHost() { const value = useContext(HostContext); if (!value) throw new Error("工作台未初始化"); return value; }

// Defined outside the host: changing focus or refreshing data must not remount a business form.
function BusinessWindow({ api }: IDockviewPanelProps) {
  const host = useHost();
  return <div className="business-window-content" data-workspace-page={api.id} onChangeCapture={event => {
    const input = event.target as HTMLInputElement;
    const form = input.closest("form");
    if (form && input.type !== "search" && !input.closest("[data-workspace-filter]")) host.markDirty(form, api.id);
  }} onClickCapture={event => {
    const button = (event.target as Element).closest("[data-dirty-action]");
    const form = button?.closest("form"); if (form) host.markDirty(form, api.id);
  }} onResetCapture={event => { if (event.target instanceof HTMLFormElement) host.markClean(event.target); }}>{host.renderPage(api.id)}</div>;
}
function BusinessTab({ api }: IDockviewPanelHeaderProps) {
  const host = useHost();
  const entry = host.entries.find(item => item.id === api.id);
  return <span className="business-window-tab" title={`${entry?.domain ?? ""} · ${entry?.label ?? api.id}`}><span className="business-window-icon">{entry?.icon ?? <AppWindow size={14} />}</span><strong>{entry?.label ?? api.id}</strong></span>;
}
function WindowActions({ activePanel }: IDockviewHeaderActionsProps) {
  const host = useHost();
  if (!activePanel) return null;
  const id = activePanel.id;
  const label = host.entries.find(item => item.id === id)?.label ?? id;
  return <div className="business-window-controls" onPointerDown={event => event.stopPropagation()}>
    <button type="button" aria-label={`最小化${label}`} title="最小化" onClick={() => host.minimize(id)}><Minus size={15} /></button>
    <button type="button" aria-label={`${host.maximized.has(id) ? "还原" : "最大化"}${label}`} title={host.maximized.has(id) ? "还原窗口" : "最大化"} onClick={() => host.maximize(id)}>{host.maximized.has(id) ? <Minimize2 size={14} /> : <Maximize2 size={14} />}</button>
    <button type="button" className="window-close" aria-label={`关闭${label}窗口`} title="关闭窗口" onClick={() => host.close(id)}><X size={16} /></button>
  </div>;
}
function EmptyDesktop() { return <div className="business-desktop-empty"><AppWindow size={34} /><strong>智序业务工作台</strong><span>从左侧打开业务模块，多个窗口可以同时操作。</span></div>; }
const COMPONENTS = { business: BusinessWindow };

/** Only destructive navigation asks; opening another live window preserves inputs. */
export function confirmWorkspaceNavigation(moduleId?: string) {
  const accepted = window.dispatchEvent(new CustomEvent("zhixu:workspace-before-leave", { cancelable: true, detail: { moduleId } }));
  if (accepted) notifyWorkspaceNavigation();
  return accepted;
}

export default function DesktopWorkspace(props: Props) {
  const latest = useRef(props);
  useLayoutEffect(() => { latest.current = props; }, [props]);
  const apiRef = useRef<DockviewApi | null>(null);
  const surfaceRef = useRef<HTMLDivElement>(null);
  const dirtyForms = useRef(new Map<HTMLFormElement, string>());
  const minimized = useRef(new Set<string>());
  const restoreBounds = useRef(new Map<string, WorkspaceWindow>());
  const disposables = useRef<Array<{ dispose: () => void }>>([]);
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mounted = useRef(true);
  const [windows, setWindows] = useState<WindowItem[]>([]);
  const [activeId, setActiveId] = useState("");
  const [maximized, setMaximized] = useState(new Set<string>());
  const [notice, setNotice] = useState("");
  const [ready, setReady] = useState(false);

  function size() { return { width: surfaceRef.current?.clientWidth || apiRef.current?.width || 1000, height: surfaceRef.current?.clientHeight || apiRef.current?.height || 700 }; }
  function bounds(panel: IDockviewPanel): WorkspaceWindow {
    // The group bounding box excludes its floating title bar. Serialize the
    // outer window instead so each reload does not shift it down/shrink it.
    const outer = apiRef.current?.toJSON().floatingGroups?.find(item => item.data?.views.includes(panel.id))?.position;
    if (outer) {
      const viewport = size();
      return fitWorkspaceWindow({ id: panel.id, x: "left" in outer ? outer.left : viewport.width - outer.right - outer.width, y: "top" in outer ? outer.top : viewport.height - outer.bottom - outer.height, width: outer.width, height: outer.height, minimized: minimized.current.has(panel.id) }, viewport);
    }
    const box = panel.group.api.boundingBox;
    return fitWorkspaceWindow({ id: panel.id, x: box?.left, y: box?.top, width: box?.width, height: box?.height, minimized: minimized.current.has(panel.id) }, size());
  }
  function saveLayout() {
    const api = apiRef.current; if (!api || !mounted.current) return;
    const layout = { version: 1, activeId: api.activePanel?.id ?? null, windows: api.panels.map(panel => ({ ...(restoreBounds.current.get(panel.id) ?? bounds(panel)), minimized: minimized.current.has(panel.id) })) };
    try { localStorage.setItem(latest.current.storageKey, JSON.stringify(layout)); } catch { setNotice("浏览器未允许保存窗口位置，本次仍可正常使用。"); }
  }
  function scheduleSave() { if (saveTimer.current) clearTimeout(saveTimer.current); saveTimer.current = setTimeout(saveLayout, 180); }
  function sync() {
    const api = apiRef.current; if (!api || !mounted.current) return;
    setWindows(api.panels.map(panel => ({ id: panel.id, label: latest.current.entries.find(item => item.id === panel.id)?.label ?? panel.id, minimized: minimized.current.has(panel.id) })));
    setActiveId(api.activePanel?.id ?? ""); scheduleSave();
  }
  function publishActive(panel?: IDockviewPanel) {
    if (!panel || !mounted.current || minimized.current.has(panel.id)) return;
    setActiveId(panel.id); latest.current.onActive(panel.id); scheduleSave();
  }
  function attachApiListeners(api: DockviewApi) {
    if (disposables.current.length) return;
    disposables.current.push(api.onDidLayoutChange(() => scheduleSave()),
      api.onDidActivePanelChange(event => publishActive(event.panel)),
      api.onDidRemovePanel(() => sync()), api.onDidAddPanel(() => sync()));
  }
  function open(id: string, saved?: WorkspaceWindow) {
    const api = apiRef.current; const entry = latest.current.entries.find(item => item.id === id);
    if (!api || !entry) return;
    const existing = api.getPanel(id);
    if (existing) {
      existing.group.panels.forEach(panel => minimized.current.delete(panel.id));
      existing.group.api.setVisible(true); existing.api.setActive(); publishActive(existing); sync(); return;
    }
    const geometry = saved ?? fitWorkspaceWindow({ id, x: (api.totalPanels % 6) * 22 + 10, y: (api.totalPanels % 6) * 24 + 10 }, size());
    const viewport = size();
    const panel = api.addPanel({ id, component: "business", title: entry.label, renderer: "always", floating: { x: geometry.x, y: geometry.y, width: geometry.width, height: geometry.height }, minimumWidth: Math.min(WORKSPACE_MIN_WIDTH, viewport.width), minimumHeight: Math.min(WORKSPACE_MIN_HEIGHT, viewport.height) });
    if (saved?.minimized) { minimized.current.add(id); panel.group.api.setVisible(false); }
    else publishActive(panel);
    sync();
  }
  function close(id: string) {
    const api = apiRef.current; const panel = api?.getPanel(id); if (!api || !panel) return;
    if (document.querySelector('.modal-layer[data-busy="true"]')) { setNotice("正在提交业务，请等待结果后再关闭窗口。"); return; }
    const forms = Array.from(dirtyForms.current).filter(([form, owner]) => form.isConnected && owner === id).map(([form]) => form);
    if (forms.length && !window.confirm("这个窗口中有编辑过的表单。关闭将丢弃未保存内容，确定关闭吗？")) return;
    forms.forEach(form => dirtyForms.current.delete(form));
    minimized.current.delete(id); restoreBounds.current.delete(id);
    setMaximized(new Set(restoreBounds.current.keys())); api.removePanel(panel); sync();
  }
  function minimize(id: string) {
    const panel = apiRef.current?.getPanel(id); if (!panel) return;
    panel.group.panels.forEach(item => minimized.current.add(item.id));
    panel.group.api.setVisible(false); sync();
  }
  function maximize(id: string) {
    const api = apiRef.current; const panel = api?.getPanel(id); if (!api || !panel) return;
    const previous = restoreBounds.current.get(id);
    if (previous) { api.addFloatingGroup(panel, { x: previous.x, y: previous.y, width: previous.width, height: previous.height }); restoreBounds.current.delete(id); }
    else { restoreBounds.current.set(id, bounds(panel)); api.addFloatingGroup(panel, { x: 0, y: 0, width: api.width, height: api.height }); }
    setMaximized(new Set(restoreBounds.current.keys())); panel.api.setActive(); publishActive(panel); sync();
  }
  function arrange(mode: "cascade" | "tile") {
    const api = apiRef.current; if (!api) return;
    const active = api.activePanel?.id;
    const ids = api.panels.map(panel => panel.id).sort((a, b) => a === active ? -1 : b === active ? 1 : 0);
    // Keep every live component; only re-position its window.
    const rectangles = arrangeWorkspaceWindows(ids, size(), mode);
    rectangles.forEach(rect => { const panel = api.getPanel(rect.id)!; if (rect.minimized) minimized.current.add(rect.id); else minimized.current.delete(rect.id); api.addFloatingGroup(panel, { x: rect.x, y: rect.y, width: rect.width, height: rect.height }); panel.group.api.setVisible(!rect.minimized); });
    const hiddenCount = rectangles.filter(rect => rect.minimized).length;
    setNotice(hiddenCount ? `当前屏幕平铺 ${rectangles.length - hiddenCount} 个窗口，其余 ${hiddenCount} 个已最小化，可从底部任务栏恢复，内容仍保留。` : "");
    restoreBounds.current.clear(); setMaximized(new Set());
    const focused = api.getPanel(ids[0]); focused?.api.setActive(); publishActive(focused); sync();
  }
  function onReady({ api }: DockviewReadyEvent) {
    apiRef.current = api;
    const viewport = size(); api.layout(viewport.width, viewport.height, true);
    let raw: string | null = null; try { raw = localStorage.getItem(latest.current.storageKey); } catch { /* privacy mode: session layout still works */ }
    const layout = readWorkspaceLayout(raw, latest.current.entries.map(item => item.id), size());
    layout?.windows.forEach(item => open(item.id, item));
    open(latest.current.request.id);
    attachApiListeners(api);
    setReady(true); sync();
  }
  useEffect(() => { if (ready) open(props.request.id); /* request token also restores an already active minimized window */ }, [ready, props.request.id, props.request.token]); // eslint-disable-line react-hooks/exhaustive-deps
  const allowedKey = props.entries.map(item => item.id).join("|");
  useEffect(() => {
    const allowed = new Set(latest.current.entries.map(item => item.id));
    apiRef.current?.panels.filter(panel => !allowed.has(panel.id)).forEach(panel => { minimized.current.delete(panel.id); apiRef.current?.removePanel(panel); });
  }, [allowedKey]);
  useEffect(() => {
    mounted.current = true;
    // Dockview keeps its instance across React StrictMode's effect replay.
    // Reattach the disposed listeners even when onReady is not called again.
    if (apiRef.current) attachApiListeners(apiRef.current);
    function flushLayout() { if (saveTimer.current) clearTimeout(saveTimer.current); saveTimer.current = null; saveLayout(); }
    function unload(event: BeforeUnloadEvent) { flushLayout(); if (document.querySelector('.modal-layer[data-busy="true"]') || Array.from(dirtyForms.current.keys()).some(form => form.isConnected)) { event.preventDefault(); event.returnValue = ""; } }
    function beforeLeave(event: Event) {
      if (document.querySelector('.modal-layer[data-busy="true"]')) { event.preventDefault(); setNotice("正在提交业务，请等待结果后再离开。"); return; }
      const moduleId = (event as CustomEvent<{ moduleId?: string }>).detail?.moduleId;
      const hasEdits = Array.from(dirtyForms.current).some(([form, owner]) => form.isConnected && (!moduleId || owner === moduleId));
      if (hasEdits && !window.confirm("当前有编辑过的表单。离开会丢弃未保存内容，确定继续吗？")) event.preventDefault();
    }
    window.addEventListener("beforeunload", unload);
    window.addEventListener("pagehide", flushLayout);
    window.addEventListener("zhixu:workspace-before-leave", beforeLeave);
    function saved(event: Event) { if (event.target instanceof HTMLFormElement) dirtyForms.current.delete(event.target); }
    document.addEventListener("zhixu:workspace-form-saved", saved);
    return () => { flushLayout(); mounted.current = false; window.removeEventListener("beforeunload", unload); window.removeEventListener("pagehide", flushLayout); window.removeEventListener("zhixu:workspace-before-leave", beforeLeave); document.removeEventListener("zhixu:workspace-form-saved", saved); disposables.current.forEach(item => item.dispose()); disposables.current = []; };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps -- Instance lifecycle; handlers read current props through latest, never resubscribe on render.

  return <HostContext.Provider value={{ entries: props.entries, renderPage: props.renderPage, close, minimize, maximize, maximized, markDirty: (form, id) => { dirtyForms.current.set(form, id); }, markClean: form => { dirtyForms.current.delete(form); } }}>
    <section className="desktop-workspace" aria-label="多窗口业务工作台">
      <div className="desktop-toolbar"><span><AppWindow size={15} />多窗口工作台 <small>{windows.length} 个已打开</small></span><div><button type="button" disabled={!windows.length} onClick={() => arrange("cascade")}><Layers3 size={14} />层叠</button><button type="button" disabled={!windows.length} onClick={() => arrange("tile")}><Columns2 size={14} />平铺</button><button type="button" disabled={!windows.length} onClick={() => { apiRef.current?.panels.forEach(panel => minimize(panel.id)); }}><Monitor size={14} />收起全部</button></div></div>
      {notice && <p className="desktop-notice" role="status">{notice}</p>}
      <div className="desktop-surface" ref={surfaceRef}><DockviewReact className="zhixu-dockview" theme={themeLight} components={COMPONENTS} defaultTabComponent={BusinessTab} rightHeaderActionsComponent={WindowActions} watermarkComponent={EmptyDesktop} defaultRenderer="always" floatingGroupBounds="boundedWithinViewport" floatingGroupDragHandle="titlebar" onReady={onReady} getTabContextMenuItems={() => []} messages={{ panelOpened: title => `已打开${title}`, panelClosed: title => `已关闭${title}`, groupFloated: title => `${title}已转为独立窗口`, groupDocked: title => `${title}已并排停靠`, closeTab: title => `关闭${title}`, closeTabPlain: () => "关闭窗口" }} /></div>
      <div className="desktop-taskbar" aria-label="已打开的业务窗口">{windows.length === 0 && <span className="desktop-taskbar-empty">点击左侧业务菜单开始工作</span>}{windows.map(item => <button type="button" key={item.id} className={`${activeId === item.id && !item.minimized ? "is-active" : ""} ${item.minimized ? "is-minimized" : ""}`} aria-pressed={activeId === item.id && !item.minimized} title={`${item.label}${item.minimized ? "（已最小化，点击恢复）" : ""}`} onClick={() => open(item.id)}><span className="desktop-task-icon">{props.entries.find(entry => entry.id === item.id)?.icon}</span>{item.label}{item.minimized && <Minus size={12} />}</button>)}</div>
    </section>
  </HostContext.Provider>;
}
