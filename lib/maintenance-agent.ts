import { execFile } from "node:child_process";
import { lookup } from "node:dns/promises";
import { statfs } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import { ensureDatabase, getRuntimeEnv } from "../db/runtime";
import {
  eligibleMaintenanceActions,
  oneClickMaintenanceAction,
  type MaintenanceAction,
} from "./maintenance-actions";

export type MaintenanceSeverity = "critical" | "warning" | "info";
export type MaintenanceRiskLevel = "healthy" | "attention" | "degraded";
export type FixedServiceId = "database" | "application" | "https_proxy";
export type FixedPortId = "application" | "database" | "https_ingress";

export type MaintenanceFinding = {
  code: string;
  severity: MaintenanceSeverity;
  title: string;
  detail: string;
  recommendation: string;
};

export type HostServiceState = {
  id: FixedServiceId;
  name: "ZhiXuPostgreSQL" | "ZhiXuApp" | "ZhiXuCaddy";
  state: "running" | "stopped" | "start_pending" | "stop_pending" | "missing" | "unknown" | "unsupported";
};

export type HostPortState = {
  id: FixedPortId;
  port: 3000 | 5432 | 443;
  scope: "loopback";
  reachable: boolean;
  latencyMs: number;
};

export type HostDnsState = {
  id: string;
  status: "ok" | "failed";
  addressFamilies: Array<4 | 6>;
};

export type MaintenanceHostSnapshot = {
  platform: string;
  release: string;
  architecture: string;
  nodeVersion: string;
  uptimeSeconds: number;
  memory: { totalMiB: number; freeMiB: number; freePercent: number };
  dependencies: {
    node: { version: string; supported: boolean };
    powershell: { available: boolean; version: string };
    disk: { scope: "system_drive"; totalGiB: number; freeGiB: number; freePercent: number; status: "ok" | "low" | "unavailable" };
  };
  services: HostServiceState[];
  ports: HostPortState[];
  dns: HostDnsState[];
  readiness: { status: "ok" | "failed"; httpStatus: number | null; latencyMs: number };
};

export type MaintenanceOverview = {
  status: MaintenanceRiskLevel;
  checkedAt: string;
  runtime: {
    application: "ok" | "degraded";
    uptimeSeconds: number;
    environment: string;
    demoMode: boolean;
    managedWindowsInstallation: boolean;
  };
  database: { status: "ok" | "error"; latencyMs: number };
  host: MaintenanceHostSnapshot;
  assistant: {
    available: boolean;
    provider: string;
    model: string;
    policyVersion: "host-maintenance-v2";
  };
  eligibleActions: MaintenanceAction[];
  oneClickAction: Exclude<MaintenanceAction, "diagnostics.export"> | null;
  findings: MaintenanceFinding[];
};

export type MaintenanceAgentReport = {
  answer: string;
  riskLevel: MaintenanceRiskLevel;
  recommendations: string[];
  requiresAdmin: boolean;
  aiUsed: boolean;
  provider: string;
  model: string;
  recommendedAction: MaintenanceAction | null;
};

const FIXED_SERVICES: ReadonlyArray<{ id: FixedServiceId; name: HostServiceState["name"] }> = [
  { id: "database", name: "ZhiXuPostgreSQL" },
  { id: "application", name: "ZhiXuApp" },
  { id: "https_proxy", name: "ZhiXuCaddy" },
];

const FIXED_PORTS: ReadonlyArray<{ id: FixedPortId; port: HostPortState["port"] }> = [
  { id: "application", port: 3000 },
  { id: "database", port: 5432 },
  { id: "https_ingress", port: 443 },
];

const PROBE_TIMEOUT_MS = 2_000;
const COMMAND_OUTPUT_LIMIT = 32 * 1024;

// SystemRoot is accepted only when it is the exact supported Windows directory.
// This keeps the target fixed without making Next's file tracer package OS binaries.
function fixedServiceControlExecutable() {
  const root = process.env.SystemRoot?.trim();
  return root && /^C:\\Windows$/i.test(root) ? `${root}\\System32\\sc.exe` : "";
}

function fixedPowerShellExecutable() {
  const root = process.env.SystemRoot?.trim();
  return root && /^C:\\Windows$/i.test(root) ? `${root}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe` : "";
}

