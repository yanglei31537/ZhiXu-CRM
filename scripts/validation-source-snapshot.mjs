import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { copyFile, lstat, mkdir, readFile, readdir, realpath, rmdir, symlink, unlink, writeFile } from "node:fs/promises";

const PREVIEW_DIRECTORIES = ["app", "lib", "db", "drizzle-postgres", "public", "types"];
const PREVIEW_CONFIG_FILES = ["package.json", "package-lock.json", "tsconfig.json", "next.config.ts", "postcss.config.mjs"];
function insidePath(parent, child) {
  const path = relative(resolve(parent), resolve(child));
  return path !== "" && !path.startsWith(`..${sep}`) && path !== ".." && !isAbsolute(path);
}

// The only shared directory is a verified dependencies junction. Source, generated
// types, Next cache, and preview uploads live in the repository's own work tree.
export async function createPreviewSnapshot(repoRoot, runId) {
  if (!/^[a-f0-9]{32}$/.test(runId)) throw new Error("Invalid preview run identifier");
  const canonicalRepo = await realpath(repoRoot);
  if (dirname(canonicalRepo) === canonicalRepo || relative(resolve(repoRoot), canonicalRepo) ||
      (process.platform === "win32" && !/^[a-z]:\\/i.test(canonicalRepo))) {
    throw new Error("Preview source must be an unlinked, local project directory");
  }
  const workRoot = resolve(canonicalRepo, "work");
  await mkdir(workRoot, { recursive: true });
  if ((await lstat(workRoot)).isSymbolicLink() || await realpath(workRoot) !== workRoot) throw new Error("Preview work directory cannot be a reparse point");
  const runRoot = resolve(workRoot, `historical-preview-${runId}`), snapshotRoot = resolve(runRoot, "source");
  if (!insidePath(workRoot, runRoot)) throw new Error("Preview root escaped work directory");
  const dependencies = await realpath(resolve(canonicalRepo, "node_modules"));
  if (!(await lstat(dependencies)).isDirectory()) throw new Error("Preview dependencies directory is unavailable");
  await mkdir(runRoot); await mkdir(snapshotRoot);
  const snapshot = { runRoot, snapshotRoot, workRoot, runId, dependencies };
  await writeFile(resolve(runRoot, "preview-owner.json"), JSON.stringify({ version: 1, runId, repoRoot: canonicalRepo }), { encoding: "utf8", flag: "wx" });
  let files = 0, bytes = 0;
  const copySource = async (sourcePath, destinationPath) => {
    const info = await lstat(sourcePath);
    if (info.isSymbolicLink()) throw new Error(`Refusing source reparse point: ${relative(canonicalRepo, sourcePath)}`);
    if (info.isDirectory()) {
      await mkdir(destinationPath, { recursive: true });
      for (const name of await readdir(sourcePath)) {
        if (name.startsWith(".env") || ["node_modules", ".next", ".next-validation", "storage"].includes(name)) continue;
        await copySource(resolve(sourcePath, name), resolve(destinationPath, name));
      }
    } else if (info.isFile()) {
      files++; bytes += info.size;
      if (files > 20_000 || bytes > 256 * 1024 * 1024) throw new Error("Preview source snapshot exceeds controlled 20,000 files / 256 MiB limit");
      await copyFile(sourcePath, destinationPath);
    } else throw new Error("Preview source contains a non-regular file");
  };
  try {
    for (const name of [...PREVIEW_DIRECTORIES, ...PREVIEW_CONFIG_FILES]) await copySource(resolve(canonicalRepo, name), resolve(snapshotRoot, name));
    // This PostCSS plugin is part of the application. Do not copy unrelated deployment scripts.
    const sourceScripts = resolve(canonicalRepo, "scripts");
    if ((await lstat(sourceScripts)).isSymbolicLink()) throw new Error("Refusing source reparse point: scripts");
    await mkdir(resolve(snapshotRoot, "scripts"));
    await copySource(resolve(sourceScripts, "postcss-zhixu-screen.cjs"), resolve(snapshotRoot, "scripts/postcss-zhixu-screen.cjs"));
    const nextConfigPath = resolve(snapshotRoot, "next.config.ts"), originalConfig = await readFile(nextConfigPath, "utf8");
    if (!originalConfig.includes("export default nextConfig;")) throw new Error("Unexpected Next config export; preview isolation must be reviewed");
    await writeFile(nextConfigPath, originalConfig.replace("export default nextConfig;", `export default {
  ...nextConfig,
  distDir: ".next-preview",
  output: undefined,
  // Linked packages resolve their own sibling dependencies within the repo root.
  // Next's project/baseDir is still the snapshot cwd, so next-env stays isolated.
  turbopack: { ...nextConfig.turbopack, root: ${JSON.stringify(canonicalRepo)} },
} satisfies NextConfig;`), "utf8");
    const tsconfigPath = resolve(snapshotRoot, "tsconfig.json"), tsconfig = JSON.parse(await readFile(tsconfigPath, "utf8"));
    tsconfig.include = tsconfig.include.filter(value => !value.startsWith(".next"));
    tsconfig.include.push(".next-preview/types/**/*.ts", ".next-preview/dev/types/**/*.ts");
    await writeFile(tsconfigPath, `${JSON.stringify(tsconfig, null, 2)}\n`, "utf8");
    await symlink(snapshot.dependencies, resolve(snapshotRoot, "node_modules"), process.platform === "win32" ? "junction" : "dir");
    if (!(await lstat(resolve(snapshotRoot, "node_modules"))).isSymbolicLink() || await realpath(resolve(snapshotRoot, "node_modules")) !== snapshot.dependencies) throw new Error("Preview dependency junction validation failed");
    return { ...snapshot, files, bytes };
  } catch (error) { await removePreviewSnapshot(snapshot); throw error; }
}

