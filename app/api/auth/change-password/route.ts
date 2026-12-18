import { ensureDatabase, jsonError } from "../../../../db/runtime";
import {
  authPayload, AuthError, createSession, requireMutationOrigin, requireUser, sessionCookieHeader,
} from "../../../../lib/auth";
import { assertPasswordStrength, hashPassword, verifyPassword } from "../../../../lib/passwords";

export async function POST(request: Request) {
  try {
    requireMutationOrigin(request);
    const context = await requireUser(request);
    const payload = await readPayload(request);
    const currentPassword = typeof payload.currentPassword === "string" ? payload.currentPassword : "";
    const newPassword = typeof payload.newPassword === "string" ? payload.newPassword : "";
    if (!currentPassword || currentPassword.length > 256) throw new AuthError("当前密码不正确", 401, "invalid_current_password");
    assertPasswordStrength(newPassword, context.user.username);
    if (currentPassword === newPassword) throw new AuthError("新密码不能与当前密码相同", 400, "password_unchanged");

    const db = await ensureDatabase();
    const nextSession = await db.transaction(async transaction => {
      const stored = await transaction.prepare("SELECT password_hash FROM users WHERE id=? AND status='active' FOR UPDATE")
        .bind(context.user.id).first<{ password_hash: string | null }>();
      if (!stored?.password_hash || !await verifyPassword(currentPassword, stored.password_hash)) {
        throw new AuthError("当前密码不正确", 401, "invalid_current_password");
      }
      const passwordHash = await hashPassword(newPassword);
      await transaction.batch([
        transaction.prepare(`UPDATE users SET password_hash=?,must_change_password=0,temporary_password_expires_at=NULL,password_changed_at=CURRENT_TIMESTAMP,
          failed_login_attempts=0,locked_until=NULL,updated_at=CURRENT_TIMESTAMP WHERE id=?`).bind(passwordHash, context.user.id),
        // Revoke the current token too: if its cookie was copied, keeping the
        // same token would leave the attacker logged in after a password reset.
        transaction.prepare("UPDATE sessions SET revoked_at=CURRENT_TIMESTAMP WHERE user_id=? AND revoked_at IS NULL")
          .bind(context.user.id),
      ]);
      await transaction.prepare("UPDATE employee_account_invitations SET credential_encrypted='' WHERE user_id=?").bind(context.user.id).run();
      const session = await createSession(transaction, request, context.user.id, false);
      await transaction.prepare("INSERT INTO audit_logs (company_id,actor_user_id,actor,action,entity_type,entity_id,detail_json) VALUES (NULL,?,?,?,?,?,?)")
        .bind(context.user.id, context.user.displayName, "change_password", "user", String(context.user.id), JSON.stringify({ revokedAllPreviousSessions: true, rotatedSession: true }))
        .run();
      return session;
    });
    const response = Response.json(await authPayload({ ...context.user, mustChangePassword: false }));
    response.headers.set("Cache-Control", "no-store");
    response.headers.append("Set-Cookie", sessionCookieHeader(nextSession.token, nextSession.expiresAt, false));
    return response;
  } catch (error) {
    const response = jsonError(error);
    response.headers.set("Cache-Control", "no-store");
    return response;
  }
}

async function readPayload(request: Request) {
  try {
    return await request.json() as Record<string, unknown>;
  } catch {
    throw new AuthError("请求内容不是有效的 JSON", 400, "invalid_request");
  }
}
