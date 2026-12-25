import { createHash } from "node:crypto";
import { crc32 } from "node:zlib";
import JSZip from "jszip";
import { parseDataImportFile, DATA_IMPORT_MAX_BYTES, type ParsedImportSheet } from "./data-import-parser";
import { normalizeCalendarDate } from "./business-date";
import { assertOnlyKeys, plainObject } from "./enterprise-api-security";
import { defaultExternalKey, fault, key, mapValues, text, type Row } from "./migration-workspace-model";
import { dates, entities, fields, orderStatuses, originalLine, phases, requiredFields, suggestEntity, suggestField, targets,
  type Config, type CsvKind, type CsvSegment, type Entity, type Manifest, type Phase, type SheetRule, type SourceSheet, type StatusRule } from "./growth-migration-config";
import { csvCents } from "./growth-migration-csv";

export type SourceFile = { name: string; bytes: Buffer };
export type InputRow = { sheet: number; row: number; values: Row };
export type Chunk = { phase: Phase; records: InputRow[] };
export const hashBytes = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
const MAX_ROWS = 20000;
const MAX_SHEETS = 40;
const MAX_FILES = 20;
const badName = (s: string) => !s.trim() || s !== s.trim() || s.length > 160 || /[\\:\x00-\x1f\ufffd]/u.test(s)
  || s.split("/").some(part => !part || part === "." || part === "..");
const fileFormat = /\.(xlsx|json|csv)$/i;

// Never extract to a user-supplied path. Reject ambiguous entries before JSZip
// has a chance to replace duplicate names or silently simplify "../" segments.
async function unpackArchive(bytes: Buffer): Promise<SourceFile[]> {
  const end = bytes.lastIndexOf(Buffer.from([80, 75, 5, 6]));
  if (end < 0 || end + 22 > bytes.length || end + 22 + bytes.readUInt16LE(end + 20) !== bytes.length
    || bytes.readUInt32LE(end + 4) !== 0) throw fault("仅支持普通单卷 ZIP");
  const count = bytes.readUInt16LE(end + 10);
  if (count === 0 || count > 64 || count !== bytes.readUInt16LE(end + 8)) throw fault("ZIP 文件和目录合计须为 1～64 项");
  const expected = new Map<string, { size: number; crc: number }>(), names = new Set<string>();
  let offset = bytes.readUInt32LE(end + 16), total = 0;
  for (let i = 0; i < count; i++) {
    if (offset + 46 > end || bytes.readUInt32LE(offset) !== 0x02014b50 || (bytes.readUInt16LE(offset + 8) & 1)) throw fault("ZIP 目录损坏或存在加密文件");
    const size = bytes.readUInt32LE(offset + 24), length = bytes.readUInt16LE(offset + 28);
    const name = bytes.toString("utf8", offset + 46, offset + 46 + length), normalized = name.normalize("NFC").toLowerCase();
    const folder = name.endsWith("/");
    if (badName(folder ? name.slice(0, -1) : name) || names.has(normalized) || (bytes.readUInt16LE(offset + 40) & 0xf000) === 0xa000)
      throw fault("ZIP 文件名重复、编码不明、包含链接或不安全路径");
    names.add(normalized);
    if (!folder) {
      if (!fileFormat.test(name)) throw fault("ZIP 内只可放 CSV、JSON 或 XLSX，不能嵌套压缩包或其他文件");
      total += size;
      if (!size || total > DATA_IMPORT_MAX_BYTES || expected.size >= MAX_FILES) throw fault("ZIP 限 20 个非空文件，展开后合计不超过 20 MiB");
      expected.set(name, { size, crc: bytes.readUInt32LE(offset + 16) });
    } else if (size) throw fault("ZIP 目录项无效");
    offset += 46 + length + bytes.readUInt16LE(offset + 30) + bytes.readUInt16LE(offset + 32);
  }
  if (offset !== end || !expected.size) throw fault("ZIP 缺少可识别的数据文件");
  const zip = await JSZip.loadAsync(bytes, { createFolders: false });
  if (Object.keys(zip.files).length !== count) throw fault("ZIP 文件目录不一致");
  const output: SourceFile[] = [];
  for (const [name, descriptor] of expected) {
    const entry = zip.file(name);
    if (!entry || entry.unsafeOriginalName !== name) throw fault("ZIP 文件路径未经确认");
    const chunks: Buffer[] = [];
    let actual = 0;
    await new Promise<void>((resolve, reject) => {
      const stream = entry.nodeStream("nodebuffer");
      stream.on("error", reject);
      stream.on("end", resolve);
      stream.on("data", (chunk: Buffer) => {
        actual += chunk.length;
        if (actual > descriptor.size) {
          stream.pause();
          reject(fault("ZIP 实际解压字节数异常"));
          return;
        }
        chunks.push(chunk);
      });
    });
    const data = Buffer.concat(chunks);
    if (actual !== descriptor.size || crc32(data) !== descriptor.crc) throw fault("ZIP 文件校验未通过");
    output.push({ name, bytes: data });
  }
  return output;
}

