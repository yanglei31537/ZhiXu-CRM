/** Browser recovery stores identifiers only. Business payloads remain in memory/server. */
export type OperationModule = "sales_fulfillment" | "settlements" | "warehouse_locations";
export type PendingOperationScope = { userId: number; companyId: number; module: OperationModule };
export type PendingOperationMarker = {
  version: 1;
  requestId: string;
  action: string;
  sourceId?: number;
  startedAt: string;
};
export type PendingStorage = Pick<Storage, "length" | "key" | "getItem" | "setItem" | "removeItem">;

const PREFIX = "zhixu:pending-operation:v1:";
const ACTIONS: Record<OperationModule, readonly string[]> = {
  sales_fulfillment: ["bind_product", "ship", "reserve_stock", "release_stock"],
  settlements: ["create_account", "create_bill", "pay", "reverse_payment", "refund", "reverse_refund", "cancel_bill"],
  warehouse_locations: ["create", "update", "archive", "restore"],
};
const REQUEST_ID = /^[A-Za-z0-9_-]{8,100}$/;
const positive = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) > 0;

export class PendingOperationError extends Error {
  readonly code: "invalid_scope" | "invalid_marker" | "storage_unavailable" | "pending_exists";
  constructor(message: string, code: PendingOperationError["code"]) {
    super(message); this.name = "PendingOperationError"; this.code = code;
  }
}

export function pendingOperationPrefix(scope: PendingOperationScope): string {
  if (!positive(scope.userId) || !positive(scope.companyId) || !Object.hasOwn(ACTIONS, scope.module)) {
    throw new PendingOperationError("尚未确认当前账号和公司，不能提交操作", "invalid_scope");
  }
  return `${PREFIX}${scope.userId}:${scope.companyId}:${scope.module}:`;
}

function checkedMarker(value: unknown, scope: PendingOperationScope): PendingOperationMarker {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw invalidMarker();
  const row = value as Record<string, unknown>;
  if (Object.keys(row).some(key => !["version", "requestId", "action", "sourceId", "startedAt"].includes(key))
    || row.version !== 1 || typeof row.requestId !== "string" || !REQUEST_ID.test(row.requestId)
    || typeof row.action !== "string" || !ACTIONS[scope.module].includes(row.action)
    || (row.sourceId !== undefined && !positive(row.sourceId)) || typeof row.startedAt !== "string"
    || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(row.startedAt)
    || !Number.isFinite(Date.parse(row.startedAt)) || new Date(row.startedAt).toISOString() !== row.startedAt) throw invalidMarker();
  return { version: 1, requestId: row.requestId, action: row.action, ...(row.sourceId === undefined ? {} : { sourceId: row.sourceId as number }), startedAt: row.startedAt };
}

function invalidMarker() { return new PendingOperationError("本浏览器的待确认请求记录不完整。请保留记录并联系管理员核对，不要重新提交", "invalid_marker"); }
function storageError(error: unknown): never {
  if (error instanceof PendingOperationError) throw error;
  throw new PendingOperationError("浏览器无法保存或读取提交凭据，本次不会开始新的提交。请允许此网站使用本地存储后重试", "storage_unavailable");
}

export function readPendingOperations(storage: PendingStorage, scope: PendingOperationScope): PendingOperationMarker[] {
  const prefix = pendingOperationPrefix(scope);
  try {
    const markers: PendingOperationMarker[] = [];
    for (let index = 0; index < storage.length; index++) {
      const key = storage.key(index);
      if (!key?.startsWith(prefix)) continue;
      const raw = storage.getItem(key);
      if (raw === null) continue; // Another tab has just confirmed and removed this exact request.
      let parsed: unknown;
      try { parsed = JSON.parse(raw); } catch { throw invalidMarker(); }
      const marker = checkedMarker(parsed, scope);
      if (key !== `${prefix}${marker.requestId}`) throw invalidMarker();
      markers.push(marker);
    }
    return markers.sort((a, b) => a.startedAt.localeCompare(b.startedAt) || a.requestId.localeCompare(b.requestId));
  } catch (error) { return storageError(error); }
}

/** Must succeed before POST. This does not claim an atomic cross-tab mutex. */
export function reservePendingOperation(storage: PendingStorage, scope: PendingOperationScope, value: PendingOperationMarker): PendingOperationMarker {
  const prefix = pendingOperationPrefix(scope), marker = checkedMarker(value, scope);
  try {
    const existing = readPendingOperations(storage, scope);
    if (existing.some(item => item.requestId !== marker.requestId)) throw new PendingOperationError("此账号在当前公司还有待确认的操作，请先核对结果", "pending_exists");
    const same = existing.find(item => item.requestId === marker.requestId);
    if (same) {
      if (same.action !== marker.action || same.sourceId !== marker.sourceId) throw invalidMarker();
      return same; // Retry retains the original submission time and identity.
    }
    const serialized = JSON.stringify(marker), key = `${prefix}${marker.requestId}`;
    storage.setItem(key, serialized);
    if (storage.getItem(key) !== serialized) throw new Error("Pending credential was not persisted");
    return marker;
  } catch (error) { return storageError(error); }
}

/** Only after a verified success, definitive first rejection, or server stopped receipt. */
export function clearPendingOperation(storage: PendingStorage, scope: PendingOperationScope, requestId: string): void {
  const prefix = pendingOperationPrefix(scope);
  if (!REQUEST_ID.test(requestId)) throw invalidMarker();
  try {
    const key = `${prefix}${requestId}`, raw = storage.getItem(key);
    if (raw !== null) {
      let parsed: unknown; try { parsed = JSON.parse(raw); } catch { throw invalidMarker(); }
      if (checkedMarker(parsed, scope).requestId !== requestId) throw invalidMarker();
      storage.removeItem(key);
      if (storage.getItem(key) !== null) throw new Error("Pending credential was not removed");
    }
  } catch (error) { storageError(error); }
}
