import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, mkdir, readFile, readdir, rmdir, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { withInitdbInput } from "../desktop/local-runtime.mjs";

test("an ASCII PostgreSQL installation keeps its default input directory", async () => {
  const result = await withInitdbInput(path.resolve("C:/portable/share"), "unused", async flags => flags);
  assert.deepEqual(result, []);
});

test("Chinese install path uses an isolated ASCII share during initdb only, including failed first attempts", {
  skip: process.platform !== "win32",
}, async () => {
  const base = await mkdtemp(path.join(tmpdir(), "zhixu-boot-"));
  const share = path.join(base, "免安装 资料");
  const file = path.join(share, "postgres.bki");
  await mkdir(share);
  await writeFile(file, "fixture");
  try {
    for (const profile of [base, path.join(base, "测试账户")]) {
      const paths = new Set();
      const run = fail => withInitdbInput(share, profile, async args => {
        assert.equal(args[0], "-L");
        assert.equal(args.length, 2);
        const input = args[1];
        assert.ok(path.isAbsolute(input));
        assert.match(input, /^[\x20-\x7e]+$/);
        assert.equal(path.dirname(path.dirname(input)), base);
        paths.add(input);
        assert.equal(await readFile(path.join(input, "postgres.bki"), "utf8"), "fixture");
        if (fail) throw new Error("test initdb interruption");
        return 0;
      }, base);
      await assert.rejects(run(true), /test initdb interruption/);
      assert.deepEqual(await readdir(base), ["免安装 资料"]);
      assert.equal(await run(false), 0);
      assert.equal(paths.size, 2);
      assert.deepEqual(await readdir(base), ["免安装 资料"]);
      assert.equal(await readFile(file, "utf8"), "fixture");
    }
  } finally {
    await unlink(file);
    await rmdir(share);
    await rmdir(base);
  }
});
