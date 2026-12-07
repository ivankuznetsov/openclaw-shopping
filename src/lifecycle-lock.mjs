import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CliError } from "./errors.mjs";
import { generateUlid } from "./ids.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const MAX_POSIX_PID = 0x7fffffff;
const OWNERLESS_GATE_GRACE_MS = 1000;

function nowMonoMs() {
  return Number(process.hrtime.bigint() / 1_000_000n);
}

function isValidPosixPid(pid) {
  return typeof pid === "number" && Number.isInteger(pid) && pid > 0 && pid <= MAX_POSIX_PID;
}

function assertPrivateDir(dirPath, lockDir) {
  let lst;
  try {
    lst = fs.lstatSync(dirPath);
  } catch (e) {
    if (e.code === "ENOENT") return false;
    throw new CliError("io_error", `cannot access lifecycle lock at ${lockDir}: ${e.message}`);
  }
  if (!lst.isDirectory() || (process.getuid && lst.uid !== process.getuid())) {
    throw new CliError("io_error", `unsafe lifecycle lock path at ${lockDir}`);
  }
  return true;
}

function assertRegularLeaseFile(file, lockDir) {
  let lst;
  try {
    lst = fs.lstatSync(file);
  } catch (e) {
    if (e.code === "ENOENT") return null;
    throw new CliError("io_error", `cannot access lifecycle lease at ${lockDir}: ${e.message}`);
  }
  if (!lst.isFile() || (process.getuid && lst.uid !== process.getuid())) {
    throw new CliError("io_error", `unsafe lifecycle lease entry at ${lockDir}`);
  }
  return lst;
}

function mkdirPrivateDir(dirPath, lockDir) {
  try {
    fs.mkdirSync(dirPath, { mode: 0o700 });
    try { fs.chmodSync(dirPath, 0o700); } catch { /* filesystem may not support modes */ }
    return true;
  } catch (e) {
    if (e.code === "EEXIST") {
      assertPrivateDir(dirPath, lockDir);
      return false;
    }
    throw e;
  }
}

function writePrivateFile(filePath, content, { exclusive = false } = {}) {
  fs.writeFileSync(filePath, content, { flag: exclusive ? "wx" : "w", mode: 0o600 });
  try { fs.chmodSync(filePath, 0o600); } catch { /* filesystem may not support modes */ }
}

function isStaleLease(data) {
  if (!data || !isValidPosixPid(data.pid)) return false;
  if (data.hostname !== os.hostname()) return false;
  try {
    process.kill(data.pid, 0);
    return false;
  } catch (e) {
    return e.code === "ESRCH";
  }
}

