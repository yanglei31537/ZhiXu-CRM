"use client";

import { useEffect, useRef, useState } from "react";
import {
  clearPendingOperation, pendingOperationPrefix, readPendingOperations, reservePendingOperation,
  type PendingOperationMarker, type PendingOperationScope,
} from "../../lib/pending-operation";

export const PENDING_OPERATION_EVENT = "zhixu:pending-operation-changed";
export const PENDING_OPERATION_TERMINAL_EVENT = "zhixu:pending-operation-terminal";
const PENDING_OPERATION_CLEARED_EVENT = "zhixu:pending-operation-cleared";
export type RecoveredOperation = {
  companyId: number; module: PendingOperationScope["module"]; requestId: string;
  state: "committed" | "stopped" | "unresolved"; operationAction?: string;
  target?: { kind: "order" | "settlement_bill" | "cash_account" | "warehouse_location"; id: number; revision?: number };
  canReadTarget: boolean;
};
export type RecoveryOutcome = { result?: RecoveredOperation; error?: string };
type StartInput = Pick<PendingOperationMarker, "requestId" | "action" | "sourceId">;
type FinishEvidence = "verified_success" | "first_definitive_rejection";
type Options = { onRecovered?: (result: RecoveredOperation) => void | Promise<void> };
type Snapshot = { key: string; ready: boolean; pending: PendingOperationMarker[]; error: string; busyRequestId: string | null; outcomes: Record<string, RecoveryOutcome> };
const empty = (key: string): Snapshot => ({ key, ready: false, pending: [], error: "", busyRequestId: null, outcomes: {} });
const positiveId = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) > 0;

export function checkedRecoveryResult(value: unknown, scope: PendingOperationScope, marker: PendingOperationMarker): RecoveredOperation {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("服务器核对回执不完整，原请求仍待确认");
  const row = value as Record<string, unknown>;
  if (row.companyId !== scope.companyId || row.module !== scope.module || row.requestId !== marker.requestId
    || !["committed", "stopped", "unresolved"].includes(String(row.state)) || typeof row.canReadTarget !== "boolean") throw new Error("核对回执与当前账号公司的原请求不一致，未清除凭据");
  if (row.state !== "committed") {
    if (row.operationAction !== undefined || row.target !== undefined || row.canReadTarget) throw new Error("未执行状态的核对回执不完整，未清除凭据");
    return { companyId: scope.companyId, module: scope.module, requestId: marker.requestId, state: row.state as "stopped" | "unresolved", canReadTarget: false };
  }
  if (row.operationAction !== marker.action) throw new Error("已执行回执的操作类型与原请求不一致，未清除凭据");
  let target: RecoveredOperation["target"];
  if (row.canReadTarget) {
    if (!row.target || typeof row.target !== "object" || Array.isArray(row.target)) throw new Error("已执行回执缺少获准查看的目标");
    const record = row.target as Record<string, unknown>;
    const kind = scope.module === "sales_fulfillment" ? "order" : scope.module === "warehouse_locations" ? "warehouse_location" : marker.action === "create_account" ? "cash_account" : "settlement_bill";
    if (record.kind !== kind || !positiveId(record.id) || (record.revision !== undefined && !positiveId(record.revision))
      || (marker.sourceId !== undefined && !["create_account", "create_bill"].includes(marker.action) && record.id !== marker.sourceId)) throw new Error("核对回执的业务目标与原操作不一致");
    target = { kind, id: record.id, ...(record.revision === undefined ? {} : { revision: record.revision as number }) };
  } else if (row.target !== undefined) throw new Error("核对回执包含未经授权的业务目标");
  return { companyId: scope.companyId, module: scope.module, requestId: marker.requestId, state: "committed", operationAction: marker.action, canReadTarget: row.canReadTarget, ...(target ? { target } : {}) };
}

