import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import test from "node:test";

const root = new URL("../", import.meta.url);
const migrationsDirectory = new URL("drizzle-postgres/", root);

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

test("0028 creates every composite foreign-key target unique index before the constraint", async () => {
  const migrationName = "0028_stale_stark_industries.sql";
  const migration = await readFile(new URL(migrationName, migrationsDirectory), "utf8");
  const earlierMigrationNames = (await readdir(migrationsDirectory))
    .filter((name) => /^\d{4}_.+\.sql$/.test(name) && name.slice(0, 4) < "0028")
    .sort();
  const earlierMigrations = (
    await Promise.all(
      earlierMigrationNames.map((name) => readFile(new URL(name, migrationsDirectory), "utf8")),
    )
  ).join("\n");

  const foreignKeyPattern = /ADD CONSTRAINT "([^"]+)" FOREIGN KEY \(([^)]+)\) REFERENCES "public"\."([^"]+)"\(([^)]+)\)/g;
  const compositeForeignKeys = [...migration.matchAll(foreignKeyPattern)].filter(
    (match) => (match[4].match(/"[^"]+"/g) ?? []).length > 1,
  );

  assert.equal(compositeForeignKeys.length, 30, "the complete 0028 composite foreign-key set must be checked");

  for (const foreignKey of compositeForeignKeys) {
    const [, constraintName, , targetTable, rawTargetColumns] = foreignKey;
    const targetColumns = [...rawTargetColumns.matchAll(/"([^"]+)"/g)].map((match) => match[1]);
    const exactIndexColumns = targetColumns
      .map((column) => `"${escapeRegExp(column)}"`)
      .join("\\s*,\\s*");
    const requiredUniqueIndex = new RegExp(
      `CREATE UNIQUE INDEX(?: IF NOT EXISTS)?\\s+"[^"]+"\\s+ON\\s+"${escapeRegExp(targetTable)}"\\s+USING\\s+btree\\s*\\(\\s*${exactIndexColumns}\\s*\\)`,
      "i",
    );
    const sqlAvailableBeforeConstraint = `${earlierMigrations}\n${migration.slice(0, foreignKey.index)}`;

    assert.match(
      sqlAvailableBeforeConstraint,
      requiredUniqueIndex,
      `${constraintName} requires an earlier unique index on ${targetTable}(${targetColumns.join(", ")})`,
    );
  }
});
