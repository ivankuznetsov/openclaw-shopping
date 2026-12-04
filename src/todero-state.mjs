// Credentials and sync metadata are separate from shopping exports and are
// scoped to one local database, one MCP endpoint, and one authenticated account.
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { canonicalizeDbPath, resolveDbPath } from "./paths.mjs";

const digest = text => createHash("sha256").update(text).digest("hex");
const ownerOnly = stat => !(stat.mode & 0o077) && (!process.getuid || stat.uid === process.getuid());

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
  try { unlinkSync(file); } catch (error) { if (error.code !== "ENOENT") throw error; }
}

function stateLocation(endpoint) {
  const dir = join(process.env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "openclaw-shopping", "todero");
  const store = canonicalizeDbPath(resolveDbPath());
  const context = digest(JSON.stringify([store, endpoint.href]));
  return { dir, context };
}

export function hasLocalToderoAccount(endpoint) {
  const grant = process.env.OPENCLAW_SHOPPING_TODERO_ACCESS_TOKEN;
  if (grant !== undefined) return /^[\x21-\x7e]+$/.test(grant);
  const { dir, context } = stateLocation(endpoint);
  try {
    const stat = lstatSync(dir);
    if (!stat.isDirectory() || !ownerOnly(stat)) return false;
    const bearer = readPrivate(join(dir, context + ".key"));
    return /^[a-zA-Z0-9_-]{43}$/.test(bearer);
  } catch {
    return false;
  }
}

export function localToderoState(endpoint, allowCreation) {
  const { dir, context } = stateLocation(endpoint);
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
    const file = join(dir, context + ".key");
    try {
      bearer = readPrivate(file);
    } catch (error) {
      if (error.code !== "ENOENT" || !allowCreation) throw error;
      writePrivate(file, randomBytes(32).toString("base64url"), true);
      bearer = readPrivate(file);
    }
    if (!/^[a-zA-Z0-9_-]{43}$/.test(bearer)) throw new Error("Invalid account credential");
  }
  const receipt = (kind, principal) => join(dir, digest(JSON.stringify([context, principal, kind])) + ".list");
  const syncFile = (kind, principal) => join(dir, digest(JSON.stringify([context, principal, kind])) + ".sync.json");
  // An OAuth grant can be refreshed. The server's authenticated owner ID
  // identifies its receipts across tokens. Local agent accounts keep their key.
  const principal = accountId => grant === undefined ? bearer : "oauth-account:" + accountId;

  function ensureDir() {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const stat = lstatSync(dir);
    if (!stat.isDirectory() || !ownerOnly(stat)) throw new Error("Unsafe state directory");
  }

  function readSync(kind, accountId) {
    const file = syncFile(kind, principal(accountId));
    let raw;
    try {
      raw = readPrivate(file, 1024 * 1024);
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
    writePrivate(syncFile(kind, principal(accountId)), JSON.stringify(payload));
    writePrivate(receipt(kind, principal(accountId)), String(id));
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
    const hadSync = (() => {
      try { lstatSync(syncFile(kind, p)); return true; } catch { return false; }
    })();
    const hadList = (() => {
      try { lstatSync(receipt(kind, p)); return true; } catch { return false; }
    })();
    removeIfExists(syncFile(kind, p));
    removeIfExists(receipt(kind, p));
    return hadSync || hadList;
  }

  function latest(kind, accountId) {
    const sync = readSync(kind, accountId);
    if (sync?.list_id) return sync.list_id;
    return Number(readPrivate(receipt(kind, principal(accountId))));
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
