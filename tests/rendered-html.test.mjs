import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import test from "node:test";

const root = new URL("../", import.meta.url);

async function source(path) {
  return readFile(new URL(path, root), "utf8");
}

async function filesRecursively(path) {
  const directory = new URL(path, root);
  const entries = await readdir(directory, { withFileTypes: true });
  const nested = await Promise.all(
    entries.map(async (entry) => {
      const entryPath = `${path}/${entry.name}`;
      return entry.isDirectory() ? filesRecursively(entryPath) : [entryPath];
    }),
  );
  return nested.flat();
}

test("production Next.js bundle contains authentication and service configuration UI", async () => {
  const bundleFiles = (
    await Promise.all([
      filesRecursively(".next/server/app"),
      filesRecursively(".next/static/chunks"),
    ])
  )
    .flat()
    .filter((path) => /\.(?:js|html)$/.test(path));
  assert.ok(bundleFiles.length > 0, "next build must produce JavaScript assets");

  const bundle = (await Promise.all(bundleFiles.map(source))).join("\n");
  assert.match(bundle, /添加 AI 服务/);
  assert.match(bundle, /公司默认服务/);
  assert.match(bundle, /保存分流/);
  assert.match(bundle, /导入 JSON 配置/);
  assert.match(bundle, /下载 JSON 模板/);
  assert.match(bundle, /测试地址与鉴权/);
  assert.match(bundle, /gpt-5\.4-mini/);
  assert.match(bundle, /新服务将以停用状态保存/);
  assert.match(bundle, /登录企业管理系统/);
  assert.match(bundle, /企业级数据隔离与访问控制/);
  assert.match(bundle, /安全登录/);
  assert.match(bundle, /首次登录安全设置/);
  assert.match(bundle, /公司成员/);
});

