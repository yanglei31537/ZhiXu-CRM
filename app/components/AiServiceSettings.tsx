"use client";

import { useRef, useState } from "react";
import { Download, FileJson } from "lucide-react";
import type { AiRouting } from "../../lib/ai-service-routing";
import { aiServiceTemplate, readServiceConfigFile, type AiConfigDraft } from "../../lib/service-config-input";
import styles from "./AiServiceSettings.module.css";

function downloadTemplate() {
  const blob = new Blob([JSON.stringify(aiServiceTemplate, null, 2) + "\n"], { type: "application/json;charset=utf-8" });
  const link = document.createElement("a");
  link.href = URL.createObjectURL(blob);
  link.download = "智序-AI服务配置模板.json";
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}

export function ServiceJsonImport({ disabled, onImport }: { disabled: boolean; onImport: (draft: AiConfigDraft) => void }) {
  const fileInput = useRef<HTMLInputElement>(null);
  const [reading, setReading] = useState(false);
  const [error, setError] = useState("");
  const [feedback, setFeedback] = useState("");

  async function readFile(input: HTMLInputElement) {
    const file = input.files?.[0];
    input.value = "";
    if (!file) return;
    setReading(true);
    setFeedback("");
    setError("");
    try {
      const draft = await readServiceConfigFile(file);
      if (fileInput.current !== input) return;
      onImport(draft);
      setFeedback("已填入表单，尚未保存或连接。请确认服务地址和模型可信。" + (draft.apiKey ? "密钥已隐藏。" : ""));
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "文件读取失败，请参照模板重新选择");
    } finally {
      setReading(false);
    }
  }

  return <div className={styles.importBar}>
    <input type="file" accept=".json,application/json" hidden ref={fileInput} disabled={disabled || reading}
      aria-label="选择 JSON 服务配置文件" onChange={event => void readFile(event.currentTarget)} />
    <div className={styles.actions}>
      <button className="secondary-btn" type="button" disabled={disabled || reading} onClick={() => fileInput.current?.click()}>
        <FileJson size={16} />{reading ? "正在读取…" : "导入 JSON 配置"}
      </button>
      <button className="icon-text-btn" type="button" onClick={downloadTemplate}><Download size={15} />下载 JSON 模板</button>
      <span>单个 .json 文件，最大 32 KB</span>
    </div>
    <p role={error ? "alert" : "status"} className={error ? styles.warning : undefined}>
      {error || feedback || "仅在本机读取文件并填写表单。模板不含密钥，可在下方补填。"}
    </p>
  </div>;
}

type Service = {
  id: number; name: string; protocol: string; enabled: boolean; status: string;
  model: string; lastTestStatus: string | null;
};

const roles = [
  { key: "defaultId", label: "公司默认服务", hint: "迁移映射、来信摘要及未单独分配的功能" },
  { key: "intakeId", label: "智能采集", hint: "需支持图像识别或文件解析" },
  { key: "assistantId", label: "AI 助手", hint: "建议选择支持图文对话的多模态模型" },
] as const;

function eligible(service: Service, key: typeof roles[number]["key"]) {
  return service.enabled && service.status === "active" && service.lastTestStatus === "success"
    && (service.protocol === "openai_compatible" ? Boolean(service.model.trim()) : key === "intakeId");
}

export function AiServiceRoutingPanel({ routing, configs, canManage, busy, onSave }: {
  routing: AiRouting; configs: Service[]; canManage: boolean; busy: boolean;
  onSave: (next: AiRouting) => Promise<void>;
}) {
  const [draft, setDraft] = useState(routing);
  const changed = roles.some(({ key }) => routing[key] !== draft[key]);
  const invalid = roles.some(({ key }) => {
    const id = draft[key];
    const item = configs.find(service => service.id === id);
    return id !== null && (!item || !eligible(item, key));
  });

  return <section aria-label="AI 服务分流" className={styles.routing}>
    <div className={styles.header}>
      <div><h3>服务分流</h3>
        <p>首次启用时，兼容服务设为默认，文件接口仅用于采集。专用服务不可用时，对应功能暂停调用。</p>
      </div>
      {canManage && <button className="secondary-btn" type="button" disabled={!changed || invalid || busy}
        onClick={() => void onSave(draft)}>保存分流</button>}
    </div>
    <div className={styles.fields}>
      {roles.map(({ key, label, hint }) => {
        const selected = draft[key];
        const current = configs.find(service => service.id === (selected ?? draft.defaultId));
        const choices = configs.filter(service => eligible(service, key));
        const unavailable = selected !== null && !choices.some(service => service.id === selected);
        return <label key={key}>
          <strong>{label}</strong>
          <select aria-label={label} value={selected ?? ""} disabled={!canManage || busy}
            onChange={event => setDraft({ ...draft, [key]: Number(event.target.value) || null })}>
            <option value="">{key === "defaultId" ? "未分配" : "跟随公司默认"}</option>
            {unavailable && <option value={selected ?? ""} disabled>{current?.name ?? "原服务"} · 不可用</option>}
            {choices.map(item => <option key={item.id} value={item.id}>{item.name} · {item.model || "文件识别"} · #{item.id}</option>)}
          </select>
          <span>{hint}</span>
          {!current ? <small className={styles.warning}>尚未分配服务</small> :
            !eligible(current, key) ? <small className={styles.warning}>{current.name} 不可用，请检查协议、启用状态和测试结果</small> :
            <small>{current.name} · {current.model || "文件识别接口"}</small>}
        </label>;
      })}
    </div>
  </section>;
}
