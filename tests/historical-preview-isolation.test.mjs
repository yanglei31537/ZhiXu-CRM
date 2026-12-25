import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { createPreviewSnapshot, removePreviewSnapshot, validationProcessEnvironment } from "../scripts/validation-source-snapshot.mjs";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));
const script = await fs.readFile(new URL("../scripts/start-historical-migration-preview.mjs", import.meta.url), "utf8");
const fixture = async () => {
  const root = path.resolve(repoRoot, "work", `preview-isolation-test-${randomUUID().replaceAll("-", "")}`);
  assert.ok(root.startsWith(path.resolve(repoRoot, "work") + path.sep)); await fs.mkdir(path.dirname(root), { recursive: true }); await fs.mkdir(root);
  for (const directory of ["app", "lib", "db", "drizzle-postgres", "public", "types", "node_modules"]) { await fs.mkdir(path.join(root, directory)); await fs.writeFile(path.join(root, directory, "sentinel.txt"), directory); }
  await fs.writeFile(path.join(root, "next.config.ts"), "const nextConfig = {}; export default nextConfig;");
  await fs.writeFile(path.join(root, "tsconfig.json"), JSON.stringify({ include: ["next-env.d.ts", "**/*.ts", ".next/types/**/*.ts", ".next-validation/dev/types/**/*.ts"] }));
  for (const file of ["package.json", "package-lock.json"]) await fs.writeFile(path.join(root, file), "{}");
  await fs.mkdir(path.join(root, "scripts"), { recursive: true });
  await fs.writeFile(path.join(root, "scripts/postcss-zhixu-screen.cjs"), "module.exports = {};");
  await fs.writeFile(path.join(root, "scripts/local-only.cjs"), "private");
  await fs.writeFile(path.join(root, "postcss.config.mjs"), "export default {};");
  await fs.writeFile(path.join(root, "next-env.d.ts"), "original development generated types");
  await fs.writeFile(path.join(root, ".env.local"), "DO_NOT_COPY=secret");
  await fs.writeFile(path.join(root, "lib", ".env.private"), "DO_NOT_COPY=secret");
  return root;
};
// Test cleanup also never recursively follows links.
async function removeFixture(root) {
  assert.ok(root.startsWith(path.resolve(repoRoot, "work") + path.sep));
  const remove = async target => {
    const info = await fs.lstat(target);
    if (info.isSymbolicLink() || !info.isDirectory()) return fs.unlink(target);
    for (const entry of await fs.readdir(target)) await remove(path.join(target, entry));
    await fs.rmdir(target);
  };
  await remove(root);
}

test("preview copies only source/config whitelist, owns its generated files, and shares only a verified dependency link", async () => {
  const root = await fixture();
  try {
    const snapshot = await createPreviewSnapshot(root, randomUUID().replaceAll("-", ""));
    assert.deepEqual(await fs.readdir(path.join(snapshot.snapshotRoot, "scripts")), ["postcss-zhixu-screen.cjs"]);
    assert.equal(await fs.readFile(path.join(snapshot.snapshotRoot, "app", "sentinel.txt"), "utf8"), "app");
    for (const excluded of [".env.local", "lib/.env.private", "next-env.d.ts", ".next", "storage"]) await assert.rejects(fs.access(path.join(snapshot.snapshotRoot, excluded)), { code: "ENOENT" });
    assert.equal((await fs.lstat(path.join(snapshot.snapshotRoot, "node_modules"))).isSymbolicLink(), true);
    assert.equal(await fs.realpath(path.join(snapshot.snapshotRoot, "node_modules")), await fs.realpath(path.join(root, "node_modules")));
    const config = await fs.readFile(path.join(snapshot.snapshotRoot, "next.config.ts"), "utf8");
    assert.ok(config.includes(JSON.stringify(await fs.realpath(root)))); assert.ok(config.includes('distDir: ".next-preview"'));
    assert.deepEqual(JSON.parse(await fs.readFile(path.join(snapshot.snapshotRoot, "tsconfig.json"), "utf8")).include, ["next-env.d.ts", "**/*.ts", ".next-preview/types/**/*.ts", ".next-preview/dev/types/**/*.ts"]);
    assert.equal(await fs.readFile(path.join(root, "next-env.d.ts"), "utf8"), "original development generated types");
    await removePreviewSnapshot(snapshot); await assert.rejects(fs.access(snapshot.runRoot), { code: "ENOENT" });
    assert.equal(await fs.readFile(path.join(root, "node_modules", "sentinel.txt"), "utf8"), "node_modules");
  } finally { await removeFixture(root); }
});