/** Identifiers only. A successful begin is mandatory immediately before the business POST. */
export function usePendingOperationRecovery(scope: PendingOperationScope | null, options: Options = {}) {
  let key = "", scopeError = "";
  try { if (scope) key = pendingOperationPrefix(scope); else scopeError = "尚未确认当前账号和公司，不能开始新的提交"; }
  catch (error) { scopeError = error instanceof Error ? error.message : "账号和公司范围无效"; }
  const [snapshot, setSnapshot] = useState<Snapshot>(() => empty(key));
  const active = useRef({ key, mounted: false, epoch: 0 });
  const operation = useRef<{ key: string; requestId: string; controller: AbortController } | null>(null);
  const startedHere = useRef(new Set<string>()), uncertain = useRef(new Set<string>()), notified = useRef(new Set<string>());
  const retained = useRef(new Map<string, PendingOperationMarker>());
  const known = useRef(new Map<string, PendingOperationMarker>());
  const onRecovered = useRef(options.onRecovered);
  useEffect(() => { onRecovered.current = options.onRecovered; }, [options.onRecovered]);
  const current = () => !!scope && !!key && active.current.mounted && active.current.key === key;
  function signalChange() { window.dispatchEvent(new CustomEvent(PENDING_OPERATION_EVENT, { detail: { key } })); }
  function read() {
    if (!scope || !key) throw new Error(scopeError || "账号和公司范围无效");
    const rows = readPendingOperations(window.localStorage, scope);
    const unresolvedKnown = [...known.current.values()].filter(marker => uncertain.current.has(marker.requestId) && !notified.current.has(marker.requestId));
    return [...new Map([...rows, ...unresolvedKnown, ...retained.current.values()].map(marker => [marker.requestId, marker])).values()]
      .sort((a, b) => a.startedAt.localeCompare(b.startedAt) || a.requestId.localeCompare(b.requestId));
  }
  function refresh(): boolean {
    if (!current()) return false;
    try { const pending = read(); pending.forEach(marker => known.current.set(marker.requestId, marker)); setSnapshot(previous => ({ ...(previous.key === key ? previous : empty(key)), ready: true, pending, error: "" })); return true; }
    catch (error) { setSnapshot(previous => ({ ...(previous.key === key ? previous : empty(key)), ready: true, error: error instanceof Error ? error.message : "无法读取待确认凭据，请勿重新登记" })); return false; }
  }
  useEffect(() => {
    const state = active.current; state.key = key; state.mounted = true; const epoch = ++state.epoch;
    const pendingOperation = operation, fresh = startedHere.current, unknown = uncertain.current, callbacks = notified.current, held = retained.current, seen = known.current;
    fresh.clear(); unknown.clear(); callbacks.clear(); held.clear(); seen.clear(); pendingOperation.current = null;
    const sync = () => {
      if (!state.mounted || state.key !== key || state.epoch !== epoch) return;
      if (!scope || !key) { setSnapshot({ ...empty(key), ready: true, error: scopeError }); return; }
      try { const rows = readPendingOperations(window.localStorage, scope); rows.forEach(marker => { seen.set(marker.requestId, marker); if (!fresh.has(marker.requestId)) unknown.add(marker.requestId); }); const unresolvedKnown = [...seen.values()].filter(marker => unknown.has(marker.requestId) && !callbacks.has(marker.requestId)); const pending = [...new Map([...rows, ...unresolvedKnown, ...held.values()].map(marker => [marker.requestId, marker])).values()]; setSnapshot(previous => ({ ...(previous.key === key ? previous : empty(key)), ready: true, pending, error: "" })); }
      catch (error) { setSnapshot(previous => ({ ...(previous.key === key ? previous : empty(key)), ready: true, error: error instanceof Error ? error.message : "无法读取待确认凭据" })); }
    };
    const storage = (event: StorageEvent) => { if (event.key === null || event.key?.startsWith(key)) sync(); };
    const custom = (event: Event) => { if ((event as CustomEvent<{ key?: string }>).detail?.key === key) sync(); };
    const clearedLocally = (event: Event) => {
      const detail = (event as CustomEvent<{ key?: string; marker?: PendingOperationMarker }>).detail;
      if (!state.mounted || state.key !== key || state.epoch !== epoch || detail?.key !== key || !detail.marker) return;
      const marker = seen.get(detail.marker.requestId);
      if (!marker || JSON.stringify(marker) !== JSON.stringify(detail.marker)) return;
      seen.delete(marker.requestId); held.delete(marker.requestId); unknown.delete(marker.requestId); fresh.delete(marker.requestId); sync();
    };
    const terminal = (event: Event) => {
      if (!scope || !state.mounted || state.key !== key || state.epoch !== epoch) return;
      const detail = (event as CustomEvent<{ key?: string; marker?: PendingOperationMarker; result?: unknown; cleared?: boolean }>).detail;
      if (detail?.key !== key || typeof detail.cleared !== "boolean" || !detail.marker) return;
      const marker = seen.get(detail.marker.requestId);
      if (!marker || JSON.stringify(marker) !== JSON.stringify(detail.marker)) return;
      let result: RecoveredOperation;
      try { result = checkedRecoveryResult(detail.result, scope, marker); } catch { return; }
      if (result.state === "unresolved") return;
      const alreadyNotified = callbacks.has(marker.requestId);
      callbacks.add(marker.requestId);
      if (!detail.cleared) held.set(marker.requestId, marker);
      else { held.delete(marker.requestId); fresh.delete(marker.requestId); unknown.delete(marker.requestId); seen.delete(marker.requestId); }
      sync();
      setSnapshot(previous => ({ ...previous, ...(!detail.cleared ? { error: "结果已确认，但本地提交凭据未能清理。请修复浏览器存储后重新核对，不能重复登记。" } : {}), outcomes: { ...previous.outcomes, [marker.requestId]: { result, ...(detail.cleared ? {} : { error: "结果已确认，但本地凭据未清理。请重新核对后再操作。" }) } } }));
      if (alreadyNotified) return;
      void Promise.resolve().then(() => state.mounted && state.epoch === epoch ? onRecovered.current?.(result) : undefined).catch(() => {
        if (state.mounted && state.epoch === epoch) setSnapshot(previous => ({ ...previous, outcomes: { ...previous.outcomes, [marker.requestId]: { result, error: "原结果已确认，关联视图刷新失败，请手动刷新；不要重新提交原业务。" } } }));
      });
    };
    window.addEventListener("storage", storage); window.addEventListener(PENDING_OPERATION_EVENT, custom); window.addEventListener(PENDING_OPERATION_TERMINAL_EVENT, terminal); window.addEventListener(PENDING_OPERATION_CLEARED_EVENT, clearedLocally); queueMicrotask(sync);
    return () => { state.mounted = false; state.epoch++; pendingOperation.current?.controller.abort(); pendingOperation.current = null; window.removeEventListener("storage", storage); window.removeEventListener(PENDING_OPERATION_EVENT, custom); window.removeEventListener(PENDING_OPERATION_TERMINAL_EVENT, terminal); window.removeEventListener(PENDING_OPERATION_CLEARED_EVENT, clearedLocally); };
    // Scope transitions invalidate every read and mutation. Callback changes must not discard pending identities.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, scopeError]);

  function begin(input: StartInput): boolean {
    if (!current() || snapshot.key !== key || !snapshot.ready || operation.current) return false;
    try {
      if (!input || Object.keys(input).some(field => !["requestId", "action", "sourceId"].includes(field))) throw new Error("提交凭据只能包含原请求编号、操作类型与来源标识");
      if (retained.current.size) throw new Error("已确认结果，但本地凭据尚未清理，请先重试核对，不能开始新提交");
      // Re-check merged memory and disk synchronously: a captured click handler may
      // predate a storage event/render, and another tab deleting a marker is not proof.
      const unresolved = read();
      if (unresolved.some(item => item.requestId !== input.requestId)) throw new Error("此账号在当前公司还有待确认的操作，请先核对结果");
      const existing = unresolved.find(item => item.requestId === input.requestId);
      if (existing && !startedHere.current.has(input.requestId)) throw new Error("此请求来自之前的页面，原提交内容已不在内存。请查询结果或安全终止，不得重新提交业务内容");
      if (existing && (existing.action !== input.action || existing.sourceId !== input.sourceId)) throw new Error("重试身份与原操作不一致，请先核对原请求");
      const before = readPendingOperations(window.localStorage, scope!);
      if (before.some(item => item.requestId === input.requestId) && !startedHere.current.has(input.requestId)) throw new Error("此请求来自之前的页面，原提交内容已不在内存。请查询结果或安全终止，不得重新提交业务内容");
      const marker = reservePendingOperation(window.localStorage, scope!, { version: 1, requestId: input.requestId, action: input.action, ...(input.sourceId === undefined ? {} : { sourceId: input.sourceId }), startedAt: existing?.startedAt ?? new Date().toISOString() });
      if (!before.some(item => item.requestId === marker.requestId)) startedHere.current.add(marker.requestId);
      else if (!startedHere.current.has(marker.requestId)) uncertain.current.add(marker.requestId);
      refresh(); signalChange(); return true;
    } catch (error) { setSnapshot(previous => ({ ...previous, error: error instanceof Error ? error.message : "无法保存提交凭据，本次不会开始新的提交" })); return false; }
  }
  function markUncertain(requestId: string) { if (current()) { uncertain.current.add(requestId); refresh(); } }
  function cleanup(marker: PendingOperationMarker): boolean {
    try { clearPendingOperation(window.localStorage, scope!, marker.requestId); retained.current.delete(marker.requestId); known.current.delete(marker.requestId); startedHere.current.delete(marker.requestId); uncertain.current.delete(marker.requestId); refresh(); signalChange(); return true; }
    catch {
      retained.current.set(marker.requestId, marker);
      // If remove succeeded but its read-back failed, best-effort restore preserves the recovery identity.
      try { reservePendingOperation(window.localStorage, scope!, marker); }
      catch {
        // A read failure must not prevent best-effort restoration after a successful remove.
        // This writes only the already validated identifier marker to its exact original key.
        try { window.localStorage.setItem(`${key}${marker.requestId}`, JSON.stringify(marker)); } catch { /* Storage is unavailable; retain the marker in this scope and keep posting blocked. */ }
      }
      setSnapshot(previous => ({ ...previous, pending: [...new Map([...previous.pending, marker].map(item => [item.requestId, item])).values()], error: "结果已确认，但本地提交凭据未能清理。请修复浏览器存储后重新核对，不能重复登记。" }));
      return false;
    }
  }
  function finish(requestId: string, evidence: FinishEvidence): boolean {
    if (!current() || snapshot.key !== key || !snapshot.ready || operation.current) return false;
    try {
      if (!["verified_success", "first_definitive_rejection"].includes(evidence)) throw new Error("必须先核对成功回执或首次明确拒绝，才能清理提交凭据");
      if (evidence === "first_definitive_rejection" && (!startedHere.current.has(requestId) || uncertain.current.has(requestId))) throw new Error("原请求曾出现未知结果，不能根据后续拒绝清除凭据；请核对原结果或安全终止");
      const marker = read().find(item => item.requestId === requestId);
      if (!marker) return true;
      const cleared = cleanup(marker);
      if (cleared) window.dispatchEvent(new CustomEvent(PENDING_OPERATION_CLEARED_EVENT, { detail: { key, marker } }));
      return cleared;
    } catch (error) { setSnapshot(previous => ({ ...previous, error: error instanceof Error ? error.message : "清理凭据失败" })); return false; }
  }
  async function recover(requestId: string, action: "lookup" | "stop", confirmed = false): Promise<void> {
    if (!current() || operation.current || snapshot.key !== key || !snapshot.ready || (action === "stop" && !confirmed)) return;
    const epoch = active.current.epoch, valid = () => current() && active.current.epoch === epoch;
    let marker: PendingOperationMarker;
    try { const found = read().find(item => item.requestId === requestId); if (!found) { refresh(); return; } marker = found; }
    catch (error) { if (valid()) setSnapshot(previous => ({ ...previous, error: error instanceof Error ? error.message : "原凭据读取失败" })); return; }
    const controller = new AbortController(); operation.current = { key, requestId, controller };
    setSnapshot(previous => ({ ...previous, busyRequestId: requestId, outcomes: { ...previous.outcomes, [requestId]: {} } }));
    try {
      const response = await fetch("/api/operation-recovery", { method: "POST", credentials: "same-origin", cache: "no-store", headers: { "Content-Type": "application/json" }, signal: AbortSignal.any([controller.signal, AbortSignal.timeout(30000)]), body: JSON.stringify({ companyId: scope!.companyId, module: scope!.module, requestId, action }) });
      const raw = await response.json().catch(() => null);
      if (!valid()) return;
      if (!response.ok) throw new Error(typeof raw?.error === "string" ? raw.error : `核对失败（${response.status}），凭据保留，请稍后重试`);
      const result = checkedRecoveryResult(raw, scope!, marker);
      if (result.state === "unresolved") { setSnapshot(previous => ({ ...previous, outcomes: { ...previous.outcomes, [requestId]: { result } } })); return; }
      const cleared = cleanup(marker);
      setSnapshot(previous => ({ ...previous, outcomes: { ...previous.outcomes, [requestId]: { result, ...(cleared ? {} : { error: "结果已确认，但本地凭据未清理。请重新核对后再操作。" }) } } }));
      const alreadyNotified = notified.current.has(requestId);
      notified.current.add(requestId);
      window.dispatchEvent(new CustomEvent(PENDING_OPERATION_TERMINAL_EVENT, { detail: { key, marker, result, cleared } }));
      if (!alreadyNotified) {
        try { await onRecovered.current?.(result); }
        catch { if (valid()) setSnapshot(previous => ({ ...previous, outcomes: { ...previous.outcomes, [requestId]: { result, error: `${cleared ? "结果已确认" : "结果已确认，但本地凭据未清理"}，关联视图刷新失败，请手动刷新；不要重新提交原业务。` } } })); }
      }
    } catch (error) { if (valid()) setSnapshot(previous => ({ ...previous, outcomes: { ...previous.outcomes, [requestId]: { error: error instanceof Error ? error.message : "连接中断，原请求仍待确认" } } })); }
    finally { if (valid()) { operation.current = null; setSnapshot(previous => ({ ...previous, busyRequestId: null })); } }
  }
  const visible = snapshot.key === key ? snapshot : empty(key);
  return {
    ready: visible.ready && !!key, pending: visible.pending, error: visible.error || scopeError, busyRequestId: visible.busyRequestId, outcomes: visible.outcomes,
    refresh, begin, markUncertain, finish,
    lookup: (requestId: string) => recover(requestId, "lookup"),
    stop: (requestId: string, confirmation: { confirmed: true }) => recover(requestId, "stop", confirmation?.confirmed === true),
    blocksNewOperation: (activeRequestId?: string) => !visible.ready || !key || !!visible.error || !!visible.busyRequestId || visible.pending.some(item => item.requestId !== activeRequestId),
  };
}
export type PendingOperationRecovery = ReturnType<typeof usePendingOperationRecovery>;
