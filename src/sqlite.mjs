import { spawnSync as realSpawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

let cached = null;
let filterInstalled = false;

function installWarningFilter() {
  if (filterInstalled) return;
  filterInstalled = true;
  const orig = process.emitWarning.bind(process);
  process.emitWarning = function emitWarning(warning, ...rest) {
    let name;
    let message;
    if (typeof warning === "string") {
      message = warning;
      const opts = rest.find((r) => r && typeof r === "object");
      name = (opts && opts.type) || (typeof rest[0] === "string" ? rest[0] : undefined);
    } else if (warning && typeof warning === "object") {
      name = warning.name;
      message = warning.message;
    }
    if (name === "ExperimentalWarning" && message && /SQLite/i.test(message)) return;
    return orig(warning, ...rest);
  };
}

export async function loadSqlite() {
  if (cached) return cached;
  installWarningFilter();
  cached = await import("node:sqlite");
  return cached;
}

function defaultBinPath() {
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.join(here, "..", "bin", "wants.mjs");
}

export const UNAVAILABLE_MESSAGE = "node:sqlite is unavailable; Node >=22.5 is required";

export async function ensureSqliteOrReexec(argv, opts = {}) {
  const env = opts.env || process.env;
  const probeImpl = opts.probeImpl || (() => loadSqlite());
  const spawnSyncImpl = opts.spawnSyncImpl || realSpawnSync;
  const binPath = opts.binPath || defaultBinPath();
  const execPath = opts.execPath || process.execPath;
  const guardSet = env.OPENCLAW_SHOPPING_SQLITE_REEXEC === "1";
  const forced = env.OPENCLAW_SHOPPING_FORCE_SQLITE_REEXEC === "1" && !guardSet;
  let probeError = null;
  if (forced) {
    probeError = new Error("forced sqlite re-exec (test hook)");
    probeError.code = "ERR_FORCED_REEXEC";
  } else {
    try {
      await probeImpl();
      return { status: "ok", reexec: false };
    } catch (e) {
      probeError = e;
    }
  }
  if (guardSet) {
    const code = probeError && probeError.code ? ` ${probeError.code}:` : "";
    const msg = probeError ? probeError.message : "unknown error";
    const err = new Error(`${UNAVAILABLE_MESSAGE} (${code} ${msg})`.replace("( ", "("));
    err.code = probeError && probeError.code;
    throw err;
  }
  const result = spawnSyncImpl(
    execPath,
    ["--experimental-sqlite", binPath, ...argv],
    { stdio: "inherit", env: { ...env, OPENCLAW_SHOPPING_SQLITE_REEXEC: "1" } },
  );
  if (!result || result.error) {
    const code = result && result.error && result.error.code ? result.error.code : "UNKNOWN";
    return {
      status: "reexec",
      reexec: true,
      exitCode: 1,
      error: { code: "internal", message: `sqlite re-exec failed to spawn: ${code}` },
    };
  }
  if (result.status === null || result.status === undefined) {
    const signal = result.signal || "unknown";
    return {
      status: "reexec",
      reexec: true,
      exitCode: 1,
      error: {
        code: "internal",
        message: `sqlite re-exec child terminated by signal ${signal}`,
      },
    };
  }
  return { status: "reexec", reexec: true, exitCode: result.status };
}
