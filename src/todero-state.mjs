// Credentials and sync metadata are separate from shopping exports and are
// scoped to one local database, one MCP endpoint, and one authenticated account.
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { dirname, join } from "node:path";
import { canonicalizeDbPath, resolveDbPath } from "./paths.mjs";

const MAX_SYNC_BYTES = 4 * 1024 * 1024;
const MAX_CRED_BYTES = 64 * 1024;
const REFRESH_WINDOW_MS = 60_000;
const STATE_FILE_SUFFIX = /\.(?:key|list|sync\.json|oauth\.json|device\.json|lock)(?:\.(?:stale\.)?[0-9a-f-]+)?$/i;
const PRINTABLE_TOKEN = /^[\x21-\x7e]+$/;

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
  return Boolean(parsed && parsed.origin === endpoint.origin);
}

function resolveTokenEndpoint(creds, endpoint) {
  if (typeof creds?.token_endpoint === "string" && creds.token_endpoint) {
    const parsed = isSafeEndpointUrl(creds.token_endpoint);
    if (!parsed || parsed.origin !== endpoint.origin || parsed.search || parsed.hash) {
      throw new Error("Unexpected OAuth token endpoint origin");
    }
    return parsed.href;
  }
  return new URL("/oauth/token", endpoint.origin).href;
}

function parseExpiresAtMs(value) {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value === "number" && Number.isFinite(value)) {
    return value < 1e12 ? value * 1000 : value;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return null;
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
      const num = Number(trimmed);
      return Number.isFinite(num) ? (num < 1e12 ? num * 1000 : num) : null;
    }
    const parsed = Date.parse(trimmed);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function formatExpiresAt(expiresAtMs, existingValue) {
  if (expiresAtMs === null || expiresAtMs === undefined || !Number.isFinite(expiresAtMs)) return null;
  if (typeof existingValue === "number" && Number.isFinite(existingValue)) {
    return existingValue < 1e12 ? Math.floor(expiresAtMs / 1000) : Math.floor(expiresAtMs);
  }
  return new Date(expiresAtMs).toISOString();
}

function isExpiringSoon(creds, nowMs = Date.now()) {
  const expMs = parseExpiresAtMs(creds?.expires_at);
  if (expMs === null) return false;
  return expMs <= nowMs + REFRESH_WINDOW_MS;
}

