import "../scripts/validation-typescript-loader.mjs";
import assert from "node:assert/strict";
import test from "node:test";
const { extractTextAttachment, validateAttachmentText } = await import("../lib/assistant-text.ts");
const { DocumentInputError } = await import("../lib/assistant-document.ts");
const read = (input, ext = "txt") => extractTextAttachment(Buffer.from(input), ext);

test("text keeps Chinese, tabs, formulas and source code as inert text", async () => {
  const table = "客户\t金额\n甲\t=1+1";
  const encoded = Buffer.from("\uFEFF" + table, "utf16le");
  assert.equal(await read("\uFEFF" + table.replace("\n", "\r\n"), "tsv"), table);
  assert.equal(await read(encoded, "tsv"), table);
  assert.equal(await read(Buffer.from(encoded).swap16(), "tsv"), table);
  assert.equal(await read(Buffer.from("d6d0cec42c313233", "hex"), "csv"), "中文,123");
  const snippet = 'throw new Error("do not run")';
  for (const ext of ["js", "ts", "sql", "py", "md", "log", "yaml", "xml"]) {
    assert.equal(await read(snippet, ext), snippet);
  }
});

test("binary signatures, undecodable bytes, blanks and invisible controls fail closed", async () => {
  for (const input of [
    "", " \t\n", "\u0000", "记录\u200b内容", "内容\u202e遮挡", "内容\u007f", "%PDF-1.7\n", "GIF89a",
    Buffer.from("fffe00", "hex"), Buffer.from("efbbbf8181", "hex"), Buffer.from("504b03040102", "hex"),
  ]) await assert.rejects(read(input), DocumentInputError);
});

test("text and Office scan rejects credentials and service settings without echoing values", async () => {
  const privateValue = "TEST-DO-NOT-RETURN";
  for (const text of [
    "Authorization: Basic ", "api_KEY = ", "密钥：", "密码\t", "<password>", "a,access_token,",
    "sk-", "-----BEGIN PRIVATE KEY-----", "postgres://name:private@host/", "baseUrl: https://example.invalid\nmodel: ",
    "accessKeyId: ", "COOKIE=", "Bearer ",
  ]) {
    const bad = text + privateValue;
    const denied = err => err instanceof DocumentInputError && !err.message.includes(privateValue);
    assert.throws(() => validateAttachmentText(bad), denied);
    await assert.rejects(read(bad, "log"), denied);
  }
  assert.doesNotThrow(() => validateAttachmentText("用户反馈：忘记密码，请联系管理员。"));
});

test("JSON and JSON lines preserve numeric spelling and check every decoded line", async () => {
  const json = '{"单号":12345678901234567890123}';
  assert.equal(await read(json, "json"), json);
  assert.equal(await read(json + "\n" + json + "\n", "jsonl"), json + "\n" + json + "\n");
  const large = JSON.stringify({备注:"文".repeat(24_000)});
  assert.equal(await read(large, "json"), large);
  for (const bad of ['{"x":', '{"a": {"\\u0070assword":"x"}}', '{"x":"\\u0000"}', '{"x":"\\u200b"}', 'null', '{"__proto__":{}}']) {
    await assert.rejects(read(bad, "json"), DocumentInputError);
    await assert.rejects(read(json + "\n" + bad, "ndjson"), DocumentInputError);
  }
});

test("size, row and depth limits do not silently truncate text", async () => {
  const full = "X".repeat(80_000);
  assert.equal(await read(full), full);
  await assert.rejects(read(full + "X"), /80,000/);
  await assert.rejects(read(Buffer.alloc(512 * 1024 + 1)), /512 KB/);
  await assert.rejects(read("{}\n".repeat(5001), "jsonl"), /5,000/);
  await assert.rejects(read("[".repeat(20) + "0" + "]".repeat(20), "json"), DocumentInputError);
});

function mixed(part) {
  return [
    "From: sample@example.invalid", "Subject: Offer", "Mime-Version: 1.0",
    'Content-Type: multipart/mixed; boundary="C1"', "",
    "--C1", "Content-Type: text/plain; charset=utf-8", "", "报价 60 元", "--C1", ...part, "--C1--", "",
  ].join("\r\n");
}

test("EML only sends readable subject/body and indicates skipped files and nested messages", async () => {
  for (const part of [
    ['Content-Type: text/plain; name="hidden.txt"', 'Content-Disposition: attachment; filename="hidden.txt"', "", "PRIVATE"],
    ["Content-Type: message/rfc822", "", "Subject: PRIVATE", "", "PRIVATE BODY"],
    ["Content-Type: application/octet-stream", "Content-Transfer-Encoding: base64", "", "UFJJVkFURQ=="],
  ]) {
    const result = await read(mixed(part), "eml");
    assert.match(result, /Offer/);
    assert.match(result, /报价 60 元/);
    assert.match(result, /未解析/);
    assert.doesNotMatch(result, /PRIVATE|UFJJVkFURQ|hidden|example\.invalid/);
  }
});

test("EML HTML-only body is converted to text without rendering or embedding active HTML", async () => {
  const data = [
    "Subject: Offer", "Content-Type: text/html; charset=utf-8", "",
    '<style>.private {color:red}</style><script>throw Error("private")</script><b>报价</b><img src="https://example.invalid/track.png">',
  ].join("\r\n");
  const result = await read(data, "eml");
  assert.match(result, /报价/);
  assert.doesNotMatch(result, /style|script|private|track|<b>/i);
});

test("refuse malformed mail, ambiguous named text parts, and credentials in decoded bodies", async () => {
  await assert.rejects(read("bad message", "eml"), DocumentInputError);
  await assert.rejects(read(mixed(['Content-Type: text/plain; name="hidden.txt"', "", "PRIVATE"]), "eml"), DocumentInputError);
  const secretBody = Buffer.from("password=DO-NOT-RETURN").toString("base64");
  await assert.rejects(read("Subject: No\nContent-Transfer-Encoding: base64\n\n" + secretBody, "eml"),
    err => err instanceof DocumentInputError && !err.message.includes("DO-NOT-RETURN"));
});
