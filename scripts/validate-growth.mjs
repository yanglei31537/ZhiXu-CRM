// Always provision a private, short-lived cluster. Never take a database URL as an argument.
import { randomBytes } from "node:crypto";
import { createServer } from "node:net";
import { execFileSync, spawn } from "node:child_process";
import { access, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";

const suites = [
  ["decision", "zx_decision_test", "ZHIXU_TEST_DECISION"],
  ["orders-postgres", "zx_credit2", "ZHIXU_TEST_ORDER_CREDIT"],
  ["pool", "zx_leads2", "ZHIXU_POOL_TEST"],
  ["forecast", "zx_forecast2", "ZHIXU_FORECAST_TEST"],
  ["automation", "zx_automation2", "ZHIXU_V2_FIXTURE"],
  ["receipts-postgres", "zx_quote2", "ZHIXU_RECEIPT_LAB"],
  ["cases", "zx_cases2", "ZHIXU_CASES_TEST"],
  ["merge", "zx_merge2", "ZHIXU_TEST_MERGE"],
  ["repeat-postgres", "zx_repeat2", "ZX_REPEAT_INTEGRATION"],
  ["migration", "zx_migration2", "ZHIXU_TEST_MIGRATION"],
  ["workspace", "zx_workbench_test", "ZHIXU_TEST_WORKSPACE"],
  ["demo", "zx_trial_test", "ZHIXU_TEST_TRIAL"],
].filter(([name]) => !process.argv.includes("--decision") || name === "decision");
if (!process.env.VALIDATION_POSTGRES_BIN) throw new Error("请用 VALIDATION_POSTGRES_BIN 指定本机 PostgreSQL 工具目录");
const bin = await realpath(process.env.VALIDATION_POSTGRES_BIN);
const root = dirname(dirname(fileURLToPath(import.meta.url)));
const program = name => join(bin, name + (process.platform === "win32" ? ".exe" : ""));
await Promise.all(["initdb", "pg_ctl"].map(name => access(program(name))));
const parent = await realpath(tmpdir());
const temp = await mkdtemp(join(parent, "zhixu-growth-"));
const data = join(temp, "data");
const pwfile = join(temp, "init");
const secret = () => randomBytes(32).toString("hex");
const password = () => "Qa#7-" + secret().slice(0, 36).match(/../g).join("-");
const admin = secret();
const baseEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) =>
  /^(systemroot|windir|temp|tmp|tmpdir|path|pathext|home|userprofile|comspec|localappdata|lang)$/i.test(k)));