const maintenanceRateStore = globalThis as typeof globalThis & {
  __maintenanceScanRates?: Map<string, { count: number; startedAt: number }>;
  __maintenanceCompanyScanRates?: Map<number, { count: number; startedAt: number }>;
  __maintenanceActiveScans?: Set<number>;
};
maintenanceRateStore.__maintenanceScanRates ??= new Map();
maintenanceRateStore.__maintenanceCompanyScanRates ??= new Map();
maintenanceRateStore.__maintenanceActiveScans ??= new Set();

const RATE_WINDOW_MS = 5 * 60_000;
const RATE_MAX_CALLS = 6;
const COMPANY_RATE_WINDOW_MS = 60 * 60_000;
const COMPANY_RATE_MAX_CALLS = 20;

export async function collectMaintenanceOverview(companyId: number): Promise<MaintenanceOverview> {
  if (!Number.isSafeInteger(companyId) || companyId <= 0) throw new Error("请选择有效的公司");
  const [services, ports, dns, readiness, dependencies, databaseProbe] = await Promise.all([
    probeFixedServices(),
    Promise.all(FIXED_PORTS.map(item => probeFixedPort(item.id, item.port))),
    probeFixedDnsTargets(),
    probeReadiness(),
    probeFixedDependencies(),
    probeDatabaseState(),
  ]);

  const totalMemory = os.totalmem();
  const freeMemory = os.freemem();
  const host: MaintenanceHostSnapshot = {
    platform: process.platform,
    release: limitedHostText(os.release(), 80),
    architecture: limitedHostText(os.arch(), 20),
    nodeVersion: process.version,
    uptimeSeconds: Math.max(0, Math.floor(os.uptime())),
    memory: {
      totalMiB: Math.max(0, Math.round(totalMemory / 1024 / 1024)),
      freeMiB: Math.max(0, Math.round(freeMemory / 1024 / 1024)),
      freePercent: totalMemory > 0 ? Math.max(0, Math.min(100, Math.round((freeMemory / totalMemory) * 100))) : 0,
    },
    dependencies,
    services,
    ports,
    dns,
    readiness,
  };
  const database = databaseProbe.database;
  const environment = limitedHostText(getRuntimeEnv().APP_ENV?.trim() || "development", 40);
  const demoMode = String(getRuntimeEnv().DEMO_MODE).toLocaleLowerCase() === "true";
  const managedWindowsInstallation = environment.toLocaleLowerCase() === "production" && !demoMode;
  const findings = buildHostFindings(host, database, managedWindowsInstallation);
  const overview: MaintenanceOverview = {
    status: riskLevel(findings),
    checkedAt: new Date().toISOString(),
    runtime: {
      application: readiness.status === "ok" ? "ok" : "degraded",
      uptimeSeconds: Math.max(0, Math.floor(process.uptime())),
      environment,
      demoMode,
      managedWindowsInstallation,
    },
    database,
    host,
    assistant: {
      available: false,
      provider: "rules",
      model: "内置主机规则巡检",
      policyVersion: "host-maintenance-v2",
    },
    eligibleActions: [],
    oneClickAction: null,
    findings,
  };
  overview.eligibleActions = managedWindowsInstallation ? eligibleMaintenanceActions(overview) : [];
  overview.oneClickAction = managedWindowsInstallation ? oneClickMaintenanceAction(overview) : null;
  return overview;
}

export function reserveMaintenanceScan(companyId: number, userId: number) {
  const now = Date.now();
  const key = `${companyId}:${userId}`;
  const rates = maintenanceRateStore.__maintenanceScanRates!;
  const companyRates = maintenanceRateStore.__maintenanceCompanyScanRates!;
  let entry = rates.get(key);
  if (!entry || now - entry.startedAt >= RATE_WINDOW_MS) entry = { count: 0, startedAt: now };
  if (entry.count >= RATE_MAX_CALLS) return Math.max(1, Math.ceil((entry.startedAt + RATE_WINDOW_MS - now) / 1000));
  let companyEntry = companyRates.get(companyId);
  if (!companyEntry || now - companyEntry.startedAt >= COMPANY_RATE_WINDOW_MS) companyEntry = { count: 0, startedAt: now };
  if (companyEntry.count >= COMPANY_RATE_MAX_CALLS) return Math.max(1, Math.ceil((companyEntry.startedAt + COMPANY_RATE_WINDOW_MS - now) / 1000));
  entry.count += 1;
  companyEntry.count += 1;
  rates.set(key, entry);
  companyRates.set(companyId, companyEntry);
  if (rates.size > 5_000) {
    for (const [candidate, value] of rates) {
      if (now - value.startedAt >= RATE_WINDOW_MS) rates.delete(candidate);
      if (rates.size <= 4_000) break;
    }
  }
  return 0;
}

