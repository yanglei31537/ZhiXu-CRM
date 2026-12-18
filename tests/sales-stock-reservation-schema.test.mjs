import "../scripts/validation-typescript-loader.mjs";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { generateDrizzleJson } from "drizzle-kit/api";

const schema = await import("../db/schema.ts");
// In-memory metadata only: never generate a migration or overwrite saved snapshots.
const snapshot = generateDrizzleJson(schema);
const migration = await readFile(new URL("../drizzle-postgres/0060_sales_stock_reservations.sql", import.meta.url), "utf8");
const names = ["sales_stock_reservations", "sales_stock_reservation_events"];
const table = name => snapshot.tables[`public.${name}`];
const compact = value => value.replace(/"\w+"\./g, "").replaceAll('"', "").replace(/\s+/g, "");

test("reservation tables retain exact precision, required snapshots and transaction defaults", () => {
  assert.equal(Object.keys(table(names[0]).columns).length, 17);
  assert.equal(Object.keys(table(names[1]).columns).length, 11);
  for (const name of names) {
    const columns = table(name).columns;
    assert.equal(columns.id.primaryKey, true);
    assert.equal(columns.quantity.type, "numeric(20, 6)");
    assert.equal(columns.quantity.notNull, true);
    assert.equal(columns.created_at.type, "timestamp with time zone");
    assert.equal(columns.created_at.default, "now()");
    assert.equal(columns.creation_transaction_id.type, "bigint");
    assert.equal(columns.creation_transaction_id.default, "txid_current()");
    for (const column of Object.values(columns)) assert.equal(column.notNull, column.name !== "shipment_line_id", `${name}.${column.name}`);
  }
  assert.equal(table(names[0]).columns.batch_number.default, "''");
});

test("all named composite foreign keys match frozen SQL with the same company and source column order", () => {
  const matches = [...migration.matchAll(/CONSTRAINT (sales_stock_reservations_\w+|sales_stock_reservation_events_\w+) FOREIGN KEY\(([^)]+)\) REFERENCES (\w+)\(([^)]+)\)/g)];
  assert.equal(matches.length, 11);
  for (const [, name, from, target, to] of matches) {
    const source = name.startsWith("sales_stock_reservation_events_") ? names[1] : names[0];
    const fk = table(source).foreignKeys[name];
    assert.ok(fk, name);
    assert.equal(fk.tableFrom, source);
    assert.equal(fk.tableTo, target);
    assert.deepEqual(fk.columnsFrom, from.split(","));
    assert.deepEqual(fk.columnsTo, to.split(","));
    assert.equal(fk.onDelete, "no action");
  }
  for (const name of names) {
    assert.equal(table(name).foreignKeys[`${name}_company_id_fkey`].tableTo, "companies");
    assert.equal(table(name).foreignKeys[`${name}_actor_user_id_fkey`].tableTo, "users");
  }
  // Drizzle cannot encode deferrability; authoritative SQL retains it for insert ordering.
  assert.equal([...migration.matchAll(/CONSTRAINT sales_stock_reserv[^\n]+DEFERRABLE INITIALLY DEFERRED/g)].length, 3);
});

test("reservation indexes mirror SQL names, column order, uniqueness and descending null ordering", () => {
  const matches = [...migration.matchAll(/CREATE (UNIQUE )?INDEX (sales_stock_reserv\w+) ON (\w+)\(([^)]+)\)(?: WHERE ([^;]+))?;/g)];
  assert.equal(matches.length, 8);
  for (const [, unique, name, source, columns, where] of matches) {
    const actual = table(source).indexes[name];
    assert.ok(actual, name);
    assert.equal(actual.isUnique, Boolean(unique));
    assert.deepEqual(actual.columns.map(column => column.expression), columns.split(",").map(value => value.replace(/ DESC$/, "")));
    assert.deepEqual(actual.columns.map(column => column.asc), columns.split(",").map(value => !value.endsWith(" DESC")));
    if (where) assert.equal(compact(actual.where), compact(where));
  }
  assert.deepEqual(table(names[0]).indexes.sales_stock_reservations_created_idx.columns.map(column => column.nulls), ["last", "first", "first"]);
});

test("check constraints exactly preserve the frozen quantity, reason and consume/release rules", () => {
  for (const name of names) {
    const checkName = `${name}_values_check`;
    const actual = table(name).checkConstraints[checkName];
    const match = migration.match(new RegExp(`CONSTRAINT ${checkName} CHECK\\(([\\s\\S]*?)\\)\\s*\\n \\);`));
    assert.ok(match, checkName);
    assert.equal(compact(actual.value), compact(match[1]));
  }
});

test("existing shipment/request tables declare transaction identity and reservation actions", () => {
  for (const name of ["sales_shipments", "sales_fulfillment_requests"]) {
    assert.equal(table(name).columns.creation_transaction_id.type, "bigint");
    assert.equal(table(name).columns.creation_transaction_id.notNull, true);
    assert.equal(table(name).columns.creation_transaction_id.default, "txid_current()");
  }
  assert.deepEqual(table("sales_shipment_lines").indexes.sales_shipment_lines_reservation_source_uidx.columns.map(column => column.expression), ["id", "company_id"]);
  const check = table("sales_fulfillment_requests").checkConstraints.sales_fulfillment_requests_action_check;
  assert.equal(compact(check.value), "actionIN('bind_product','ship','reserve_stock','release_stock')");
});
