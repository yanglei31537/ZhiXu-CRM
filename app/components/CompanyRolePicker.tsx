"use client";
import { useEffect, useState } from "react";
import ModalLayer from "./ModalLayer";
import { PERMISSION_ACTION_LABELS, PERMISSION_GROUP_LABELS, SALES_ROLE_STARTERS } from "../../lib/employee-access-policy";
import styles from "./CompanyRolePicker.module.css";

type CustomRole = { id: number; key: string; label: string; departmentId: number; jobTitle: string; revision: number; permissions: string[]; assignedCount: number; departmentStatus: string };
type Catalog = { roles: { key: string; label: string; permissions: string[] }[]; customRoles: CustomRole[]; departments: { id: number; parent_id: number | null; name: string; status: string }[]; positions: { department_id: number; job_title: string }[]; permissions: string[] };
const protectedPermissions = new Set(["members.manage", "company.manage", "services.write", "settings.write", "maintenance.execute"]);
export default function CompanyRolePicker({ companyId, value, onChange, name, defaultValue = "viewer", allowOwner = false, disabled = false, onSaved }: {
  companyId: number; value?: string; onChange?: (value: string) => void; name?: string; defaultValue?: string; allowOwner?: boolean; disabled?: boolean; onSaved?: () => void;
}) {
  const [local, setLocal] = useState(defaultValue), [catalog, setCatalog] = useState<Catalog | null>(null);
  const [epoch, setEpoch] = useState(0), [error, setError] = useState(""), [editor, setEditor] = useState(false), [saving, setSaving] = useState(false);
  const [editing, setEditing] = useState<CustomRole | null>(null), [department, setDepartment] = useState(""), [position, setPosition] = useState("");
  const [permissions, setPermissions] = useState<string[]>(["company.read"]);
  const selected = value ?? local;
  const choose = (next: string) => { setLocal(next); onChange?.(next); };
  useEffect(() => {
    const controller = new AbortController();
    fetch(`/api/custom-roles?companyId=${companyId}`, { cache: "no-store", signal: controller.signal }).then(async response => {
      const body = await response.json(); if (!response.ok) throw new Error(body.error || "角色列表读取失败");
      if (!controller.signal.aborted) { setCatalog(body); setError(""); }
    }).catch(reason => { if (!controller.signal.aborted) setError(reason.message); });
    return () => controller.abort();
  }, [companyId, epoch]);
  function open(role?: CustomRole, departmentId = "", jobTitle = "") {
    setEditing(role ?? null); setDepartment(role ? String(role.departmentId) : departmentId); setPosition(role?.jobTitle ?? jobTitle);
    setPermissions(role?.permissions ?? ["company.read"]); setError(""); setEditor(true); setEpoch(e => e + 1);
  }
  function selectRole(next: string) {
    if (next === "__custom") { open(); return; }
    if (next.startsWith("org:")) {
      const [, id, title] = next.split(":");
      const job = decodeURIComponent(title || "");
      const existing = catalog?.customRoles.find(r => r.departmentId === Number(id) && r.jobTitle === job);
      if (existing) choose(existing.key); else open(undefined, id, job);
      return;
    }
    choose(next);
  }
  async function save() {
    setSaving(true); setError("");
    try {
      const response = await fetch("/api/custom-roles", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ companyId, ...(editing ? { id: editing.id, revision: editing.revision } : {}), departmentId: Number(department), jobTitle: position, permissions }) });
      const body = await response.json(); if (!response.ok) throw new Error(body.error || "保存失败");
      // Add the saved option in the same render as the selected value. An absent
      // controlled option makes the browser visually fall back to the first preset.
      setCatalog(old => old ? { ...old, customRoles: [...old.customRoles.filter(role => role.id !== Number(body.id)), {
        id: Number(body.id), key: `custom:${body.id}`, label: `${old.departments.find(d => d.id === Number(department))?.name ?? "自定义"}${position ? ` · ${position}` : ""}`,
        departmentId: Number(department), jobTitle: position, revision: (editing?.revision ?? 0) + 1,
        permissions: [...permissions], assignedCount: editing?.assignedCount ?? 0, departmentStatus: "active",
      }] } : old);
      choose(`custom:${body.id}`); setEditor(false); setEpoch(e => e + 1); onSaved?.();
    } catch (reason) { setError(reason instanceof Error ? reason.message : "保存失败"); } finally { setSaving(false); }
  }
  const current = catalog?.customRoles.find(role => role.key === selected);
  const groups = [...new Set(catalog?.permissions.filter(p => !protectedPermissions.has(p)).map(p => p.split(".")[0]) ?? [])];
  return <div className={styles.picker}>
    <select name={name} aria-label="公司权限角色" value={selected} disabled={disabled || !catalog} onChange={event => selectRole(event.target.value)}>
      {!catalog && <option value={selected}>正在读取角色…</option>}
      <optgroup label="预设角色">{catalog?.roles.filter(role => allowOwner || role.key !== "owner").map(role => <option key={role.key} value={role.key}>{role.label}</option>)}</optgroup>
      <optgroup label="自定义 · 部门与岗位">{catalog?.customRoles.map(role => <option key={role.key} value={role.key} disabled={role.departmentStatus !== "active"}>{role.label}{role.departmentStatus !== "active" ? "（部门已归档）" : ""}</option>)}<option value="__custom">＋ 从部门 / 岗位创建自定义权限</option></optgroup>
      <optgroup label="组织人事 · 选择后配置权限">{catalog?.departments.filter(d => d.status === "active").flatMap(d => ["", ...catalog.positions.filter(p => p.department_id === d.id).map(p => p.job_title)].filter(job => !catalog.customRoles.some(r => r.departmentId === d.id && r.jobTitle === job)).map(job => <option key={`org:${d.id}:${job}`} value={`org:${d.id}:${encodeURIComponent(job)}`}>{d.name}{job ? ` · ${job}` : ""}</option>))}</optgroup>
    </select>
    {current && <button type="button" className="button-link" disabled={disabled} onClick={() => open(current)}>编辑此权限方案</button>}
    {error && !editor && <small role="alert" className="field-error">{error}<button type="button" onClick={() => setEpoch(e => e + 1)}>重试</button></small>}
    {editor && <ModalLayer className={`modal-layer ${styles.layer}`} role="dialog" aria-modal="true" aria-label="自定义部门岗位权限">
      <button type="button" className="modal-backdrop" aria-label="关闭权限设置" disabled={saving} onClick={() => setEditor(false)} />
      <section className={styles.dialog}><header><h2>{editing ? "编辑权限方案" : "自定义部门 / 岗位权限"}</h2><button type="button" disabled={saving} onClick={() => setEditor(false)}>关闭</button></header>
        <div className={styles.body}><div className={styles.fields}>
          <label>部门 / 小组<select value={department} disabled={saving} onChange={event => { setDepartment(event.target.value); setPosition(""); }}><option value="">请选择已创建的部门</option>{catalog?.departments.filter(d => d.status === "active").map(d => <option key={d.id} value={d.id}>{catalog.departments.find(parent => parent.id === d.parent_id)?.name ? `${catalog.departments.find(parent => parent.id === d.parent_id)!.name} / ` : ""}{d.name}</option>)}</select></label>
          <label>岗位名称<select value={position} disabled={!department || saving} onChange={event => setPosition(event.target.value)}><option value="">使用部门 / 小组名称</option>{catalog?.positions.filter(p => p.department_id === Number(department)).map(p => <option key={p.job_title} value={p.job_title}>{p.job_title}</option>)}</select></label>
          <label>复制预设作为起点<select defaultValue="" disabled={saving || !catalog} onChange={event => {
            const role = SALES_ROLE_STARTERS.find(r => r.key === event.target.value) ?? catalog?.roles.find(r => r.key === event.target.value);
            if (role) setPermissions([...new Set(["company.read", ...role.permissions.filter(p => !protectedPermissions.has(p) && catalog?.permissions.includes(p))])]);
          }}>
            <option value="">手动勾选权限</option>
            <optgroup label="销售分工">{SALES_ROLE_STARTERS.map(r => <option key={r.key} value={r.key}>{r.label}</option>)}</optgroup>
            <optgroup label="复制已有预设">{catalog?.roles.filter(r => !["owner", "admin", "maintainer"].includes(r.key)).map(r => <option key={r.key} value={r.key}>{r.label}</option>)}</optgroup>
          </select></label>
        </div><p className={styles.note}>仅分配给明确选择此方案的账号，不会自动授权整个部门。当前权限控制到公司和功能，不是“仅本人数据”范围控制。</p>
          <div className={styles.groups}>{groups.map(group => <fieldset key={group} disabled={saving}><legend>{PERMISSION_GROUP_LABELS[group] ?? group}</legend>{catalog?.permissions.filter(p => p.startsWith(`${group}.`) && !protectedPermissions.has(p)).map(p => <label key={p}><input type="checkbox" checked={permissions.includes(p)} disabled={p === "company.read"} onChange={event => setPermissions(old => event.target.checked ? [...old, p] : old.filter(item => item !== p))} />{PERMISSION_ACTION_LABELS[p.split(".")[1]] ?? p}</label>)}</fieldset>)}</div>
          {editing && editing.assignedCount > 0 && <p className={styles.note}>保存后，同步更新已使用此方案的 {editing.assignedCount} 个公司成员。</p>}
          {error && <p className="form-error" role="alert">{error}</p>}
        </div><footer><button type="button" className="secondary-btn" disabled={saving} onClick={() => setEditor(false)}>取消</button><button type="button" className="primary-btn" disabled={saving || !department} onClick={() => void save()}>{saving ? "正在保存…" : "保存权限方案"}</button></footer>
      </section>
    </ModalLayer>}
  </div>;
}
