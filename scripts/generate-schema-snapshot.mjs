import "./validation-typescript-loader.mjs";
import { readFile, writeFile } from "node:fs/promises";
import { generateDrizzleJson } from "drizzle-kit/api";
import * as schema from "../db/schema.ts";

// Generates metadata only; it neither connects to nor changes a database.
const index = process.argv[2];
if (!/^\d{4}$/.test(index ?? "") || Number(index) < 1) throw new Error("Supply a four-digit migration index");
const journal = JSON.parse(await readFile(new URL("../drizzle-postgres/meta/_journal.json", import.meta.url), "utf8"));
if (journal.entries.at(-1)?.idx !== Number(index)) throw new Error("Only the latest registered migration snapshot may be generated");
// Trigger-only/custom SQL migrations legitimately have no schema snapshot.
let previous;
for (let candidate = Number(index) - 1; candidate >= 0; candidate--) {
  try { previous = JSON.parse(await readFile(new URL(`../drizzle-postgres/meta/${String(candidate).padStart(4, "0")}_snapshot.json`, import.meta.url), "utf8")); break; }
  catch (error) { if (error.code !== "ENOENT") throw error; }
}
if (!previous) throw new Error("A previous schema snapshot is required");
const snapshot = generateDrizzleJson(schema, previous.id);
await writeFile(new URL(`../drizzle-postgres/meta/${index}_snapshot.json`, import.meta.url), `${JSON.stringify(snapshot, null, 2)}\n`, "utf8");
console.log(JSON.stringify({ migration: index, tables: Object.keys(snapshot.tables).length, databaseTouched: false }));
