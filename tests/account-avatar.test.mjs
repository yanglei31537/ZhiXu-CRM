import "../scripts/validation-typescript-loader.mjs";
import { createHash } from "node:crypto";
import { registerHooks } from "node:module";
import { test, after } from "node:test";
import assert from "node:assert/strict";
import sharp from "sharp";

const { normalizeImage, AVATAR_BYTES } = await import("../lib/safe-image.ts");
const { readAvatar, limitAvatarChanges } = await import("../lib/avatar-request.ts");

const portrait = (width = 90, height = 160) => sharp({ create: { width, height, channels: 3, background: "#245778" } });
const source = await portrait().withMetadata({ orientation: 6 }).png().toBuffer();
const origin = "https://avatar.test";

test("avatar decodes, orients, preserves the full portrait, strips metadata and emits a small square JPEG", async () => {
  assert.ok((await sharp(source).metadata()).exif);
  const jpeg = await normalizeImage(source, "image/png", "avatar");
  const meta = await sharp(jpeg).metadata();
  assert.equal(meta.format, "jpeg");
  assert.equal(meta.width, 384);
  assert.equal(meta.height, 384);
  assert.equal(meta.exif, undefined);
  assert.equal(meta.icc, undefined);
  assert.ok(jpeg.length < 262145);
  const pixels = await sharp(jpeg).raw().toBuffer();
  assert.ok(pixels[0] > 240); // Top letterbox after rotation.
  assert.ok(pixels[192 * 384 * 3] < 80);
  for (const [format, mime] of [["jpeg", "image/jpeg"], ["webp", "image/webp"]]) {
    const bytes = await portrait()[format]().toBuffer();
    assert.equal((await sharp(await normalizeImage(bytes, mime, "avatar")).metadata()).format, "jpeg");
  }
});

test("assistant image keeps the aspect ratio without enlarging or cropping", async () => {
  for (const [width, height, expectedWidth, expectedHeight] of [[80, 40, 80, 40], [2400, 480, 2048, 410]]) {
    const bytes = await portrait(width, height).jpeg().toBuffer();
    const out = await normalizeImage(bytes, "image/jpeg", "assistant");
    const meta = await sharp(out).metadata();
    assert.deepEqual([meta.width, meta.height], [expectedWidth, expectedHeight]);
  }
});

test("rejects MIME spoofing, SVG, animated containers, corrupt images, excessive pixels and bytes", async () => {
  const animated = Buffer.from(source);
  animated.write("acTL", 12);
  const webp = await portrait().withMetadata().webp().toBuffer();
  webp[20] |= 2;
  for (const [bytes, mime, status] of [
    [Buffer.from("<svg/>"), "image/svg+xml", 415],
    [Buffer.from("<svg/>"), "image/jpeg", 415],
    [source, "image/webp", 415],
    [source.subarray(0, -2), "image/png", 400],
    [animated, "image/png", 400],
    [webp, "image/webp", 400],
    [Buffer.from("ffd8ff0000ffd9", "hex"), "image/jpeg", 400],
    [Buffer.alloc(AVATAR_BYTES + 1), "image/png", 413],
    [await portrait(4000, 4001).png().toBuffer(), "image/png", 413],
  ]) await assert.rejects(normalizeImage(bytes, mime, "avatar"), { status });
});

test("raw upload enforces actual size even without an honest Content-Length", async () => {
  const upload = (body, headers) => new Request(origin, {
    method: "POST", duplex: "half", body, headers: { "Content-Type": "image/png", ...headers },
  });
  await assert.rejects(readAvatar(upload(source, { "Content-Length": String(AVATAR_BYTES + 1) })), { status: 413 });
  await assert.rejects(readAvatar(upload(source, { "Content-Length": "8" })), { status: 400 });
  await assert.rejects(readAvatar(upload(source, { "Content-Encoding": "gzip" })), { status: 415 });
  const chunks = new ReadableStream({ start(ctrl) {
    ctrl.enqueue(Buffer.alloc(AVATAR_BYTES));
    ctrl.enqueue(Buffer.from([0]));
    ctrl.close();
  } });
  await assert.rejects(readAvatar(upload(chunks)), { status: 413 });
});

