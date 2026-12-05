// Credentials and sync metadata are separate from shopping exports and are
// scoped to one local database, one MCP endpoint, and one authenticated account.
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { dirname, join } from "node:path";
import { canonicalizeDbPath, resolveDbPath } from "./paths.mjs";

const MAX_SYNC_BYTES = 4 * 1024 * 1024;
const STATE_FILE_SUFFIX = /\.(?:key|list|sync\.json|lock)(?:\.(?:stale\.)?[0-9a-f-]+)?$/i;

const digest = text => createHash("sha256").update(text).digest("hex");
const ownerOnly = stat => !(stat.mode & 0o077) && (!process.getuid || stat.uid === process.getuid());

function toderoStateDir(env = process.env, home = undefined) {
  const stateHome = env.XDG_STATE_HOME || join(home || env.HOME || homedir(), ".local", "state");
  return join(stateHome, "openclaw-shopping", "todero");
}

function storePrefixFor(canonicalDbPath) {
  return digest(canonicalDbPath).slice(0, 24) + "-";
}

function readPrivate(file, maxBytes = 256) {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || !ownerOnly(stat) || stat.size > maxBytes) throw new Error("Unsafe state file");
    return readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
}

function readPrivateWithLegacyFallback(primary, legacy, maxBytes = 256) {
  try {
    return readPrivate(primary, maxBytes);
  } catch (error) {
    if (error.code !== "ENOENT" || !legacy || legacy === primary) throw error;
    return readPrivate(legacy, maxBytes);
  }
}

