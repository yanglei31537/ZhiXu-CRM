import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const root = new URL("../", import.meta.url);
const source = path => readFile(new URL(path, root), "utf8");

test("package metadata, local guide and deployment examples match the current release", async () => {
  const [packageText, lockText, guide, delivery] = await Promise.all([
    source("package.json"),
    source("package-lock.json"),
    source("docs/user-guide.md"),
    source("docs/windows-delivery.md"),
  ]);
  const packageJson = JSON.parse(packageText);
  const lock = JSON.parse(lockText);

  assert.match(packageJson.version, /^\d+\.\d+\.\d+$/);
  assert.equal(lock.version, packageJson.version);
  assert.equal(lock.packages[""].version, packageJson.version);
  assert.ok(guide.includes(`适用版本：V${packageJson.version}（`));
  assert.ok(delivery.includes(`ZhiXuSystem-${packageJson.version}'`));
  assert.ok((await source("docs/本地独立版使用说明.txt")).includes(`版本：${packageJson.version}，`));
  for (const match of delivery.matchAll(/ZhiXuSystem-(\d+\.\d+\.\d+)/g)) assert.equal(match[1], packageJson.version);
});

test("the end-user guide covers the V1.4 enterprise workflow and honest upload limits", async () => {
  const guide = await source("docs/user-guide.md");
  for (const marker of [
    "现代业务工作台与多级导航",
    "组织员工与账号权限边界",
    "商品、供应商与自定义字段",
    "库存与不可变流水",
    "迁移项目与大文件边界",
  ]) {
    assert.match(guide, new RegExp(marker), `missing user-guide section: ${marker}`);
  }
  assert.match(guide, /AI 只生成权限建议，不会创建或修改登录账号/);
  assert.match(guide, /库存流水是不可变记录，不能直接编辑或删除/);
  assert.match(guide, /后台 Worker、对象存储分片、断点续传/);
  assert.match(guide, /不得对客户宣称 10GB 文件已经可用/);
  assert.match(guide, /当前可直接使用的历史数据同步导入仍受上文 20 MiB、5000 行等限制/);
});

test("delivery documents retain credential hygiene", async () => {
  const text = `${await source("docs/user-guide.md")}\n${await source("docs/windows-delivery.md")}`;
  assert.doesNotMatch(text, /sk-[A-Za-z0-9]{20,}/, "documentation must not contain a real cloud API key");
  assert.doesNotMatch(text, /SMTP[^\n]*(?:授权码|密码)[：:=]\s*[A-Za-z0-9]{12,}/i, "documentation must not contain a real SMTP secret");
  assert.match(text, /一次性管理员/);
  assert.match(text, /临时密码立即失效/);
});