export function acquireMaintenanceScanSlot(companyId: number) {
  const active = maintenanceRateStore.__maintenanceActiveScans!;
  if (active.has(companyId)) return false;
  active.add(companyId);
  return true;
}

export function releaseMaintenanceScanSlot(companyId: number) {
  maintenanceRateStore.__maintenanceActiveScans!.delete(companyId);
}

async function probeDatabaseState(): Promise<{ database: MaintenanceOverview["database"] }> {
  const startedAt = performance.now();
  try {
    const db = await ensureDatabase();
    await db.prepare("SELECT 1 AS ok").first();
    return {
      database: { status: "ok", latencyMs: Math.max(0, Math.round(performance.now() - startedAt)) },
    };
  } catch {
    return {
      database: { status: "error", latencyMs: Math.max(0, Math.round(performance.now() - startedAt)) },
    };
  }
}

async function probeFixedDependencies(): Promise<MaintenanceHostSnapshot["dependencies"]> {
  const [powershell, disk] = await Promise.all([probePowerShell(), probeSystemDisk()]);
  return {
    node: { version: process.version, supported: nodeVersionSupported(process.version) },
    powershell,
    disk,
  };
}

function nodeVersionSupported(version: string) {
  const match = /^v(\d+)\.(\d+)\.(\d+)/.exec(version);
  if (!match) return false;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  return major > 22 || (major === 22 && minor >= 13);
}

function probePowerShell(): Promise<MaintenanceHostSnapshot["dependencies"]["powershell"]> {
  if (process.platform !== "win32") return Promise.resolve({ available: false, version: "" });
  const executable = fixedPowerShellExecutable();
  if (!executable) return Promise.resolve({ available: false, version: "" });
  return new Promise(resolve => {
    execFile(/* turbopackIgnore: true */ executable, [
      "-NoLogo",
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      "$PSVersionTable.PSVersion.ToString()",
    ], {
      encoding: "utf8",
      timeout: PROBE_TIMEOUT_MS,
      maxBuffer: COMMAND_OUTPUT_LIMIT,
      windowsHide: true,
      shell: false,
      env: { NODE_ENV: process.env.NODE_ENV || "production", SystemRoot: String.raw`C:\Windows`, WINDIR: String.raw`C:\Windows` },
    }, (error, stdout) => {
      const version = String(stdout ?? "").trim().match(/^\d+(?:\.\d+){1,3}$/)?.[0] ?? "";
      resolve({ available: !error && Boolean(version), version });
    });
  });
}

async function probeSystemDisk(): Promise<MaintenanceHostSnapshot["dependencies"]["disk"]> {
  if (process.platform !== "win32") return { scope: "system_drive", totalGiB: 0, freeGiB: 0, freePercent: 0, status: "unavailable" };
  try {
    // The path is a compile-time constant. No request or model field can select a drive.
    const value = await statfs(/* turbopackIgnore: true */ "C:\\");
    const totalBytes = Number(value.blocks) * Number(value.bsize);
    const freeBytes = Number(value.bavail) * Number(value.bsize);
    const totalGiB = Math.max(0, Math.round((totalBytes / 1024 / 1024 / 1024) * 10) / 10);
    const freeGiB = Math.max(0, Math.round((freeBytes / 1024 / 1024 / 1024) * 10) / 10);
    const freePercent = totalBytes > 0 ? Math.max(0, Math.min(100, Math.round((freeBytes / totalBytes) * 100))) : 0;
    return { scope: "system_drive", totalGiB, freeGiB, freePercent, status: freeGiB < 10 || freePercent < 10 ? "low" : "ok" };
  } catch {
    return { scope: "system_drive", totalGiB: 0, freeGiB: 0, freePercent: 0, status: "unavailable" };
  }
}