test("client UI only presents controls backed by real workflows", async () => {
  const [page, readme] = await Promise.all([
    source("app/page.tsx"),
    source("README.md"),
  ]);

  assert.match(page, /识别结果为只读预览/);
  assert.match(page, /前往审核中心校正/);
  assert.match(page, /onOpenReview=\{\(\) => navigate\("review"\)\}/);
  assert.doesNotMatch(page, /<input defaultValue=\{row\.value\}/,
    "intake preview must not look editable when edits are not persisted");

  assert.doesNotMatch(page, /<button className="icon-text-btn"><ListFilter[^>]*\/>筛选<\/button>/);
  assert.doesNotMatch(page, /<button className="icon-text-btn"><Filter[^>]*\/>风险优先<\/button>/);
  assert.match(page, /已按风险排序/);
  assert.match(page, /sort\(\(left, right\) => right\.risk - left\.risk\)/);

  assert.match(page, /当前角色仅可查看 AI 服务连接状态/);
  assert.match(page, /\{canManage && <div className="service-card-actions">/,
    "read-only service viewers must not receive mutation controls");

  await import("../scripts/validation-typescript-loader.mjs");
  const { COMPANY_ROLES } = await import("../lib/auth.ts");
  assert.equal(COMPANY_ROLES.length, 8);
  const rows = readme.split(/\r?\n/).filter(line => /^\s*\|/.test(line))
    .map(line => line.split("|").slice(1).map(cell => cell.trim().replace(/\*\*/g, "")));
  for (const { label } of COMPANY_ROLES) {
    assert.ok(rows.some(([role, duties]) => role === label && duties?.length), `Missing role or duties for ${label}`);
  }
  assert.doesNotMatch(readme, /(?:六|七|6|7)\s*种角色/);
});

test("standard Node.js deployment artifacts are configured", async () => {
  const [packageJson, nextConfig, dockerfile, healthRoute, readyRoute] = await Promise.all([
    source("package.json"),
    source("next.config.ts"),
    source("Dockerfile"),
    source("app/api/health/route.ts"),
    source("app/api/ready/route.ts"),
  ]);

  const manifest = JSON.parse(packageJson);
  assert.equal(manifest.scripts.dev, "next dev --hostname 0.0.0.0");
  assert.equal(manifest.scripts.build, "node scripts/build-data-engine.mjs --optional && next build && node scripts/prepare-standalone.mjs");
  assert.equal(manifest.scripts["build:rust"], "node scripts/build-data-engine.mjs");
  assert.match(dockerfile, /cargo build --release --locked/);
  assert.match(dockerfile, /COPY --from=rust-engine .*zhixu-data .*native\/bin\/zhixu-data/);
  assert.equal(manifest.scripts.start, "node .next/standalone/server.js");
  assert.match(manifest.scripts.build, /prepare-standalone\.mjs/);
  assert.ok(manifest.dependencies.pg, "PostgreSQL driver must be installed");
  assert.ok(manifest.dependencies["ali-oss"], "Alibaba Cloud OSS SDK must be installed");
  assert.equal(manifest.devDependencies.vinext, undefined);
  assert.equal(manifest.devDependencies.vite, undefined);
  assert.equal(manifest.devDependencies.wrangler, undefined);
  assert.match(nextConfig, /output: "standalone"/);
  assert.match(nextConfig, /outputFileTracingExcludes:[\s\S]*"\.\/work\/\*\*"/,
    "standalone releases must exclude the development work directory");
  assert.match(dockerfile, /FROM node:22-bookworm-slim/);
  assert.match(dockerfile, /CMD \["node", "server\.js"\]/);
  assert.match(healthRoute, /status: "ok"/);
  assert.match(readyRoute, /await ensureDatabase\(\)/);
  assert.match(readyRoute, /SELECT 1/);
  assert.match(readyRoute, /status: "not_ready"/);
  const runtime = await source("db/runtime.ts");
  const prepareStandalone = await source("scripts/prepare-standalone.mjs");
  const standaloneFiles = await filesRecursively(".next/standalone");
  assert.match(runtime, /drizzle-orm\/node-postgres\/migrator/);
  assert.match(runtime, /applyDatabaseMigrations/);
  assert.doesNotMatch(runtime, /POSTGRES_SCHEMA_STATEMENTS/);
  assert.match(prepareStandalone, /removeEnvironmentFiles/);
  assert.match(prepareStandalone, /rm\(path\.join\(standalone, "work"\), \{ recursive: true, force: true \}\)/,
    "standalone assembly must defensively remove any traced development work directory");
  assert.equal(standaloneFiles.some(file => file.split("/").at(-1)?.startsWith(".env")), false,
    "standalone releases must never contain build-machine environment files");
  assert.ok(standaloneFiles.includes(".next/standalone/drizzle-postgres/meta/_journal.json"));
});

test("service configuration routes enforce company scope, edit revisions and safe activation", async () => {
  const [collectionRoute, itemRoute, testRoute, serviceHelpers, page] = await Promise.all([
    source("app/api/service-configs/route.ts"),
    source("app/api/service-configs/[id]/route.ts"),
    source("app/api/service-configs/[id]/test/route.ts"),
    source("lib/service-configs.ts"),
    source("app/page.tsx"),
  ]);

  assert.match(collectionRoute, /0, values\.timeoutSeconds, values\.maxRetries, "inactive"/);
  assert.match(itemRoute, /WHERE id=\? AND company_id=\?/);
  assert.match(itemRoute, /启用前必须先完成连接测试/);
  assert.match(itemRoute, /connectionChanged && current\.enabled/);
  assert.match(itemRoute, /INSERT INTO ai_service_routes/);
  assert.doesNotMatch(itemRoute, /UPDATE service_configs SET enabled=0/);
  assert.match(collectionRoute, /readAiRoutes\(db, companyId\)/);
  assert.match(itemRoute, /last_test_status='not_tested'/);
  assert.match(itemRoute, /revision=revision\+1/);
  assert.match(itemRoute, /const expectedRevision = Number\(payload\.revision\)/);
  assert.match(itemRoute, /revision=\?/);
  assert.match(itemRoute, /DELETE FROM service_configs WHERE id=\? AND company_id=\? AND revision=\?/);
  assert.match(page, /body\.revision = editing\.revision/);
  assert.match(page, /revision: config\.revision/);
  assert.match(page, /revision=\$\{config\.revision\}/);
  assert.match(testRoute, /WHERE id=\? AND company_id=\?/);
  assert.match(testRoute, /AND revision=\?/);
  assert.match(testRoute, /尚未执行实际订单识别|尚未验证实际文件识别协议/);
  assert.match(serviceHelpers, /validateServiceUrlSecurity/);
  assert.match(serviceHelpers, /AI_SERVICE_ALLOWED_HOSTS/);
  assert.match(serviceHelpers, /isBlockedNetworkHost/);
  assert.match(serviceHelpers, /lookup\(hostname, \{ all: true/);
});

test("smart intake uses encrypted company service settings, OSS V4 signing and strict validation", async () => {
  const [extractor, secrets, intake, storage, migration, financialMigration] = await Promise.all([
    source("lib/order-extractor.ts"),
    source("lib/secrets.ts"),
    source("lib/intake-service.ts"),
    source("lib/storage.ts"),
    source("drizzle-postgres/0000_adorable_omega_sentinel.sql"),
    source("drizzle-postgres/0001_daffy_proemial_gods.sql"),
  ]);

  assert.match(extractor, /extractOpenAiResponses/);
  assert.match(extractor, /type: "input_file"/);
  assert.match(extractor, /config\.provider === "alibaba_bailian"/);
  assert.match(extractor, /enable_thinking: false/);
  assert.match(extractor, /response_format: \{ type: "json_object" \}/);
  assert.match(extractor, /只返回\s*JSON\s*对象/);
  assert.match(extractor, /ALIBABA_BAILIAN_IMAGE_LIMIT_BYTES = 7 \* 1024 \* 1024/);
  assert.match(extractor, /阿里百炼图片不能超过 7MB/);
  assert.match(extractor, /DEMO_MODE/);
  assert.match(extractor, /税率必须在 0 到 1 之间/);
  assert.match(extractor, /validateServiceUrlSecurity/);
  assert.match(extractor, /redirect: "manual"/);
  assert.match(secrets, /AES-GCM/);
  assert.match(secrets, /DATA_ENCRYPTION_KEY/);
  assert.match(intake, /请选择有效的公司/);
  assert.match(intake, /status: 502/);
  assert.match(storage, /authorizationV4: true/);
  assert.match(storage, /signatureUrlV4/);
  assert.match(storage, /encodeURIComponent\(value\)/);
  assert.match(storage, /x-oss-object-acl.*private/s);
  assert.match(migration, /service_configs_one_enabled_type_uidx/);
  assert.match(financialMigration, /numeric\(18, 2\)/);
  assert.match(financialMigration, /orders_tax_rate_check/);
});

test("Alibaba Bailian preset uses the structured-output capable vision model", async () => {
  const page = await source("app/page.tsx");
  assert.match(page, /alibaba_bailian:[\s\S]*model: "qwen4-max"/);
  assert.doesNotMatch(page, /model: "qwen-vl-plus"/);
});
