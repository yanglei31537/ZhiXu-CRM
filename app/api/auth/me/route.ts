import { authPayload, requireUser } from "../../../../lib/auth";
import { jsonError } from "../../../../db/runtime";

export async function GET(request: Request) {
  try {
    const { user } = await requireUser(request);
    const response = Response.json(await authPayload(user));
    response.headers.set("Cache-Control", "no-store");
    return response;
  } catch (error) {
    const response = jsonError(error);
    response.headers.set("Cache-Control", "no-store");
    return response;
  }
}
