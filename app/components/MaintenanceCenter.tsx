"use client";

import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { AlertTriangle, ArrowUpRight, CheckCircle2, Database, Download, Files, HardDrive, HardDriveDownload, Monitor, RefreshCw, ShieldCheck, X } from "lucide-react";
import type { LocalMaintenance } from "../../lib/local-maintenance";
import GuardedModalLayer from "./GuardedModalLayer";
import styles from "./MaintenanceCenter.module.css";

type Action = "create" | "verify";
type Snapshot = LocalMaintenance & {
  mode: "local"; version: string | null; canBackup: boolean; businessVisible: boolean;
  backups: { latest: { createdAt: string; verifiedAt: string | null; bytes: number; attachmentCount: number } | null; legacyCount: number } | null;
  backupError: string | null; busy: Action | null;
};
type Props = {
  companyId: number; children: ReactNode; request: typeof fetch;
  onNavigate: (page: "customers" | "products" | "orders" | "review") => void;
};
const fmt = new Intl.NumberFormat("zh-CN");
function time(s: string) {
  return new Date(s).toLocaleString("zh-CN", { year:"numeric", month:"2-digit", day:"2-digit", hour:"2-digit", minute:"2-digit", second:"2-digit", hour12:false });
}
function size(bytes: number | null) {
  if (bytes == null) return "未读取";
  const units = ["B","KB","MB","GB","TB"];
  let i = 0;
  while (bytes >= 1024 && i < units.length - 1) { bytes /= 1024; i++; }
  return bytes.toFixed(i > 0 ? 1 : 0) + " " + units[i];
}
function exportDiagnostics(s: Snapshot) {
  // Do not serialize the entire response. This file can be shared with support.
  const data = {
    edition: "standalone-local", version: s.version, checkedAt: s.checkedAt,
    db: { ok: s.db.ok, version: s.db.version, latencyMs: s.db.latencyMs, bytes: s.db.bytes },
    storage: { writable: s.storage.writable, freeBytes: s.storage.freeBytes },
    lastBackupAt: s.backups?.latest?.createdAt ?? null, lastVerifiedAt: s.backups?.latest?.verifiedAt ?? null,
  };
  const url = URL.createObjectURL(new Blob([JSON.stringify(data,null,2)],{type:"application/json"}));
  const a = document.createElement("a"); a.href = url;
  a.download = "智序-本机诊断-" + s.checkedAt.replace(/[^0-9]/g,"").slice(0,14) + ".json";
  document.body.appendChild(a); a.click(); a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 30000);
}
export default function MaintenanceCenter({companyId, children, request, onNavigate}: Props) {
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [server, setServer] = useState(false);
  const [refreshing, setRefreshing] = useState(true);
  const [modal, setModal] = useState<Action | null>(null);
  const [running, setRunning] = useState(false);
  const [seconds, setSeconds] = useState(0);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const seq = useRef(0);
  const submitting = useRef(false);
  const refresh = useCallback(async () => {
    const n = ++seq.current;
    setRefreshing(true);
    try {
      const res = await request("/api/maintenance/local?companyId="+companyId, {cache:"no-store",signal:AbortSignal.timeout(15000)});
      const v = await res.json();
      if (seq.current !== n) return;
      if (!res.ok) throw Error(v.error || "状态读取失败");
      if (v.mode === "server") { setServer(true); return; }
      if (v.mode !== "local") throw Error("无法识别当前版本");
      setError(""); setSnapshot(v);
    } catch (e) {
      if (seq.current === n) {
        setSnapshot(null);
        setError(e instanceof Error && e.name === "Error" ? e.message : "无法连接当前实例，请重新检查。");
      }
    } finally { if (seq.current === n) setRefreshing(false); }
  }, [companyId, request]);
  useEffect(() => {
    const token = seq;
    const timer = window.setTimeout(() => void refresh(),0);
    return () => { ++token.current; window.clearTimeout(timer); };
  }, [refresh]);
  useEffect(() => {
    if (!snapshot?.busy || running) return;
    const t = window.setTimeout(() => void refresh(), 4000);
    return () => window.clearTimeout(t);
  }, [snapshot, running, refresh]);
  useEffect(() => {
    if (!running) return;
    const started = Date.now();
    const t = window.setInterval(() => setSeconds(Math.floor((Date.now()-started)/1000)),1000);
    return () => window.clearInterval(t);
  }, [running]);
  async function confirm() {
    if (!modal || submitting.current) return;
    submitting.current = true;
    setRunning(true); setSeconds(0); setError(""); setNotice("");
    let failure = "";
    try {
      const res = await request("/api/maintenance/local", {method:"POST", headers:{"Content-Type":"application/json"},
        body:JSON.stringify({companyId, action:modal, confirm:true})});
      const result = await res.json();
      if (!res.ok) failure = result.error || "未完成操作，请重新检查。";
      else setNotice((modal === "create" ? "完整备份已创建，文件和数据库归档目录校验通过。" : "最新备份的文件和数据库归档目录校验通过。") +
        (result.logged ? "" : "本次完成记录未写入操作日志，请检查。"));
    } catch { failure = "未收到操作结果，请先重新检查最新备份，避免重复创建。"; }
    finally {
      await refresh();
      if (failure) setError(failure);
      setRunning(false); setModal(null); submitting.current = false;
    }
  }
  if (server) return children;
  if (!snapshot) return <div className={styles.empty} role="status">{error || "正在检查当前实例…"}
    {error && <button className="secondary-btn" disabled={refreshing} onClick={()=>void refresh()}>重新检查</button>}</div>;

  const {db,storage,company,backups,canBackup,busy} = snapshot;
  const latest = backups?.latest;
  const low = storage.freeBytes != null && storage.freeBytes < 2*1024**3;
  const attention = !db.ok || !storage.writable || low || storage.freeBytes == null;
  const disabled = running || !!busy || refreshing;
  const stale = latest && Date.parse(snapshot.checkedAt) - Date.parse(latest.createdAt) > 86400000;
  const backupNote = snapshot.backupError || (latest ? (!latest.verifiedAt ? "尚未通过校验，请重新校验或创建新备份。" : stale ? "上次备份超过 24 小时，建议创建新备份。" : "") : "尚无完整备份。首次备份建议在没有导入和附件上传时进行。");
  return <div className={styles.page}>
    <div className={styles.top}>
      <div><h1>系统维护</h1><p>本机独立版{snapshot.version ? "  v"+snapshot.version : ""}　·　上次检查 {time(snapshot.checkedAt)}</p></div>
      <div className={styles.actions}>
        <button type="button" className="secondary-btn" onClick={()=>exportDiagnostics(snapshot)} title="仅包含运行状态，不含公司、账号、路径、密钥或业务记录"><Download size={16}/>导出诊断</button>
        <button type="button" className="primary-btn" disabled={disabled} onClick={()=>{setNotice("");void refresh()}}><RefreshCw size={16} className={refreshing ? styles.spin : undefined}/>{refreshing ? "检查中…" : "重新检查"}</button>
      </div>
    </div>
    {error && <div role="alert" className={styles.warn}><AlertTriangle size={17}/>{error}</div>}
    {notice && <div role="status" className={styles.ok}><CheckCircle2 size={17}/>{notice}</div>}
    <div className={styles.layout}>
      <section className={styles.card}>
        <header><h2><Monitor size={19}/>本机运行状态</h2><span className={attention ? styles.amber : styles.green}>{attention ? "需要检查" : "运行正常"}</span></header>
        <dl className={styles.rows}>
          <div><dt><Database size={17}/>数据库</dt><dd>{db.ok ? "PostgreSQL "+db.version+" · "+db.latencyMs+" ms" : "连接异常"}</dd></div>
          <div><dt><HardDrive size={17}/>数据库占用</dt><dd>{size(db.bytes)}</dd></div>
          <div><dt><Files size={17}/>附件目录</dt><dd>{storage.writable == null ? "未确认权限" : storage.writable ? "有写入权限" : "无法写入"}</dd></div>
          <div><dt><HardDriveDownload size={17}/>数据盘可用空间</dt><dd>{size(storage.freeBytes)}</dd></div>
        </dl>
        <p className={styles.note}>{!db.ok ? "当前数据库未响应。请先暂停录入，保留数据目录并重启独立版。" : !storage.writable ? "请检查本机数据目录的写入权限。请勿删除或重建数据库。" : low ? "数据盘剩余不足 2 GB，请先腾出空间，避免导入中断。" : "检查范围为本机正在使用的数据库和附件目录。诊断文件不含客户、订单或登录信息。"}</p>
      </section>
      <section className={styles.card}>
        <header><h2><ShieldCheck size={20}/>本地完整备份</h2>{canBackup && <span className={busy || backupNote ? styles.amber : styles.green}>{busy ? "处理中" : snapshot.backupError ? "未读取" : latest ? latest.verifiedAt ? stale ? "建议更新" : "已校验" : "待核验" : "待备份"}</span>}</header>
        {canBackup ? <>
          <dl className={styles.rows}>
            <div><dt>最近备份</dt><dd>{latest ? time(latest.createdAt) : "暂无"}</dd></div>
            <div><dt>文件大小及附件数</dt><dd>{latest ? size(latest.bytes)+" · "+fmt.format(latest.attachmentCount)+" 个附件文件" : "—"}</dd></div>
            <div><dt>最近校验</dt><dd>{latest?.verifiedAt ? time(latest.verifiedAt) : "—"}</dd></div>
          </dl>
          {backupNote && <p className={styles.caution}>{backupNote}</p>}
          <p className={styles.note}>包括本机所有公司的数据库、附件和恢复配置。{backups?.legacyCount ? "另有 "+backups.legacyCount+" 份升级前数据库备份，不含附件。" : ""}</p>
          <div className={styles.actions}>
            <button type="button" className="primary-btn" disabled={disabled || !db.ok} onClick={()=>setModal("create")}><HardDriveDownload size={16}/>立即备份</button>
            <button type="button" className="secondary-btn" disabled={disabled || !latest} onClick={()=>setModal("verify")}><ShieldCheck size={16}/>校验最新备份</button>
          </div>
          <small>按 Alt 打开“智序”菜单，选择“打开本地数据目录”，再进入 backups。</small>
        </> : <p className={styles.note}>完整备份涉及本机所有公司，请由拥有本公司管理权限的本机平台管理员操作。</p>}
      </section>
    </div>
    {snapshot.businessVisible && <section className={styles.card}>
      <header><h2>当前公司资料</h2><small>客户和商品不含已归档档案</small></header>
      {company ? <div className={styles.stats}>
        {([["客户档案",company.customers,"customers"],["商品资料",company.products,"products"],["销售订单",company.orders,"orders"],["待审核任务",company.pendingReviews,"review"]] as const).map(([label,n,target])=>
          <button key={target} type="button" onClick={()=>onNavigate(target)}><span>{label}<ArrowUpRight size={15}/></span><strong>{fmt.format(n)}</strong></button>)}
      </div> : <p className={styles.note}>本次未读取到业务统计，请稍后重新检查。</p>}
      {company && company.customersToReview > 0 && <p className={styles.caution}><AlertTriangle size={15}/>{fmt.format(company.customersToReview)} 条客户档案待完善，请在客户档案中核对。</p>}
    </section>}
    {modal && <GuardedModalLayer className="modal-layer" busy={running} onClose={()=>setModal(null)}>
      <button className="modal-backdrop" type="button" data-dialog-dismiss aria-label="取消维护操作" disabled={running} onClick={()=>setModal(null)}/>
      <section className={"modal-card "+styles.dialog} role="dialog" aria-modal="true" aria-labelledby="maintenance-confirm">
        <header><h2 id="maintenance-confirm">{modal === "create" ? "创建本地完整备份" : "校验最新完整备份"}</h2><button type="button" className="icon-only" aria-label="关闭" disabled={running} onClick={()=>setModal(null)}><X size={18}/></button></header>
        <p>{modal === "create" ? "将备份这台电脑上所有公司的数据、附件和恢复密钥。备份保存在当前 Windows 用户的受限目录中，文件未单独加密。请勿上传或转发。" : "将重新核对文件清单、内容指纹和数据库归档目录。不会覆盖当前数据。校验通过后，仍建议在独立环境试恢复。"}</p>
        {running ? <div className={styles.ok} role="status"><RefreshCw className={styles.spin} size={16}/>{modal === "create" ? "正在备份并校验" : "正在校验"} · {seconds} 秒，请保持窗口打开</div> :
          <div className={styles.actions}><button className="secondary-btn" type="button" data-dialog-dismiss onClick={()=>setModal(null)}>取消</button>
          <button className="primary-btn" type="button" onClick={()=>void confirm()}>{modal === "create" ? "确认备份" : "开始校验"}</button></div>}
      </section>
    </GuardedModalLayer>}
  </div>;
}

