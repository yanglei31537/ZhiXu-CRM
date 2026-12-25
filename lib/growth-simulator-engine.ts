import type { CashInput, CashReport } from "./decision-model";
import { execFile } from "node:child_process";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { evaluateScenario, type NormalScenario, type ScenarioResult } from "./growth-simulator";

let running = 0, retryAt = 0;

export async function verifyProjection(inputs:(CashInput|null)[],expected:(CashReport|null)[],
  mode=process.env.ZHIXU_SIMULATOR_ENGINE ?? "auto"):Promise<"ts"|"rust"|"mismatch"> {
  if(mode==="ts" || running>=2) return "ts";
  running++;
  try {
    const value=JSON.parse(await nativeSimulation(JSON.stringify(inputs),"project"));
    return isDeepStrictEqual(value,expected)?"rust":"mismatch";
  } catch { return "ts"; }
  finally { running--; }
}
function nativeSimulation(input: string, command: "simulate" | "project" = "simulate") {
  const exe = path.resolve(process.cwd(), "native", "bin", process.platform === "win32" ? "zhixu-data.exe" : "zhixu-data");
  return new Promise<string>((resolve, reject) => {
    const child = execFile(exe, [command], {
      env: { NODE_ENV: process.env.NODE_ENV, SystemRoot: process.env.SystemRoot }, windowsHide: true, timeout: 1200,
      killSignal: "SIGKILL", maxBuffer: command === "project" ? 32768 : 8192, encoding: "utf8",
    }, (error, stdout) => error ? reject(new Error("native simulation unavailable")) : resolve(stdout));
    child.stdin?.on("error", () => child.kill());
    child.stdin?.end(input);
  });
}

export async function runSimulation(s: NormalScenario, mode = process.env.ZHIXU_SIMULATOR_ENGINE ?? "auto"):
Promise<{ engine: "rust" | "ts"; result: ScenarioResult }> {
  const result = evaluateScenario(s);
  if (running < 2 && (mode === "rust" || (mode === "auto" && Date.now() >= retryAt))) {
    running++;
    try {
      const reply = JSON.parse(await nativeSimulation(JSON.stringify(s)));
      // A stale binary, unsupported operation or any rounding disagreement cannot replace the local result.
      if (isDeepStrictEqual(reply, result)) return { engine: "rust", result: reply };
      retryAt = Date.now() + 60_000;
    } catch {
      retryAt = Date.now() + 60_000;
    } finally { running--; }
  }
  return { engine: "ts", result };
}