test("avatar requests are limited by account and process, including failed attempts", async () => {
  const work = async () => true;
  const pending = [71, 72, 73, 74].map(() => Promise.withResolvers());
  const jobs = pending.map((item, index) => limitAvatarChanges(71 + index, () => item.promise));
  await assert.rejects(limitAvatarChanges(80, work), { status: 429 });
  pending[3].resolve();
  await jobs[3];
  await assert.rejects(limitAvatarChanges(71, work), { status: 429 });
  pending.forEach(item => item.resolve());
  await Promise.all(jobs);
  for (let i = 0; i < 12; i++) {
    await assert.rejects(limitAvatarChanges(81, async () => { throw Error("bad image"); }), /bad image/);
  }
  await assert.rejects(limitAvatarChanges(81, work), { status: 429 });
  assert.equal(await limitAvatarChanges(82, work), true);
});

// Exercise the real route, session checks and origin checks against an in-memory DB stand-in.
const hooks = registerHooks({
  load(url, context, next) {
    if (url.endsWith("/db/runtime.ts")) return {
      format: "module", shortCircuit: true,
      source: 'export const ensureDatabase = async () => globalThis.avatarTestDb; export const getRuntimeEnv = () => ({ APP_ENV: "production" });',
    };
    return next(url, context);
  },
});
const route = await import("../app/api/account/avatar/route.ts");
const { getSessionCookieName } = await import("../lib/auth.ts");
hooks.deregister();
after(() => { delete globalThis.avatarTestDb; });

test("route isolates accounts, resists cross-site writes, previews without storage, audits only events and removes", async () => {
  const rows = new Map();
  const audits = [];
  const token = id => String(id).repeat(43);
  const tokenIds = new Map([1, 2, 3].map(id => [createHash("sha256").update(token(id)).digest("hex"), id]));
  globalThis.avatarTestDb = {
    prepare: sql => ({
      bind: (...args) => ({
        sql, args,
        first: async () => {
          const [key] = args;
          if (sql.includes("FROM sessions")) {
            const id = tokenIds.get(key);
            return id && { id, expires_at: new Date(Date.now() + 60000), status: "active", last_seen_at: new Date(), must_change_password: id === 3 ? 1 : 0 };
          }
          assert.match(sql, /SELECT jpeg FROM account_avatars WHERE user_id=\?/);
          return rows.get(key);
        },
      }),
    }),
    async batch([change, audit]) {
      const [id, jpeg] = change.args;
      assert.equal(audit.args[0], id);
      assert.match(audit.sql, /INSERT INTO audit_logs/);
      if (change.sql.includes("INSERT INTO account_avatars")) rows.set(id, { jpeg });
      else { assert.match(change.sql, /DELETE FROM account_avatars WHERE user_id=\?/); rows.delete(id); }
      audits.push(JSON.parse(audit.args.at(-1)));
    },
  };
  function call(method, id, overrides = {}) {
    const headers = { origin, "Content-Type": "image/png", "X-Zhixu-Account": String(id), ...overrides };
    if (id) headers.cookie = getSessionCookieName() + "=" + token(id);
    const request = new Request(origin + "/api/account/avatar?userId=2", {
      method, headers, body: ["POST", "PUT"].includes(method) ? source : undefined,
    });
    return route[method](request);
  }
  assert.equal((await call("GET", 0)).status, 401);
  assert.equal((await call("PUT", 1, { origin: "https://elsewhere.test" })).status, 403);
  assert.equal((await call("PUT", 1, { "X-Zhixu-Account": "2" })).status, 403);
  assert.equal((await call("PUT", 3)).status, 403);
  assert.equal((await call("GET", 1)).status, 204);
  const preview = await call("POST", 1);
  assert.equal(preview.status, 200);
  assert.equal(rows.size, 0);
  assert.equal(audits.length, 0);
  assert.equal((await call("PUT", 1)).status, 200);
  assert.equal((await call("GET", 2)).status, 204);
  const saved = await call("GET", 1);
  assert.equal(saved.headers.get("Content-Type"), "image/jpeg");
  assert.match(saved.headers.get("Cache-Control"), /no-store/);
  assert.equal(saved.headers.get("Cross-Origin-Resource-Policy"), "same-origin");
  assert.deepEqual(Buffer.from(await saved.arrayBuffer()), Buffer.from(await preview.arrayBuffer()));
  assert.equal((await call("DELETE", 1)).status, 200);
  assert.equal((await call("GET", 1)).status, 204);
  assert.deepEqual(audits, [{ avatar: "replace" }, { avatar: "remove" }]);
});
