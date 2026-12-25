import { originalLine, type CsvKind, type CsvSegment } from "./growth-migration-config";
import { DATA_IMPORT_MAX_COLUMNS, DATA_IMPORT_MAX_CELL_TEXT, DATA_IMPORT_MAX_SHEET_ROWS } from "./data-import-limits.js";

const MiB = 1024 * 1024;
const MAX_ROWS = 500000;
const READ_SIZE = 256 * 1024;
const encoder = new TextEncoder();
const money = (cents: bigint) => (cents / BigInt(100)).toString() + "." + (cents % BigInt(100)).toString().padStart(2,"0");
const encodeRow = (values: string[]) => encoder.encode(values.map(s => /[",\r\n]/.test(s) ? '"' + s.replaceAll('"','""') + '"' : s).join(",") + "\r\n");

export type CsvOptions = { entity: CsvKind; identity: string; grossField: string };
type Group = { data: Uint8Array[]; bytes: number; cents: bigint };
type Packet = { sheets: Blob[]; rows: number; groups: number; gross: string };
export type CsvPlan = {
  name: string; options: CsvOptions; packets: Packet[]; total: number; groups: number; gross: string;
};
export function csvCents(value: string) {
  if (!/^\d{1,12}(?:\.\d{1,2})?$/.test(value.trim())) throw new Error("含税金额请用非负十进制，最多两位小数");
  const [whole, fraction = ""] = value.trim().split(".");
  return BigInt(whole) * BigInt(100) + BigInt(fraction.padEnd(2, "0"));
}

function delimiterFor(header: string) {
  let quoted = false;
  const counts = new Map([[",", 0], [";", 0], ["\t", 0]]);
  for (const ch of header) {
    if (ch === '"') quoted = !quoted;
    else if (!quoted && counts.has(ch)) counts.set(ch, counts.get(ch)! + 1);
  }
  return [...counts].sort((a,b) => b[1] - a[1])[0][0];
}

function parseRecord(raw: string, delimiter: string, line: number) {
  const cells: string[] = [];
  let field = "", quoted = false, closed = false;
  function append() {
    if (cells.length >= DATA_IMPORT_MAX_COLUMNS - 1) throw new Error("大 CSV 最多 99 列，另保留一列记录原文件行号");
    cells.push(field);
    field = ""; closed = false;
  }
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (quoted) {
      if (ch === '"') {
        if (raw[i + 1] === '"') { field += '"'; i++; }
        else { quoted = false; closed = true; }
      } else field += ch;
    } else if (ch === delimiter) append();
    else if (closed) {
      if (ch !== " " && ch !== "\t") throw new Error("第 " + line + " 行引号后存在异常字符");
    } else if (ch === '"') {
      if (field) throw new Error("第 " + line + " 行引号位置有误");
      quoted = true;
    } else field += ch;
    if (field.length > DATA_IMPORT_MAX_CELL_TEXT) throw new Error("第 " + line + " 行字段内容过长");
  }
  if (quoted) throw new Error("第 " + line + " 行引号未闭合");
  append();
  return cells;
}

// A quote pair changes the parity twice, also when the two quotes arrive in
// separate chunks. Only a physical newline outside quotes ends a CSV record.
async function scan(file: File, signal: AbortSignal, consume: (cells: string[], line: number) => boolean, progress?: (bytes: number) => void) {
  if (!/\.csv$/i.test(file.name) || !file.size || file.size > 128 * MiB || file.name.length > 160) throw new Error("请选择不超过 128 MiB 的 UTF-8 CSV，文件名限 160 字");
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let line = 1, start = 1, quoted = false, afterCR = false, raw = "", delimiter = "";
  function endRecord() {
    if (!raw.trim()) { raw = ""; return false; }
    if (!delimiter) delimiter = delimiterFor(raw);
    const cells = parseRecord(raw, delimiter, start);
    raw = "";
    return cells.some(c => c.trim()) && consume(cells, start);
  }
  for (let position = 0; position < file.size; position += READ_SIZE) {
    signal.throwIfAborted();
    const bytes = await file.slice(position, position + READ_SIZE).arrayBuffer();
    let chunk: string;
    try { chunk = decoder.decode(bytes, { stream: position + bytes.byteLength < file.size }); }
    catch { throw new Error("无法按 UTF-8 解码，请先将 CSV 另存为 UTF-8"); }
    if (chunk.includes("\x00")) throw new Error("CSV 包含无效字符，请检查文件编码");
    for (let i = 0; i < chunk.length; i++) {
      const ch = chunk[i];
      if (afterCR && ch === "\n") { afterCR = false; continue; }
      afterCR = ch === "\r";
      if (ch === '"') quoted = !quoted;
      if (afterCR || ch === "\n") {
        line++;
        if (quoted) raw += "\n";
        else {
          if (endRecord()) return;
          start = line;
        }
      } else raw += ch;
      if (raw.length > 410000) throw new Error("第 " + start + " 行过长或引号未闭合");
    }
    progress?.(position + bytes.byteLength);
  }
  if (quoted) throw new Error("第 " + start + " 行引号未闭合");
  if (raw) endRecord();
}

export async function csvHeaders(file: File, signal: AbortSignal) {
  let headers: string[] = [];
  await scan(file, signal, cells => { headers = cells.map(s => s.trim()); return true; });
  const names = headers.map(h => h.toLowerCase());
  if (!headers.length || names.some(h => !h || h.length > 100 || /[\x00-\x1f]/.test(h)
    || [originalLine, "constructor", "__proto__", "prototype"].includes(h)) || new Set(names).size !== names.length)
    throw new Error("请检查表头是否为空、重复、过长或包含保留字段");
  return headers;
}

export async function splitLocalCsv(file: File, options: CsvOptions, signal: AbortSignal, progress?: (bytes: number) => void): Promise<CsvPlan> {
  const headers = await csvHeaders(file, signal), id = headers.indexOf(options.identity), amount = headers.indexOf(options.grossField);
  const orders = options.entity === "order_item";
  if (id < 0 || (orders && (amount < 0 || amount === id))) throw new Error("请明确选择唯一编码，订单还须选择独立的含税金额列");
  const head = encodeRow([originalLine, ...headers]);
  const maxRows = Math.min(20000, Math.floor(500000 / (headers.length + 1)));
  // Stay inside the server's 48 MiB normalized JSON budget even with long headers.
  const jsonOverhead = JSON.stringify(Object.fromEntries([originalLine, ...headers].map(h => [h, ""]))).length * 3 + 100;
  const seen = new Set<string>(), grouped = new Map<string, Group>(), packets: Packet[] = [];
  let total = 0, groups = 0, totalCents = BigInt(0), totalBytes = 0;
  let sheets: Blob[] = [], pieces: Uint8Array[] = [], bytes = 0, rows = 0, count = 0, cents = BigInt(0);
  function flushSheet() {
    if (!pieces.length) return;
    const chunk = new Uint8Array(pieces.reduce((len, part) => len + part.length, head.length));
    chunk.set(head);
    let pos = head.length;
    for (const piece of pieces) { chunk.set(piece, pos); pos += piece.length; }
    sheets.push(new Blob([chunk], { type: "text/csv" }));
    pieces = [];
  }
  function flushPacket() {
    flushSheet();
    if (!rows) return;
    packets.push({ sheets, rows, groups: count, gross: orders ? money(cents) : "" });
    if (packets.length > 100) throw new Error("数据较宽，预计超过 100 包，请按来源业务范围分开处理");
    sheets = []; bytes = 0; rows = 0; count = 0; cents = BigInt(0);
  }
  function fits(n: number, size: number) {
    return n <= maxRows && size + head.length * Math.ceil(n / DATA_IMPORT_MAX_SHEET_ROWS) <= 19 * MiB && 2 * size + jsonOverhead * n < 46 * MiB;
  }
  function add(group: Group) {
    if (!fits(rows + group.data.length, bytes + group.bytes)) flushPacket();
    if (!fits(group.data.length, group.bytes)) throw new Error("一张原单超出单包安全限制，不会拆单");
    for (const record of group.data) {
      pieces.push(record);
      if (pieces.length === DATA_IMPORT_MAX_SHEET_ROWS) flushSheet();
    }
    rows += group.data.length; bytes += group.bytes; cents += group.cents; count++; groups++;
  }
  let first = true;
  await scan(file, signal, (cells, line) => {
    if (first) { first = false; return false; }
    if (++total > MAX_ROWS) throw new Error("大 CSV 一次最多扫描 50 万条非空数据");
    if (cells.length > headers.length) throw new Error("第 " + line + " 行数据列多于表头");
    const key = cells[id]?.trim();
    if (!key || key.length > (orders ? 200 : 100) || /[\x00-\x1f]/.test(key)) throw new Error("第 " + line + " 行的来源编码为空、过长或包含控制字符");
    const encoded = encodeRow([String(line), ...cells]);
    totalBytes += encoded.length;
    if (totalBytes > 144 * MiB) throw new Error("标准化后的 CSV 超过 144 MiB，请分开处理");
    if (orders) {
      let gross: bigint;
      try { gross = csvCents(cells[amount] ?? ""); }
      catch { throw new Error("第 " + line + " 行含税金额须为非负十进制数，最多两位小数"); }
      totalCents += gross;
      let group = grouped.get(key);
      if (!group) { group = { data: [], bytes: 0, cents: BigInt(0) }; grouped.set(key, group); }
      group.data.push(encoded); group.bytes += encoded.length; group.cents += gross;
      if (group.data.length > 5000) throw new Error("第 " + line + " 行所属原单超过 5000 行，不会拆单");
    } else {
      const masterKey = key.toUpperCase();
      if (seen.has(masterKey)) throw new Error("第 " + line + " 行的档案编码在整份 CSV 内重复");
      seen.add(masterKey);
      add({ data: [encoded], bytes: encoded.length, cents: BigInt(0) });
    }
    return false;
  }, progress);
  if (!total) throw new Error("CSV 中没有数据行");
  for (const [key, group] of grouped) {
    if (groups % 10000 === 0) {
      signal.throwIfAborted();
      await new Promise(resolve => setTimeout(resolve, 0));
    }
    add(group);
    grouped.delete(key);
  }
  flushPacket();
  if (packets.reduce((n, p) => n + p.rows, 0) !== total || (orders && packets.reduce((n, p) => n + BigInt(p.gross.replace(".", "")), BigInt(0)) !== totalCents))
    throw new Error("拆分前后行数或金额不一致，未生成迁移任务");
  return { name: file.name, options, total, groups, gross: orders ? money(totalCents) : "", packets };
}

// Generate one package on demand. The normal ZIP request still has to pass
// every existing server-side archive, parser, company and workflow check.
export async function csvPacketForm(plan: CsvPlan, index: number, provider: string, version: string) {
  const JSZip = (await import("jszip")).default;
  const zip = new JSZip(), packet = plan.packets[index];
  for (const [i, sheet] of packet.sheets.entries()) {
    zip.file("segment-" + String(i + 1).padStart(2, "0") + ".csv", new Uint8Array(await sheet.arrayBuffer()));
  }
  const bytes = await zip.generateAsync({ type: "arraybuffer", compression: "STORE" });
  if (bytes.byteLength > 20 * MiB) throw new Error("生成的迁移包超出 20 MiB，未上传");
  const segment: CsvSegment = { ...plan.options, name: plan.name, part: index + 1, parts: plan.packets.length, rows: packet.rows,
    total: plan.total, gross: packet.gross, groups: packet.groups };
  const form = new FormData();
  form.set("provider", provider); form.set("version", version);
  form.set("segment", JSON.stringify(segment));
  form.set("file", new File([bytes], "segment-" + segment.part + ".zip", { type: "application/zip" }));
  return form;
}