function readCliOauthCredentials(endpoint, env = process.env) {
  const file = toderoCliCredentialsPath(env);
  let raw;
  try {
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

function readPluginOauthCredentials(dir, prefix, context, endpoint, { strict = false } = {}) {
  const file = join(dir, prefix + context + ".oauth.json");
  let dirStat;
  try {
    dirStat = lstatSync(dir);
  } catch (error) {
    if (error.code === "ENOENT") return null;
    if (strict) throw error;
    return null;
  }
  if (!dirStat.isDirectory() || !ownerOnly(dirStat)) {
    if (strict) throw new Error("Unsafe state directory");
    return null;
  }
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
  } catch (error) {
    if (strict) throw new Error("Invalid OAuth credential file");
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    if (strict) throw new Error("Invalid OAuth credential file");
    return null;
  }
  if (parsed.base_url !== undefined && !matchesEndpointOrigin(parsed.base_url, endpoint)) {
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

function ensurePrivateDir(dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = lstatSync(dir);
  if (!stat.isDirectory() || !ownerOnly(stat)) throw new Error("Unsafe state directory");
}

function writePrivate(file, text, createOnly = false) {
  const temporary = file + "." + randomUUID();
  const fd = openSync(temporary, "wx", 0o600);
  let created = true;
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
      const directory = openSync(dirname(file), constants.O_RDONLY);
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

async function resolveOrRefreshOauth({ entry, endpoint, env, refreshToken, dir, prefix, readLatest, now = Date.now }) {
  if (!isExpiringSoon(entry.creds, now())) {
    return entry.creds.access_token;
  }
  const lockPath = join(dir, prefix + digest(JSON.stringify(["oauth-refresh", entry.file])) + ".lock");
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
    if (!refreshed || typeof refreshed.access_token !== "string" || !PRINTABLE_TOKEN.test(refreshed.access_token)) {
      throw new Error("Invalid OAuth token refresh response");
    }
    let nextExpiresAtMs = null;
    if (typeof refreshed.expires_in === "number" && Number.isFinite(refreshed.expires_in) && refreshed.expires_in > 0) {
      nextExpiresAtMs = now() + refreshed.expires_in * 1000;
    } else if (refreshed.expires_at !== undefined && refreshed.expires_at !== null) {
      nextExpiresAtMs = parseExpiresAtMs(refreshed.expires_at);
    }
    const updated = {
      ...latest.creds,
      access_token: refreshed.access_token,
    };
    if (typeof refreshed.refresh_token === "string" && PRINTABLE_TOKEN.test(refreshed.refresh_token)) {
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
    const parentStat = lstatSync(dirname(latest.file));
    if (!parentStat.isDirectory() || !notGroupOrWorldWritable(parentStat)) {
      throw new Error("Unsafe credential directory");
    }
    writePrivate(latest.file, JSON.stringify(updated, null, 2) + "\n");
    return updated.access_token;
  });
}

export function writePluginOauthCredentials(endpoint, tokenData) {
  if (!tokenData || typeof tokenData.access_token !== "string" || !PRINTABLE_TOKEN.test(tokenData.access_token)) {
    throw new Error("Invalid OAuth access token");
  }
  if (tokenData.refresh_token !== undefined && tokenData.refresh_token !== null && (typeof tokenData.refresh_token !== "string" || !PRINTABLE_TOKEN.test(tokenData.refresh_token))) {
    throw new Error("Invalid OAuth refresh token");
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
    expires_at: typeof tokenData.expires_at === "string" || typeof tokenData.expires_at === "number" ? tokenData.expires_at : null,
    updated_at: new Date().toISOString(),
  };
  writePrivate(file, JSON.stringify(payload, null, 2) + "\n");
  return file;
}

export function writePendingDeviceFlow(endpoint, flow) {
  if (!flow || typeof flow.device_code !== "string" || !PRINTABLE_TOKEN.test(flow.device_code)) {
    throw new Error("Invalid device flow state");
  }
  if (typeof flow.client_id !== "string" || !PRINTABLE_TOKEN.test(flow.client_id)) {
    throw new Error("Invalid OAuth client ID");
  }
  const tokenEndpoint = resolveTokenEndpoint(flow, endpoint);
  const { dir, prefix, context } = stateLocation(endpoint);
  ensurePrivateDir(dir);
  const file = join(dir, prefix + context + ".device.json");
  const payload = {
    base_url: endpoint.origin,
    device_code: flow.device_code,
    client_id: flow.client_id,
    token_endpoint: tokenEndpoint,
    scope: typeof flow.scope === "string" ? flow.scope : null,
    verification_uri: typeof flow.verification_uri === "string" ? flow.verification_uri : null,
    verification_uri_complete: typeof flow.verification_uri_complete === "string" ? flow.verification_uri_complete : null,
    user_code: typeof flow.user_code === "string" ? flow.user_code : null,
    interval: typeof flow.interval === "number" && Number.isFinite(flow.interval) && flow.interval >= 0 ? flow.interval : 5,
    expires_at: typeof flow.expires_at === "string" ? flow.expires_at : null,
    created_at: typeof flow.created_at === "string" ? flow.created_at : new Date().toISOString(),
  };
  writePrivate(file, JSON.stringify(payload, null, 2) + "\n");
  return file;
}

export function readPendingDeviceFlow(endpoint) {
  const { dir, prefix, context } = stateLocation(endpoint);
  let dirStat;
  try {
    dirStat = lstatSync(dir);
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
  if (!dirStat.isDirectory() || !ownerOnly(dirStat)) throw new Error("Unsafe state directory");
  const file = join(dir, prefix + context + ".device.json");
  let raw;
  try {
    raw = readPrivate(file, MAX_CRED_BYTES);
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Invalid device flow state");
  }
  if (parsed.base_url !== undefined && !matchesEndpointOrigin(parsed.base_url, endpoint)) {
    throw new Error("Unexpected device flow origin");
  }
  if (typeof parsed.device_code !== "string" || !PRINTABLE_TOKEN.test(parsed.device_code)) {
    throw new Error("Invalid device flow state");
  }
  if (typeof parsed.client_id !== "string" || !PRINTABLE_TOKEN.test(parsed.client_id)) {
    throw new Error("Invalid device flow state");
  }
  const tokenEndpoint = resolveTokenEndpoint(parsed, endpoint);
  return { ...parsed, token_endpoint: tokenEndpoint };
}

export function clearPendingDeviceFlow(endpoint) {
  const { dir, prefix, context } = stateLocation(endpoint);
  try {
    const stat = lstatSync(dir);
    if (!stat.isDirectory() || !ownerOnly(stat)) return false;
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
  return removeIfExists(join(dir, prefix + context + ".device.json"));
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
  if (grant !== undefined) return PRINTABLE_TOKEN.test(grant);
  if (readCliOauthCredentials(endpoint, process.env)) return true;
  const { dir, prefix, context } = stateLocation(endpoint);
  if (readPluginOauthCredentials(dir, prefix, context, endpoint, { strict: false })) return true;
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
    if (allowCreation) mkdirSync(dir, { recursive: true, mode: 0o700 });
    const stat = lstatSync(dir);
    if (!stat.isDirectory() || !ownerOnly(stat)) throw new Error("Unsafe state directory");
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
