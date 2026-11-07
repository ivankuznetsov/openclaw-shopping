import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
export const REPO = path.join(here, "..");
export const BIN = path.join(REPO, "bin", "wants.mjs");
export const CHILD = path.join(here, "support", "sqlite-child.mjs");

let counter = 0;
let defaultCwd = null;
const BASE_MS = Date.UTC(2026, 0, 1, 0, 0, 0);

export function makeTempDir(prefix = "wants-test-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try { return fs.realpathSync(dir); } catch { return dir; }
}

export function derivedEnv(extra = {}) {
  counter += 1;
  const i = counter;
  const env = {
    OPENCLAW_SHOPPING_NOW: new Date(BASE_MS + i * 1000).toISOString(),
    OPENCLAW_SHOPPING_ID_SEED: `base-seed-${i}`,
  };
  return { env: { ...env, ...extra }, i };
}

export function runCli(args, { db, env: extraEnv, cwd, input } = {}) {
  const { env: derived } = derivedEnv(extraEnv || {});
  if (!defaultCwd) defaultCwd = makeTempDir("wants-cwd-");
  const env = { ...process.env };
  // Remove ambient overrides that could leak between tests unless explicit.
  delete env.OPENCLAW_SHOPPING_DB;
  delete env.OPENCLAW_SHOPPING_FORCE_SQLITE_REEXEC;
  delete env.OPENCLAW_SHOPPING_SQLITE_REEXEC;
  if (db !== undefined) env.OPENCLAW_SHOPPING_DB = db;
  for (const [k, v] of Object.entries(derived)) {
    if (v === undefined) delete env[k];
    else env[k] = v;
  }
  if (extraEnv) {
    for (const [k, v] of Object.entries(extraEnv)) {
      if (v === undefined) delete env[k];
      else env[k] = v;
    }
  }
  const result = spawnSync(process.execPath, [BIN, ...args], {
    env,
    cwd: cwd || defaultCwd,
    input,
    encoding: "utf8",
    timeout: 30000,
  });
  let json = null;
  try { json = JSON.parse((result.stdout || "").trim()); } catch { json = null; }
  return { status: result.status, stdout: result.stdout || "", stderr: result.stderr || "", json, signal: result.signal };
}

let childMode = null;
function probeChildMode() {
  if (childMode) return childMode;
  const modName = "node:" + "sqlite";
  const probeCode = `await import(${JSON.stringify(modName)})`;
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", probeCode], { encoding: "utf8" });
  childMode = r.status === 0 ? [] : ["--experimental-" + "sqlite"];
  return childMode;
}

export function sqliteChildFlagArgs() {
  return probeChildMode();
}

export function runSqliteChild(scenario, argsObj = {}, { timeout = 30000 } = {}) {
  const flags = probeChildMode();
  const result = spawnSync(process.execPath, [...flags, CHILD, scenario, JSON.stringify(argsObj)], {
    encoding: "utf8",
    timeout,
  });
  const lines = (result.stdout || "").trim().split("\n").filter(Boolean);
  let json = null;
  try { json = JSON.parse(lines[lines.length - 1]); } catch { json = null; }
  return { status: result.status, stdout: result.stdout || "", stderr: result.stderr || "", json };
}

export function spawnSqliteChild(scenario, argsObj = {}) {
  const flags = probeChildMode();
  const readyFile = argsObj.readyFile || null;
  const child = spawn(process.execPath, [...flags, CHILD, scenario, JSON.stringify(argsObj)], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (d) => { stdout += d; });
  child.stderr.on("data", (d) => { stderr += d; });
  const exitPromise = new Promise((resolve) => {
    child.on("close", (code, signal) => resolve({ status: code, signal, stdout, stderr }));
  });
  async function waitReady(timeoutMs = 15000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (readyFile && fs.existsSync(readyFile)) return true;
      if (stdout.includes('"ready"')) return true;
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error(`sqlite child ${scenario} did not become ready; stdout=${stdout} stderr=${stderr}`);
  }
  function release() {
    if (argsObj.releaseFile) fs.writeFileSync(argsObj.releaseFile, "1");
    if (argsObj.dir) {
      for (const n of ["export-release", "import-release", "delete-release"]) {
        try { fs.writeFileSync(path.join(argsObj.dir, n), "1"); } catch { /* ignore */ }
      }
    }
  }
  return { child, waitReady, release, exitPromise, stdout: () => stdout, stderr: () => stderr };
}

export async function waitForFile(file, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(file)) return true;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`timed out waiting for ${file}`);
}
