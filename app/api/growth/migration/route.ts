import { ensureDatabase } from "../../../../db/runtime";
import { AuthError, requireCompanyPermission, requireMutationOrigin } from "../../../../lib/auth";
import { noStore, plainObject, positiveInteger, requiredText } from "../../../../lib/enterprise-api-security";
import { DataImportParserError } from "../../../../lib/data-import-parser";
import { DATA_IMPORT_MAX_MULTIPART_BYTES } from "../../../../lib/data-import-limits.js";
import { MigrationV2Error } from "../../../../lib/migration-v2";
import { readBoundedJsonRequest } from "../../../../lib/bounded-json-request";
import { changeMigration, migrationDetail, migrationIndex, migrationRows, requireMigrationAccess, uploadMigration } from "../../../../lib/growth-migration-service";

export const runtime = "nodejs";

function reply(value: unknown, status = 200) {
  return noStore(Response.json(value, { status }));
}

function failure(error: unknown) {
  if (error instanceof AuthError || error instanceof MigrationV2Error) return reply({ error: error.message, code: error.code }, error.status);
  if (error instanceof DataImportParserError) return reply({ error: error.message, code: error.code }, 400);
  if (["23505", "40P01", "40001"].includes(String((error as { code?: string })?.code)))
    return reply({ error: "存在重复或并发操作，请刷新后核对" }, 409);
  return reply({ error: "迁移操作未完成，请刷新进度并检查本地存储与数据库" }, 500);
}

async function context(request: Request) {
  const params = new URL(request.url).searchParams;
  for (const key of params.keys()) if (params.getAll(key).length !== 1 || !(request.method === "GET" ? ["companyId", "id", "batch", "page"] : ["companyId"]).includes(key))
    throw new MigrationV2Error("迁移参数重复或无效");
  const companyId = positiveInteger(params.get("companyId"), "公司");
  const { user, permissions } = await requireCompanyPermission(request, companyId, "migrations.read");
  const ctx = { companyId, user, permissions };
  requireMigrationAccess(ctx, "orders.read", "customers.read", "products.read");
  return { ctx, params };
}

export async function GET(request: Request) {
  try {
    const { ctx, params } = await context(request);
    const db = await ensureDatabase(), id = params.get("id");
    if (params.has("batch")) {
      if (!ctx.permissions.includes("migrations.commit")) requireMigrationAccess(ctx, "migrations.analyze");
      return reply(await migrationRows(db, ctx.companyId, requiredText(id, "任务", 100),
        positiveInteger(params.get("batch"), "批次"), positiveInteger(params.get("page") ?? "1", "页码")));
    }
    if (id) return reply(await migrationDetail(db, ctx.companyId, requiredText(id, "任务", 100)));
    return reply(await migrationIndex(db, ctx.companyId));
  } catch (error) { return failure(error); }
}

async function readUpload(request: Request) {
  const reader = request.body?.getReader(), max = DATA_IMPORT_MAX_MULTIPART_BYTES;
  if (!reader || Number(request.headers.get("content-length")) > max) throw new MigrationV2Error("上传请求为空或超过 21 MiB", 413);
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      total += chunk.value.byteLength;
      if (total > max) { await reader.cancel(); throw new MigrationV2Error("上传请求超过 21 MiB", 413); }
      chunks.push(chunk.value);
    }
  } finally { reader.releaseLock(); }
  const form = await new Response(Buffer.concat(chunks), { headers: { "Content-Type": request.headers.get("content-type")! } })
    .formData().catch(() => null);
  if (!form || [...form.keys()].length !== (form.has("segment") ? 4 : 3) || !(form.get("file") instanceof File)
    || !form.has("provider") || !form.has("version")) throw new MigrationV2Error("请选择一个本地数据包、来源系统与导出版本");
  let segment: unknown;
  if (form.has("segment")) {
    const raw = form.get("segment");
    if (typeof raw !== "string" || raw.length > 4096) throw new MigrationV2Error("迁移分包信息无效");
    try { segment = JSON.parse(raw); } catch { throw new MigrationV2Error("迁移分包信息无效"); }
  }
  const file = form.get("file") as File;
  return { provider: form.get("provider"), version: form.get("version"), segment, file: { name: file.name, bytes: Buffer.from(await file.arrayBuffer()) } };
}

export async function POST(request: Request) {
  try {
    requireMutationOrigin(request);
    const { ctx } = await context(request);
    const db = await ensureDatabase();
    if (/^multipart\/form-data\s*;/i.test(request.headers.get("content-type") ?? "")) {
      requireMigrationAccess(ctx, "migrations.create", "migrations.analyze");
      const body = await readUpload(request);
      const result = await uploadMigration(db, ctx, body.provider, body.version, body.file, body.segment);
      return reply(result, result.existing ? 200 : 201);
    }
    return reply(await changeMigration(db, ctx, plainObject(await readBoundedJsonRequest(request, 2 * 1024 * 1024))));
  } catch (error) { return failure(error); }
}