test("STOP snapshot cleanup unlinks nested junctions without deleting any target contents", async () => {
  const root = await fixture();
  try {
    const snapshot = await createPreviewSnapshot(root, randomUUID().replaceAll("-", ""));
    await fs.mkdir(path.join(snapshot.snapshotRoot, ".next-preview"));
    await fs.symlink(path.join(root, "public"), path.join(snapshot.snapshotRoot, ".next-preview", "shared-link"), process.platform === "win32" ? "junction" : "dir");
    await removePreviewSnapshot(snapshot);
    assert.equal(await fs.readFile(path.join(root, "public", "sentinel.txt"), "utf8"), "public");
    assert.equal(await fs.readFile(path.join(root, "node_modules", "sentinel.txt"), "utf8"), "node_modules");
  } finally { await removeFixture(root); }
});

test("unexpected identifiers or ownership markers cannot select a different cleanup tree", async () => {
  const root = await fixture();
  try {
    await assert.rejects(createPreviewSnapshot(root, "../source"), /Invalid preview run identifier/);
    const snapshot = await createPreviewSnapshot(root, randomUUID().replaceAll("-", ""));
    await assert.rejects(removePreviewSnapshot({ ...snapshot, runRoot: root }), /Refusing unexpected cleanup path/);
    const ownerPath = path.join(snapshot.runRoot, "preview-owner.json"), owner = await fs.readFile(ownerPath, "utf8");
    await fs.writeFile(ownerPath, JSON.stringify({ version: 1, runId: "different" }));
    await assert.rejects(removePreviewSnapshot(snapshot), /ownership marker mismatch/);
    assert.equal(await fs.readFile(path.join(root, "node_modules", "sentinel.txt"), "utf8"), "node_modules");
    await fs.writeFile(ownerPath, owner); await removePreviewSnapshot(snapshot);
  } finally { await removeFixture(root); }
});

test("source reparse points fail closed and clean only the newly created partial snapshot", async () => {
  const root = await fixture(), runId = randomUUID().replaceAll("-", "");
  try {
    await fs.symlink(path.join(root, "node_modules"), path.join(root, "public", "unsafe-source-link"), process.platform === "win32" ? "junction" : "dir");
    await assert.rejects(createPreviewSnapshot(root, runId), /Refusing source reparse point/);
    await assert.rejects(fs.access(path.join(root, "work", `historical-preview-${runId}`)), { code: "ENOENT" });
    assert.equal(await fs.readFile(path.join(root, "node_modules", "sentinel.txt"), "utf8"), "node_modules");
  } finally { await removeFixture(root); }
});

test("preview process runs from snapshot and seed-only does not occupy the browser port", () => {
  assert.match(script, /if \(!seedOnly\) await new Promise/);
  assert.match(script, /if \(!seedOnly\) \{\s+if \(stopRequested\)[^\n]+\s+snapshot = await createPreviewSnapshot/);
  assert.match(script, /cwd: snapshot\.snapshotRoot/);
  assert.match(script, /LOCAL_STORAGE_PATH: resolve\(snapshot\.runRoot, "storage"\)/);
  assert.match(script, /MIGRATIONS_PATH: resolve\(snapshot\.snapshotRoot, "drizzle-postgres"\)/);
  assert.match(script, /const childEnv = validationProcessEnvironment\(/);
  assert.doesNotMatch(script, /const childEnv = \{ \.\.\.process\.env \}/);
  assert.match(script, /sourceTypesUnchanged: true/);
});

test("child environment carries OS essentials and explicit isolated values, never unrelated provider secrets", () => {
  const key = "VALIDATION_TEST_SECRET", previous = process.env[key]; process.env[key] = "do-not-forward";
  try {
    const env = validationProcessEnvironment({ DATABASE_URL: "isolated-only", DATA_ENCRYPTION_KEY: "generated-test-key" });
    assert.equal(env[key], undefined); assert.equal(env.DATABASE_URL, "isolated-only"); assert.equal(env.DATA_ENCRYPTION_KEY, "generated-test-key");
    const pathKey = Object.keys(process.env).find(key => key.toUpperCase() === "PATH"); if (pathKey) assert.equal(env[pathKey], process.env[pathKey]);
  } finally { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; }
});

test("complete workflow regression reuses snapshot isolation and never claims the development or browser-preview port", async () => {
  const workflow = await fs.readFile(new URL("../scripts/validate-crm-workflows.mjs", import.meta.url), "utf8");
  assert.match(workflow, /from "\.\/validation-source-snapshot\.mjs"/);
  assert.match(workflow, /cwd: snapshot\.snapshotRoot/);
  assert.match(workflow, /port >= 3003 && port <= 3999/);
  assert.match(workflow, /validationProcessEnvironment\(/);
  assert.match(workflow, /removePreviewSnapshot\(snapshot\)/);
  assert.match(workflow, /assert\.equal\(await readFile\(resolve\(repoRoot, "next-env\.d\.ts"\), "utf8"\), originalTypes/);
  assert.doesNotMatch(workflow, /cwd: process\.cwd\(\)|env: \{ \.\.\.process\.env/);
});
