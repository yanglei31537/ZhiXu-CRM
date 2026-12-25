import { cp, mkdir, readdir, rm, stat } from "node:fs/promises";
import path from "node:path";

const root = process.cwd();
const standalone = path.join(root, ".next", "standalone");

if (!(await exists(path.join(standalone, "server.js")))) {
  throw new Error("Next.js standalone 构建不完整：缺少 .next/standalone/server.js");
}

// 防御性清理：即使未来某个文件追踪规则把开发 work 目录带入 standalone，
// 生产服务也不应携带历史离线包、日志或开发本地存储。
await rm(path.join(standalone, "work"), { recursive: true, force: true });
await mkdir(path.join(standalone, ".next"), { recursive: true });
await cp(path.join(root, ".next", "static"), path.join(standalone, ".next", "static"), { recursive: true, force: true });
if (await exists(path.join(root, "public"))) {
  await cp(path.join(root, "public"), path.join(standalone, "public"), { recursive: true, force: true });
}
await cp(path.join(root, "drizzle-postgres"), path.join(standalone, "drizzle-postgres"), { recursive: true, force: true });
const engine = path.join("native", "bin", process.platform === "win32" ? "zhixu-data.exe" : "zhixu-data");
if (await exists(path.join(root, engine))) {
  await mkdir(path.join(standalone, "native", "bin"), { recursive: true });
  await cp(path.join(root, engine), path.join(standalone, engine));
  await cp(path.join(root, "native/zhixu-data/THIRD-PARTY-NOTICES.txt"), path.join(standalone, "native/bin/THIRD-PARTY-NOTICES.txt"));
} else {
  await rm(path.join(standalone, engine), { force: true });
}
// File tracing can miss optional native DLLs and lazy collaborative document
// imports. Keep the runtime packages and their notices together in the bundle.
const runtimePackages = ["yjs", "lib0", "isomorphic.js"];
if (process.platform === "win32" && process.arch === "x64") {
  runtimePackages.push("sharp", "@img/sharp-win32-x64");
}
for (const name of runtimePackages) {
  const relative = path.join("node_modules", name);
  await cp(path.join(root, relative), path.join(standalone, relative), {
    recursive: true, force: true, dereference: true,
  });
}
await removeEnvironmentFiles(standalone);

async function exists(target) {
  try {
    await stat(target);
    return true;
  } catch {
    return false;
  }
}

async function removeEnvironmentFiles(directory) {
  const entries = await readdir(directory, { withFileTypes: true });
  for (const entry of entries) {
    const target = path.join(directory, entry.name);
    if (entry.isDirectory()) await removeEnvironmentFiles(target);
    else if (entry.isFile() && entry.name.startsWith(".env")) await rm(target, { force: true });
  }
}
