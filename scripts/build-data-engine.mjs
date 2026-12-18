import { spawnSync } from "node:child_process";
import { copyFile, mkdir, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const crate = path.join(root, "native", "zhixu-data");
const target = path.join(crate, "target");
const name = process.platform === "win32" ? "zhixu-data.exe" : "zhixu-data";
const bin = path.join(root, "native", "bin", name);
const build = spawnSync("cargo", ["build", "--release", "--locked", "--target-dir", target],
  { cwd: crate, windowsHide: true, stdio: "inherit" });
if (process.argv.includes("--optional") && build.error?.code === "ENOENT") {
  await rm(bin, { force: true });
  console.warn("Cargo 未安装，本次构建使用内置迁移索引。");
} else {
  if (build.error) throw build.error;
  if (build.status !== 0) throw new Error("无法构建 Rust 迁移引擎");
  await mkdir(path.dirname(bin), { recursive: true });
  await copyFile(path.join(target, "release", name), bin);
  console.log("Rust 迁移引擎已构建", name);
}
