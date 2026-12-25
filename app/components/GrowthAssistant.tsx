"use client";

import { useMemo, useState } from "react";
import { GROWTH_TOOLS, canUsePrompt, growthIntent, originalLink, promptTarget } from "../../lib/growth-navigation";
import type { GrowthTool } from "../../lib/growth-types";
import { openDesktopBusinessWindow } from "../../lib/desktop-window";
import GrowthCenter from "./GrowthCenter";
import styles from "./GrowthCenter.module.css";

export type GrowthPrompt = { tool: GrowthTool; phrase: string; seed: number };

export default function GrowthAssistant({ companyId, currentUserId, permissions, role, prompt, visible }: {
  companyId: number; currentUserId: number; permissions: readonly string[]; role?: string;
  prompt?: GrowthPrompt; visible: boolean;
}) {
  const rights = useMemo(() => [...permissions], [permissions]);
  const [question, setQuestion] = useState("");
  const [message, setMessage] = useState("");
  const [task, setTask] = useState<{tool?: GrowthTool; phrase?: string; targetId?: number; index: number}>({
    tool: prompt?.tool, phrase: prompt?.phrase, targetId: promptTarget(prompt?.tool, prompt?.phrase), index: 0,
  });
  const can = (tool: GrowthTool, text = "") => canUsePrompt(tool, text, permissions, role);
  const examples: [GrowthTool, string][] = [
    ["automation", "今天先处理什么"], ["decision", "这笔订单接不接"], ["simulator", "原材料涨价 10%"], ["repeat", "照上次来两托"],
    ["forecast", "销售预测"], ["pool", can("pool", "待认领来信") ? "待认领来信" : "线索公海"], ["cases", "售后工单"],
  ];
  function open(tool: GrowthTool, phrase?: string, targetId?: number) {
    if (!can(tool, phrase)) { setMessage("当前岗位没有使用该工具的权限。"); return; }
    setMessage("");
    setTask(previous => ({ tool, phrase, targetId, index: previous.index + 1 }));
  }
  function run(text: string) {
    const tool = growthIntent(text);
    if (!tool) { setMessage("没有识别到适用的工具。可选择下方功能，或切换到业务办理继续提问。"); return; }
    open(tool, text, promptTarget(tool, text));
    setQuestion("");
  }
  return <div className={styles.assist} hidden={!visible}>
    <div data-workspace-filter className={styles.assistTop}>
      <form onSubmit={event => { event.preventDefault(); run(question.trim()); }}>
        <input aria-label="经营问题" placeholder="输入复购、库存或资金试算需求" maxLength={500}
          value={question} onChange={event => setQuestion(event.target.value)} />
        {question.trim() && <button type="submit" className={styles.run}>在本地核对</button>}
        {examples.filter(([tool]) => can(tool)).map(([id, text]) => <button key={id} type="button" onClick={() => run(text)}>{text}</button>)}
      </form>
      {message ? <p role="alert">{message}</p> : task.phrase
        ? <p role="status">已打开{GROWTH_TOOLS.find(t => t.id === task.tool)?.label}。请核对下方条件和单据。</p>
        : <p>在公司系统内核对，使用当前账号权限。选择功能不会自动开单或发送消息。</p>}
    </div>
    <GrowthCenter embedded tool={task.tool} targetId={task.targetId} initialPhrase={task.phrase} key={task.index}
      companyId={companyId} currentUserId={currentUserId} permissions={rights} role={role}
      onTool={(tool, id) => open(tool, undefined, id)}
      onOpen={(target, id) => {
        void openDesktopBusinessWindow({ companyId, userId: currentUserId, target: originalLink(target, id) })
          .then(status => setMessage(status.opened ? "" : status.reason || "请在工作台查看这条记录。"))
          .catch(() => setMessage("打开业务窗口失败，请在工作台查看。"));
      }} />
  </div>;
}
