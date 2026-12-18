/** Display preferences only. They never change business fields or permissions. */
export type ColumnLayoutDefinition = {
  key: string;
  defaultWidth: number;
  requiredVisible?: boolean;
  defaultHidden?: boolean;
  minWidth?: number;
  maxWidth?: number;
  allowFreeze?: boolean;
};
export type TableColumnLayout = {
  version: 1;
  order: string[];
  hidden: string[];
  widths: Record<string, number>;
  frozen: string[];
};
export type TablePreferenceScope = { companyId: number; userId: string | number | null };
export const TABLE_SETTINGS_WIDTH = 44;
export const TABLE_LAYOUT_EVENT = "zhixu:table-column-layout";
const MAX_LAYOUT_BYTES = 100_000;
const forbiddenKeys = new Set(["__proto__", "constructor", "prototype", "__settings"]);

export function usableColumnDefinitions<T extends ColumnLayoutDefinition>(columns: readonly T[]): T[] {
  const seen = new Set<string>();
  return columns.filter(column => {
    if (!column.key || column.key.length > 160 || forbiddenKeys.has(column.key) || seen.has(column.key)) return false;
    seen.add(column.key); return true;
  });
}
export function columnWidthLimits(column: ColumnLayoutDefinition) {
  const min = Number.isFinite(column.minWidth) ? Math.max(40, Math.min(1000, Math.round(column.minWidth!))) : 70;
  const max = Number.isFinite(column.maxWidth) ? Math.max(min, Math.min(1200, Math.round(column.maxWidth!))) : Math.max(min, 600);
  return { min, max };
}
export function normalizedTableColumnWidth(column: ColumnLayoutDefinition, value: unknown) {
  const { min, max } = columnWidthLimits(column);
  const fallback = Number.isFinite(column.defaultWidth) ? column.defaultWidth : 130;
  return Math.max(min, Math.min(max, Math.round(typeof value === "number" && Number.isFinite(value) ? value : fallback)));
}
function object(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
function keys(value: unknown, allowed: Set<string>) {
  return Array.isArray(value) ? [...new Set(value.filter((v): v is string => typeof v === "string" && allowed.has(v)))] : [];
}
export function normalizeTableColumnLayout(value: unknown, input: readonly ColumnLayoutDefinition[]): TableColumnLayout {
  const columns = usableColumnDefinitions(input), all = columns.map(c => c.key), allowed = new Set(all);
  let source = object(value);
  if (source.version !== 1) source = {};
  const savedOrder = keys(source.order, allowed);
  const order = [...savedOrder, ...all.filter(key => !savedOrder.includes(key))];
  const required = new Set(columns.filter(c => c.requiredVisible).map(c => c.key));
  // An omitted requiredVisible flag must not allow every identifying column to disappear.
  if (!required.size && columns[0]) required.add(columns[0].key);
  const hidden = keys(source.hidden, allowed).filter(key => !required.has(key));
  for (const column of columns) if (!savedOrder.includes(column.key) && column.defaultHidden && !required.has(column.key) && !hidden.includes(column.key)) hidden.push(column.key);
  const sourceWidths = object(source.widths);
  const widths = Object.fromEntries(columns.map(column => [column.key, normalizedTableColumnWidth(column, sourceWidths[column.key])]));
  const frozen = keys(source.frozen, allowed).filter(key => !hidden.includes(key) && columns.find(c => c.key === key)?.allowFreeze !== false);
  return { version: 1, order, hidden, widths, frozen };
}
export function readTableColumnLayout(raw: string | null, columns: readonly ColumnLayoutDefinition[]) {
  if (!raw || raw.length > MAX_LAYOUT_BYTES) return normalizeTableColumnLayout(null, columns);
  try { return normalizeTableColumnLayout(JSON.parse(raw), columns); }
  catch { return normalizeTableColumnLayout(null, columns); }
}
export function moveTableColumn(layout: TableColumnLayout, key: string, direction: -1 | 1) {
  const order = [...layout.order], index = order.indexOf(key), next = index + direction;
  if (index < 0 || next < 0 || next >= order.length) return layout;
  [order[index], order[next]] = [order[next], order[index]];
  return { ...layout, order };
}
export function tableFrozenBudget(viewportWidth: number) {
  // Keep the settings control and at least 120 px of scrolling content usable.
  return Math.max(0, Math.min(600, Math.floor((Number.isFinite(viewportWidth) ? viewportWidth : 0) - TABLE_SETTINGS_WIDTH - 120)));
}
export function deriveTableColumns<T extends ColumnLayoutDefinition>(input: readonly T[], value: TableColumnLayout, viewportWidth: number) {
  const columns = usableColumnDefinitions(input), layout = normalizeTableColumnLayout(value, columns);
  const byKey = new Map(columns.map(c => [c.key, c]));
  const visible = layout.order.filter(key => !layout.hidden.includes(key)).map(key => byKey.get(key)!);
  const frozen: string[] = [], offsets: Record<string, number> = {};
  const budget = tableFrozenBudget(viewportWidth);
  let left = 0;
  for (const column of visible) {
    if (!layout.frozen.includes(column.key)) continue;
    if (left + layout.widths[column.key] > budget) continue;
    offsets[column.key] = left; frozen.push(column.key); left += layout.widths[column.key];
  }
  // Frozen columns form a stable leading group; order inside each group is retained.
  const orderedVisible = [...visible.filter(c => frozen.includes(c.key)), ...visible.filter(c => !frozen.includes(c.key))];
  return { columns: orderedVisible, frozen, offsets, frozenWidth: left, budget,
    tableWidth: orderedVisible.reduce((sum, c) => sum + layout.widths[c.key], TABLE_SETTINGS_WIDTH), layout };
}
export function tablePreferenceKey(scope: TablePreferenceScope | null, tableId: string) {
  const user = scope?.userId == null ? "" : String(scope.userId).trim();
  if (typeof scope?.userId === "number" && (!Number.isSafeInteger(scope.userId) || scope.userId <= 0)) return null;
  if (!scope || !Number.isSafeInteger(scope.companyId) || scope.companyId <= 0 || !user || user.length > 120 || !tableId.trim() || tableId.length > 160) return null;
  return "zhixu:table-columns:v1:" + scope.companyId + ":" + encodeURIComponent(user) + ":" + encodeURIComponent(tableId);
}
export type PreferenceStorage = Pick<Storage, "getItem" | "setItem">;

/** Injectable storage/events allow real sync and failure behavior to be tested without a browser. */
export function createTablePreferenceStore(storage: () => PreferenceStorage | null, events: EventTarget) {
  const memory = new Map<string, string>();
  const lastKnown = new Map<string, string>();
  function snapshot(key: string | null): string | null {
    if (!key) return null;
    if (memory.has(key)) return memory.get(key)!;
    try {
      const raw = storage()?.getItem(key) ?? null;
      if (raw === null) lastKnown.delete(key); else lastKnown.set(key, raw);
      return raw;
    } catch { return lastKnown.get(key) ?? null; }
  }
  function subscribe(key: string | null, notify: () => void) {
    if (!key) return () => {};
    const changed = (event: Event) => { if ((event as CustomEvent<{ key: string }>).detail?.key === key) notify(); };
    const external = (event: Event) => {
      const storageEvent = event as StorageEvent;
      if (storageEvent.key === key || storageEvent.key === null) { memory.delete(key); lastKnown.delete(key); notify(); }
    };
    events.addEventListener(TABLE_LAYOUT_EVENT, changed); events.addEventListener("storage", external);
    return () => { events.removeEventListener(TABLE_LAYOUT_EVENT, changed); events.removeEventListener("storage", external); };
  }
  function write(key: string, layout: TableColumnLayout) {
    const raw = JSON.stringify(layout);
    let persisted = false;
    try { const target = storage(); if (target) { target.setItem(key, raw); persisted = true; } } catch { /* Keep this session functional when storage is blocked/full. */ }
    // Successful writes must be read from disk when a table remounts: it may have
    // missed a cross-tab storage event while there were no active subscribers.
    if (persisted) memory.delete(key); else memory.set(key, raw);
    lastKnown.set(key, raw);
    events.dispatchEvent(new CustomEvent(TABLE_LAYOUT_EVENT, { detail: { key } }));
    return { persisted };
  }
  return { snapshot, subscribe, write };
}
