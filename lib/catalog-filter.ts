import type { PostgresDatabase } from "../db/postgres-compat";
import { AuthError } from "./auth";
import { catalogFields, customEntity, isFilterableField, type CatalogCriterion, type CatalogEntity } from "./catalog-filter-types";
import { assertOnlyKeys, boundedStringArray, optionalText, plainObject, readJsonRecord, requiredText } from "./enterprise-api-security";
import { batchSecretReader, encryptSecret } from "./secrets";
import { createHash } from "node:crypto";

type Binding = string | number;
type FilterQuery = { filters: CatalogCriterion[]; facet: string; keyword: string; signal: AbortSignal };
type Option = {value: string; label: string; count: number};
type Options = {options: Option[]; missing: number; hasMore: boolean};
type Selection = { clause: string; bindings: Binding[]; total?: number; choices?: Options };
type Field = { value: string; label: string; byId?: boolean };
export type Source = {
  entity: CatalogEntity; companyId: number; from: string; where: string; args: Binding[];
  order: string; offset: number; limit?: number;
};
const invalid = (message: string) => new AuthError(message, 400, "invalid_catalog_filter");
const optionLimit = 100;

// User-entered field names never become SQL. Native columns come exclusively from this registry.
function nativeFields(entity: CatalogEntity): Map<string,Field> {
  const prefix = entity === "products" ? "p." : "";
  const text = (sql:string):Field => ({value:`NULLIF(btrim(${sql}),'')`,label:sql});
  const fields = new Map<string,Field>([["name", text(prefix+"name")],["code",text(prefix+"code")]]);
  if (entity === "products") {
    fields.set("brand", { value:"p.brand_id", label:"b.name", byId:true });
    fields.set("category", { value:"p.category_id", label:"c.name", byId:true });
    for (const key of ["specification","model","unit"]) fields.set(key, text("p."+key));
    fields.set("taxRate", { value:"trim_scale(p.tax_rate)::text", label:"trim_scale(p.tax_rate*100)::text || '%'" });
  }
  if (entity === "categories") {
    fields.set("parent", {value:"parent_id",label:"(SELECT pc.name FROM product_categories pc WHERE pc.company_id=product_categories.company_id AND pc.id=product_categories.parent_id)",byId:true});
  }
  if (entity === "suppliers") {
    fields.set("purchasingDepartment", text("purchasing_department"));
    fields.set("purchaserName", text("purchaser_name"));
    fields.set("settlementMethod", text("settlement_method"));
  }
  return fields;
}

export async function readFilterRequest(request: Request): Promise<FilterQuery> {
  const maxBytes = 256 * 1024;
  if (Number(request.headers.get("content-length")) > maxBytes) throw invalid("筛选条件过长，请减少选项");
  const raw = await request.text();
  if (Buffer.byteLength(raw) > maxBytes) throw invalid("筛选条件过长，请减少选项");
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { throw invalid("无法读取筛选条件"); }
  const input = plainObject(parsed);
  assertOnlyKeys(input, ["filters","facet","keyword"]);
  if (!Array.isArray(input.filters) || input.filters.length > 12) throw invalid("最多同时筛选 12 个字段");
  const keys = new Set<string>();
  const filters = input.filters.map(item => {
    const row = plainObject(item);
    assertOnlyKeys(row, ["key","values","empty"]);
    const key = requiredText(row.key, "筛选字段", 110);
    if (keys.has(key)) throw invalid("同一个字段请在一组内多选");
    keys.add(key);
    if (row.empty !== undefined && typeof row.empty !== "boolean") throw invalid("空值条件无效");
    const values = boundedStringArray(row.values, "筛选值", 100, 10000);
    if (values.some(v=>v.includes("\0")) || (!values.length && !row.empty)) throw invalid("请选择筛选值");
    return {key,values,empty:row.empty===true};
  });
  const keyword = optionalText(input.keyword, "选项搜索", 160);
  if (keyword.includes("\0")) throw invalid("选项搜索无效");
  return {filters,facet:optionalText(input.facet,"筛选字段",110),keyword,signal:request.signal};
}