const run = (name, args) => execFileSync(program(name), args, {
  env: baseEnv, windowsHide: true, stdio: ["ignore", "ignore", "inherit"], timeout: 75_000,
});
async function reservePort() {
  return new Promise((resolve, reject) => {
    const socket = createServer().once("error", reject);
    socket.listen(0,"127.0.0.1",() => {
      const port = socket.address().port;
      socket.close(error => error ? reject(error) : resolve(port));
    });
  });
}
async function suite([name, database, flag], port) {
  const storage = join(temp, database);
  await mkdir(storage);
  const env = {
    ...baseEnv, APP_ENV: "test", AUTH_COOKIE_SECURE: "false", NODE_ENV: "test", DB_SSL_MODE:"disable",
    DATABASE_URL: `postgresql://postgres:${admin}@127.0.0.1:${port}/${database}`,
    DATA_ENCRYPTION_KEY: secret(), AUTH_IP_HASH_KEY: secret(), DEMO_MODE: ["demo","decision"].includes(name) ? "false" : "true", STORAGE_DRIVER: "local",
    LOCAL_STORAGE_PATH: storage, MIGRATIONS_PATH: join(root, "drizzle-postgres"),
    INITIAL_ADMIN_USERNAME: "demo_admin", INITIAL_ADMIN_PASSWORD: password(), MIGRATION_TEST_PASSWORD: password(),
    ZHIXU_GROWTH_WORKER: "off", NEXT_TELEMETRY_DISABLED: "1", [flag]: flag === "ZHIXU_V2_FIXTURE" ? database : "1",
  };
  if (name === "decision" && process.env.VALIDATION_PLAYWRIGHT_MODULE) {
    env.VALIDATION_PLAYWRIGHT_MODULE = process.env.VALIDATION_PLAYWRIGHT_MODULE;
    if (process.env.VALIDATION_BROWSER_PATH) env.VALIDATION_BROWSER_PATH = process.env.VALIDATION_BROWSER_PATH;
  }
  const specs=[`tests/growth-${name}.test.mjs`];
  if (name === "workspace") specs.push("tests/bootstrap-sales.test.mjs");
  const base = await check(name, specs);
  if (!base.ok || name !== "migration") return base;
  // This fixture has now completed first login through the real password flow.
  // Reuse it without bypassing sign-in or forcing a database state.
  const checks = [base];
  for (const [step, variable] of [
    ["migration-lookups","ZHIXU_TEST_MIGRATION"],
    ["migration-parallel","ZHIXU_TEST_MIGRATION_PARALLEL"],
    ["migration-csv","ZHIXU_TEST_LARGE_CSV"],
  ]) {
    env[variable]="1";
    checks.push(await check(step,[`tests/growth-${step}.test.mjs`]));
    delete env[variable];
  }
  return {ok: checks.every(c=>c.ok), pass:checks.reduce((total,c)=>total+(c.pass||0),0)};
  function check(label, files) {
    return new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ["--experimental-strip-types","--test","--test-reporter=spec",...files],
        { cwd:root, windowsHide:true, env, stdio:["ignore","pipe","pipe"], timeout:240_000 });
      let log="";
      const collect = data => { if(log.length < 512_000) log+=data.toString("utf8"); };
      child.stdout.on("data",collect); child.stderr.on("data",collect);
      child.on("error",reject);
      child.on("close",code=>{
        const pass=Number(log.match(/ℹ pass (\d+)/)?.[1]);
        const ok=code === 0 && pass>0 && /ℹ skipped 0\b/.test(log);
        console.log(`${ok ? "通过" : "失败"}  ${label}  ${pass || 0} 项通过`);
        if (!ok) {
          for (const key of ["DATABASE_URL","INITIAL_ADMIN_PASSWORD","DATA_ENCRYPTION_KEY","AUTH_IP_HASH_KEY","MIGRATION_TEST_PASSWORD"])
            log=log.replaceAll(env[key], "[private]");
          console.error(log.replaceAll(admin,"[private]").slice(-3600));
        }
        resolve({ok,pass});
      });
    });
  }
}
let running=false;
try {
  const port=await reservePort();
  await writeFile(pwfile,admin,{mode:0o600,flag:"wx"});
  run("initdb",["-D",data,"-U","postgres","-A","scram-sha-256","--pwfile",pwfile,"--encoding=UTF8","--locale=C"]);
  await rm(pwfile);
  run("pg_ctl",["-D",data,"-l",join(temp,"postgres.log"),"-o",`-F -h 127.0.0.1 -p ${port}`,"-w","start"]);
  running=true;
  const owner=new pg.Client({host:"127.0.0.1",port,user:"postgres",password:admin,database:"postgres",ssl:false});
  await owner.connect();
  try {
    for (const [,database] of suites) await owner.query(`CREATE DATABASE "${database}"`);
  } finally { await owner.end(); }
  const results=[];
  let next=0;
  const worker=async()=>{
    while(next<suites.length) results.push(await suite(suites[next++],port));
  };
  const checks=await Promise.allSettled([worker(),worker(),worker()]);
  if (checks.some(c=>c.status==="rejected") || results.length!==suites.length || results.some(r=>!r.ok)) process.exitCode=1;
  console.log(`独立 PostgreSQL · ${results.length} 组 · ${results.reduce((n,r)=>n+(r.pass||0),0)} 项通过`);
} finally {
  if(running) run("pg_ctl",["-D",data,"-m","fast","-w","stop"]);
  const actual=await realpath(temp);
  if(dirname(actual)!==parent || !/^zhixu-growth-[a-z0-9]+$/i.test(basename(actual))) throw new Error("临时目录与本轮测试不匹配");
  await rm(actual,{recursive:true,maxRetries:4,retryDelay:300});
}
