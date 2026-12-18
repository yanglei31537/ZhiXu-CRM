import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import test from "node:test";

const root = new URL("../", import.meta.url);

test("the Edge app window exposes install-quality metadata without an offline service worker", async () => {
  const [layout, manifestText] = await Promise.all([
    readFile(new URL("app/layout.tsx", root), "utf8"),
    readFile(new URL("public/manifest.webmanifest", root), "utf8"),
  ]);
  const manifest = JSON.parse(manifestText);

  assert.equal(manifest.name, "智序企业管理系统");
  assert.equal(manifest.short_name, "智序");
  assert.equal(manifest.start_url, "/");
  assert.equal(manifest.scope, "/");
  assert.equal(manifest.display, "standalone");
  assert.match(manifest.theme_color, /^#[0-9a-f]{6}$/i);
  assert.ok(Array.isArray(manifest.icons) && manifest.icons.some((icon) => icon.src === "/favicon.svg"));
  assert.match(layout, /manifest: "\/manifest\.webmanifest"/);
  assert.match(layout, /applicationName: "智序企业管理系统"/);
  assert.match(layout, /export const viewport: Viewport = \{[\s\S]*themeColor:/);
  assert.equal(existsSync(new URL("public/sw.js", root)), false,
    "dynamic business pages must not be cached by a service worker");
  assert.equal(existsSync(new URL("public/service-worker.js", root)), false,
    "dynamic business pages must not be cached by a service worker");
});
