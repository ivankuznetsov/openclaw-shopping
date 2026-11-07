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

function ownerIsDead(owner) {
  if (!owner || typeof owner.pid !== "number") return false;
  if (owner.hostname !== undefined && owner.hostname !== os.hostname()) return false;
  if (owner.pid === process.pid) return false;
  try {
    process.kill(owner.pid, 0);
    return false;
  } catch (ke) {
    return ke.code === "ESRCH";
  }
}

function writeOwner(dir, token) {
  try {
    fs.writeFileSync(
      path.join(dir, "owner"),
      JSON.stringify({ pid: process.pid, hostname: os.hostname(), token }),
    );
  } catch {
    // owner is best-effort; gate ownership is the mkdir itself
  }
}

// Remove an orphaned gate only while holding the reclaim mutex, re-checking
// ownership inside it, so competing reapers cannot delete a live replacement
// gate acquired after their stale read.
async function reapOrphanedGate(gateDir, reclaimDir, deadline, lockPath, ensureDirs) {
  while (true) {
    ensureDirs();
    let token;
    try {
      fs.mkdirSync(reclaimDir);
      token = generateUlid();
      writeOwner(reclaimDir, token);
    } catch (e) {
      if (e.code === "ENOENT") continue;
      if (e.code !== "EEXIST") throw new CliError("io_error", `cannot acquire lifecycle lock at ${lockPath}: ${e.message}`);
      // Another reaper holds the mutex. Recover it only if its owner is dead,
      // via atomic rename so at most one reaper captures the orphan.
      const rOwner = readLeaseFile(path.join(reclaimDir, "owner"));
      if (ownerIsDead(rOwner)) {
        const captured = `${reclaimDir}.dead-${generateUlid()}`;
        try {
          fs.renameSync(reclaimDir, captured);
        } catch { continue; }
        const capturedOwner = readLeaseFile(path.join(captured, "owner"));
        if (capturedOwner && capturedOwner.token === rOwner.token && capturedOwner.pid === rOwner.pid) {
          try { fs.rmSync(captured, { recursive: true, force: true }); } catch { /* ignore */ }
        } else if (!fs.existsSync(reclaimDir)) {
          // Captured a live replacement by mistake: put it back.
          try { fs.renameSync(captured, reclaimDir); } catch { try { fs.rmSync(captured, { recursive: true, force: true }); } catch { /* ignore */ } }
        } else {
          try { fs.rmSync(captured, { recursive: true, force: true }); } catch { /* ignore */ }
        }
        continue;
      }
      if (Date.now() >= deadline) throw new CliError("busy", `store is busy (lifecycle lock at ${lockPath})`);
      await sleep(25);
      return; // the other reaper will clear the orphan; retry gate acquisition
    }
    try {
      const owner = readLeaseFile(path.join(gateDir, "owner"));
      if (ownerIsDead(owner)) {
        try { fs.rmSync(gateDir, { recursive: true, force: true }); } catch { /* retry loop */ }
      }
    } finally {
      const mine = readLeaseFile(path.join(reclaimDir, "owner"));
      if (!mine || mine.token === token) {
        try { fs.rmSync(reclaimDir, { recursive: true, force: true }); } catch { /* ignore */ }
      }
    }
    return;
  }
}

async function acquireGate(gateDir, deadline, lockPath, ensureDirs) {
  const reclaimDir = `${gateDir}-reclaim`;
  while (true) {
    ensureDirs();
    try {
      fs.mkdirSync(gateDir);
      const token = generateUlid();
      writeOwner(gateDir, token);
      return token;
    } catch (e) {
      if (e.code === "ENOENT") {
        // An exclusive release removed the lock dirs; recreate and retry.
        if (Date.now() >= deadline) throw new CliError("busy", `store is busy (lifecycle lock at ${lockPath})`);
        continue;
      }
      if (e.code === "EEXIST") {
        const owner = readLeaseFile(path.join(gateDir, "owner"));
        if (ownerIsDead(owner)) {
          await reapOrphanedGate(gateDir, reclaimDir, deadline, lockPath, ensureDirs);
          continue;
        }
        if (Date.now() >= deadline) throw new CliError("busy", `store is busy (lifecycle lock at ${lockPath})`);
        await sleep(25);
        continue;
      }
      throw new CliError("io_error", `cannot acquire lifecycle lock at ${lockPath}: ${e.message}`);
    }
  }
}

function releaseGate(gateDir, token) {
  // Only remove the gate if it is still ours.
  if (token) {
    const owner = readLeaseFile(path.join(gateDir, "owner"));
    if (owner && owner.token && owner.token !== token) return;
  }
  try { fs.rmSync(gateDir, { recursive: true, force: true }); } catch { /* ignore */ }
}

function listSharedEntries(sharedDir, lockDir) {
  try {
    return fs.readdirSync(sharedDir);
  } catch (e) {
    if (e.code === "ENOENT") {
      // Exclusive release removed the dirs; recreate the empty holder set.
      try { fs.mkdirSync(sharedDir, { recursive: true }); } catch { /* surfaced on write */ }
      return [];
    }
    throw new CliError("io_error", `cannot enumerate lifecycle leases at ${lockDir}: ${e.message}`);
  }
}

function reapStale(lockDir, sharedDir, exclusiveFile) {
  if (fs.existsSync(exclusiveFile)) {
    const data = readLeaseFile(exclusiveFile);
    if (data && isStaleLease(data)) {
      try { fs.unlinkSync(exclusiveFile); } catch { /* ignore */ }
    }
  }
  const entries = listSharedEntries(sharedDir, lockDir);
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
  const ensureDirs = () => {
    try {
      fs.mkdirSync(sharedDir, { recursive: true });
    } catch (e) {
      throw new CliError("io_error", `cannot create lifecycle lock at ${lockDir}: ${e.message}`);
    }
  };
  ensureDirs();
  const token = generateUlid();
  const deadline = Date.now() + timeoutMs;
  while (true) {
    const gateToken = await acquireGate(gateDir, deadline, lockDir, ensureDirs);
    let leased = false;
    try {
      reapStale(lockDir, sharedDir, exclusiveFile);
      const liveExclusive = fs.existsSync(exclusiveFile) && leaseIsLive(exclusiveFile);
      const liveShared = listSharedEntries(sharedDir, lockDir);
      const hasLiveShared = liveShared.some((n) => leaseIsLive(path.join(sharedDir, n)));
      const payload = JSON.stringify({
        pid: process.pid,
        hostname: os.hostname(),
        token,
        created_at: new Date().toISOString(),
      });
      if (mode === "shared") {
        if (!liveExclusive) {
          ensureDirs();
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
      releaseGate(gateDir, gateToken);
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
