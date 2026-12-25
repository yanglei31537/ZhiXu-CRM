import { AuthError } from "./auth";
import { plainObject } from "./enterprise-api-security";

export type ChatQuery =
  | { kind: "summary"; companyId: number }
  | { kind: "contacts"; companyId: number }
  | { kind: "history"; companyId: number; peerId: number; before?: number; after?: number };
export type ChatCommand =
  | { kind: "read"; companyId: number; peerId: number; readThrough: number }
  | { kind: "send"; companyId: number; peerId: number; clientId: string; text: string;
      replyToId?: number; attachment?: { name: string; data: string } };

function invalid(message = "聊天请求参数无效"): never {
  throw new AuthError(message, 400, "invalid_company_chat");
}

function identifier(value: unknown, zeroAllowed = false) {
  if (typeof value !== "number" || !Number.isInteger(value) || value < (zeroAllowed ? 0 : 1) || value > 2147483647) {
    invalid("公司、成员或消息编号无效");
  }
  return value;
}

function only(keys: string[], allowed: string[]) {
  if (new Set(keys).size !== keys.length || keys.some(key => !allowed.includes(key))) invalid();
}

export function parseChatQuery(params: URLSearchParams): ChatQuery {
  const id = (key: string) => {
    const raw = params.get(key);
    if (!raw || !/^(?:0|[1-9]\d{0,9})$/.test(raw)) invalid();
    return identifier(Number(raw), key === "after");
  };
  const companyId = id("companyId");
  const keys = Array.from(params.keys());
  if (!params.has("peerId")) {
    only(keys, ["companyId", "summary"]);
    if (params.has("summary") && params.get("summary") !== "1") invalid();
    return { kind: params.has("summary") ? "summary" : "contacts", companyId };
  }
  only(keys, ["companyId", "peerId", "before", "after"]);
  if (params.has("before") && params.has("after")) invalid();
  return { kind: "history", companyId, peerId: id("peerId"),
    before: params.has("before") ? id("before") : undefined,
    after: params.has("after") ? id("after") : undefined };
}

export function parseChatCommand(input: unknown): ChatCommand {
  const body = plainObject(input);
  const companyId = identifier(body.companyId), peerId = identifier(body.peerId);
  if (Object.hasOwn(body, "readThrough")) {
    only(Object.keys(body), ["companyId", "peerId", "readThrough"]);
    return { kind: "read", companyId, peerId, readThrough: identifier(body.readThrough) };
  }
  only(Object.keys(body), ["companyId", "peerId", "clientId", "text", "attachment", "replyToId"]);
  const replyToId = Object.hasOwn(body, "replyToId") ? identifier(body.replyToId) : undefined;
  if (typeof body.clientId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,119}$/.test(body.clientId)) {
    invalid("消息提交编号无效");
  }
  let attachment;
  if (Object.hasOwn(body, "attachment")) {
    const file = plainObject(body.attachment, "附件");
    only(Object.keys(file), ["name", "data"]);
    if (typeof file.name !== "string" || typeof file.data !== "string") invalid("附件格式无效");
    attachment = { name: file.name, data: file.data };
  }
  const text = body.text === undefined && attachment ? "" : body.text;
  if (typeof text !== "string" || (!text.trim() && !attachment) || text.length > 16000
      || Array.from(text).length > 8000 || /[\uD800-\uDFFF]/u.test(text)) {
    invalid("请输入有效消息，正文最多 8000 个字符");
  }
  return { kind: "send", companyId, peerId, clientId: body.clientId, text: text.trim(), replyToId, attachment };
}
