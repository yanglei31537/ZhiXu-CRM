import { defineConfig } from "drizzle-kit";

const databaseUrl = new URL(
  process.env.DATABASE_URL ?? "postgresql://postgres:postgres@127.0.0.1:5432/system_management",
);
const database = decodeURIComponent(databaseUrl.pathname.replace(/^\/+/, ""));

if (!database) throw new Error("DATABASE_URL 必须包含数据库名称");

const sslMode = process.env.DB_SSL_MODE ?? "disable";
const sslCa = process.env.DB_SSL_CA?.replace(/\\n/g, "\n").trim();
const ssl = sslMode === "disable"
  ? false
  : sslMode === "require" && !sslCa
    ? "require" as const
    : { ca: sslCa || undefined, rejectUnauthorized: sslMode === "verify-ca" || sslMode === "verify-full" };

export default defineConfig({
  out: "./drizzle-postgres",
  schema: "./db/schema.ts",
  dialect: "postgresql",
  dbCredentials: {
    host: databaseUrl.hostname,
    port: Number(databaseUrl.port || 5432),
    user: decodeURIComponent(databaseUrl.username),
    password: decodeURIComponent(databaseUrl.password),
    database,
    ssl,
  },
  strict: true,
  verbose: true,
});
