import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";
import { ensureDatabase, jsonError } from "../../../../db/runtime";
import { requireCompanyPermission, requireMutationOrigin, type CompanyAuthContext } from "../../../../lib/auth";
import { isLocalDesktopRuntime } from "../../../../lib/local-desktop-mode";
import { collectLocalMaintenance } from "../../../../lib/local-maintenance";

const run = promisify(execFile);
type Action = "create" | "verify";
type BackupState = {
  latest: null | { createdAt: string; verifiedAt: string | null; bytes: number; attachmentCount: number };
  legacyCount: number;
};
const reply = (data: unknown, status = 200) => Response.json(data, { status, headers: { "Cache-Control": "private, no-store" } });
const messages: Record<string, string> = {
  local_backup_config: "本地备份组件未就绪，请从独立版快捷方式重新打开。",
  local_backup_instance: "无法确认当前数据库属于此实例，已停止操作。",
  local_backup_unsafe_path: "目录中存在异常链接或路径，请检查备份和附件目录。",
  local_backup_permissions: "无法保护备份目录，请检查本机账户权限。",
  local_backup_busy: "当前已有一项备份或校验任务正在执行，请稍后刷新。",
  local_backup_missing: "尚无完整备份，请先创建一次备份。",
  local_backup_invalid: "备份清单无效，请保留原文件并重新备份。",
  local_backup_checksum: "文件与清单不一致，请勿使用这份备份恢复数据。",
  local_backup_catalog: "数据库备份目录无法读取，请保留原文件并重新备份。",
  local_backup_dump: "数据库导出未完成，请检查磁盘空间及访问权限。",
  local_backup_attachments_changed: "备份期间附件有变化，请等上传或导入结束后重试。",
  local_backup_disk_full: "磁盘空间不足，请先腾出空间。",
  local_backup_failed: "备份操作未完成，请检查磁盘空间和目录权限，刷新后查看最近的完整备份。",
};
function safeCode(reason: unknown) {
  return reason instanceof Error && Object.hasOwn(messages, reason.message) ? reason.message : "local_backup_failed";
}
// A full backup includes other companies and protected local configuration.
// Company administration or maintenance privileges alone do not confer access.
function canManageBackup(auth: CompanyAuthContext) {
  return auth.user.globalRole === "platform_admin" && auth.permissions.includes("maintenance.execute") &&
    (auth.membership.role === "owner" || auth.membership.role === "admin");
}
const ops: Record<Action, string> = { create: "local_backup_create", verify: "local_backup_verify" };
let current: Action | null = null;

async function backup(action: Action | "status"): Promise<BackupState> {
  const root = process.env.ZHIXU_LOCAL_RESOURCES, storage = process.env.LOCAL_STORAGE_PATH;
  if (!root || !storage || !path.isAbsolute(root) || !path.isAbsolute(storage) || path.basename(storage) !== "attachments") throw Error("local_backup_config");
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) =>
    /^(PATH|PATHEXT|SYSTEMROOT|WINDIR|COMSPEC|TEMP|TMP|USERPROFILE|LOCALAPPDATA|APPDATA|HOMEDRIVE|HOMEPATH|PROGRAMDATA|PROCESSOR_ARCHITECTURE|NUMBER_OF_PROCESSORS)$/i.test(k)));
  const port = new URL(process.env.DATABASE_URL ?? "").port;
  const { stdout } = await run(process.execPath, [path.join(root, "local-runtime", "local-backup-cli.mjs"), action], {
    shell: false, windowsHide: true, maxBuffer: 8192, encoding: "utf8", timeout: action === "status" ? 10000 : 0,
    env: { ...env, NODE_ENV: "production", ZHIXU_BACKUP_PROFILE: path.dirname(storage), ZHIXU_BACKUP_PORT: port },
  });
  const state = JSON.parse(stdout);
  if (state.error) throw Error(state.error);
  if (!Number.isSafeInteger(state.legacyCount) || !Object.hasOwn(state,"latest")) throw Error("local_backup_invalid");
  return { latest: state.latest, legacyCount: state.legacyCount };
}
function validId(id: number) { return Number.isSafeInteger(id) && id > 0; }

export async function GET(request: Request) {
  try {
    const companyId = Number(new URL(request.url).searchParams.get("companyId"));
    if (!validId(companyId)) return reply({ error: "请选择有效的公司" }, 400);
    const auth = await requireCompanyPermission(request, companyId, "maintenance.read");
    if (!isLocalDesktopRuntime()) return reply({ mode: "server" });
    const canBackup = canManageBackup(auth);
    const businessVisible = (["customers.read","orders.read","products.read","reviews.read"] as const).every(p => auth.permissions.includes(p));
    const [snapshot, state] = await Promise.all([
      collectLocalMaintenance(companyId),
      canBackup ? backup("status").then(backups => ({ backups, backupError: null })).catch(reason => ({ backups: null, backupError: messages[safeCode(reason)] })) : null,
    ]);
    return reply({ mode: "local", ...snapshot, company: businessVisible ? snapshot.company : null, businessVisible,
      version: process.env.ZHIXU_LOCAL_VERSION ?? null, canBackup, busy: canBackup ? current : null,
      backups: state?.backups ?? null, backupError: state?.backupError ?? null });
  } catch (e) { return jsonError(e, "无法读取当前本机的维护状态"); }
}

async function record(auth: CompanyAuthContext, action: Action, id: string, status: string, code?: string) {
  const db = await ensureDatabase();
  await db.prepare(`INSERT INTO audit_logs (company_id,actor_user_id,actor,action,entity_type,entity_id,detail_json)
    VALUES (?,?,?,?,?,?,?)`).bind(auth.membership.companyId, auth.user.id, auth.user.displayName, ops[action],
      "local_backup", id, JSON.stringify({ status, resultCode: code })).run();
}

export async function POST(request: Request) {
  try {
    requireMutationOrigin(request);
    if (!isLocalDesktopRuntime()) return reply({ error: "此功能仅适用于本地独立版" }, 409);
    const input = await request.json().catch(() => null);
    if (!input || !validId(input.companyId) || !["create","verify"].includes(input.action) ||
        input.confirm !== true || Object.keys(input).some(k => !["companyId","action","confirm"].includes(k)))
      return reply({ error: "请选择并确认一项有效的维护操作" }, 400);
    const auth = await requireCompanyPermission(request, input.companyId, "maintenance.execute");
    if (!canManageBackup(auth)) return reply({ error: "整机备份仅限拥有本公司管理权限的本机平台管理员" }, 403);
    const action: Action = input.action;
    if (current) return reply({ error: messages.local_backup_busy }, 409);
    const id = crypto.randomUUID();
    current = action;
    try {
      await record(auth, action, id, "开始");
      let backups: BackupState;
      try { backups = await backup(action); }
      catch (reason) {
        const code = safeCode(reason);
        await record(auth, action, id, "未完成", code).catch(() => {});
        return reply({ error: messages[code], code }, code === "local_backup_busy" ? 409 : 422);
      }
      const logged = await record(auth, action, id, "完成").then(() => true).catch(() => false);
      return reply({ backups, logged });
    } finally { current = null; }
  } catch (e) { return jsonError(e, "维护操作未能开始"); }
}
