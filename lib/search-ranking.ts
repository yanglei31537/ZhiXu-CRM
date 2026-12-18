import { execFile } from "node:child_process";
import path from "node:path";

export type SearchLabels = { kind: 0 | 1 | 2 | 3; fields: [string, string, ...string[]] };
type Ranked = { engine: "rust" | "js"; order: number[] };
let running = 0, retryAt = 0;

// Every predicate is a bound literal. Highly fragmented queries keep their
// original semantics rather than growing an unbounded SQL expression.
export function searchTerms(query: string) {
  const terms = [...new Set(query.trim().split(/\s+/u).filter(Boolean))];
  return terms.length <= 6 ? terms : [query.trim()];
}

// Keep the best hit of each authorized type. Fill remaining slots in relevance
// order and preserve that same order in the response.
export function selectSearchResults(rows: SearchLabels[], order: number[], limit = 20) {
  const seen = new Set<number>(), selected = new Set<number>();
  for (const i of order) {
    const kind = rows[i].kind;
    if (!seen.has(kind) && selected.size < limit) selected.add(i);
    seen.add(kind);
  }
  for (const i of order) {
    if (selected.size >= limit) break;
    selected.add(i);
  }
  return order.filter(i => selected.has(i));
}

function localRank(terms: string[], rows: SearchLabels[]) {
  const quality = (field: string, term: string) =>
    field === term ? 4 : field.startsWith(term) ? 3 : field.includes(term) ? 1 : 0;
  const phrase = terms.join(" ");
  const seen = [0, 0, 0, 0];
  return rows.map(({ kind, fields }, i) => ({
    i, rank: seen[kind]++,
    score: 100 * Math.max(quality(fields[0], phrase), quality(fields[1], phrase)) +
      terms.reduce((sum, term) => sum + Math.max(...fields.map((f, j) => quality(f, term) * (j < 2 ? 4 : 1))), 0),
  })).sort((a, b) => b.score - a.score || a.rank - b.rank || a.i - b.i).map(r => r.i);
}

function nativeRank(input: string): Promise<string> {
  const binary = path.resolve(process.cwd(), "native", "bin",
    process.platform === "win32" ? "zhixu-data.exe" : "zhixu-data");
  return new Promise((resolve, reject) => {
    const child = execFile(binary, ["crm-search"], {
      env: { NODE_ENV: process.env.NODE_ENV, SystemRoot: process.env.SystemRoot }, windowsHide: true, timeout: 1_000,
      killSignal: "SIGKILL", maxBuffer: 4096, encoding: "utf8",
    }, (error, stdout) => error ? reject(new Error("search engine unavailable")) : resolve(stdout));
    child.stdin?.on("error", () => child.kill());
    child.stdin?.end(input);
  });
}

export async function rankSearch(terms: string[], labels: SearchLabels[], mode = process.env.ZHIXU_SEARCH_ENGINE ?? "auto"): Promise<Ranked> {
  const tokens = terms.map(t => t.toLowerCase());
  const rows: SearchLabels[] = labels.map(({ kind, fields }) => ({
    kind, fields: fields.map(s => s.toLowerCase()) as SearchLabels["fields"],
  }));
  // Most authorized batches are a few dozen short labels. Scoring those in
  // process is cheaper than starting an executable for every keystroke.
  const large = () => rows.reduce((sum, row) => sum +
    row.fields.reduce((n, field) => n + field.length, 0), 0) >= 32 * 1024;
  const useRust = mode === "rust" || (mode === "auto" && terms.length > 1 && rows.length > 1 &&
    Date.now() >= retryAt && large());
  if (useRust && rows.length <= 30 && running < 2) {
    const input = JSON.stringify({ v: 1, terms: tokens, rows });
    if (Buffer.byteLength(input) <= 4 * 1024 * 1024) {
      running++;
      try {
        const result = JSON.parse(await nativeRank(input));
        const order = result?.order;
        if (result?.v !== 1 || !Array.isArray(order) || order.length !== rows.length ||
            order.some(i => !Number.isInteger(i) || i < 0 || i >= rows.length) || new Set(order).size !== rows.length) {
          throw new Error("invalid search ranking");
        }
        return { engine: "rust", order };
      } catch {
        // No query, contact data or process output in logs.
        retryAt = Date.now() + 60_000;
      } finally { running--; }
    }
  }
  return { engine: "js", order: localRank(tokens, rows) };
}