export async function readPackage(file: SourceFile) {
  if (badName(file.name) || file.name.includes("/") || !file.bytes.length || file.bytes.length > DATA_IMPORT_MAX_BYTES)
    throw fault("请选择不超过 20 MiB 的本地文件");
  if (fileFormat.test(file.name)) return [file];
  if (!/\.zip$/i.test(file.name)) throw fault("请选择 ZIP、XLSX、CSV 或 JSON");
  try { return await unpackArchive(file.bytes); }
  catch (error) {
    if (error instanceof Error && error.name === "MigrationV2Error") throw error;
    throw fault("请检查 ZIP 是否损坏、加密或包含不支持的压缩格式");
  }
}

export async function parsePackage(files: SourceFile[]) {
  const manifest: Manifest = { sheets: [], files: [], warnings: [], count: 0 }, data: ParsedImportSheet[] = [];
  let cells = 0;
  for (const [file, { name, bytes }] of files.entries()) {
    const workbook = await parseDataImportFile({ name, type: "", buffer: bytes });
    manifest.files.push({ name, documentId: "", hash: hashBytes(bytes), size: bytes.length });
    manifest.warnings.push(...workbook.warnings.slice(0, 4).map(w => name + " · " + w.slice(0, 200)));
    for (const sheet of workbook.sheets) {
      const count = sheet.rows.length;
      cells += count * sheet.headers.length;
      manifest.count += count;
      if (cells > 500000 || manifest.count > MAX_ROWS || data.length >= MAX_SHEETS) throw fault("整包最多 40 张表、2 万行及 50 万个单元格，请按完整原单分包");
      if (sheet.name.length > 160 || sheet.headers.some(h => h.length > 100 || /[\x00-\x1f]/.test(h)) || /[\x00-\x1f]/.test(sheet.name))
        throw fault("表名限 160 字，列名限 100 字，均不可含控制字符");
      const key = JSON.stringify([name, sheet.name]);
      manifest.sheets.push({ key, file, name: sheet.name, headers: sheet.headers, count, excelDateSystem: workbook.excelDateSystem });
      data.push(sheet);
    }
  }
  return { manifest, data };
}

export function verifyCsvSegment(input: unknown, manifest: Manifest, data: ParsedImportSheet[]) {
  const raw = plainObject(input);
  assertOnlyKeys(raw, ["name","part","parts","rows","total","entity","identity","grossField","gross","groups"]);
  const { name, entity, identity, grossField } = raw;
  const orders = entity === "order_item", columns = manifest.sheets[0].headers;
  if (typeof name !== "string" || badName(name) || name.includes("/") || !/\.csv$/i.test(name)
    || !["customer_group","customer","product","order_item"].includes(String(entity)) || typeof entity !== "string"
    || typeof identity !== "string" || !columns.includes(identity) || identity === originalLine
    || typeof grossField !== "string" || (orders ? !columns.includes(grossField) || grossField === originalLine || grossField === identity : !!grossField)
    || columns[0] !== originalLine || manifest.files.length !== data.length || manifest.files.some(f => !/\.csv$/i.test(f.name))
    || manifest.sheets.some(s => JSON.stringify(s.headers) !== JSON.stringify(columns))) throw fault("大 CSV 分表的表头、类型或核对列无效");
  const parts = Number(raw.parts), part = Number(raw.part), total = Number(raw.total);
  if (![part,parts,total].every(Number.isSafeInteger) || part < 1 || part > parts || parts > 100 || total > 500000
    || total < manifest.count || raw.rows !== manifest.count || (parts === 1 && total !== manifest.count))
    throw fault("大 CSV 的来源行数或分包编号无效");
  let cents = BigInt(0);
  const groups = new Set<string>(), seen = new Set<number>();
  for (const sheet of data) {
    for (const row of sheet.rows) {
      const line = Number(row.values[originalLine]), code = text(row.values[identity]);
      if (!Number.isSafeInteger(line) || line < 2 || line > 2147483647 || seen.has(line) || !code || code.length > (orders ? 200 : 100)
        || /[\x00-\x1f]/.test(code)) throw fault("分表内的原始行号或来源键不正确");
      seen.add(line);
      groups.add(orders ? code : key(code));
      if (orders) {
        try { cents += csvCents(text(row.values[grossField])); }
        catch { throw fault("第 " + line + " 行含税金额无效"); }
      }
    }
  }
  const gross = orders ? String(cents / BigInt(100)) + "." + String(cents % BigInt(100)).padStart(2, "0") : "";
  if (gross !== raw.gross || groups.size !== raw.groups || (!orders && groups.size !== manifest.count))
    throw fault("分包来源键数量或金额与本机核对结果不符");
  const segment: CsvSegment = { name, entity: entity as CsvKind, identity, grossField, gross, groups: groups.size, part, parts, rows: manifest.count, total };
  manifest.segment = segment;
  for (const sheet of manifest.sheets) sheet.key = JSON.stringify(["large-csv", entity, identity, grossField]);
}

