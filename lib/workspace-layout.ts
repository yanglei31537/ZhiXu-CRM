/** Only window geometry is persisted, never form values, customer data or credentials. */
export type WorkspaceWindow = { id: string; x: number; y: number; width: number; height: number; minimized: boolean };
export type WorkspaceLayout = { version: 1; activeId: string | null; windows: WorkspaceWindow[] };
export type WorkspaceSize = { width: number; height: number };

// Use the same limits for placement, persistence and the Dockview host. On a
// small display a window fills the viewport instead of extending off-screen.
export const WORKSPACE_MIN_WIDTH = 480;
export const WORKSPACE_MIN_HEIGHT = 260;

function finite(value: unknown, fallback: number) { return typeof value === "number" && Number.isFinite(value) ? value : fallback; }
function viewportSize(size: WorkspaceSize): WorkspaceSize {
  return { width: Math.max(1, Math.floor(finite(size.width, 1000))), height: Math.max(1, Math.floor(finite(size.height, 700))) };
}
export function fitWorkspaceWindow(value: Partial<WorkspaceWindow> & { id: string }, size: WorkspaceSize): WorkspaceWindow {
  const { width: spaceWidth, height: spaceHeight } = viewportSize(size);
  const width = Math.round(Math.min(spaceWidth, Math.max(Math.min(WORKSPACE_MIN_WIDTH, spaceWidth), finite(value.width, spaceWidth * .88))));
  const height = Math.round(Math.min(spaceHeight, Math.max(Math.min(WORKSPACE_MIN_HEIGHT, spaceHeight), finite(value.height, spaceHeight * .9))));
  return { id: value.id, width, height, x: Math.round(Math.max(0, Math.min(spaceWidth - width, finite(value.x, 12)))), y: Math.round(Math.max(0, Math.min(spaceHeight - height, finite(value.y, 12)))), minimized: value.minimized === true };
}

export function readWorkspaceLayout(raw: string | null, allowedIds: readonly string[], size: WorkspaceSize): WorkspaceLayout | null {
  if (!raw || raw.length > 50_000) return null;
  try {
    const value = JSON.parse(raw);
    if (value?.version !== 1 || !Array.isArray(value.windows) || value.windows.length > 80) return null;
    const seen = new Set<string>();
    const windows = value.windows.filter((item: unknown): item is WorkspaceWindow => {
      if (!item || typeof item !== "object" || !("id" in item) || typeof item.id !== "string" || !allowedIds.includes(item.id) || seen.has(item.id)) return false;
      seen.add(item.id); return true;
    }).map((item: WorkspaceWindow) => fitWorkspaceWindow(item, size));
    return { version: 1, activeId: windows.some((item: WorkspaceWindow) => item.id === value.activeId && !item.minimized) ? value.activeId : windows.find((item: WorkspaceWindow) => !item.minimized)?.id ?? null, windows };
  } catch { return null; }
}

export function arrangeWorkspaceWindows(ids: readonly string[], size: WorkspaceSize, mode: "cascade" | "tile"): WorkspaceWindow[] {
  const viewport = viewportSize(size);
  if (mode === "cascade") return ids.map((id, index) => fitWorkspaceWindow({ id, x: 18 * (index % 6), y: 20 * (index % 6), width: viewport.width * .86, height: viewport.height * .84 }, viewport));
  if (!ids.length) return [];
  const maxColumns = Math.max(1, Math.floor(viewport.width / WORKSPACE_MIN_WIDTH));
  const maxRows = Math.max(1, Math.floor(viewport.height / WORKSPACE_MIN_HEIGHT));
  const capacity = maxColumns * maxRows;
  const visibleCount = Math.min(ids.length, capacity);
  const columns = Math.min(maxColumns, visibleCount);
  const rows = Math.ceil(visibleCount / columns);
  // The caller places the active ID first. Overflow windows remain mounted in
  // the taskbar; do not squeeze all panels below a usable minimum height.
  return ids.map((id, index) => {
    const slot = index % visibleCount;
    const column = slot % columns;
    const row = Math.floor(slot / columns);
    const x = Math.floor(column * viewport.width / columns);
    const y = Math.floor(row * viewport.height / rows);
    const right = Math.floor((column + 1) * viewport.width / columns);
    const bottom = Math.floor((row + 1) * viewport.height / rows);
    return { id, x, y, width: right - x, height: bottom - y, minimized: index >= capacity };
  });
}