function writePrivate(file, text, createOnly = false) {
  const temporary = file + "." + randomUUID();
  const fd = openSync(temporary, "wx", 0o600);
  try {
    try {
      writeFileSync(fd, text);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    if (createOnly) {
      // Publish a complete credential atomically. Concurrent first-time taps
      // converge on whichever writer created the final name first.
      try { linkSync(temporary, file); } catch (error) { if (error.code !== "EEXIST") throw error; }
    } else {
      renameSync(temporary, file);
    }
    if (process.platform !== "win32") {
      const directory = openSync(dirname(file), constants.O_RDONLY);
      try { fsyncSync(directory); } finally { closeSync(directory); }
    }
  } finally {
    try { unlinkSync(temporary); } catch (error) { if (error.code !== "ENOENT") throw error; }
  }
}

function removeIfExists(file) {
  try {
    unlinkSync(file);
    return true;
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
}

function stateLocation(endpoint) {
  const dir = toderoStateDir();
  const store = canonicalizeDbPath(resolveDbPath());
  const prefix = storePrefixFor(store);
  const context = digest(JSON.stringify([store, endpoint.href]));
  return { dir, store, prefix, context };
}

function readLockInfo(file) {
  try {
    const raw = readPrivate(file, 4096);
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

function isStaleSyncLock(file, staleMs) {
  let stat;
  try {
    stat = lstatSync(file);
  } catch (error) {
    return error.code === "ENOENT";
  }
  if (!stat.isFile() || !ownerOnly(stat)) return false;
  const ageMs = Date.now() - stat.mtimeMs;
  const info = readLockInfo(file);
  if (info && typeof info.pid === "number" && info.hostname === hostname() && info.pid !== process.pid) {
    try {
      process.kill(info.pid, 0);
    } catch (error) {
      if (error.code === "ESRCH") return true;
    }
  }
  if (!info && ageMs > 2000) return true;
  if (ageMs > staleMs) return true;
  return false;
}

function reapStaleSyncLock(file, staleMs) {
  const captured = `${file}.stale.${randomUUID()}`;
  try {
    renameSync(file, captured);
  } catch {
    return;
  }
  if (isStaleSyncLock(captured, staleMs)) {
    try { unlinkSync(captured); } catch { /* ignore */ }
  } else {
    // Captured a live replacement; put it back if the slot is still free.
    try { linkSync(captured, file); } catch { /* ignore */ }
    try { unlinkSync(captured); } catch { /* ignore */ }
  }
}

function releaseSyncLock(file, token) {
  const info = readLockInfo(file);
  if (info && info.token && info.token !== token) return;
  try { unlinkSync(file); } catch { /* ENOENT ignored */ }
}

export function cleanupToderoStateForStore(canonicalDbPath, { env = process.env, home } = {}) {
  const dir = toderoStateDir(env, home);
  let stat;
  try {
    stat = lstatSync(dir);
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
  if (!stat.isDirectory() || !ownerOnly(stat)) return [];
  const prefix = storePrefixFor(canonicalDbPath);
  const removed = [];
  for (const name of readdirSync(dir)) {
    if (!name.startsWith(prefix) || !STATE_FILE_SUFFIX.test(name)) continue;
    const full = join(dir, name);
    let entryStat;
    try {
      entryStat = lstatSync(full);
    } catch (error) {
      if (error.code === "ENOENT") continue;
      throw error;
    }
    if (!entryStat.isFile()) continue;
    if (removeIfExists(full)) removed.push(full);
  }
  return removed;
}

export function hasLocalToderoAccount(endpoint) {
  const grant = process.env.OPENCLAW_SHOPPING_TODERO_ACCESS_TOKEN;
  if (grant !== undefined) return /^[\x21-\x7e]+$/.test(grant);
  const { dir, prefix, context } = stateLocation(endpoint);
  try {
    const stat = lstatSync(dir);
    if (!stat.isDirectory() || !ownerOnly(stat)) return false;
    const bearer = readPrivateWithLegacyFallback(
      join(dir, prefix + context + ".key"),
      join(dir, context + ".key"),
    );
    return /^[a-zA-Z0-9_-]{43}$/.test(bearer);
  } catch {
    return false;
  }
}

export function localToderoState(endpoint, allowCreation) {
  const { dir, store, prefix, context } = stateLocation(endpoint);
  const grant = process.env.OPENCLAW_SHOPPING_TODERO_ACCESS_TOKEN;
  if (grant !== undefined && !/^[\x21-\x7e]+$/.test(grant)) throw new Error("Invalid OAuth token");
  if (allowCreation) mkdirSync(dir, { recursive: true, mode: 0o700 });
  // Opening a known list using an existing OAuth grant needs no local files.
  if (allowCreation || grant === undefined) {
    const stat = lstatSync(dir);
    if (!stat.isDirectory() || !ownerOnly(stat)) throw new Error("Unsafe state directory");
  }
  let bearer = grant;
  if (bearer === undefined) {
    const file = join(dir, prefix + context + ".key");
    const legacyFile = join(dir, context + ".key");
    try {
      bearer = readPrivateWithLegacyFallback(file, legacyFile);
    } catch (error) {
      if (error.code !== "ENOENT" || !allowCreation) throw error;
      writePrivate(file, randomBytes(32).toString("base64url"), true);
      bearer = readPrivate(file);
    }
    if (!/^[a-zA-Z0-9_-]{43}$/.test(bearer)) throw new Error("Invalid account credential");
  }
  const receiptHash = (kind, principal) => digest(JSON.stringify([context, principal, kind]));
  const receipt = (kind, principal) => join(dir, prefix + receiptHash(kind, principal) + ".list");
  const legacyReceipt = (kind, principal) => join(dir, receiptHash(kind, principal) + ".list");
  const syncFile = (kind, principal) => join(dir, prefix + receiptHash(kind, principal) + ".sync.json");
  const legacySyncFile = (kind, principal) => join(dir, receiptHash(kind, principal) + ".sync.json");
  const lockFile = kind => join(dir, prefix + digest(JSON.stringify([store, kind])) + ".lock");
  // An OAuth grant can be refreshed. The server's authenticated owner ID
  // identifies its receipts across tokens. Local agent accounts keep their key.
  const principal = accountId => grant === undefined ? bearer : "oauth-account:" + accountId;

  function ensureDir() {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const stat = lstatSync(dir);
    if (!stat.isDirectory() || !ownerOnly(stat)) throw new Error("Unsafe state directory");
  }

  async function withSyncLock(kind, fn, { timeoutMs = 15000, staleMs = 60000 } = {}) {
    ensureDir();
    const file = lockFile(kind);
    const token = randomUUID();
    const payload = JSON.stringify({
      pid: process.pid,
      hostname: hostname(),
      token,
      created_at: new Date().toISOString(),
    });
    const deadline = Date.now() + timeoutMs;
    let acquired = false;
    while (!acquired) {
      try {
        const fd = openSync(file, "wx", 0o600);
        try {
          writeFileSync(fd, payload);
          fsyncSync(fd);
        } finally {
          closeSync(fd);
        }
        acquired = true;
      } catch (error) {
        if (error.code !== "EEXIST") throw error;
        if (isStaleSyncLock(file, staleMs)) {
          reapStaleSyncLock(file, staleMs);
          continue;
        }
        if (Date.now() >= deadline) {
          const busy = new Error("Another Todero sync is already in progress. Try again in a moment.");
          busy.code = "sync_busy";
          throw busy;
        }
        await new Promise(resolve => setTimeout(resolve, 25));
      }
    }
    try {
      return await fn();
    } finally {
      releaseSyncLock(file, token);
    }
  }

  function readSync(kind, accountId) {
    const p = principal(accountId);
    let raw;
    try {
      raw = readPrivateWithLegacyFallback(syncFile(kind, p), legacySyncFile(kind, p), MAX_SYNC_BYTES);
    } catch (error) {
      if (error.code === "ENOENT") return null;
      throw error;
    }
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || parsed.version !== 1 || !Number.isSafeInteger(parsed.list_id) || parsed.list_id <= 0) {
      throw new Error("Invalid sync state");
    }
    if (!parsed.items || typeof parsed.items !== "object" || Array.isArray(parsed.items)) {
      throw new Error("Invalid sync state items");
    }
    return parsed;
  }

  function writeSync(kind, accountId, syncState) {
    ensureDir();
    const id = syncState?.list_id;
    if (!Number.isSafeInteger(id) || id <= 0) throw new Error("Invalid list ID");
    const payload = {
      version: 1,
      list_id: id,
      list_name: typeof syncState.list_name === "string" ? syncState.list_name : null,
      list_type: kind,
      was_shared: Boolean(syncState.was_shared),
      share_url: typeof syncState.share_url === "string" ? syncState.share_url : null,
      synced_at: typeof syncState.synced_at === "string" ? syncState.synced_at : new Date().toISOString(),
      items: syncState.items && typeof syncState.items === "object" ? syncState.items : {},
    };
    const encoded = JSON.stringify(payload);
    if (Buffer.byteLength(encoded, "utf8") > MAX_SYNC_BYTES) {
      throw new Error("Sync state exceeds size limit");
    }
    const p = principal(accountId);
    writePrivate(syncFile(kind, p), encoded);
    writePrivate(receipt(kind, p), String(id));
  }

  function clearSync(kind, accountId) {
    try {
      const stat = lstatSync(dir);
      if (!stat.isDirectory() || !ownerOnly(stat)) return false;
    } catch (error) {
      if (error.code === "ENOENT") return false;
      throw error;
    }
    const p = principal(accountId);
    const removed = [
      removeIfExists(syncFile(kind, p)),
      removeIfExists(legacySyncFile(kind, p)),
      removeIfExists(receipt(kind, p)),
      removeIfExists(legacyReceipt(kind, p)),
    ];
    return removed.some(Boolean);
  }

  function latest(kind, accountId) {
    const sync = readSync(kind, accountId);
    if (sync?.list_id) return sync.list_id;
    const p = principal(accountId);
    return Number(readPrivateWithLegacyFallback(receipt(kind, p), legacyReceipt(kind, p)));
  }

  function remember(kind, id, accountId) {
    ensureDir();
    writePrivate(receipt(kind, principal(accountId)), String(id));
  }

  return {
    bearer,
    agentAccount: grant === undefined,
    latest,
    remember,
    readSync,
    writeSync,
    clearSync,
    withSyncLock,
  };
}

export function snapshotRequestId(kind, titles) {
  // A name-based UUIDv8. The remote scopes idempotency to the authenticated
  // account, so a lost response or rotated OAuth token reuses the same list.
  const bytes = createHash("sha256").update(JSON.stringify(["todero-shopping-v1", kind, titles])).digest().subarray(0,16);
  bytes[6] = (bytes[6] & 0x0f) | 0x80;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return [hex.slice(0,8), hex.slice(8,12), hex.slice(12,16), hex.slice(16,20), hex.slice(20)].join("-");
}
