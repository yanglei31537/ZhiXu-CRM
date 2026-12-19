import { ensureDatabase } from "../../../../db/runtime";
import { AuthError, requireMutationOrigin, requireUser } from "../../../../lib/auth";
import { limitAvatarChanges, readAvatar } from "../../../../lib/avatar-request";
import { ImageInputError } from "../../../../lib/safe-image";

export const runtime = "nodejs";

const privacy = {
  "Cache-Control": "private, no-store",
  "Cross-Origin-Resource-Policy": "same-origin",
  "X-Content-Type-Options": "nosniff",
  "Content-Security-Policy": "default-src 'none'; sandbox",
};

function imageResponse(jpeg?: Buffer) {
  if (!jpeg) return new Response(null, { status: 204, headers: privacy });
  return new Response(new Uint8Array(jpeg), { headers: { ...privacy, "Content-Type": "image/jpeg" } });
}

async function handle(request: Request) {
  try {
    requireMutationOrigin(request);
    const { user } = await requireUser(request);
    const expected = request.headers.get("x-zhixu-account");
    if (expected !== null && expected !== String(user.id)) {
      throw new ImageInputError("登录账号已变化，请刷新页面后重试。", 403);
    }
    if (user.mustChangePassword) throw new ImageInputError("请先修改初始密码。", 403);
    if (request.method === "GET" || request.method === "HEAD") {
      const db = await ensureDatabase();
      const row = await db.prepare("SELECT jpeg FROM account_avatars WHERE user_id=?").bind(user.id).first<{ jpeg: Buffer }>();
      return imageResponse(row?.jpeg);
    }

    return await limitAvatarChanges(user.id, async () => {
      // Only authenticated requests reach the decoder. POST previews never persist anything.
      const jpeg = request.method === "DELETE" ? null : await readAvatar(request);
      if (request.method === "POST" && jpeg) return imageResponse(jpeg);
      if (jpeg) await requireUser(request); // The session could expire during a slow upload.
      const db = await ensureDatabase();
      const change = jpeg
        ? db.prepare(`INSERT INTO account_avatars (user_id,jpeg) VALUES (?,?)
            ON CONFLICT (user_id) DO UPDATE SET jpeg=EXCLUDED.jpeg, updated_at=CURRENT_TIMESTAMP`).bind(user.id, jpeg)
        : db.prepare("DELETE FROM account_avatars WHERE user_id=?").bind(user.id);
      await db.batch([
        change,
        db.prepare("INSERT INTO audit_logs (company_id,actor_user_id,actor,action,entity_type,entity_id,detail_json) VALUES (NULL,?,?,?,?,?,?)")
          .bind(user.id, user.displayName, "update", "account", String(user.id), JSON.stringify({ avatar: jpeg ? "replace" : "remove" })),
      ]);
      return Response.json({ ok: true }, { headers: privacy });
    });
  } catch (error) {
    // Never log image bytes, driver parameters or raw decoder errors.
    if (error instanceof ImageInputError || error instanceof AuthError) {
      return Response.json({ error: error.message }, { status: error.status, headers: privacy });
    }
    return Response.json({ error: "头像处理失败，请稍后重试。" }, { status: 500, headers: privacy });
  }
}

export { handle as GET, handle as POST, handle as PUT, handle as DELETE };