async function probeFixedServices(): Promise<HostServiceState[]> {
  if (process.platform !== "win32") {
    return FIXED_SERVICES.map(service => ({ ...service, state: "unsupported" }));
  }
  return Promise.all(FIXED_SERVICES.map(service => probeWindowsService(service)));
}

async function probeWindowsService(service: typeof FIXED_SERVICES[number]): Promise<HostServiceState> {
  // Both executable and arguments are selected exclusively from constants above.
  // No request, model output, hostname, path or free-form text reaches execFile.
  const result = await executeFixedScQuery(service.name);
  if (result.missing) return { ...service, state: "missing" };
  const match = result.output.match(/STATE\s*:\s*(\d+)/i);
  const stateCode = Number(match?.[1] ?? 0);
  const state: HostServiceState["state"] = stateCode === 4 ? "running"
    : stateCode === 1 ? "stopped"
      : stateCode === 2 ? "start_pending"
        : stateCode === 3 ? "stop_pending"
          : "unknown";
  return { ...service, state };
}

function executeFixedScQuery(serviceName: HostServiceState["name"]): Promise<{ output: string; missing: boolean }> {
  const executable = fixedServiceControlExecutable();
  if (!executable) return Promise.resolve({ output: "", missing: false });
  return new Promise(resolve => {
    execFile(/* turbopackIgnore: true */ executable, ["query", serviceName], {
      encoding: "utf8",
      timeout: PROBE_TIMEOUT_MS,
      maxBuffer: COMMAND_OUTPUT_LIMIT,
      windowsHide: true,
      shell: false,
      env: { NODE_ENV: process.env.NODE_ENV || "production", SystemRoot: String.raw`C:\Windows`, WINDIR: String.raw`C:\Windows` },
    }, (error, stdout, stderr) => {
      const output = `${stdout ?? ""}\n${stderr ?? ""}`.slice(0, COMMAND_OUTPUT_LIMIT);
      // On Chinese Windows, sc.exe error text uses the active OEM code page and
      // can be garbled when captured as UTF-8. The numeric process code is stable.
      const exitCode = Number((error as (NodeJS.ErrnoException & { code?: string | number }) | null)?.code);
      const missing = exitCode === 1060 || /(?:FAILED\s+1060|does not exist|指定的服务未安装)/i.test(output);
      resolve({ output: error && !output ? "" : output, missing });
    });
  });
}

function probeFixedPort(id: FixedPortId, port: HostPortState["port"]): Promise<HostPortState> {
  const startedAt = performance.now();
  return new Promise(resolve => {
    const socket = net.createConnection({ host: "127.0.0.1", port });
    let settled = false;
    const finish = (reachable: boolean) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve({ id, port, scope: "loopback", reachable, latencyMs: Math.max(0, Math.round(performance.now() - startedAt)) });
    };
    socket.setTimeout(PROBE_TIMEOUT_MS);
    socket.once("connect", () => finish(true));
    socket.once("timeout", () => finish(false));
    socket.once("error", () => finish(false));
  });
}

async function probeFixedDnsTargets(): Promise<HostDnsState[]> {
  const targets = configuredDnsTargets();
  return Promise.all(targets.map(async (host, index) => {
    try {
      const addresses = await withTimeout(lookup(host, { all: true, verbatim: true }), PROBE_TIMEOUT_MS);
      const families = [...new Set(addresses.map(item => item.family).filter((family): family is 4 | 6 => family === 4 || family === 6))];
      return { id: `approved_target_${index + 1}`, status: families.length ? "ok" as const : "failed" as const, addressFamilies: families };
    } catch {
      return { id: `approved_target_${index + 1}`, status: "failed" as const, addressFamilies: [] };
    }
  }));
}

function configuredDnsTargets() {
  const raw = process.env.MAINTENANCE_DNS_HOSTS?.trim();
  const values = raw ? raw.split(",") : ["dashscope.aliyuncs.com"];
  const normalized = values.map(value => value.trim().toLocaleLowerCase()).filter(value => /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(value));
  return [...new Set(normalized)].slice(0, 5).length ? [...new Set(normalized)].slice(0, 5) : ["dashscope.aliyuncs.com"];
}

