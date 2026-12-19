import "../scripts/validation-typescript-loader.mjs";
import assert from "node:assert/strict";
import test from "node:test";
const { understandAiInput } = await import("../lib/ai-assistant-model.ts");
const { encryptSecret } = await import("../lib/secrets.ts");

test("model adapter supports chat and Responses without exposing keys or business records", async () => {
  const previous = { fetch: globalThis.fetch, key: process.env.DATA_ENCRYPTION_KEY, allowed: process.env.AI_SERVICE_ALLOWED_HOSTS, app: process.env.APP_ENV };
  process.env.DATA_ENCRYPTION_KEY = "1".repeat(64); process.env.AI_SERVICE_ALLOWED_HOSTS = "127.0.0.1"; process.env.APP_ENV = "development";
  try {
    const encrypted = await encryptSecret("test-only-provider-key");
    for (const provider of ["custom", "openai"]) {
      const config = { company_id: 1, id: 2, name: "fixture", protocol: "openai_compatible", provider, base_url: "http://127.0.0.1:3148/v1", model: "fixture-model", api_key_encrypted: encrypted, timeout_seconds: 60 };
      const db = { prepare: () => ({ bind: () => ({ first: async () => config }) }) };
      globalThis.fetch = async (url, init) => {
        assert.ok(url.endsWith(provider === "openai" ? "/responses" : "/chat/completions"));
        assert.equal(init.redirect, "manual"); assert.equal(init.headers.Authorization, "Bearer test-only-provider-key");
        const body = JSON.parse(init.body);
        assert.ok((body.instructions ?? body.messages[0].content).includes("json"), "strict compatibility providers require lowercase json in prompt");
        assert.ok(!init.body.includes("test-only-provider-key")); assert.ok(!init.body.includes(encrypted));
        assert.ok(init.body.includes("inventory.search")); assert.ok(!init.body.includes("customers.search"));
        const text = JSON.stringify({ capability: "inventory.search", query: "A102" });
        if (provider === "openai") { assert.equal(body.store, false); return Response.json({ output: [{ content: [{ text }] }] }); }
        return Response.json({ choices: [{ message: { content: text } }] });
      };
      const value = await understandAiInput(db, 1, ["inventory.read", "products.read"], { text: "查 A102 库存", module: "inventory", capability: null, pending: null, history: [] });
      assert.deepEqual(value, { capability: "inventory.search", query: "A102" });
    }
    const db = { prepare: () => ({ bind: () => ({ first: async () => ({ company_id: 1, id: 2, name: "fixture", protocol: "openai_compatible", provider: "custom", base_url: "http://127.0.0.1:3148/v1", model: "fixture", api_key_encrypted: encrypted }) }) }) };
    const input = { text: "查库存", module: "inventory", capability: null, pending: null, history: [] };
    for (const response of [new Response("redirect", { status: 302, headers: { Location: "https://evil.example" } }), new Response("x".repeat(129 * 1024)), Response.json({ choices: [] })]) {
      globalThis.fetch = async () => response;
      await assert.rejects(understandAiInput(db, 1, ["inventory.read", "products.read"], input));
    }
    globalThis.fetch = async () => Response.json({ error: { message: "json required; test-only-provider-key", type: "invalid_request_error" } }, { status: 400 });
    await assert.rejects(understandAiInput(db, 1, ["inventory.read", "products.read"], input), error => {
      assert.equal(error.diagnostic.httpStatus, 400);
      assert.ok(error.diagnostic.providerBody.includes("json required"));
      assert.ok(!JSON.stringify(error.diagnostic).includes("test-only-provider-key"));
      return true;
    });
  } finally {
    globalThis.fetch = previous.fetch;
    for (const [key, value] of [["DATA_ENCRYPTION_KEY", previous.key], ["AI_SERVICE_ALLOWED_HOSTS", previous.allowed], ["APP_ENV", previous.app]]) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  }
});
