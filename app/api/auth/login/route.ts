import { authPayload, authenticateCredentials, AuthError, requireMutationOrigin, sessionCookieHeader } from "../../../../lib/auth";
import { jsonError } from "../../../../db/runtime";
import { readBoundedJsonRequest } from "../../../../lib/bounded-json-request";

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
  const body = await readBoundedJsonRequest(request, 8 * 1024);
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new AuthError("登录信息格式不正确", 400, "invalid_request");
  }
  return body as Record<string, unknown>;
}