async function probeReadiness(): Promise<MaintenanceHostSnapshot["readiness"]> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
  const startedAt = performance.now();
  try {
    const response = await fetch("http://127.0.0.1:3000/api/ready", {
      method: "GET",
      cache: "no-store",
      redirect: "manual",
      signal: controller.signal,
      headers: { Accept: "application/json" },
    });
    response.body?.cancel();
    return {
      status: response.status === 200 ? "ok" : "failed",
      httpStatus: response.status,
      latencyMs: Math.max(0, Math.round(performance.now() - startedAt)),
    };
  } catch {
    return { status: "failed", httpStatus: null, latencyMs: Math.max(0, Math.round(performance.now() - startedAt)) };
  } finally {
    clearTimeout(timeout);
  }
}

function buildHostFindings(
  host: MaintenanceHostSnapshot,
  database: MaintenanceOverview["database"],
  managedWindowsInstallation: boolean,
) {
  const findings: MaintenanceFinding[] = [];
  if (host.platform !== "win32") findings.push(finding("unsupported_host_platform", "critical", "当前不是受支持的 Windows 主机", "正式本地交付仅支持批准的 Windows 运行环境。", "请在受支持的 Windows 服务器或专用电脑上运行签名交付包。"));
  if (!host.dependencies.node.supported) findings.push(finding("node_runtime_outdated", "critical", "Node.js 运行时版本不满足要求", `检测到 ${host.dependencies.node.version || "未知版本"}，系统要求 Node.js 22.13 或更高版本。`, "使用正式签名离线交付包执行人工 Repair；助手不会在线安装依赖。"));
  if (!host.dependencies.powershell.available) findings.push(finding("powershell_unavailable", "warning", "Windows PowerShell 固定运行时不可用", "系统没有通过固定路径和固定参数完成 PowerShell 版本探测。", "由本机管理员检查 Windows 组件完整性；不要从网络下载替代脚本。"));
  if (host.dependencies.disk.status === "low") findings.push(finding("system_disk_low", "critical", "系统盘可用空间不足", `系统盘约剩余 ${host.dependencies.disk.freeGiB} GiB（${host.dependencies.disk.freePercent}%）。`, "先清理无关文件或扩充磁盘，再执行备份、升级或诊断导出。"));
  else if (host.dependencies.disk.status === "unavailable") findings.push(finding("system_disk_unavailable", "warning", "无法读取系统盘余量", "固定系统盘余量探测未成功。", "由本机管理员核对磁盘和服务账户读取权限。"));
  if (host.memory.freeMiB < 512 || host.memory.freePercent < 5) findings.push(finding("host_memory_low", "warning", "服务器可用内存偏低", `可用内存约 ${host.memory.freeMiB} MiB（${host.memory.freePercent}%）。`, "关闭无关程序或扩充内存后重新巡检。"));

  if (!managedWindowsInstallation) {
    const unmanagedServices = host.services.filter(service => service.state !== "running");
    if (unmanagedServices.length) findings.push(finding(
      "unmanaged_windows_services",
      "info",
      "开发模式未注册正式 Windows 服务",
      `${unmanagedServices.map(service => service.name).join("、")} 仅在正式 Windows 交付安装后由服务管理器托管；当前开发进程不将其视为故障。`,
      "正式交付时运行已签名的一键安装包；开发机无需通过网页提升为系统服务。",
    ));
  } else {
    for (const service of host.services) {
      if (service.state === "missing") findings.push(finding(`service_missing_${service.id}`, "critical", `${service.name} 服务缺失`, "固定 Windows 服务未安装或注册信息损坏。", "使用正式签名离线包由本机管理员执行 Repair；不要运行来源不明的脚本。"));
      else if (service.state === "stopped") findings.push(finding(
        `service_stopped_${service.id}`,
        "critical",
        `${service.name} 服务已停止`,
        "系统固定服务当前没有运行。",
        service.id === "database"
          ? "PostgreSQL 停止时禁止自动启动，请本机管理员先核对恢复、升级和数据库维护状态。"
          : "数据库健康且没有受保护维护状态时，可在确认后通过受限 Broker 启动 App/Caddy。",
      ));
      else if (["start_pending", "stop_pending", "unknown"].includes(service.state)) findings.push(finding(`service_unstable_${service.id}`, "warning", `${service.name} 服务状态不稳定`, `服务状态为 ${service.state}。`, "稍后重新巡检；持续异常时导出脱敏诊断包。"));
    }
  }

  const appPort = host.ports.find(item => item.id === "application");
  const databasePort = host.ports.find(item => item.id === "database");
  const httpsPort = host.ports.find(item => item.id === "https_ingress");
  if (!appPort?.reachable) findings.push(finding("app_port_unreachable", "critical", "本机应用端口不可达", "127.0.0.1:3000 没有通过 TCP 探测。", "先检查固定服务状态；服务都在运行时可确认重启系统服务。"));
  if (!databasePort?.reachable) findings.push(finding("database_port_unreachable", "critical", "本机数据库端口不可达", "127.0.0.1:5432 没有通过 TCP 探测。", "检查 PostgreSQL 固定服务；不要开放数据库端口到公网。"));
  if (!httpsPort?.reachable) findings.push(managedWindowsInstallation
    ? finding("https_port_unreachable", "warning", "本机 HTTPS 入口不可达", "127.0.0.1:443 没有通过 TCP 探测。", "检查固定 Caddy 服务和正式内网 HTTPS 配置。")
    : finding("unmanaged_https_ingress", "info", "开发模式未启用正式 HTTPS 入口", "当前开发实例直接使用本机应用端口，443/Caddy 只在正式 Windows 交付后启用。", "正式交付时由已签名安装包配置 HTTPS；开发机无需自动修改系统网络配置。"));
  if (host.dns.some(item => item.status === "failed")) findings.push(finding("dns_resolution_failed", "warning", "批准的外部服务域名解析失败", "至少一个服务器管理员批准的 DNS 目标无法解析。", "确认网络后，可在明确确认下请求 Broker 刷新 DNS 缓存。"));
  if (database.status !== "ok") findings.push(finding("database_select_failed", "critical", "数据库最小连接探测失败", "只读 SELECT 1 没有成功；未读取任何业务表。", "先检查 PostgreSQL 服务和 5432 本机端口，再导出脱敏诊断。"));
  if (host.readiness.status !== "ok") findings.push(finding("readiness_failed", "critical", "应用就绪检查失败", `本机 /api/ready 返回 ${host.readiness.httpStatus ?? "无响应"}。`, "固定服务均已运行时，可确认重启整套服务；否则先启动服务。"));
  return findings;
}