export function draftMapping(manifest: Manifest, previous?: Config) {
  const changes: string[][] = [];
  const signature = (columns: string[]) => JSON.stringify([...columns].sort());
  const matched = new Set<string>();
  const rules = manifest.sheets.map(sheet => {
    const exact = previous?.rules.find(rule => rule.key === sheet.key);
    const headers = signature(sheet.headers);
    const matches = previous?.rules.filter(rule => signature(Object.keys(rule.mapping)) === headers) ?? [];
    const suggested = suggestEntity(sheet.name, sheet.headers);
    // Date-stamped exports often have new names. Only reuse a bijective header
    // signature; a second sheet with the same columns forces manual review.
    const renamed = !exact && matches.length === 1
      && !manifest.sheets.some(item => item.key === matches[0].key)
      && manifest.sheets.filter(item => signature(item.headers) === headers).length === 1
      && (!suggested || suggested === matches[0].entity) ? matches[0] : undefined;
    const known = exact ?? renamed;
    if (known) matched.add(sheet.key);
    const segment = manifest.segment;
    const entity = segment?.entity || known?.entity || suggestEntity(sheet.name, sheet.headers);
    const added = sheet.headers.filter(h => !known || !Object.hasOwn(known.mapping, h));
    const removed = Object.keys(known?.mapping ?? {}).filter(h => !sheet.headers.includes(h));
    changes.push([...(renamed ? ["文件或工作表更名，请确认表头对应同一业务"] : known ? [] : ["新表"]),
      ...added.map(h => "新增 " + h), ...removed.map(h => "缺少 " + h)]);
    const mapping = Object.fromEntries(sheet.headers.map(h => [h, known && Object.hasOwn(known.mapping, h) ? known.mapping[h] : suggestField(entity, h)]));
    if (segment) {
      const identity = segment.entity === "order_item" ? "externalOrderKey" : "code";
      for (const h of sheet.headers) if (mapping[h] === identity || (segment.grossField && mapping[h] === "amountIncludingTax")) mapping[h] = "";
      mapping[originalLine] = "-";
      mapping[segment.identity] = identity;
      if (segment.grossField) mapping[segment.grossField] = "amountIncludingTax";
    }
    return { key: sheet.key, entity, date: known?.date ?? "", mapping };
  });
  const orderRules = rules.filter(r => r.entity === "order" || r.entity === "order_item");
  const knownOrderLayout = orderRules.length && orderRules.every(r => matched.has(r.key));
  const prior = knownOrderLayout ? previous : undefined;
  const config: Config = { rules, statuses: prior?.statuses ?? [], relation: prior?.relation ?? "", currency: prior?.currency ?? "", priceBasis: prior?.priceBasis ?? "", reuseLinked: previous?.reuseLinked ?? false };
  return { config, changes };
}

