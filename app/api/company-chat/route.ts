import { ensureDatabase } from "../../../db/runtime";
import { AuthError, requireMutationOrigin, requireUser } from "../../../lib/auth";
import { readBoundedJsonRequest } from "../../../lib/bounded-json-request";
import { noStore } from "../../../lib/enterprise-api-security";
import { checkChatAccount, companyChat } from "../../../lib/company-chat";
import { parseChatCommand, parseChatQuery } from "../../../lib/company-chat-input";

export const runtime = "nodejs";

function failure(error: unknown) {
  // Neither request contents nor raw database exceptions belong in application logs.
  if (error instanceof AuthError && error.status < 500) {
    return noStore(Response.json({ error: error.message }, { status: error.status }));
  }
  return noStore(Response.json({ error: "私聊暂时不可用，请稍后重试" }, { status: 500 }));
}

export async function GET(request: Request) {
  try {
    const auth = await requireUser(request);
    checkChatAccount(request, auth);
    const query = parseChatQuery(new URL(request.url).searchParams);
    return noStore(Response.json(await companyChat(await ensureDatabase(), auth, query)));
  } catch (error) { return failure(error); }
}

export async function POST(request: Request) {
  try {
    requireMutationOrigin(request);
    const auth = await requireUser(request);
    checkChatAccount(request, auth);
    if (new URL(request.url).search) throw new AuthError("私聊提交不接受查询参数", 400, "invalid_chat_query");
    // Includes 10 MiB of file data after Base64 expansion plus UTF-8 text and JSON.
    const command = parseChatCommand(await readBoundedJsonRequest(request, 15 * 1024 * 1024));
    return noStore(Response.json(await companyChat(await ensureDatabase(), auth, command)));
  } catch (error) { return failure(error); }
}
