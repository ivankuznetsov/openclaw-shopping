// Credentials and sync metadata are separate from shopping exports and are
// scoped to one local database, one MCP endpoint, and one authenticated account.
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { closeSync, constants, fchmodSync, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readdirSync, readSync, realpathSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { canonicalizeDbPath, resolveDbPath } from "./paths.mjs";

const MAX_SYNC_BYTES = 4 * 1024 * 1024;
const MAX_CRED_BYTES = 64 * 1024;
const REFRESH_WINDOW_MS = 60_000;
const MAX_EXPIRES_IN_SECONDS = 10 * 365 * 24 * 60 * 60;
const MAX_DATE_MS = 8.64e15;
const MAX_DEVICE_INTERVAL_SECONDS = 300;
const MAX_POSIX_PID = 2147483647;
const STATE_FILE_SUFFIX = /\.(?:key|list|sync\.json|oauth\.json|device\.json|lock)(?:\.(?:(?:stale|reclaim)\.)?[0-9a-f-]+|\.reclaim)?$/i;
const PRINTABLE_TOKEN = /^[\x21-\x7e]+$/;
const CONTROL_CHARS = /[\x00-\x1f\x7f]/;

const digest = text => createHash("sha256").update(text).digest("hex");
const ownerOnly = stat => !(stat.mode & 0o077) && (!process.getuid || stat.uid === process.getuid());
const notGroupOrWorldWritable = stat => !(stat.mode & 0o022) && (!process.getuid || stat.uid === process.getuid());

export class ToderoAuthError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "ToderoAuthError";
    this.code = code || "login_required";
  }
}

export function toderoCliCredentialsPath(env = process.env, home = undefined) {
  const configHome = env.XDG_CONFIG_HOME || join(home || env.HOME || homedir(), ".config");
  return join(configHome, "todero", "credentials.json");
}

function hasQuery(raw, url) {
  return Boolean(url.search || raw.includes("?"));
}

function hasHash(raw, url) {
  return Boolean(url.hash || raw.includes("#"));
}

function isSafeEndpointUrl(raw) {
  if (typeof raw !== "string" || !raw) return null;
  let url;
  try { url = new URL(raw); } catch { return null; }
  const localHttp = url.protocol === "http:" && ["127.0.0.1", "[::1]"].includes(url.hostname);
  if ((url.protocol !== "https:" && !localHttp) || url.username || url.password) return null;
  return url;
}

function matchesEndpointOrigin(baseUrl, endpoint) {
  const parsed = isSafeEndpointUrl(baseUrl);
  return Boolean(parsed && parsed.origin === endpoint.origin && !hasQuery(baseUrl, parsed) && !hasHash(baseUrl, parsed));
}

function validateSameOriginLink(raw, endpoint, { disallowQuery = false, disallowHash = false } = {}) {
  const parsed = isSafeEndpointUrl(raw);
  if (!parsed || parsed.origin !== endpoint.origin) return null;
  if ((disallowQuery && hasQuery(raw, parsed)) || (disallowHash && hasHash(raw, parsed))) return null;
  return parsed.href;
}

function containsSecret(text, secret) {
  if (typeof text !== "string" || typeof secret !== "string" || !secret) return false;
  if (text.includes(secret)) return true;
  const encoded = encodeURIComponent(secret);
  if (encoded !== secret && text.includes(encoded)) return true;
  try {
    if (decodeURIComponent(text).includes(secret)) return true;
  } catch {
    // Ignore malformed percent-encoding.
  }
  return false;
}

function resolveTokenEndpoint(creds, endpoint) {
  if (typeof creds?.token_endpoint === "string" && creds.token_endpoint) {
    const validated = validateSameOriginLink(creds.token_endpoint, endpoint, { disallowQuery: true, disallowHash: true });
    if (!validated) {
      throw new Error("Unexpected OAuth token endpoint origin");
    }
    return validated;
  }
  return new URL("/oauth/token", endpoint.origin).href;
}

