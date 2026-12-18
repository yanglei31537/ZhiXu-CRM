// Use text-only JSON, not CSV, to pass identifiers to the existing reviewed import pipeline.
export function sheetChunk(name: string, headers: string[], rows: string[][], start: number) {
  if (!rows.length || rows.length > 2000 || !headers.length || headers.length > 100 ||
      new Set(headers).size !== headers.length || headers.some(h => !h.trim() || ["__proto__", "prototype", "constructor"].includes(h)) ||
      rows.some(r => r.length !== headers.length)) throw new Error("批次的行数或列数与表头不符");
  if (new TextEncoder().encode(JSON.stringify(headers)).length * rows.length > 20 * 1024 * 1024) {
    throw new Error("展开列名后超过 20 MiB，请缩小每批行数");
  }
  const sheet = { name, headers, rows: rows.map(row => Object.fromEntries(headers.map((key, i) => [key, row[i]]))) };
  const blob = new Blob([JSON.stringify({ sheets: [sheet], sourceDataOffset: start })], { type: "application/json" });
  if (blob.size > 20 * 1024 * 1024) throw new Error("该批次展开后超过 20 MiB，请缩小每批行数");
  return blob;
}

function safeField(text: string) {
  // Quoting alone does not keep spreadsheets from evaluating a leading formula.
  const cooked = /^[\s\uFEFF]*[=+@\-＝＋－＠]/u.test(text) && !/^-?\d+(\.\d+)?$/.test(text) ? "'" + text : text;
  return '"' + cooked.replaceAll('"', '""') + '"';
}
export function sheetCsv(rows: string[][]) {
  return rows.map(row => row.map(safeField).join(",") + "\r\n").join("");
}