export function checkMapping(input: unknown, manifest: Manifest): Config {
  const body = plainObject(input);
  assertOnlyKeys(body, ["rules", "statuses", "relation", "currency", "priceBasis", "reuseLinked"]);
  if (!Array.isArray(body.rules) || body.rules.length !== manifest.sheets.length || typeof body.reuseLinked !== "boolean")
    throw fault("请逐表确认全部字段与复用选项");
  const rules = body.rules.map((raw, i): SheetRule => {
    const r = plainObject(raw), sheet = manifest.sheets[i], entity = r.entity as Entity, mapping = plainObject(r.mapping);
    assertOnlyKeys(r, ["key", "entity", "mapping", "date"]);
    if (r.key !== sheet.key || typeof entity !== "string" || !Object.hasOwn(entities, entity)) throw fault(sheet.name + " 请选择正确的数据类型");
    const seen = new Set<string>();
    if (Object.keys(mapping).length !== sheet.headers.length) throw fault(sheet.name + " 存在未确认的列");
    for (const h of sheet.headers) {
      const field = mapping[h];
      if (!Object.hasOwn(mapping, h) || typeof field !== "string" || (field !== "-" && (!targets[entity].includes(field) || seen.has(field))))
        throw fault(sheet.name + " 的「" + h + "」未映射、目标重复或无效。无需迁移的列请选忽略");
      if (entity === "order" || entity === "order_item") {
        if ((/^(currency|币种)$/i.test(h) && field !== "currency") || (/^(priceBasis|单价口径|是否含税)$/i.test(h) && field !== "priceBasis"))
          throw fault("请保留币种和税价口径列，用于校验来源");
        if ((field === "unitPrice" || field === "amountIncludingTax") && /未税|不含税|税前|excluding.?tax/i.test(h))
          throw fault("来源标明未税，不能按含税价格或金额入库");
      }
      seen.add(field);
    }
    const missing = requiredFields[entity].filter(k => !seen.has(k));
    if (missing.length) throw fault(sheet.name + " 缺少 " + missing.map(k => fields[k]).join("、"));
    if (entity === "order" || entity === "order_item") {
      if (!seen.has("externalOrderKey") && !seen.has("orderNumber")) throw fault(sheet.name + " 缺少来源订单键或原单号");
      if (entity === "order_item" && !seen.has("externalLineKey") && !seen.has("lineNumber")) throw fault("明细需要稳定的来源明细键或行号");
    }
    const date = seen.has("orderDate") ? r.date : "";
    if (seen.has("orderDate") && (typeof date !== "string" || !Object.hasOwn(dates, date) || (date === "excel" && !sheet.excelDateSystem)))
      throw fault(sheet.name + " 请明确日期顺序。Excel 序号只适用于原工作簿");
    return { key: sheet.key, entity, mapping: mapping as Record<string, string>, date: date as SheetRule["date"] };
  });
  const header = rules.some(r => r.entity === "order"), detail = rules.some(r => r.entity === "order_item");
  if (manifest.segment) {
    const source = manifest.segment;
    for (const rule of rules) {
      if (rule.entity !== source.entity || rule.date !== rules[0].date || rule.mapping[originalLine] !== "-"
        || rule.mapping[source.identity] !== (detail ? "externalOrderKey" : "code")
        || (detail && rule.mapping[source.grossField] !== "amountIncludingTax")
        || Object.keys(rule.mapping).some(h => rule.mapping[h] !== rules[0].mapping[h]))
        throw fault("大 CSV 的归组列、金额列及同一包的字段定义必须保持一致");
    }
  }
  if (header || detail) {
    if (!detail || body.relation !== (header ? "joined" : "flat")) throw fault("请确认订单头与明细是否按来源订单键关联。单独订单头不能入库");
    if (body.currency !== "CNY" || body.priceBasis !== "tax_inclusive") throw fault("须确认人民币与含税单价，不自动换算");
  }
  const statusKeys = new Set<string>();
  const inputStatuses = body.statuses ?? [];
  if (!Array.isArray(inputStatuses) || inputStatuses.length > 80) throw fault("每个模板最多保存 80 个状态值");
  const statuses = inputStatuses.map((item): StatusRule => {
    const pair = plainObject(item), field = pair.field as StatusRule["field"];
    assertOnlyKeys(pair, ["field", "source", "target"]);
    if (typeof field !== "string" || !Object.hasOwn(orderStatuses, field) || typeof pair.source !== "string" || !pair.source.trim()
      || pair.source.length > 40 || /[\x00-\x1f]/.test(pair.source) || typeof pair.target !== "string" || !Object.hasOwn(orderStatuses[field], pair.target))
      throw fault("请检查来源状态及对应的目标状态");
    const source = pair.source.trim(), identity = JSON.stringify([field, source]);
    if (statusKeys.has(identity) || Object.hasOwn(orderStatuses[field], source)) throw fault("来源状态重复或已是标准值，不允许重复转换");
    statusKeys.add(identity);
    return { field, source, target: pair.target };
  });
  return { rules, statuses: detail ? statuses : [], reuseLinked: body.reuseLinked, relation: header ? "joined" : detail ? "flat" : "", priceBasis: detail ? "tax_inclusive" : "", currency: detail ? "CNY" : "" };
}