function readLeaseFile(file, lockDir = null) {
  if (lockDir !== null) {
    const lst = assertRegularLeaseFile(file, lockDir);
    if (!lst) return null;
  }
  try {
    const raw = fs.readFileSync(file, "utf8");
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function leaseIsLive(file, lockDir) {
  const lst = assertRegularLeaseFile(file, lockDir);
  if (!lst) return false;
  // Unreadable or malformed lease counts as live (fail closed).
  const data = readLeaseFile(file);
  if (!data) {
    return assertRegularLeaseFile(file, lockDir) !== null;
  }
  return !isStaleLease(data);
}

function ownerIsDead(owner) {
  if (!owner || !isValidPosixPid(owner.pid)) return false;
  if (owner.hostname !== undefined && owner.hostname !== os.hostname()) return false;
  if (owner.pid === process.pid) return false;
  try {
    process.kill(owner.pid, 0);
    return false;
  } catch (ke) {
    return ke.code === "ESRCH";
  }
}

function dirIsOrphaned(dirPath, lockDir) {
  if (!assertPrivateDir(dirPath, lockDir)) return false;
  const ownerPath = path.join(dirPath, "owner");
  const ownerLst = assertRegularLeaseFile(ownerPath, lockDir);
  if (ownerLst !== null) {
    const owner = readLeaseFile(ownerPath);
    return ownerIsDead(owner);
  }
  // Missing owner file: either creator just mkdir'd it, or was SIGKILL'd before writeOwner.
  let dirLst;
  try {
    dirLst = fs.lstatSync(dirPath);
  } catch (e) {
    if (e.code === "ENOENT") return false;
    throw new CliError("io_error", `cannot access lifecycle lock at ${lockDir}: ${e.message}`);
  }
  if (!dirLst.isDirectory()) {
    throw new CliError("io_error", `unsafe lifecycle lock path at ${lockDir}`);
  }
  return (Date.now() - dirLst.mtimeMs) >= OWNERLESS_GATE_GRACE_MS;
}

function writeOwner(dir, token) {
  try {
    writePrivateFile(
      path.join(dir, "owner"),
      JSON.stringify({ pid: process.pid, hostname: os.hostname(), token }),
      { exclusive: true },
    );
    return true;
  } catch {
    // owner is best-effort; gate ownership is the mkdir itself
    return false;
  }
}

// Remove an orphaned gate only while holding the reclaim mutex, re-checking
// ownership inside it, so competing reapers cannot delete a live replacement
// gate acquired after their stale read.
async function reapOrphanedGate(gateDir, reclaimDir, deadline, lockPath, ensureDirs) {
  while (true) {
    ensureDirs();
    let token;
    let ownerWritten = false;
    try {
      fs.mkdirSync(reclaimDir, { mode: 0o700 });
      try { fs.chmodSync(reclaimDir, 0o700); } catch { /* ignore */ }
      token = generateUlid();
      ownerWritten = writeOwner(reclaimDir, token);
    } catch (e) {
      if (e.code === "ENOENT") {
        if (nowMonoMs() >= deadline) throw new CliError("busy", `store is busy (lifecycle lock at ${lockPath})`);
        continue;
      }
      if (e.code !== "EEXIST") throw new CliError("io_error", `cannot acquire lifecycle lock at ${lockPath}: ${e.message}`);
      // Another reaper holds the mutex. Recover it only if its owner is dead
      // (or ownerless past grace period), via atomic rename so at most one
      // reaper captures the orphan.
      assertPrivateDir(reclaimDir, lockPath);
      const rOwnerPath = path.join(reclaimDir, "owner");
      const rOwnerLst = assertRegularLeaseFile(rOwnerPath, lockPath);
      const rOwner = rOwnerLst ? readLeaseFile(rOwnerPath) : null;
      if (dirIsOrphaned(reclaimDir, lockPath)) {
        const captured = `${reclaimDir}.dead-${generateUlid()}`;
        try {
          fs.renameSync(reclaimDir, captured);
        } catch { continue; }
        const capturedOwnerPath = path.join(captured, "owner");
        const capturedOwnerExists = fs.existsSync(capturedOwnerPath);
        const capturedOwner = capturedOwnerExists ? readLeaseFile(capturedOwnerPath) : null;
        const confirmedSameOrphan = rOwner
          ? (capturedOwner && capturedOwner.token === rOwner.token && capturedOwner.pid === rOwner.pid)
          : !capturedOwnerExists;
        if (confirmedSameOrphan) {
          try { fs.rmSync(captured, { recursive: true, force: true }); } catch { /* ignore */ }
        } else if (!fs.existsSync(reclaimDir)) {
          // Captured a live replacement by mistake: put it back.
          try { fs.renameSync(captured, reclaimDir); } catch { try { fs.rmSync(captured, { recursive: true, force: true }); } catch { /* ignore */ } }
        } else {
          try { fs.rmSync(captured, { recursive: true, force: true }); } catch { /* ignore */ }
        }
        continue;
      }
      if (nowMonoMs() >= deadline) throw new CliError("busy", `store is busy (lifecycle lock at ${lockPath})`);
      await sleep(25);
      return; // the other reaper will clear the orphan; retry gate acquisition
    }
    try {
      if (dirIsOrphaned(gateDir, lockPath)) {
        try { fs.rmSync(gateDir, { recursive: true, force: true }); } catch { /* retry loop */ }
      }
    } finally {
      const mine = readLeaseFile(path.join(reclaimDir, "owner"));
      const stillMine = ownerWritten ? (mine && mine.token === token) : (!mine || mine.token === token);
      if (stillMine) {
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
      fs.mkdirSync(gateDir, { mode: 0o700 });
      try { fs.chmodSync(gateDir, 0o700); } catch { /* ignore */ }
      const token = generateUlid();
      const ownerWritten = writeOwner(gateDir, token);
      return { token, ownerWritten };
    } catch (e) {
      if (e.code === "ENOENT") {
        // An exclusive release removed the lock dirs; recreate and retry.
        if (nowMonoMs() >= deadline) throw new CliError("busy", `store is busy (lifecycle lock at ${lockPath})`);
        continue;
      }
      if (e.code === "EEXIST") {
        if (dirIsOrphaned(gateDir, lockPath)) {
          await reapOrphanedGate(gateDir, reclaimDir, deadline, lockPath, ensureDirs);
          continue;
        }
        if (nowMonoMs() >= deadline) throw new CliError("busy", `store is busy (lifecycle lock at ${lockPath})`);
        await sleep(25);
        continue;
      }
      throw new CliError("io_error", `cannot acquire lifecycle lock at ${lockPath}: ${e.message}`);
    }
  }
}

function releaseGate(gateDir, gateHandle) {
  const token = gateHandle && gateHandle.token;
  const ownerWritten = Boolean(gateHandle && gateHandle.ownerWritten);
  // Only remove the gate if it is still ours.
  if (ownerWritten) {
    const owner = readLeaseFile(path.join(gateDir, "owner"));
    if (!owner || owner.token !== token) return;
  } else if (token) {
    const owner = readLeaseFile(path.join(gateDir, "owner"));
    if (owner && owner.token && owner.token !== token) return;
  }
  try { fs.rmSync(gateDir, { recursive: true, force: true }); } catch { /* ignore */ }
}

function listSharedEntries(sharedDir, lockDir, ensureDirs) {
  assertPrivateDir(lockDir, lockDir);
  assertPrivateDir(sharedDir, lockDir);
  try {
    return fs.readdirSync(sharedDir);
  } catch (e) {
    if (e.code === "ENOENT") {
      // Exclusive release removed the dirs; recreate the empty holder set.
      try { ensureDirs(); } catch { /* surfaced on write */ }
      return [];
    }
    throw new CliError("io_error", `cannot enumerate lifecycle leases at ${lockDir}: ${e.message}`);
  }
}

function unlinkStaleFile(file, lockDir) {
  try {
    fs.unlinkSync(file);
  } catch (e) {
    if (e.code === "ENOENT") return;
    throw new CliError("io_error", `cannot remove stale lifecycle lease at ${lockDir}: ${e.message}`);
  }
}

function reapStale(lockDir, sharedDir, exclusiveFile, ensureDirs) {
  const exLst = assertRegularLeaseFile(exclusiveFile, lockDir);
  if (exLst !== null) {
    const data = readLeaseFile(exclusiveFile);
    if (data && isStaleLease(data)) {
      unlinkStaleFile(exclusiveFile, lockDir);
    }
  }
  const entries = listSharedEntries(sharedDir, lockDir, ensureDirs);
  for (const name of entries) {
    const f = path.join(sharedDir, name);
    const lst = assertRegularLeaseFile(f, lockDir);
    if (!lst) continue;
    const data = readLeaseFile(f);
    if (data && isStaleLease(data)) {
      unlinkStaleFile(f, lockDir);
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
  const reclaimDir = `${gateDir}-reclaim`;
  const exclusiveFile = path.join(lockDir, "exclusive");
  const ensureDirs = () => {
    for (let attempt = 0; attempt < 16; attempt++) {
      try {
        mkdirPrivateDir(lockDir, lockDir);
        mkdirPrivateDir(sharedDir, lockDir);
        return;
      } catch (e) {
        if (e instanceof CliError) throw e;
        if (e.code === "ENOENT" && attempt < 15) continue;
        throw new CliError("io_error", `cannot create lifecycle lock at ${lockDir}: ${e.message}`);
      }
    }
  };
  ensureDirs();
  const token = generateUlid();
  const deadline = nowMonoMs() + timeoutMs;
  while (true) {
    const gateHandle = await acquireGate(gateDir, deadline, lockDir, ensureDirs);
    let leased = false;
    try {
      reapStale(lockDir, sharedDir, exclusiveFile, ensureDirs);
      const liveExclusive = leaseIsLive(exclusiveFile, lockDir);
      const liveShared = listSharedEntries(sharedDir, lockDir, ensureDirs);
      const hasLiveShared = liveShared.some((n) => leaseIsLive(path.join(sharedDir, n), lockDir));
      const payload = JSON.stringify({
        pid: process.pid,
        hostname: os.hostname(),
        token,
        created_at: new Date().toISOString(),
      });
      if (mode === "shared") {
        if (!liveExclusive) {
          for (let attempt = 0; attempt < 8; attempt++) {
            try {
              ensureDirs();
              writePrivateFile(path.join(sharedDir, token), payload, { exclusive: true });
              leased = true;
              break;
            } catch (we) {
              if (we.code === "ENOENT" && attempt < 7) continue;
              throw we;
            }
          }
        }
      } else {
        if (!liveExclusive && !hasLiveShared) {
          for (let attempt = 0; attempt < 8; attempt++) {
            try {
              ensureDirs();
              writePrivateFile(exclusiveFile, payload, { exclusive: true });
              leased = true;
              break;
            } catch (we) {
              if (we.code === "ENOENT" && attempt < 7) continue;
              throw we;
            }
          }
        }
      }
    } catch (e) {
      if (e instanceof CliError) throw e;
      throw new CliError("io_error", `cannot acquire lifecycle lock at ${lockDir}: ${e.message}`);
    } finally {
      releaseGate(gateDir, gateHandle);
    }
    if (leased) break;
    if (nowMonoMs() >= deadline) {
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
        if (!fs.existsSync(gateDir) && !fs.existsSync(reclaimDir)) {
          try { fs.rmdirSync(sharedDir); } catch { /* ENOTEMPTY/ENOENT ignored */ }
          try { fs.rmdirSync(lockDir); } catch { /* ENOTEMPTY/ENOENT ignored */ }
        }
      }
    },
  };
}