function parseExpiresInSeconds(value) {
  if (value === undefined || value === null || value === "") {
    return { present: false, valid: true, seconds: null };
  }
  let num = NaN;
  if (typeof value === "number") {
    num = value;
  } else if (typeof value === "string") {
    const trimmed = value.trim();
    if (/^-?\d+(?:\.\d+)?$/.test(trimmed)) num = Number(trimmed);
  }
  if (!Number.isFinite(num)) return { present: true, valid: false, seconds: null };
  const clamped = Math.min(Math.max(0, num), MAX_EXPIRES_IN_SECONDS);
  return { present: true, valid: true, seconds: clamped };
}

function parseExpiresAtMs(value) {
  if (value === null || value === undefined || value === "") return null;
  let ms = null;
  if (typeof value === "number" && Number.isFinite(value)) {
    ms = value < 1e12 ? value * 1000 : value;
  } else if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return null;
    if (/^-?\d+(?:\.\d+)?$/.test(trimmed)) {
      const num = Number(trimmed);
      ms = Number.isFinite(num) ? (num < 1e12 ? num * 1000 : num) : null;
    } else {
      const parsed = Date.parse(trimmed);
      ms = Number.isFinite(parsed) ? parsed : null;
    }
  }
  if (ms === null || !Number.isFinite(ms) || Math.abs(ms) > MAX_DATE_MS) return null;
  return ms;
}

function formatExpiresAt(expiresAtMs, existingValue) {
  if (expiresAtMs === null || expiresAtMs === undefined || !Number.isFinite(expiresAtMs)) return null;
  const clampedMs = Math.min(Math.max(-MAX_DATE_MS, expiresAtMs), MAX_DATE_MS);
  if (typeof existingValue === "number" && Number.isFinite(existingValue)) {
    return existingValue < 1e12 ? Math.floor(clampedMs / 1000) : Math.floor(clampedMs);
  }
  return new Date(clampedMs).toISOString();
}

function isExpiringSoon(creds, nowMs = Date.now()) {
  const expMs = parseExpiresAtMs(creds?.expires_at);
  if (expMs === null) return false;
  return expMs <= nowMs + REFRESH_WINDOW_MS;
}

function verifyCliConfigDir(file) {
  const parent = dirname(file);
  const stat = lstatSync(parent);
  if (!stat.isDirectory() || !notGroupOrWorldWritable(stat)) {
    throw new Error("Unsafe credential directory");
  }
  return stat;
}

function canonicalPathForLock(file) {
  try {
    return join(realpathSync(dirname(file)), basename(file));
  } catch {
    return resolve(file);
  }
}

