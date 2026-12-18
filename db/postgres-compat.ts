import type { Pool, PoolClient } from "pg";

export type PostgresBindValue = string | number | boolean | null | ArrayBuffer | ArrayBufferView;

export type PostgresResultMeta = {
  changes: number;
  duration: number;
  rows_read: number;
  rows_written: number;
};

export type PostgresResult<T = Record<string, unknown>> = {
  results: T[];
  success: true;
  meta: PostgresResultMeta;
};

type QueryExecutor = Pick<Pool | PoolClient, "query">;

/**
 * Small D1-shaped adapter used while the API routes are migrated to native
 * PostgreSQL queries. `batch()` is deliberately atomic, unlike a sequence of
 * independent pool queries.
 */
export class PostgresDatabase {
  constructor(
    private readonly pool: Pool,
    private readonly executor: QueryExecutor = pool,
    private readonly transactionBound = false,
  ) {}

  prepare(sql: string) {
    return new PostgresPreparedStatement(this.executor, sql);
  }

  async batch<T = Record<string, unknown>>(statements: PostgresPreparedStatement[]): Promise<PostgresResult<T>[]> {
    if (statements.length === 0) return [];
    if (this.transactionBound) {
      const results: PostgresResult<T>[] = [];
      for (const statement of statements) results.push(await statement.execute<T>(this.executor));
      return results;
    }
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const results: PostgresResult<T>[] = [];
      for (const statement of statements) {
        results.push(await statement.execute<T>(client));
      }
      await client.query("COMMIT");
      return results;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async transaction<T>(callback: (transaction: PostgresDatabase) => Promise<T>): Promise<T> {
    // Reuse the current transaction if a helper composes transactional work.
    if (this.transactionBound) return callback(this);
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const result = await callback(new PostgresDatabase(this.pool, client, true));
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async close() {
    await this.pool.end();
  }
}

export class PostgresPreparedStatement {
  private readonly values: unknown[];

  constructor(
    private readonly executor: QueryExecutor,
    private readonly sourceSql: string,
    values: unknown[] = [],
  ) {
    this.values = values;
  }

  bind(...values: PostgresBindValue[]) {
    return new PostgresPreparedStatement(this.executor, this.sourceSql, values.map(normalizeValue));
  }

  async first<T = Record<string, unknown>>(columnName?: string): Promise<T | null> {
    const result = await this.query<T>(this.executor);
    const row = result.rows[0] ?? null;
    if (!row || !columnName) return row;
    return (row as Record<string, unknown>)[columnName] as T ?? null;
  }

  async all<T = Record<string, unknown>>(): Promise<PostgresResult<T>> {
    return this.execute<T>(this.executor);
  }

  async run<T = Record<string, unknown>>(): Promise<PostgresResult<T>> {
    return this.execute<T>(this.executor);
  }

  async raw<T = unknown[]>(): Promise<T[]> {
    const result = await this.query<Record<string, unknown>>(this.executor);
    return result.rows.map(row => Object.values(row) as T);
  }

  async execute<T = Record<string, unknown>>(executor: QueryExecutor): Promise<PostgresResult<T>> {
    const startedAt = performance.now();
    const result = await this.query<T>(executor);
    const changes = result.rowCount ?? 0;
    return {
      results: result.rows,
      success: true,
      meta: {
        changes,
        duration: performance.now() - startedAt,
        rows_read: isReadQuery(this.sourceSql) ? result.rows.length : 0,
        rows_written: isReadQuery(this.sourceSql) ? 0 : changes,
      },
    };
  }

  private query<T = Record<string, unknown>>(executor: QueryExecutor) {
    const sql = translateSql(this.sourceSql);
    return executor.query(sql, this.values) as unknown as Promise<{
      rows: T[];
      rowCount: number | null;
    }>;
  }
}

/** Converts the subset of SQLite/D1 syntax still emitted by existing routes. */
export function translateSql(source: string) {
  let sql = source.trim();
  const ignoreInsert = /^INSERT\s+OR\s+IGNORE\s+INTO\b/i.test(sql);
  if (ignoreInsert) sql = sql.replace(/^INSERT\s+OR\s+IGNORE\s+INTO\b/i, "INSERT INTO");

  // SQLite's LIKE is case-insensitive for ASCII. ILIKE preserves that behavior.
  sql = replaceOutsideQuotedStrings(sql, /\bLIKE\b/gi, "ILIKE");
  sql = sql.replace(/\bdate\s*\(\s*'now'\s*\)/gi, "CURRENT_DATE");
  sql = replaceOutsideQuotedStrings(
    sql,
    /\bsubstr\s*\(\s*([a-z_][\w.]*)\s*,/gi,
    "substr($1::text,",
  );

  // PostgreSQL requires the joined tax-profile row in this aggregate grouping.
  if (/JOIN\s+customer_tax_profiles\s+p\b/i.test(sql) && /GROUP\s+BY\s+c\.id\b/i.test(sql) && !/GROUP\s+BY[^;]*\bp\.id\b/i.test(sql)) {
    sql = sql.replace(/GROUP\s+BY\s+c\.id\b/i, "GROUP BY c.id,p.id");
  }

  sql = convertQuestionMarkParameters(sql);
  if (ignoreInsert) sql = addOnConflictDoNothing(sql);
  return sql;
}

function convertQuestionMarkParameters(source: string) {
  let output = "";
  let parameter = 0;
  let singleQuoted = false;
  let doubleQuoted = false;
  let lineComment = false;
  let blockComment = false;

  for (let index = 0; index < source.length; index += 1) {
    const char = source[index];
    const next = source[index + 1];

    if (lineComment) {
      output += char;
      if (char === "\n") lineComment = false;
      continue;
    }
    if (blockComment) {
      output += char;
      if (char === "*" && next === "/") {
        output += next;
        index += 1;
        blockComment = false;
      }
      continue;
    }
    if (!singleQuoted && !doubleQuoted && char === "-" && next === "-") {
      output += char + next;
      index += 1;
      lineComment = true;
      continue;
    }
    if (!singleQuoted && !doubleQuoted && char === "/" && next === "*") {
      output += char + next;
      index += 1;
      blockComment = true;
      continue;
    }
    if (!doubleQuoted && char === "'") {
      output += char;
      if (singleQuoted && next === "'") {
        output += next;
        index += 1;
      } else {
        singleQuoted = !singleQuoted;
      }
      continue;
    }
    if (!singleQuoted && char === '"') {
      output += char;
      if (doubleQuoted && next === '"') {
        output += next;
        index += 1;
      } else {
        doubleQuoted = !doubleQuoted;
      }
      continue;
    }
    if (!singleQuoted && !doubleQuoted && char === "?") {
      parameter += 1;
      output += `$${parameter}`;
    } else {
      output += char;
    }
  }
  return output;
}

function replaceOutsideQuotedStrings(source: string, pattern: RegExp, replacement: string) {
  const segments = source.split(/('(?:''|[^'])*')/g);
  return segments.map((segment, index) => index % 2 === 0 ? segment.replace(pattern, replacement) : segment).join("");
}

function addOnConflictDoNothing(source: string) {
  const semicolon = source.endsWith(";") ? ";" : "";
  const body = semicolon ? source.slice(0, -1).trimEnd() : source;
  const returningIndex = findOutsideQuotedStrings(body, /\bRETURNING\b/i);
  if (returningIndex >= 0) {
    return `${body.slice(0, returningIndex).trimEnd()} ON CONFLICT DO NOTHING ${body.slice(returningIndex)}${semicolon}`;
  }
  return `${body} ON CONFLICT DO NOTHING${semicolon}`;
}

function findOutsideQuotedStrings(source: string, pattern: RegExp) {
  const segments = source.split(/('(?:''|[^'])*')/g);
  let offset = 0;
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index];
    if (index % 2 === 0) {
      const match = segment.match(pattern);
      if (match?.index !== undefined) return offset + match.index;
    }
    offset += segment.length;
  }
  return -1;
}

function normalizeValue(value: PostgresBindValue) {
  if (value instanceof ArrayBuffer) return Buffer.from(value);
  if (ArrayBuffer.isView(value)) return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  return value;
}

function isReadQuery(sql: string) {
  return /^\s*(SELECT|WITH|SHOW|EXPLAIN)\b/i.test(sql);
}
