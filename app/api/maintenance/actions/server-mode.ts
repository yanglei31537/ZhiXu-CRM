import { isLocalDesktopRuntime } from "../../../../lib/local-desktop-mode";

/** Check after authorization, before probing fixed Windows services or contacting the broker. */
export function localMaintenanceConflict() {
  if (!isLocalDesktopRuntime()) return null;
  return Response.json(
    { code: "local_maintenance_only", error: "独立版不使用服务器巡检和修复功能，请前往「系统维护」使用本机维护。" },
    { status: 409, headers: { "Cache-Control": "private, no-store, max-age=0" } },
  );
}