function readCliOauthCredentials(endpoint, env = process.env) {
  const file = toderoCliCredentialsPath(env);
  let raw;
  try {
    verifyCliConfigDir(file);
    raw = readPrivate(file, MAX_CRED_BYTES);
  } catch {
    return null;
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  if (!matchesEndpointOrigin(parsed.base_url, endpoint)) return null;
  if (typeof parsed.access_token !== "string" || !PRINTABLE_TOKEN.test(parsed.access_token)) return null;
  return { file, creds: parsed };
}

function inspectStateDir(dir, { create = false } = {}) {
  const appDir = dirname(dir);
  const stateHome = dirname(appDir);
  if (create) {
    mkdirSync(stateHome, { recursive: true, mode: 0o700 });
    let appStat;
    try {
      appStat = lstatSync(appDir);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      try {
        mkdirSync(appDir, { mode: 0o700 });
      } catch (mkdirErr) {
        if (mkdirErr.code !== "EEXIST") throw mkdirErr;
      }
      appStat = lstatSync(appDir);
    }
    if (!appStat.isDirectory() || !notGroupOrWorldWritable(appStat)) {
      throw new Error("Unsafe state directory");
    }
    let dirStat;
    try {
      dirStat = lstatSync(dir);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      try {
        mkdirSync(dir, { mode: 0o700 });
      } catch (mkdirErr) {
        if (mkdirErr.code !== "EEXIST") throw mkdirErr;
      }
      dirStat = lstatSync(dir);
    }
    if (!dirStat.isDirectory() || !ownerOnly(dirStat)) {
      throw new Error("Unsafe state directory");
    }
    return dirStat;
  }

  let appStat;
  try {
    appStat = lstatSync(appDir);
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
  if (!appStat.isDirectory() || !notGroupOrWorldWritable(appStat)) {
    throw new Error("Unsafe state directory");
  }
  let dirStat;
  try {
    dirStat = lstatSync(dir);
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
  if (!dirStat.isDirectory() || !ownerOnly(dirStat)) {
    throw new Error("Unsafe state directory");
  }
  return dirStat;
}

function readPluginOauthCredentials(dir, prefix, context, endpoint, { strict = false } = {}) {
  const file = join(dir, prefix + context + ".oauth.json");
  let dirStat;
  try {
    dirStat = inspectStateDir(dir, { create: false });
  } catch (error) {
    if (strict) throw error;
    return null;
  }
  if (!dirStat) return null;
  let raw;
  try {
    raw = readPrivate(file, MAX_CRED_BYTES);
  } catch (error) {
    if (error.code === "ENOENT") return null;
    if (strict) throw error;
    return null;
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    if (strict) throw new Error("Invalid OAuth credential file");
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    if (strict) throw new Error("Invalid OAuth credential file");
    return null;
  }
  if (parsed.base_url !== undefined && !matchesEndpointOrigin(parsed.base_url, endpoint)) {
    if (strict) throw new Error("Invalid OAuth credential file");
    return null;
  }
  if (typeof parsed.access_token !== "string" || !PRINTABLE_TOKEN.test(parsed.access_token)) {
    if (strict) throw new Error("Invalid OAuth credential file");
    return null;
  }
  return { file, creds: parsed };
}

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
    const chunks = [];
    let total = 0;
    const chunkSize = Math.min(Math.max(stat.size || 64, 64), 16384);
    const buf = Buffer.allocUnsafe(chunkSize);
    while (true) {
      const n = readSync(fd, buf, 0, buf.length, null);
      if (n === 0) break;
      total += n;
      if (total > maxBytes) throw new Error("Unsafe state file");
      chunks.push(Buffer.from(buf.subarray(0, n)));
    }
    return Buffer.concat(chunks, total).toString("utf8");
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

function ensurePrivateDir(dir) {
  inspectStateDir(dir, { create: true });
}

function writePrivate(file, text, createOnly = false) {
  if (!createOnly) {
    let existing = null;
    try {
      existing = lstatSync(file);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    if (existing && (!existing.isFile() || !ownerOnly(existing))) {
      throw new Error("Unsafe state file");
    }
  }
  const temporary = file + "." + randomUUID();
  const fd = openSync(temporary, "wx", 0o600);
  let created = true;
  try {
    try {
      if (process.platform !== "win32") {
        try { fchmodSync(fd, 0o600); } catch { /* filesystem may not support chmod */ }
      }
      writeFileSync(fd, text);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    if (createOnly) {
      // Publish a complete credential atomically. Concurrent first-time taps
      // converge on whichever writer created the final name first.
      try {
        linkSync(temporary, file);
      } catch (error) {
        if (error.code !== "EEXIST") throw error;
        created = false;
      }
    } else {
      renameSync(temporary, file);
    }
    if (process.platform !== "win32") {
      const directory = openSync(dirname(file), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      try { fsyncSync(directory); } finally { closeSync(directory); }
    }
    return created;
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

function isValidPosixPid(pid) {
  return typeof pid === "number" && Number.isSafeInteger(pid) && pid > 0 && pid <= MAX_POSIX_PID;
}

function readLockInfo(file) {
  try {
    const raw = readPrivate(file, 4096);
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function inspectLockFile(file, staleMs) {
  let stat;
  try {
    stat = lstatSync(file);
  } catch (error) {
    if (error.code === "ENOENT") return { status: "missing" };
    throw error;
  }
  if (!stat.isFile() || !ownerOnly(stat)) return { status: "unsafe" };
  let raw;
  try {
    raw = readPrivate(file, 4096);
  } catch (error) {
    if (error.code === "ENOENT") return { status: "missing" };
    return { status: "unsafe" };
  }
  const ageMs = Math.max(0, Date.now() - stat.mtimeMs);
  if (raw === "") {
    return ageMs > 2000 ? { status: "stale", stat } : { status: "live", stat };
  }
  let info = null;
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) info = parsed;
  } catch {
    info = null;
  }
  if (!info || !isValidPosixPid(info.pid) || typeof info.token !== "string" || !info.token) {
    return { status: "stale", stat };
  }
  if (info.hostname === hostname() && info.pid !== process.pid) {
    try {
      process.kill(info.pid, 0);
    } catch (error) {
      if (error.code === "ESRCH") return { status: "stale", stat, token: info.token };
    }
  }
  if (ageMs > staleMs) return { status: "stale", stat, token: info.token };
  return { status: "live", stat, token: info.token };
}

function tryAcquireLockFile(file, payload) {
  const temporary = file + "." + randomUUID();
  const fd = openSync(temporary, "wx", 0o600);
  let inode = null;
  try {
    try {
      if (process.platform !== "win32") {
        try { fchmodSync(fd, 0o600); } catch { /* ignore */ }
      }
      writeFileSync(fd, payload);
      fsyncSync(fd);
      const st = fstatSync(fd);
      inode = { dev: st.dev, ino: st.ino };
    } finally {
      closeSync(fd);
    }
    try {
      linkSync(temporary, file);
      return inode;
    } catch (error) {
      if (error.code === "EEXIST") return null;
      throw error;
    }
  } finally {
    try { unlinkSync(temporary); } catch (error) { if (error.code !== "ENOENT") throw error; }
  }
}

function releaseLockFile(file, token, expectedInode = null) {
  let stat;
  try {
    stat = lstatSync(file);
  } catch (error) {
    if (error.code === "ENOENT") return;
    return;
  }
  if (!stat.isFile() || !ownerOnly(stat)) return;
  if (expectedInode && (stat.dev !== expectedInode.dev || stat.ino !== expectedInode.ino)) return;
  const info = readLockInfo(file);
  if (!info || info.token !== token) return;
  try { unlinkSync(file); } catch { /* ENOENT ignored */ }
}

function reapStaleSyncLock(file, staleMs, expectedStat) {
  const reclaimFile = `${file}.reclaim`;
  const reclaimToken = randomUUID();
  const reclaimPayload = JSON.stringify({
    pid: process.pid,
    hostname: hostname(),
    token: reclaimToken,
    created_at: new Date().toISOString(),
  });
  let reclaimInode = tryAcquireLockFile(reclaimFile, reclaimPayload);
  if (!reclaimInode) {
    const reclaimState = inspectLockFile(reclaimFile, Math.min(staleMs, 5000));
    if (reclaimState.status === "unsafe") {
      throw new Error("Unsafe state file");
    }
    if (reclaimState.status === "stale") {
      // Clear orphaned reclaim mutex only if it is still the exact stale inode.
      try {
        const cur = lstatSync(reclaimFile);
        if (cur.isFile() && ownerOnly(cur) && cur.dev === reclaimState.stat.dev && cur.ino === reclaimState.stat.ino) {
          removeIfExists(reclaimFile);
        }
      } catch { /* ignore */ }
    }
    return;
  }
  try {
    const current = inspectLockFile(file, staleMs);
    if (current.status === "unsafe") {
      throw new Error("Unsafe state file");
    }
    if (
      current.status === "stale" &&
      current.stat.dev === expectedStat.dev &&
      current.stat.ino === expectedStat.ino
    ) {
      removeIfExists(file);
    }
  } finally {
    releaseLockFile(reclaimFile, reclaimToken, reclaimInode);
  }
}

async function withFileLock(dir, file, fn, { timeoutMs = 15000, staleMs = 60000 } = {}) {
  ensurePrivateDir(dir);
  const token = randomUUID();
  const payload = JSON.stringify({
    pid: process.pid,
    hostname: hostname(),
    token,
    created_at: new Date().toISOString(),
  });
  const deadline = Date.now() + timeoutMs;
  let inode = null;
  while (!inode) {
    inode = tryAcquireLockFile(file, payload);
    if (inode) break;
    const inspected = inspectLockFile(file, staleMs);
    if (inspected.status === "unsafe") {
      throw new Error("Unsafe state file");
    }
    if (inspected.status === "missing") {
      continue;
    }
    if (inspected.status === "stale") {
      reapStaleSyncLock(file, staleMs, inspected.stat);
      continue;
    }
    if (Date.now() >= deadline) {
      const busy = new Error("Another Todero sync is already in progress. Try again in a moment.");
      busy.code = "sync_busy";
      throw busy;
    }
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  try {
    return await fn();
  } finally {
    releaseLockFile(file, token, inode);
  }
}

async function resolveOrRefreshOauth({ entry, endpoint, env, refreshToken, dir, prefix, readLatest, sharedLock = false, now = Date.now }) {
  if (!isExpiringSoon(entry.creds, now())) {
    return entry.creds.access_token;
  }
  const lockPath = sharedLock
    ? join(dir, "shared-oauth-" + digest(JSON.stringify(["oauth-refresh", canonicalPathForLock(entry.file)])) + ".lock")
    : join(dir, prefix + digest(JSON.stringify(["oauth-refresh", entry.file])) + ".lock");
  return withFileLock(dir, lockPath, async () => {
    const latest = readLatest();
    if (!latest) {
      throw new ToderoAuthError("login_required", "Your Todero session has expired. Run `todero login` or `todero-list.mjs login` to reconnect your account.");
    }
    if (!isExpiringSoon(latest.creds, now())) {
      return latest.creds.access_token;
    }
    const refreshTok = latest.creds.refresh_token;
    const clientId = latest.creds.client_id || env.TODERO_CLIENT_ID;
    const hasRefresh = typeof refreshTok === "string" && PRINTABLE_TOKEN.test(refreshTok);
    const hasClientId = typeof clientId === "string" && PRINTABLE_TOKEN.test(clientId);
    if (!hasRefresh || !hasClientId || typeof refreshToken !== "function") {
      throw new ToderoAuthError("login_required", "Your Todero session has expired. Run `todero login` or `todero-list.mjs login` to reconnect your account.");
    }
    const tokenEndpoint = resolveTokenEndpoint(latest.creds, endpoint);
    const refreshed = await refreshToken({
      tokenEndpoint,
      clientId,
      refreshToken: refreshTok,
      endpoint,
    });
    if (!refreshed || typeof refreshed !== "object" || Array.isArray(refreshed) || typeof refreshed.access_token !== "string" || !PRINTABLE_TOKEN.test(refreshed.access_token)) {
      throw new Error("Invalid OAuth token refresh response");
    }
    if (refreshed.refresh_token !== undefined && refreshed.refresh_token !== null && (typeof refreshed.refresh_token !== "string" || !PRINTABLE_TOKEN.test(refreshed.refresh_token))) {
      throw new Error("Invalid OAuth token refresh response");
    }
    let nextExpiresAtMs = null;
    const parsedIn = parseExpiresInSeconds(refreshed.expires_in);
    if (parsedIn.present) {
      if (!parsedIn.valid) throw new Error("Invalid OAuth token refresh response");
      nextExpiresAtMs = now() + parsedIn.seconds * 1000;
    } else if (refreshed.expires_at !== undefined && refreshed.expires_at !== null && refreshed.expires_at !== "") {
      nextExpiresAtMs = parseExpiresAtMs(refreshed.expires_at);
      if (nextExpiresAtMs === null) throw new Error("Invalid OAuth token refresh response");
    }
    const updated = {
      ...latest.creds,
      access_token: refreshed.access_token,
    };
    if (typeof refreshed.refresh_token === "string") {
      updated.refresh_token = refreshed.refresh_token;
    }
    if (typeof refreshed.token_type === "string" && refreshed.token_type) {
      updated.token_type = refreshed.token_type;
    }
    if (typeof refreshed.scope === "string" && refreshed.scope) {
      updated.scope = refreshed.scope;
    }
    if (nextExpiresAtMs !== null) {
      updated.expires_at = formatExpiresAt(nextExpiresAtMs, latest.creds.expires_at);
    } else {
      delete updated.expires_at;
    }
    if (sharedLock) {
      verifyCliConfigDir(latest.file);
    } else {
      const dirStat = inspectStateDir(dir, { create: false });
      if (!dirStat) throw new Error("Unsafe state directory");
    }
    writePrivate(latest.file, JSON.stringify(updated, null, 2) + "\n");
    return updated.access_token;
  });
}

export function writePluginOauthCredentials(endpoint, tokenData) {
  if (!tokenData || typeof tokenData !== "object" || Array.isArray(tokenData) || typeof tokenData.access_token !== "string" || !PRINTABLE_TOKEN.test(tokenData.access_token)) {
    throw new Error("Invalid OAuth access token");
  }
  if (tokenData.refresh_token !== undefined && tokenData.refresh_token !== null && (typeof tokenData.refresh_token !== "string" || !PRINTABLE_TOKEN.test(tokenData.refresh_token))) {
    throw new Error("Invalid OAuth refresh token");
  }
  let expiresAt = null;
  if (tokenData.expires_at !== undefined && tokenData.expires_at !== null && tokenData.expires_at !== "") {
    const parsedExp = parseExpiresAtMs(tokenData.expires_at);
    if (parsedExp === null) throw new Error("Invalid OAuth credential expiry");
    expiresAt = typeof tokenData.expires_at === "number" ? tokenData.expires_at : new Date(parsedExp).toISOString();
  }
  const tokenEndpoint = resolveTokenEndpoint(tokenData, endpoint);
  const { dir, prefix, context } = stateLocation(endpoint);
  ensurePrivateDir(dir);
  const file = join(dir, prefix + context + ".oauth.json");
  const payload = {
    base_url: endpoint.origin,
    token_endpoint: tokenEndpoint,
    client_id: typeof tokenData.client_id === "string" && PRINTABLE_TOKEN.test(tokenData.client_id) ? tokenData.client_id : null,
    access_token: tokenData.access_token,
    refresh_token: tokenData.refresh_token ?? null,
    token_type: typeof tokenData.token_type === "string" && tokenData.token_type ? tokenData.token_type : "Bearer",
    scope: typeof tokenData.scope === "string" && tokenData.scope ? tokenData.scope : null,
    expires_at: expiresAt,
    updated_at: new Date().toISOString(),
  };
  writePrivate(file, JSON.stringify(payload, null, 2) + "\n");
  return file;
}

function validateDeviceFlowFields(flow, endpoint) {
  if (!flow || typeof flow !== "object" || Array.isArray(flow)) {
    throw new Error("Invalid device flow state");
  }
  if (flow.base_url !== undefined && !matchesEndpointOrigin(flow.base_url, endpoint)) {
    throw new Error("Unexpected device flow origin");
  }
  if (typeof flow.device_code !== "string" || !PRINTABLE_TOKEN.test(flow.device_code)) {
    throw new Error("Invalid device flow state");
  }
  if (typeof flow.client_id !== "string" || !PRINTABLE_TOKEN.test(flow.client_id)) {
    throw new Error("Invalid OAuth client ID");
  }
  const tokenEndpoint = resolveTokenEndpoint(flow, endpoint);

  let verificationUri = null;
  if (flow.verification_uri !== undefined && flow.verification_uri !== null && flow.verification_uri !== "") {
    verificationUri = validateSameOriginLink(flow.verification_uri, endpoint);
    if (!verificationUri) throw new Error("Unexpected device flow origin");
    if (containsSecret(verificationUri, flow.device_code)) throw new Error("Invalid device flow state");
  }
  let verificationUriComplete = null;
  if (flow.verification_uri_complete !== undefined && flow.verification_uri_complete !== null && flow.verification_uri_complete !== "") {
    verificationUriComplete = validateSameOriginLink(flow.verification_uri_complete, endpoint);
    if (!verificationUriComplete) throw new Error("Unexpected device flow origin");
    if (containsSecret(verificationUriComplete, flow.device_code)) throw new Error("Invalid device flow state");
  }
  let userCode = null;
  if (flow.user_code !== undefined && flow.user_code !== null && flow.user_code !== "") {
    if (typeof flow.user_code !== "string" || !flow.user_code.trim() || CONTROL_CHARS.test(flow.user_code) || containsSecret(flow.user_code, flow.device_code)) {
      throw new Error("Invalid device flow state");
    }
    userCode = flow.user_code;
  }
  let expiresAt = null;
  if (flow.expires_at !== undefined && flow.expires_at !== null && flow.expires_at !== "") {
    const parsedExp = parseExpiresAtMs(flow.expires_at);
    if (parsedExp === null) throw new Error("Invalid device flow state");
    expiresAt = new Date(parsedExp).toISOString();
  }
  const interval = typeof flow.interval === "number" && Number.isFinite(flow.interval) && flow.interval >= 0
    ? Math.min(flow.interval, MAX_DEVICE_INTERVAL_SECONDS)
    : 5;

  return {
    base_url: endpoint.origin,
    device_code: flow.device_code,
    client_id: flow.client_id,
    token_endpoint: tokenEndpoint,
    scope: typeof flow.scope === "string" ? flow.scope : null,
    verification_uri: verificationUri,
    verification_uri_complete: verificationUriComplete,
    user_code: userCode,
    interval,
    expires_at: expiresAt,
    created_at: typeof flow.created_at === "string" ? flow.created_at : new Date().toISOString(),
  };
}

export function writePendingDeviceFlow(endpoint, flow) {
  const payload = validateDeviceFlowFields(flow, endpoint);
  const { dir, prefix, context } = stateLocation(endpoint);
  ensurePrivateDir(dir);
  const file = join(dir, prefix + context + ".device.json");
  writePrivate(file, JSON.stringify(payload, null, 2) + "\n");
  return file;
}

export function readPendingDeviceFlow(endpoint) {
  const { dir, prefix, context } = stateLocation(endpoint);
  const dirStat = inspectStateDir(dir, { create: false });
  if (!dirStat) return null;
  const file = join(dir, prefix + context + ".device.json");
  let raw;
  try {
    raw = readPrivate(file, MAX_CRED_BYTES);
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
  const parsed = JSON.parse(raw);
  return validateDeviceFlowFields(parsed, endpoint);
}

export function clearPendingDeviceFlow(endpoint) {
  const { dir, prefix, context } = stateLocation(endpoint);
  let dirStat;
  try {
    dirStat = inspectStateDir(dir, { create: false });
  } catch {
    return false;
  }
  if (!dirStat) return false;
  return removeIfExists(join(dir, prefix + context + ".device.json"));
}

export function cleanupToderoStateForStore(canonicalDbPath, { env = process.env, home } = {}) {
  const dir = toderoStateDir(env, home);
  let dirStat;
  try {
    dirStat = inspectStateDir(dir, { create: false });
  } catch {
    return [];
  }
  if (!dirStat) return [];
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

export function hasLocalToderoAccount(endpoint, { strict = false } = {}) {
  const grant = process.env.OPENCLAW_SHOPPING_TODERO_ACCESS_TOKEN;
  if (grant !== undefined) {
    if (!PRINTABLE_TOKEN.test(grant)) {
      if (strict) throw new Error("Invalid OAuth token");
      return false;
    }
    return true;
  }
  if (readCliOauthCredentials(endpoint, process.env)) return true;
  const { dir, prefix, context } = stateLocation(endpoint);
  let dirStat;
  try {
    dirStat = inspectStateDir(dir, { create: false });
  } catch (error) {
    if (strict) throw error;
    return false;
  }
  if (!dirStat) return false;
  if (readPluginOauthCredentials(dir, prefix, context, endpoint, { strict })) return true;
  try {
    const bearer = readPrivateWithLegacyFallback(
      join(dir, prefix + context + ".key"),
      join(dir, context + ".key"),
    );
    if (!/^[a-zA-Z0-9_-]{43}$/.test(bearer)) {
      if (strict) throw new Error("Invalid account credential");
      return false;
    }
    return true;
  } catch (error) {
    if (error.code === "ENOENT") return false;
    if (strict) throw error;
    return false;
  }
}

export async function localToderoState(endpoint, allowCreation, { refreshToken = null, now = Date.now } = {}) {
  const { dir, store, prefix, context } = stateLocation(endpoint);
  const keyFile = join(dir, prefix + context + ".key");
  const legacyKeyFile = join(dir, context + ".key");
  const grant = process.env.OPENCLAW_SHOPPING_TODERO_ACCESS_TOKEN;

  let bearer;
  let authSource;
  let createdLocalKey = false;

  // Priority 1: Explicit environment OAuth access token.
  if (grant !== undefined) {
    if (!PRINTABLE_TOKEN.test(grant)) throw new Error("Invalid OAuth token");
    bearer = grant;
    authSource = "env";
  }

  // Priority 2: Shared Todero CLI OAuth credentials (~/.config/todero/credentials.json).
  let cliAuthError = null;
  if (bearer === undefined) {
    const cliEntry = readCliOauthCredentials(endpoint, process.env);
    if (cliEntry) {
      try {
        bearer = await resolveOrRefreshOauth({
          entry: cliEntry,
          endpoint,
          env: process.env,
          refreshToken,
          dir,
          prefix,
          readLatest: () => readCliOauthCredentials(endpoint, process.env),
          sharedLock: true,
          now,
        });
        authSource = "cli_oauth";
      } catch (error) {
        if (error instanceof ToderoAuthError) {
          cliAuthError = error;
        } else {
          throw error;
        }
      }
    }
  }

  // Priority 3: Plugin's own OAuth token file (<prefix><context>.oauth.json).
  if (bearer === undefined) {
    const pluginEntry = readPluginOauthCredentials(dir, prefix, context, endpoint, { strict: true });
    if (pluginEntry) {
      bearer = await resolveOrRefreshOauth({
        entry: pluginEntry,
        endpoint,
        env: process.env,
        refreshToken,
        dir,
        prefix,
        readLatest: () => readPluginOauthCredentials(dir, prefix, context, endpoint, { strict: true }),
        sharedLock: false,
        now,
      });
      authSource = "plugin_oauth";
    }
  }

  // If CLI OAuth refresh failed with login_required and no valid plugin OAuth token exists,
  // fail loudly instead of silently creating or falling back to an anonymous .key account.
  if (bearer === undefined && cliAuthError) {
    throw cliAuthError;
  }

  // Priority 4: Local anonymous .key file (existing, or created only when allowCreation is true).
  if (bearer === undefined) {
    const dirStat = inspectStateDir(dir, { create: Boolean(allowCreation) });
    if (!dirStat) {
      const missing = new Error("State directory not found");
      missing.code = "ENOENT";
      throw missing;
    }
    try {
      bearer = readPrivateWithLegacyFallback(keyFile, legacyKeyFile);
    } catch (error) {
      if (error.code !== "ENOENT" || !allowCreation) throw error;
      createdLocalKey = writePrivate(keyFile, randomBytes(32).toString("base64url"), true);
      bearer = readPrivate(keyFile);
    }
    if (!/^[a-zA-Z0-9_-]{43}$/.test(bearer)) throw new Error("Invalid account credential");
    authSource = "agent_key";
  }

  const isOauth = authSource !== "agent_key";
  const receiptHash = (kind, principal) => digest(JSON.stringify([context, principal, kind]));
  const receipt = (kind, principal) => join(dir, prefix + receiptHash(kind, principal) + ".list");
  const legacyReceipt = (kind, principal) => join(dir, receiptHash(kind, principal) + ".list");
  const syncFile = (kind, principal) => join(dir, prefix + receiptHash(kind, principal) + ".sync.json");
  const legacySyncFile = (kind, principal) => join(dir, receiptHash(kind, principal) + ".sync.json");
  const lockFile = kind => join(dir, prefix + digest(JSON.stringify([store, kind])) + ".lock");
  // An OAuth grant (env, CLI credentials, or plugin OAuth) can be refreshed.
  // The server's authenticated owner ID identifies its receipts across tokens.
  // Local agent accounts keep their key.
  const principal = accountId => isOauth ? "oauth-account:" + accountId : bearer;

  function ensureDir() {
    ensurePrivateDir(dir);
  }

  async function withSyncLock(kind, fn, opts = {}) {
    return withFileLock(dir, lockFile(kind), fn, opts);
  }

  function discardLocalKey() {
    if (!createdLocalKey || authSource !== "agent_key") return false;
    try {
      const current = readPrivate(keyFile);
      if (current !== bearer) return false;
    } catch {
      return false;
    }
    return removeIfExists(keyFile);
  }

  function readSync(kind, accountId) {
    const dirStat = inspectStateDir(dir, { create: false });
    if (!dirStat) return null;
    const p = principal(accountId);
    let raw;
    try {
      raw = readPrivateWithLegacyFallback(syncFile(kind, p), legacySyncFile(kind, p), MAX_SYNC_BYTES);
    } catch (error) {
      if (error.code === "ENOENT") return null;
      throw error;
    }
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || parsed.version !== 1 || !Number.isSafeInteger(parsed.list_id) || parsed.list_id <= 0) {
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
      items: syncState.items && typeof syncState.items === "object" && !Array.isArray(syncState.items) ? syncState.items : {},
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
    let dirStat;
    try {
      dirStat = inspectStateDir(dir, { create: false });
    } catch {
      return false;
    }
    if (!dirStat) return false;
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
    authSource,
    agentAccount: !isOauth,
    createdLocalKey,
    discardLocalKey,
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
