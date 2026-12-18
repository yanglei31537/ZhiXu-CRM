import "../scripts/validation-typescript-loader.mjs";
import test from "node:test";
import assert from "node:assert/strict";
const { redactAiDiagnostic, captureAiDiagnostic, AiModelError, sanitizeAiError } = await import("../lib/ai-assistant-diagnostics.ts");

test("diagnostic sanitizer removes credentials, endpoints, emails and phone numbers", () => {
  const output = redactAiDiagnostic('known-key Bearer abc123 sk-private-token api_key="abc" password=secret https://user:pass@example.com/v1?token=xx postgresql://user:pass@localhost/db a@b.com 13900000010', ["known-key"]);
  for (const value of ["known-key", "abc123", "sk-private-token", '"abc"', "password=secret", "user:pass", "example.com", "a@b.com", "13900000010"]) assert.ok(!output.includes(value), value);
});

test("diagnostics retain error chain, status and stage with bounded stack", () => {
  const error = new AiModelError("provider failed", { stage: "model.http", httpStatus: 400, providerBody: '{"error":{"message":"json required"}}' }, new Error("network cause"));
  const result = captureAiDiagnostic(error, "fallback");
  assert.equal(result.httpStatus, 400); assert.equal(result.stage, "model.http");
  assert.equal(result.causes[0].message, "network cause"); assert.match(result.stack, /AiModelError/);
  assert.equal(redactAiDiagnostic("a".repeat(20000)).length, 12000);
});

test("network error cause codes survive while known secrets are removed from every stack", () => {
  const cause = Object.assign(new Error("connect failed private-provider-key"), { code: "ECONNREFUSED" });
  const safe = sanitizeAiError(new Error("fetch failed", { cause }), ["private-provider-key"]);
  const diagnostic = captureAiDiagnostic(new AiModelError("provider failed", { stage: "model.http" }, safe), "fallback");
  assert.equal(diagnostic.causes[1].code, "ECONNREFUSED");
  assert.ok(!JSON.stringify(diagnostic).includes("private-provider-key"));
});
