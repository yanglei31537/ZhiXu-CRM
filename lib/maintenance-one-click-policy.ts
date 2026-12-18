export const ONE_CLICK_MAINTENANCE_ACTIONS = [
  "stack.start",
  "dns.flush",
  "stack.restart",
] as const;

export type OneClickMaintenanceAction = typeof ONE_CLICK_MAINTENANCE_ACTIONS[number];

type FindingOverview = {
  findings: Array<{ code: string; severity?: string }>;
};

const START_FINDINGS = new Set([
  "service_stopped_application",
  "service_stopped_https_proxy",
  "app_port_unreachable",
  "https_port_unreachable",
  "readiness_failed",
]);

const RESTART_FINDINGS = new Set([
  "readiness_failed",
  "app_port_unreachable",
  "https_port_unreachable",
]);

const STOPPED_WEB_SERVICE_FINDINGS = new Set([
  "service_stopped_application",
  "service_stopped_https_proxy",
]);

/**
 * Select at most one fixed repair from a complete, freshly collected finding set.
 * Any unknown or unrelated finding blocks automatic handling by construction.
 */
export function oneClickMaintenanceAction(overview: FindingOverview): OneClickMaintenanceAction | null {
  const findingCodes = [...new Set(overview.findings.filter(item => item.severity !== "info").map(item => item.code))];
  if (!findingCodes.length) return null;

  const hasStoppedWebService = findingCodes.some(code => STOPPED_WEB_SERVICE_FINDINGS.has(code));
  if (hasStoppedWebService && findingCodes.every(code => START_FINDINGS.has(code))) return "stack.start";

  if (findingCodes.length === 1 && findingCodes[0] === "dns_resolution_failed") return "dns.flush";

  if (findingCodes.every(code => RESTART_FINDINGS.has(code))) return "stack.restart";

  return null;
}