function mappedDate(raw: unknown, date: SheetRule["date"], sheet: SourceSheet) {
  const s = text(raw);
  if (!s) return "";
  if (date === "ymd") return normalizeCalendarDate(s);
  if (date === "excel") {
    if (typeof raw === "number" && Number.isInteger(raw) && raw >= 0 && raw < 3000000 && !(sheet.excelDateSystem === "1900" && raw <= 60))
      return normalizeCalendarDate(raw, { excelDateSystem: sheet.excelDateSystem });
    return /^\d{4}-\d\d-\d\dT/.test(s) ? normalizeCalendarDate(s) : "";
  }
  const m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(s);
  return m ? normalizeCalendarDate([m[3], date === "dmy" ? m[2] : m[1], date === "dmy" ? m[1] : m[2]].join("-")) : "";
}

export function mappedRecord(input: InputRow, manifest: Manifest, config: Config) {
  const rule = config.rules[input.sheet], entity = rule.entity as Entity, sheet = manifest.sheets[input.sheet];
  const mapping = Object.fromEntries(Object.entries(rule.mapping).map(([h, target]) => [h, target === "-" ? null : target]));
  const { normalized } = mapValues(input.values, mapping);
  if (entity === "order" || entity === "order_item") {
    for (const item of config.statuses ?? []) {
      if (text(normalized[item.field]) === item.source) normalized[item.field] = item.target;
    }
  }
  if (text(normalized.orderDate)) {
    const value = mappedDate(normalized.orderDate, rule.date, sheet);
    if (!value) throw fault(sheet.name + " 第 " + input.row + " 行日期不符合已确认格式");
    normalized.orderDate = value;
  }
  const externalKey = defaultExternalKey(entity, normalized);
  return { entity, mapping, normalized, externalKey, sheet };
}

export function planBatches(data: ParsedImportSheet[], manifest: Manifest, config: Config) {
  const buckets = new Map<Phase, InputRow[]>(), orders = new Map<string, InputRow[]>();
  const identities = new Set<string>(), customerTax = new Set<string>();
  let bytes = 0;
  data.forEach((sheet, i) => {
    for (const row of sheet.rows) {
      const input = { sheet: i, row: manifest.segment ? Number(row.values[originalLine]) : row.rowNumber, values: row.values };
      bytes += Buffer.byteLength(JSON.stringify(input));
      if (bytes > 48 * 1024 * 1024) throw fault("解析后数据超过 48 MiB，请拆包");
      const { entity, externalKey, normalized } = mappedRecord(input, manifest, config);
      const where = (manifest.segment?.name || sheet.name) + " 第 " + input.row + " 行";
      if (entity === "order" || entity === "order_item") {
        const id = text(normalized.externalOrderKey) || text(normalized.orderNumber);
        if (!id || !externalKey) throw fault(where + " 缺少来源单据或明细键");
        if (!orders.has(id)) orders.set(id, []);
        orders.get(id)!.push(input);
      } else {
        const id = JSON.stringify([entity, key(externalKey)]);
        if (externalKey && identities.has(id)) throw fault(where + " 的档案编码在包内重复，请核对，不自动合并");
        identities.add(id);
        if (entity === "customer" && normalized.taxNumber) {
          const taxId = key(normalized.taxNumber);
          if (customerTax.has(taxId)) throw fault(where + " 的客户税号在包内重复");
          customerTax.add(taxId);
        }
        if (!buckets.has(entity)) buckets.set(entity, []);
        buckets.get(entity)!.push(input);
      }
    }
  });
  const chunks: Chunk[] = [];
  for (const phase of Object.keys(phases) as Phase[]) {
    const records = buckets.get(phase) || [];
    for (let i = 0; i < records.length; i += 500) chunks.push({ phase, records: records.slice(i, i + 500) });
  }
  let count = 0, records: InputRow[] = [];
  for (const lines of orders.values()) {
    if (lines.length > 5000) throw fault("单张原单超过 5000 行，不能拆散原单");
    if (config.relation === "joined" && lines.filter(item => config.rules[item.sheet].entity === "order").length !== 1)
      throw fault(manifest.sheets[lines[0].sheet].name + " 第 " + lines[0].row + " 行未匹配唯一订单头，请核对来源订单键");
    if (count === 20 || records.length + lines.length > 5000) {
      chunks.push({ phase: "orders", records });
      count = 0; records = [];
    }
    records.push(...lines); count++;
  }
  if (records.length) chunks.push({ phase: "orders", records });
  return chunks;
}