async function validateFields(db:PostgresDatabase, source:Source, query:FilterQuery) {
  const {companyId,entity} = source;
  const keys = new Set(query.filters.map(f=>f.key));
  if (query.facet) keys.add(query.facet);
  for (const {key} of catalogFields[entity]) keys.delete(key);
  const types = new Map<string,string>();
  if (keys.size) {
    const defs = await db.prepare(`SELECT field_key,label,data_type FROM custom_field_definitions
      WHERE company_id=? AND entity_type=? AND status='active'`)
      .bind(companyId,customEntity[entity]).all<{field_key:string;label:string;data_type:string}>();
    for (const {field_key,label,data_type} of defs.results) {
      if (isFilterableField(field_key,label) && keys.delete("custom:"+field_key)) types.set("custom:"+field_key,data_type);
    }
    if (keys.size) throw invalid("字段已归档或不可筛选，请清除相应条件");
  }
  return types;
}

export async function selectCatalog(db:PostgresDatabase, source:Source, query:FilterQuery):Promise<Selection> {
  const types = await validateFields(db,source,query);
  const native = nativeFields(source.entity);
  const facet = native.get(query.facet);
  const criteria = query.filters.filter(f=>f.key !== query.facet);
  const custom: {key:string;values:Set<string>;empty:boolean}[] = [];
  let clause = "";
  const bindings: Binding[] = [];
  for (const condition of criteria) {
    const field = native.get(condition.key);
    if (!field) {
      custom.push({key:condition.key.slice(7),values:new Set(condition.values),empty:condition.empty});
      continue;
    }
    const terms = [];
    if (condition.empty) terms.push(field.value+" IS NULL");
    if (condition.values.length) {
      terms.push(`${field.value} IN (${condition.values.map(()=>"?").join(",")})`);
      for (const value of condition.values) {
        if (field.byId && (!/^[1-9]\d{0,9}$/.test(value) || Number(value)>2147483647)) throw invalid("筛选项编号无效");
        bindings.push(field.byId ? Number(value) : value);
      }
    }
    clause += " AND (" + terms.join(" OR ") + ")";
  }
  const selection = {clause,bindings};
  if (!query.facet && !custom.length) return selection;
  const base = ` FROM ${source.from} WHERE ${source.where}${clause}`;
  const args = [...source.args,...bindings];
  if (facet && !custom.length) {
    // Option counts use the full authorised result, never a single page.
    const rows = await db.prepare(`WITH grouped AS (
      SELECT ${facet.value}::text AS value, min((${facet.label})::text) AS label, count(*) AS hits
      ${base} GROUP BY 1
    ) SELECT value,label,hits FROM grouped WHERE value IS NULL OR strpos(lower(label),lower(?))>0
      ORDER BY (value IS NULL) DESC, (lower(label)=lower(?)) DESC, label, value LIMIT 102`)
      .bind(...args,query.keyword,query.keyword).all<{value:string|null;label:string;hits:string}>();
    const options = rows.results.flatMap(row=>row.value===null ? [] : [{value:row.value,label:row.label||row.value,count:Number(row.hits)}]);
    return {...selection,choices:{options:options.slice(0,optionLimit),hasMore:options.length>optionLimit,missing:Number(rows.results.find(r=>r.value===null)?.hits??0)}};
  }

  // Encrypted custom values cannot be filtered by PostgreSQL directly. Only fetch
  // candidate ids and the required fields, in batches inside one read-only snapshot.
  const prefix = source.entity === "products" ? "p." : "";
  const extra = facet ? `, (${facet.value})::text AS option_value, (${facet.label})::text AS option_label` : "";
  await db.prepare(`DECLARE catalog_scan NO SCROLL CURSOR FOR
    SELECT ${prefix}id,${prefix}custom_values${extra}${base} ORDER BY ${source.order}`).bind(...args).run();
  const decrypt = await batchSecretReader();
  const keys = [...types.keys()].map(k=>k.slice(7)).sort();
  const scope = JSON.stringify([source.companyId,source.entity,keys]);
  const ids: number[] = [];
  const counts = new Map<string,Option>();
  let missing = 0, total = 0, hasMore = false;
  const keyword = query.keyword.toLowerCase();
  const facetKey = query.facet.slice(7);
  const bool = types.get(query.facet) === "boolean";
  type Candidate = {id:number;custom_values:unknown;option_value:string|null;option_label:string|null};
  while (true) {
    query.signal.throwIfAborted();
    const {results} = await db.prepare("FETCH FORWARD 512 FROM catalog_scan").all<Candidate>();
    if (!results.length) break;
    const records = await projectBatch(results,scope,keys,decrypt);
    for (let i=0; i<results.length; i++) {
      const row = results[i], values = records[i];
      if (!custom.every(condition=>{
        const cells = fieldValues(values,condition.key);
        return cells.length ? cells.some(v=>condition.values.has(v)) : condition.empty;
      })) continue;
      if (!query.facet) {
        if (total >= source.offset && (source.limit===undefined || ids.length<source.limit)) ids.push(row.id);
        total++;
        continue;
      }
      const valuesHere = facet ? (row.option_value===null ? [] : [row.option_value]) : fieldValues(values,facetKey);
      if (!valuesHere.length) missing++;
      for (const value of valuesHere) {
        const label = facet ? (row.option_label || value) : bool ? (value==="true" ? "是" : "否") : value;
        const lowered = label.toLowerCase();
        if (!lowered.includes(keyword)) continue;
        const existing = counts.get(value);
        if (existing) existing.count++;
        else if (counts.size < optionLimit || (lowered===keyword && counts.size===optionLimit)) {
          counts.set(value,{value,label,count:1});
        } else hasMore = true;
      }
    }
  }
  await db.prepare("CLOSE catalog_scan").run();
  if (query.facet) {
    const options = [...counts.values()].sort((a,b)=>
      Number(b.label.toLowerCase()===keyword)-Number(a.label.toLowerCase()===keyword) || a.label.localeCompare(b.label,"zh-CN"));
    return {...selection,choices:{options:options.slice(0,optionLimit),missing,hasMore:hasMore||options.length>optionLimit}};
  }
  // Only hydrate the matched page. A single array parameter also works for unpaged reference lists.
  return {clause:` AND ${prefix}id=ANY(?::integer[])`,bindings:["{"+ids.join(",")+"}"],total};
}

