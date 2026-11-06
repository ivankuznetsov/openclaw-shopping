import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CliError } from "./errors.mjs";
import { generateUlid } from "./ids.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function isStaleLease(data) {
  if (!data || typeof data.pid !== "number") return false;
  if (data.hostname !== os.hostname()) return false;
  try {
    process.kill(data.pid, 0);
    return false;
  } catch (e) {
    return e.code === "ESRCH";
  }
}

function readLeaseFile(file) {
  try {
    const raw = fs.readFileSync(file, "utf8");
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function leaseIsLive(file) {
  // Unreadable counts as live (fail closed).
  let data;
  try {
    data = readLeaseFile(file);
  } catch {
    return true;
  }
  if (!data) {
    // Could be missing entirely; caller checks existence first.
    return fs.existsSync(file);
  }
  return !isStaleLease(data);
}

async function acquireGate(gateDir, deadline, lockPath) {
  while (true) {
    try {
      fs.mkdirSync(gateDir);
      try {
        fs.writeFileSync(
          path.join(gateDir, "owner"),
          JSON.stringify({ pid: process.pid, hostname: os.hostname() }),
        );
      } catch {
        // owner is best-effort; gate ownership is the mkdir itself
      }
      return;
    } catch (e) {
      if (e.code === "EEXIST") {
        // Check for orphaned gate.
        const owner = readLeaseFile(path.join(gateDir, "owner"));
        // Also accept owner files that are plain JSON with pid only.
        if (owner && typeof owner.pid === "number" && (owner.hostname === undefined || owner.hostname === os.hostname())) {
          let dead = false;
          try {
            process.kill(owner.pid, 0);
          } catch (ke) {
            dead = ke.code === "ESRCH";
          }
          if (dead && owner.pid !== process.pid) {
            try { fs.rmSync(gateDir, { recursive: true, force: true }); } catch { /* retry loop */ }
            continue;
          }
        }
        if (Date.now() >= deadline) throw new CliError("busy", `store is busy (lifecycle lock at ${lockPath})`);
        await sleep(25);
        continue;
      }
      throw new CliError("io_error", `cannot acquire lifecycle lock at ${lockPath}: ${e.message}`);
    }
  }
}

function releaseGate(gateDir) {
  try { fs.rmSync(gateDir, { recursive: true, force: true }); } catch { /* ignore */ }
}

function reapStale(lockDir, sharedDir, exclusiveFile) {
  if (fs.existsSync(exclusiveFile)) {
    const data = readLeaseFile(exclusiveFile);
    if (data && isStaleLease(data)) {
      try { fs.unlinkSync(exclusiveFile); } catch { /* ignore */ }
    }
  }
  let entries = [];
  try { entries = fs.readdirSync(sharedDir); } catch { entries = []; }
  for (const name of entries) {
    const f = path.join(sharedDir, name);
    const data = readLeaseFile(f);
    if (data && isStaleLease(data)) {
      try { fs.unlinkSync(f); } catch { /* ignore */ }
    }
  }
}

export async function acquireLifecycleLease(canonicalDbPath, { mode = "shared", timeoutMs = 2000 } = {}) {
  if (mode !== "shared" && mode !== "exclusive") {
    throw new CliError("internal", `invalid lifecycle lease mode ${mode}`);
  }
  const lockDir = `${canonicalDbPath}.lifecycle`;
  const sharedDir = path.join(lockDir, "shared");
  const gateDir = path.join(lockDir, "gate");
  const exclusiveFile = path.join(lockDir, "exclusive");
  try {
    fs.mkdirSync(sharedDir, { recursive: true });
  } catch (e) {
    throw new CliError("io_error", `cannot create lifecycle lock at ${lockDir}: ${e.message}`);
  }
  const token = generateUlid();
  const deadline = Date.now() + timeoutMs;
  while (true) {
    await acquireGate(gateDir, deadline, lockDir);
    let leased = false;
    try {
      reapStale(lockDir, sharedDir, exclusiveFile);
      const liveExclusive = fs.existsSync(exclusiveFile) && leaseIsLive(exclusiveFile);
      let liveShared = [];
      try { liveShared = fs.readdirSync(sharedDir); } catch { liveShared = []; }
      const hasLiveShared = liveShared.some((n) => leaseIsLive(path.join(sharedDir, n)));
      const payload = JSON.stringify({
        pid: process.pid,
        hostname: os.hostname(),
        token,
        created_at: new Date().toISOString(),
      });
      if (mode === "shared") {
        if (!liveExclusive) {
          fs.writeFileSync(path.join(sharedDir, token), payload, { flag: "wx" });
          leased = true;
        }
      } else {
        if (!liveExclusive && !hasLiveShared) {
          fs.writeFileSync(exclusiveFile, payload, { flag: "wx" });
          leased = true;
        }
      }
    } catch (e) {
      if (e instanceof CliError) throw e;
      throw new CliError("io_error", `cannot acquire lifecycle lock at ${lockDir}: ${e.message}`);
    } finally {
      releaseGate(gateDir);
    }
    if (leased) break;
    if (Date.now() >= deadline) {
      throw new CliError("busy", `store is busy (lifecycle lock at ${lockDir})`);
    }
    await sleep(25);
  }
  let released = false;
  return {
    token,
    mode,
    dbPath: canonicalDbPath,
    lockDir,
    release() {
      if (released) return;
      released = true;
      try {
        if (mode === "shared") fs.unlinkSync(path.join(sharedDir, token));
        else fs.unlinkSync(exclusiveFile);
      } catch { /* ENOENT ignored */ }
      if (mode === "exclusive") {
        try { fs.rmdirSync(sharedDir); } catch { /* ENOTEMPTY ignored */ }
        try { fs.rmdirSync(lockDir); } catch { /* ENOTEMPTY ignored */ }
      }
    },
  };
}
