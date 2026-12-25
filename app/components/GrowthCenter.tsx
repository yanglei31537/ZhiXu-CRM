"use client";

import dynamic from "next/dynamic";
import { Component, createElement, useState, type ComponentType, type ReactNode } from "react";
import { GROWTH_TOOLS, canUseTool } from "../../lib/growth-navigation";
import type { GrowthProps, GrowthTool } from "../../lib/growth-types";
import styles from "./GrowthCenter.module.css";

type PanelProps = GrowthProps & { initialPhrase?: string };
const wait = () => <p className={styles.wait} role="status">正在打开业务页面…</p>;
const PANELS: Record<GrowthTool, ComponentType<PanelProps>> = {
  decision: dynamic(() => import("./DecisionPanel"), { loading: wait }),
  orders: dynamic(() => import("./OrderCheckPanel"), { loading: wait }),
  pool: dynamic(() => import("./LeadPoolPanel"), { loading: wait }),
  forecast: dynamic(() => import("./ForecastPanel"), { loading: wait }),
  automation: dynamic(() => import("./AutomationPanel"), { loading: wait }),
  receipts: dynamic(() => import("./ReceiptsPanel"), { loading: wait }),
  cases: dynamic(() => import("./CasesPanel"), { loading: wait }),
  merge: dynamic(() => import("./MergePanel"), { loading: wait }),
  repeat: dynamic(() => import("./RepeatPanel"), { loading: wait }),
  simulator: dynamic(() => import("./SimulatorPanel"), { loading: wait }),
  migration: dynamic(() => import("./MigrationPanel"), { loading: wait }),
};

class ToolBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  render() {
    if (this.state.failed) return <div role="alert" className={styles.wait}>当前页面无法显示。提交过的操作请先查操作日记。
      <button type="button" className="secondary-btn" onClick={() => this.setState({ failed: false })}>重新加载</button></div>;
    return this.props.children;
  }
}

type Props = PanelProps & { role?: string; tool?: GrowthTool; embedded?: boolean };
export default function GrowthCenter({ role, tool, embedded, initialPhrase, targetId, ...props }: Props) {
  const available = GROWTH_TOOLS.filter(item => canUseTool(item.id, props.permissions, role));
  const active = tool ? available.find(item => item.id === tool) : available[0];
  const [selector, setSelector] = useState(false);
  if (!available.length) return <p className={styles.wait}>当前岗位尚未开通经营工具。</p>;
  const choose = (next: GrowthTool) => {
    if (next !== active?.id || targetId != null) props.onTool?.(next);
    setSelector(false);
  };
  return <div className={embedded ? styles.embedded : styles.workspace} data-growth-tool={active?.id}>
    <div className={styles.bar}>
      <div className={styles.caption}><h2>{embedded ? "经营助手" : "经营中心"}</h2>
        <button type="button" aria-expanded={selector} onClick={() => setSelector(v => !v)}>{active?.label || "选择功能"} <span aria-hidden>⌄</span></button>
      </div>
      <nav className={styles.links} data-expanded={selector} aria-label="经营功能">{available.map(item =>
        <button type="button" key={item.id} data-tool={item.id} title={item.hint} aria-pressed={item.id === active?.id}
          onClick={() => choose(item.id)}>{item.label}</button>)}</nav>
    </div>
    {active
      ? <div className={styles.body}><ToolBoundary key={active.id+":"+targetId}>{createElement(PANELS[active.id], { ...props, targetId, initialPhrase })}</ToolBoundary></div>
      : <div role="alert" className={styles.wait}>你没有此功能的查看权限，请选择其他功能。</div>}
  </div>;
}
