import { authPayload, authenticateCredentials, AuthError, requireMutationOrigin, sessionCookieHeader } from "../../../../lib/auth";
import { jsonError } from "../../../../db/runtime";

export async function POST(request: Request) {
  try {
    requireMutationOrigin(request);
    const payload = await readPayload(request);
    const identifier = String(payload.identifier ?? payload.username ?? "");
    const password = typeof payload.password === "string" ? payload.password : "";
    const remember = payload.remember === true || payload.rememberMe === true;
    const authenticated = await authenticateCredentials(request, identifier, password, remember);
    const response = Response.json(await authPayload(authenticated.user));
    response.headers.set("Cache-Control", "no-store");
    response.headers.append("Set-Cookie", sessionCookieHeader(authenticated.session.token, authenticated.session.expiresAt, remember));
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
