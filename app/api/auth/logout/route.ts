import { clearSessionCookieHeader, requireMutationOrigin, revokeCurrentSession } from "../../../../lib/auth";
import { jsonError } from "../../../../db/runtime";

export async function POST(request: Request) {
  try {
    requireMutationOrigin(request);
    await revokeCurrentSession(request);
    const response = Response.json({ ok: true });
    response.headers.set("Cache-Control", "no-store");
    response.headers.append("Set-Cookie", clearSessionCookieHeader());
    response.headers.set("Clear-Site-Data", '"cache", "cookies", "storage"');
    return response;
  } catch (error) {
    const response = jsonError(error);
    response.headers.set("Cache-Control", "no-store");
    return response;
  }
}
