import { execFile } from "node:child_process";
import path from "node:path";
import { key, type Prepared } from "./migration-workspace-model";

// Protocol v1. Only identifiers cross the pipe, never documents, credentials,
// names, company records, database IDs or arbitrary customer-defined fields.
type Dependency = [entity: string, ref: string, scope: string];
type Input = [entity: string, external: string, code: string, customer: string, tax: string, deps: Dependency[]];
type Hit = [flags: number, dependencies: number[]];
export const DUPLICATE = { source: 1, code: 2, tax: 4 } as const;
const MAX_BYTES = 32 * 1024 * 1024;
// At the standard single-sheet limit prefer a separate process for indexing.
// Below that limit the startup and pipe cost outweigh the short in-process work.
const MIN_BATCH = 2_000;
const MAX_CHILDREN = 2;
let inFlight = 0;
let retryAfter = 0;

function inputs(active: Prepared[]): Input[] {
  return active.map(p => [
    p.entity, key(p.externalKey), key(p.normalized[p.entity === "employee" ? "employeeCode" : "code"]),
    key(p.normalized.customerCode), key(p.normalized.taxNumber),
    p.dependencies.map(dep => [dep.entity, key(dep.key), key(dep.scope)]),
  ]);
}

// One-based positions, zero for absent, negative first position for ambiguous.
// JSON tuple encoding is injective even for imported delimiters and Unicode.
function indexed(rows: Input[]): Hit[] {
  const first = new Map<string, number>(), links = new Map<string, number>();
  const out: Hit[] = rows.map(() => [0, []]);
  rows.forEach(([type, ext, code, scope, tax], i) => {
    function mark(bit: number, ...fields: string[]) {
      const k = JSON.stringify([bit, type, ...fields]), earlier = first.get(k);
      if (earlier === undefined) first.set(k, i);
      else { out[earlier][0] |= bit; out[i][0] |= bit; }
    }
    mark(DUPLICATE.source, ext);
    mark(DUPLICATE.code, code, type === "customer_org_unit" ? scope : "");
    if (tax) mark(DUPLICATE.tax, tax);
    function link(ref: string, customer: string) {
      const k = JSON.stringify([type, ref, customer]), pos = links.get(k);
      links.set(k, pos === undefined ? i + 1 : -Math.abs(pos));
    }
    for (const ref of ext === code ? [code] : [ext, code]) {
      link(ref, "");
      if (scope) link(ref, scope);
    }
  });
  rows.forEach((row, i) => { out[i][1] = row[5].map(dep => links.get(JSON.stringify(dep)) ?? 0); });
  return out;
}

function nativeIndex(input: string): Promise<string> {
  const executable = path.resolve(process.cwd(), "native", "bin",
    process.platform === "win32" ? "zhixu-data.exe" : "zhixu-data");
  return new Promise((resolve, reject) => {
    const child = execFile(executable, [], {
      windowsHide: true, timeout: 3_000, killSignal: "SIGKILL", maxBuffer: 512 * 1024,
      encoding: "utf8", env: { NODE_ENV: process.env.NODE_ENV, SystemRoot: process.env.SystemRoot },
    }, (error, output) => error ? reject(new Error("engine unavailable")) : resolve(output));
    // An early rejection/timeout can close stdin while Node is still writing.
    child.stdin?.on("error", () => child.kill());
    child.stdin?.end(input);
  });
}

function checkedOutput(raw: string, rows: Input[]): Hit[] {
  const result = JSON.parse(raw);
  if (result?.v !== 1 || !Array.isArray(result.rows) || result.rows.length !== rows.length) throw new Error("invalid engine response");
  for (const [i, hit] of result.rows.entries()) {
    if (!Array.isArray(hit) || hit.length !== 2 || !Number.isInteger(hit[0]) || hit[0] < 0 || hit[0] > 7 ||
        !Array.isArray(hit[1]) || hit[1].length !== rows[i][5].length) throw new Error("invalid engine row");
    for (const [j, value] of hit[1].entries()) {
      if (!Number.isInteger(value) || Math.abs(value) > rows.length) throw new Error("invalid engine reference");
      if (value === 0) continue;
      const [type, ref, scope] = rows[i][5][j], [owner, ext, code, customer] = rows[Math.abs(value) - 1];
      if (owner !== type || (ref !== ext && ref !== code) || (scope && customer !== scope)) throw new Error("mismatched engine reference");
    }
  }
  return result.rows;
}

export async function migrationIndex(active: Prepared[], selectedCount: number, mode = process.env.ZHIXU_MIGRATION_ENGINE ?? "auto") {
  const rows = inputs(active);
  const pack = (engine: "rust" | "js", hits: Hit[]) => ({
    engine, byId: new Map(active.map((p, i) => [p.id, hits[i]])),
  });
  // Single-record edits and small batches avoid paying Windows process startup.
  const useNative = mode === "rust" || (mode === "auto" && selectedCount >= MIN_BATCH && Date.now() >= retryAfter);
  if (useNative && rows.length && rows.length <= 5000 && inFlight < MAX_CHILDREN) {
    const message = JSON.stringify({ v: 1, rows });
    if (Buffer.byteLength(message) <= MAX_BYTES) {
      inFlight++;
      try {
        return pack("rust", checkedOutput(await nativeIndex(message), rows));
      } catch {
        // Never print input, identifiers or native output. Limit crash loops.
        if (Date.now() >= retryAfter) console.warn("[migration] Rust 预检不可用，已切换至内置索引。");
        retryAfter = Date.now() + 60_000;
      } finally { inFlight--; }
    }
  }
  return pack("js", indexed(rows));
}