export async function removePreviewSnapshot(snapshot) {
  const { workRoot, runRoot, runId } = snapshot;
  if (!/^[a-f0-9]{32}$/.test(runId) || basename(runRoot) !== `historical-preview-${runId}` || dirname(runRoot) !== workRoot || !insidePath(workRoot, runRoot)) throw new Error("Refusing unexpected cleanup path");
  if ((await lstat(workRoot)).isSymbolicLink() || await realpath(workRoot) !== workRoot || (await lstat(runRoot)).isSymbolicLink()) throw new Error("Refusing reparse point preview root");
  const owner = JSON.parse(await readFile(resolve(runRoot, "preview-owner.json"), "utf8"));
  if (owner.runId !== runId || owner.version !== 1) throw new Error("Preview ownership marker mismatch");
  // Deliberately do not use recursive rm: unlink every junction/symlink itself,
  // never enumerate its target (especially shared node_modules).
  const removeOwnedPath = async path => {
    if (path !== runRoot && !insidePath(runRoot, path)) throw new Error("Cleanup escaped preview directory");
    const info = await lstat(path);
    if (info.isSymbolicLink() || !info.isDirectory()) { await unlink(path); return; }
    for (const name of await readdir(path)) await removeOwnedPath(resolve(path, name));
    await rmdir(path);
  };
  await removeOwnedPath(runRoot);
}

export function validationProcessEnvironment(overrides) {
  const operatingSystem = Object.fromEntries(Object.entries(process.env).filter(([key]) => /^(PATH|PATHEXT|SYSTEMROOT|WINDIR|COMSPEC|TEMP|TMP|USERPROFILE|LOCALAPPDATA|APPDATA|HOMEDRIVE|HOMEPATH|PROGRAMDATA|PROGRAMFILES|PROGRAMFILES\(X86\)|PROCESSOR_ARCHITECTURE|NUMBER_OF_PROCESSORS)$/i.test(key)));
  return { ...operatingSystem, ...overrides };
}

