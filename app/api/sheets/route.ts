import { requireMutationOrigin, requireCompanyPermission } from "../../../lib/auth";
import { jsonError } from "../../../db/runtime";
import { openSheet, closeSheet, querySheet, SheetError, withSheetSlot } from "../../../lib/sheet-workspace";

export const runtime = "nodejs";
const headers = { "Cache-Control": "private, no-store, max-age=0" };

async function body(request: Request, max: number) {
  const declared = Number(request.headers.get("content-length"));
  if (declared > max) throw new SheetError("file_too_large", 413);
  if (!request.body) throw new SheetError("empty_file");
  const reader = request.body.getReader();
  const chunks: Buffer[] = [];
  let size = 0;
  const timer = setTimeout(() => { void reader.cancel().catch(() => {}); }, 60_000);
  const started = Date.now();
  try {
    for (;;) {
      const part = await reader.read();
      if (Date.now() - started >= 60_000) throw new SheetError("timeout", 408);
      if (part.done) break;
      size += part.value.byteLength;
      if (size > max) {
        void reader.cancel().catch(() => {});
        throw new SheetError("file_too_large", 413);
      }
      chunks.push(Buffer.from(part.value.buffer, part.value.byteOffset, part.value.byteLength));
    }
  } finally { clearTimeout(timer); reader.releaseLock(); }
  if (!size || (declared && size !== declared)) throw new SheetError("invalid_file");
  return Buffer.concat(chunks, size);
}

async function handle(request: Request) {
  try {
    requireMutationOrigin(request);
    const params = new URL(request.url).searchParams;
    const companyId = Number(params.get("companyId"));
    const auth = await requireCompanyPermission(request, companyId, "migrations.read");
    if (!auth.permissions.includes("migrations.create")) return Response.json({ error: "没有处理大表的权限" }, { headers, status: 403 });
    const owner = [companyId, auth.user.id, auth.session.tokenHash].join("/");
    if (request.method === "POST") {
      const format = params.get("format");
      if (format !== "csv" && format !== "xlsx") throw new SheetError("unsupported_format");
      const start = performance.now();
      const data = await withSheetSlot(async () => openSheet(owner, format, await body(request, 32 * 1024 * 1024)));
      if (request.signal.aborted) { closeSheet(owner, data.id); throw new SheetError("expired", 410); }
      return Response.json({ ...data, elapsedMs: Math.round(performance.now() - start) }, { status: 201, headers });
    }
    const id = request.headers.get("x-sheet-id") ?? "";
    if (request.method === "DELETE") {
      closeSheet(owner, id);
      return new Response(null, { headers, status: 204 });
    }
    const bytes = await body(request, 8191);
    let input: unknown;
    try { input = JSON.parse(bytes.toString("utf8")); } catch { throw new SheetError("invalid_request"); }
    const start = performance.now();
    const result = await querySheet(owner, id, input);
    return Response.json({ result, elapsedMs: Math.round(performance.now() - start) }, { headers });
  } catch (error) {
    if (error instanceof SheetError) return Response.json({ error: error.message, code: error.code }, { status: error.status, headers });
    return jsonError(error);
  }
}

export const POST = handle;
export const PUT = handle;
export const DELETE = handle;