function finding(code: string, severity: MaintenanceSeverity, title: string, detail: string, recommendation: string): MaintenanceFinding {
  return { code, severity, title, detail, recommendation };
}

function riskLevel(findings: MaintenanceFinding[]): MaintenanceRiskLevel {
  if (findings.some(item => item.severity === "critical")) return "degraded";
  if (findings.some(item => item.severity === "warning")) return "attention";
  return "healthy";
}

export function generateLocalMaintenanceReport(overview: MaintenanceOverview): MaintenanceAgentReport {
  const important = overview.findings.filter(item => item.severity !== "info");
  const informational = overview.findings.filter(item => item.severity === "info");
  const answer = important.length
    ? `本次主机巡检发现 ${important.length} 项需要关注的问题。${important.map(item => `${item.title}：${item.detail}`).join("；")}`
    : informational.length
      ? `本次本地主机巡检未发现阻断性问题。${informational.map(item => `${item.title}：${item.detail}`).join("；")}`
      : "本次本地主机巡检未发现阻断性问题。固定服务、端口、DNS、数据库最小连接与应用就绪检查均正常。";
  return {
    answer,
    riskLevel: overview.status,
    recommendations: overview.findings.slice(0, 6).map(item => item.recommendation),
    requiresAdmin: important.length > 0,
    aiUsed: false,
    provider: "rules",
    model: "内置主机规则巡检",
    recommendedAction: overview.oneClickAction,
  };
}

function limitedHostText(value: string, limit: number) {
  return value.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, limit);
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error("probe_timeout")), timeoutMs);
    promise.then(
      value => { clearTimeout(timeout); resolve(value); },
      error => { clearTimeout(timeout); reject(error); },
    );
  });
}