// Project only the requested columns. A short-lived, bounded in-process cache
// stores encrypted batches, never plaintext. Recheck permissions and re-read
// candidate rows in every snapshot. Any change to a value, order or field list
// changes the cache key; a deleted or reassigned record cannot leak back in.
const projections = new Map<string,{payload:string;expires:number}>();
let cachedBytes = 0;
const cacheLimit = 12 * 1024 * 1024;
function dropProjection(key:string) {
  const old = projections.get(key);
  if (old) { cachedBytes -= old.payload.length; projections.delete(key); }
}

async function projectBatch(
  rows:{custom_values:unknown}[], scope:string, keys:string[], decrypt:Awaited<ReturnType<typeof batchSecretReader>>,
):Promise<Record<string,unknown>[]> {
  if (rows.length<64) return Promise.all(rows.map(row=>readJsonRecord(row.custom_values,decrypt)));
  const fingerprint = createHash("sha256").update(scope).update(JSON.stringify(rows.map(row=>row.custom_values))).digest("hex");
  const entry = projections.get(fingerprint);
  if (entry && entry.expires>Date.now()) {
    return JSON.parse(await decrypt(entry.payload));
  }
  const projected = await Promise.all(rows.map(async row=>{
    const values = await readJsonRecord(row.custom_values,decrypt);
    return Object.fromEntries(keys.filter(key=>Object.hasOwn(values,key)).map(key=>[key,values[key]]));
  }));
  const data = JSON.stringify(projected);
  if (data.length>64000) return projected;
  const payload = await encryptSecret(data);
  dropProjection(fingerprint);
  while (cachedBytes + payload.length > cacheLimit || projections.size>=2048) {
    const oldest = projections.keys().next().value;
    if (!oldest) break;
    dropProjection(oldest);
  }
  projections.set(fingerprint,{payload,expires:Date.now()+90000});
  cachedBytes += payload.length;
  return projected;
}

function fieldValues(record:Record<string,unknown>,key:string) {
  if (!Object.hasOwn(record,key)) return [];
  const value = record[key];
  if (Array.isArray(value)) return [...new Set(value.filter(v=>typeof v==="string").map(v=>v.trim()).filter(Boolean))] as string[];
  if (value == null || typeof value==="object") return [];
  const text = String(value).trim();
  return text ? [text] : [];
}
