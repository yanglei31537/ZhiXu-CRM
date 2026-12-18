"use client";
import { useEffect, useState } from "react";
import ModalLayer from "./ModalLayer";
import CompanyRolePicker from "./CompanyRolePicker";
type Account = { name: string; email: string | null; user_id: number | null; username: string | null; role: string | null; access_policy: { customRoleId: number } | null; must_change_password: number; invitation_status: string | null; error_message: string | null };
export default function EmployeeAccountDialog({ companyId, employeeId, allowOwner, onClose, onSaved }: { companyId: number; employeeId: number; allowOwner: boolean; onClose: () => void; onSaved: () => void }) {
  const [account, setAccount] = useState<Account | null>(null), [role, setRole] = useState("viewer"), [busy, setBusy] = useState(false), [error, setError] = useState(""), [message, setMessage] = useState("");
  const url = `/api/organization/employees/${employeeId}/account`;
  useEffect(() => {
    const controller = new AbortController();
    fetch(`${url}?companyId=${companyId}`, { cache: "no-store", signal: controller.signal }).then(async response => {
      const body = await response.json(); if (!response.ok) throw new Error(body.error || "账号信息读取失败");
      if (!controller.signal.aborted) { setAccount(body.account); setRole(body.account.access_policy?.customRoleId ? `custom:${body.account.access_policy.customRoleId}` : body.account.role || "viewer"); }
    }).catch(reason => { if (!controller.signal.aborted) setError(reason.message); });
    return () => controller.abort();
  }, [companyId, url]);
  async function submit(action: "provision" | "permissions" | "resend") {
    setBusy(true); setError(""); setMessage("");
    try {
      const response = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ companyId, action, role }) });
      const body = await response.json(); if (!response.ok) throw new Error(body.error || "账号操作失败");
      setAccount(body.account); onSaved();
      setMessage(action === "permissions" ? "权限已保存。" : body.account.invitation_status === "sent" ? "账号邮件已交给发件服务，请提醒员工查收。首次登录须修改密码。" : "账号已创建，邮件尚未成功发送；请检查下方状态后重发。");
    } catch (reason) { setError(reason instanceof Error ? reason.message : "操作失败"); } finally { setBusy(false); }
  }
  return <ModalLayer className="modal-layer" role="dialog" aria-modal="true" aria-label="员工账号与权限"><button type="button" className="modal-backdrop" disabled={busy} onClick={onClose} aria-label="关闭员工账号" /><section className="modal-card"><header className="panel-title"><h2>{account?.name || "员工"} · 账号与权限</h2><button type="button" disabled={busy} onClick={onClose}>关闭</button></header>
    {account && <><div className="form-grid"><label><span>登记邮箱 / 默认登录账号</span><input readOnly value={account.username || account.email || "尚未填写邮箱，请先编辑员工档案"} /></label><label><span>权限角色</span><CompanyRolePicker companyId={companyId} value={role} onChange={setRole} allowOwner={allowOwner} disabled={busy} /></label></div>
      <p className="permission-note">临时密码自动生成并发送至登记邮箱，72 小时内有效。首次登录必须修改；管理员页面不显示密码。</p>
      {account.invitation_status && <p role="status">邮件状态：{({ pending: "待发送", sending: "发送中；若长时间无结果可稍后重发", sent: "发件服务已接受", failed: "发送失败", unknown: "发送结果待核对", expired: "已过期" } as Record<string, string>)[account.invitation_status]}{account.error_message ? ` · ${account.error_message}` : ""}</p>}
      <div className="review-actions">{account.user_id ? <><button type="button" className="primary-btn" disabled={busy} onClick={() => void submit("permissions")}>保存权限</button>{Number(account.must_change_password) === 1 && account.invitation_status && <button type="button" className="secondary-btn" disabled={busy} onClick={() => { if (window.confirm("重发会使原临时密码失效，是否继续？")) void submit("resend"); }}>重新发送开通邮件</button>}</> : <button type="button" className="primary-btn" disabled={busy || !account.email} onClick={() => void submit("provision")}>{busy ? "正在开通…" : "一键开通并发送邮件"}</button>}</div></>}
    {message && <p role="status">{message}</p>}{error && <p className="form-error" role="alert">{error}</p>}
  </section></ModalLayer>;
}
