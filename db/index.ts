import { drizzle } from "drizzle-orm/node-postgres";
import * as schema from "./schema";
import { getPostgresPool } from "./runtime";

let database: ReturnType<typeof createDatabase> | undefined;

function createDatabase() {
  return drizzle(getPostgresPool(), { schema });
}

export function getDb() {
  database ??= createDatabase();
  return database;
}
