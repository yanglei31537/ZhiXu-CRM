import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import path from "node:path";

const failures: Record<string, string> = {
  invalid_file: "文件内容不符合所选格式", empty_file: "没有可读取的数据行",
  invalid_csv: "CSV 结构无效，请检查列数、引号及 UTF-8 编码", invalid_xlsx: "工作簿无法读取，请另存为标准 XLSX",
  unsupported_format: "仅支持 XLSX 和 UTF-8 CSV", unsafe_workbook: "请移除宏、外链或不安全的工作簿内容",
  formula_not_allowed: "工作簿含公式。请复制并粘贴为值后再打开", cell_error: "请先修复表格中的错误值",
  invalid_headers: "请检查首行，表头不能为空、重复或使用保留名称",
  too_many_rows: "全文件最多 100,000 行数据", too_many_columns: "每张表最多 100 列",
  too_many_sheets: "全文件最多 20 张表", too_many_cells: "全文件最多 200 万个单元格",
  cell_too_long: "单个单元格最多 2,000 个字符", file_too_large: "文件最大 32 MiB",
  expanded_too_large: "解压或展开后的内容超过安全上限，请拆分文件",
  invalid_query: "请缩短搜索词", invalid_column: "列号无效", invalid_sheet: "工作表不存在",
  invalid_limit: "分页范围无效", batch_too_large: "单批数据量过大，请减少每批行数",
  numeric_overflow: "汇总值超过精确计算范围", invalid_request: "大表请求参数无效",
  busy: "当前仍有任务在处理，请稍后重试", expired: "文件会话已结束，请重新打开文件",
  unavailable: "大表处理引擎未就绪，请检查本机安装或使用普通上传",
  timeout: "处理时间过长，已释放文件。请拆分后重试",
};
export class SheetError extends Error {
  constructor(public code: string, public status = 400) {
    super(Object.hasOwn(failures, code) ? failures[code] : "无法处理该文件，请检查文件格式");
  }
}

const IDLE = 10 * 60_000;
const MAX_REPLY = 13 * 1024 * 1024;
type Pending = { resolve: (data: unknown) => void; reject: (error: SheetError) => void; timer: NodeJS.Timeout };
type Session = { owner: string; ask: (input: Buffer | string) => Promise<unknown>; close: (err?: SheetError) => void };
const active = new Map<string, Session>();
let reading = 0;

// Count uploads while the HTTP body is still arriving, before a worker exists.
export async function withSheetSlot<T>(fn: () => Promise<T>) {
  if (active.size + reading >= 2) throw new SheetError("busy", 429);
  ++reading;
  try { return await fn(); } finally { --reading; }
}

export async function openSheet(owner: string, format: "xlsx" | "csv", bytes: Buffer) {
  if (bytes.length < 1 || bytes.length > 32 * 1024 * 1024) throw new SheetError("invalid_file");
  if (active.size >= 2) throw new SheetError("busy", 429);
  const id = randomUUID();
  const binary = path.resolve(process.cwd(), "native", "bin", process.platform === "win32" ? "zhixu-data.exe" : "zhixu-data");
  const child = spawn(binary, ["sheet", format, String(bytes.length)], {
    windowsHide: true, env: { NODE_ENV: process.env.NODE_ENV, SystemRoot: process.env.SystemRoot }, stdio: ["pipe", "pipe", "ignore"],
  });
  let pending: Pending | undefined;
  let idle: NodeJS.Timeout | undefined;
  let parts: Buffer[] = [], length = 0;
  function close(err = new SheetError("unavailable", 503)) {
    if (!active.delete(id)) return;
    clearTimeout(idle);
    if (pending) { clearTimeout(pending.timer); pending.reject(err); pending = undefined; }
    parts = [];
    child.stdin.destroy();
    child.stdout.destroy();
    child.kill();
  }
  function ask(input: Buffer | string) {
    if (pending) throw new SheetError("busy", 409);
    if (!active.has(id)) throw new SheetError("expired", 410);
    clearTimeout(idle);
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => close(new SheetError("timeout", 504)), Buffer.isBuffer(input) ? 45_000 : 15_000);
      pending = { resolve, reject, timer };
      try { child.stdin.write(input); } catch { close(); }
    });
  }
  active.set(id, { owner, ask, close });
  child.once("error", () => close());
  child.once("close", () => close());
  child.stdin.on("error", () => close());
  child.stdout.on("error", () => close());
  child.stdout.on("data", (chunk: Buffer) => {
    length += chunk.length;
    if (!pending || length > MAX_REPLY) return close();
    const end = chunk.indexOf(10);
    parts.push(chunk);
    if (end < 0) return;
    if (end !== chunk.length - 1) return close();
    try {
      const reply = JSON.parse(Buffer.concat(parts, length).toString("utf8"));
      parts = []; length = 0;
      if (reply?.ok !== true && reply?.ok !== false) return close();
      clearTimeout(pending.timer);
      idle = setTimeout(() => close(), IDLE);
      idle.unref();
      if (reply.ok) pending.resolve(reply.data);
      else pending.reject(new SheetError(typeof reply.error === "string" && Object.hasOwn(failures, reply.error) ? reply.error : "invalid_file"));
      pending = undefined;
    } catch { close(); }
  });
  try {
    const value = await ask(bytes) as { sheets: { name: string; rows: number; headers: string[] }[] };
    if (!Array.isArray(value?.sheets) || !value.sheets.length) throw new SheetError("empty_file");
    for (const item of value.sheets) {
      if (!Array.isArray(item.headers) || item.headers.some(h => ["__proto__", "constructor", "prototype"].includes(h))) throw new SheetError("invalid_headers");
    }
    return { id, sheets: value.sheets, engine: "rust", idleSeconds: IDLE / 1000 };
  } catch (err) { close(); throw err; }
}

function get(owner: string, id: string) {
  const entry = active.get(id);
  if (!entry || entry.owner !== owner) throw new SheetError("expired", 410);
  return entry;
}
export function closeSheet(owner: string, id: string) {
  get(owner, id).close(new SheetError("expired", 410));
}
export async function querySheet(owner: string, id: string, request: unknown) {
  const entry = get(owner, id);
  if (!request || typeof request !== "object" || !("op" in request) ||
    !["query", "batch", "export"].includes(String(request.op))) throw new SheetError("invalid_request");
  const wire = JSON.stringify(request) + "\n";
  if (Buffer.byteLength(wire) > 8192) throw new SheetError("invalid_request");
  return entry.ask(wire);
}
