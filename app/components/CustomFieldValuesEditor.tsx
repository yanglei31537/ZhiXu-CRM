"use client";

import { FieldSetupButton } from "./InlineFieldSettings";
import { useEffect, useState } from "react";

export type CustomValueField = {
  fieldKey: string; label: string; revision?:number; dataType: string; required: boolean;
  options: unknown[]; validation: Record<string, unknown>;
};

/** The same field controls and wire types are used by HR and business forms. */
export function customFieldInput(field: CustomValueField, value: unknown, prefix: string) {
  const name = `${prefix}${field.fieldKey}`;
  const common = { name, required: field.required, "aria-label": field.label };
  if (field.dataType === "boolean") return <select {...common} defaultValue={value === true ? "true" : value === false ? "false" : ""}><option value="">未填写</option><option value="true">是</option><option value="false">否</option></select>;
  if (field.dataType === "select") return <select {...common} defaultValue={String(value ?? "")}><option value="">请选择</option>{field.options.map(option => <option key={String(option)} value={String(option)}>{String(option)}</option>)}</select>;
  if (field.dataType === "multi_select") return <select {...common} multiple defaultValue={Array.isArray(value) ? value.map(String) : []} className="organization-multi-select">{field.options.map(option => <option key={String(option)} value={String(option)}>{String(option)}</option>)}</select>;
  const type = field.dataType === "number" ? "number" : field.dataType === "date" ? "date" : "text";
  const finite = (value: unknown) => value == null || !Number.isFinite(Number(value)) ? undefined : Number(value);
  // Preserve the exact stored timezone; datetime-local would discard its offset.
  return <input {...common} type={type} defaultValue={String(value ?? "")} placeholder={field.dataType === "datetime" ? "2026-07-01T09:00:00+08:00" : undefined} min={field.dataType === "number" ? finite(field.validation.min) : undefined} max={field.dataType === "number" ? finite(field.validation.max) : undefined} minLength={finite(field.validation.minLength)} maxLength={finite(field.validation.maxLength) ?? 10000} step={field.dataType === "number" ? "any" : undefined} />;
}

export function customValuesFromForm(form: FormData, fields: CustomValueField[], prefix: string): Record<string, unknown> {
  return Object.fromEntries(fields.map(field => {
    const name = `${prefix}${field.fieldKey}`;
    if (field.dataType === "multi_select") return [field.fieldKey, form.getAll(name).map(String).filter(Boolean)];
    const raw = String(form.get(name) ?? "");
    if (!raw.trim()) return [field.fieldKey, null];
    if (field.dataType === "boolean") return [field.fieldKey, raw === "true"];
    if (field.dataType === "number") return [field.fieldKey, Number(raw)];
    return [field.fieldKey, raw];
  }));
}

export function withoutCustomInputs(form: FormData, ...prefixes: string[]) {
  return Object.fromEntries([...form.entries()].filter(([name]) => !prefixes.some(prefix => name.startsWith(prefix))));
}

export function useCustomFieldDefinitions(companyId: number, entityType: string, enabled = true) {
  const key = `${companyId}:${entityType}`;
  const [state, setState] = useState<{ key: string; fields: CustomValueField[]; error: string }>({ key: "", fields: [], error: "" });
  const [attempt, setAttempt] = useState(0);
  useEffect(()=>{
    if (!enabled) return;
    const refresh = (event:Event) => {
      const detail = (event as CustomEvent).detail;
      if (detail?.companyId===companyId && detail.entityType===entityType) setAttempt(n=>n+1);
    };
    window.addEventListener("zhixu:custom-fields-changed",refresh);
    return ()=>window.removeEventListener("zhixu:custom-fields-changed",refresh);
  },[companyId,entityType,enabled]);
  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    fetch(`/api/custom-fields?companyId=${companyId}&entityType=${encodeURIComponent(entityType)}`, { credentials: "same-origin", cache: "no-store", signal: controller.signal })
      .then(async response => {
        const result = await response.json();
        if (!response.ok) throw new Error(result.error || "自定义字段加载失败");
        if (!controller.signal.aborted) setState({ key, fields: result.fields, error: "" });
      }).catch(error => { if (!controller.signal.aborted) setState({ key, fields: [], error: error instanceof Error ? error.message : "自定义字段加载失败" }); });
    return () => controller.abort();
  }, [companyId, entityType, key, enabled, attempt]);
  const loading = enabled && state.key !== key;
  return { companyId, entityType, fields: enabled && state.key === key ? state.fields : [], loading, error: state.key === key ? state.error : "", ready: enabled && state.key === key && !state.error,
    retry: () => { setState({ key: "", fields: [], error: "" }); setAttempt(current => current + 1); } };
}

export default function CustomFieldValuesEditor({ companyId, entityType, fields, values = {}, prefix = "custom_", loading = false, error = "", onRetry, title = "自定义字段" }: {
  companyId?:number; entityType?:string; fields: CustomValueField[]; values?: Record<string, unknown>; prefix?: string; loading?: boolean; error?: string; onRetry?: () => void; title?: string;
}) {
  const [errors, setErrors] = useState<Record<string, string>>({});
  if (loading) return <p className="muted" role="status">正在加载{title}…</p>;
  if (error) return <div className="form-error" role="alert">{error} {onRetry && <button type="button" className="button-link" onClick={onRetry}>重试</button>}</div>;
  const setup = entityType && companyId ? <FieldSetupButton companyId={companyId} entityType={entityType} label={fields.length ? "自定义字段" : title}/> : null;
  if (!fields.length) return setup;
  return <section aria-label={title} className="custom-values-editor" onInvalidCapture={event => {
    const target = event.target as HTMLInputElement;
    if (target.name) { event.preventDefault(); setErrors(current => ({ ...current, [target.name]: target.validity.valueMissing ? "此项为必填项，请填写" : target.validationMessage })); }
  }} onChangeCapture={event => { const name = (event.target as HTMLInputElement).name; setErrors(current => ({ ...current, [name]: "" })); }}>
    <h3>{title}{setup}</h3><div className="form-grid">{fields.map(field => <label key={field.fieldKey}><span>{field.label}{field.required ? " *" : ""}</span>{customFieldInput(field, values[field.fieldKey], prefix)}{errors[`${prefix}${field.fieldKey}`] && <small className="form-error" role="alert">{errors[`${prefix}${field.fieldKey}`]}</small>}</label>)}</div>
  </section>;
}
