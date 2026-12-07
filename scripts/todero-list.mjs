#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { listName } from "../src/shopping-list.mjs";
import {
  clearPendingDeviceFlow,
  hasLocalToderoAccount,
  localToderoState,
  readPendingDeviceFlow,
  snapshotRequestId,
  ToderoAuthError,
  writePendingDeviceFlow,
  writePluginOauthCredentials,
} from "../src/todero-state.mjs";
import { localToSyncFields, planSync, remoteToSyncFields, syncableLink, syncableNotes, syncableVariant } from "../src/todero-sync.mjs";

class ShopperError extends Error {
  constructor(message, extra = null, jsonBody = null) {
    super(message);
    this.extra = extra;
    this.jsonBody = jsonBody;
  }
}

class ItemNotFoundError extends ShopperError {}

class RpcError extends Error {
  constructor(code, message) {
    super(message || "Invalid MCP reply");
    this.rpcCode = code;
  }
}

class RemoteToolError extends Error {
  constructor(code, message, structuredContent = null) {
    super(message || "Tool failed");
    this.code = code || "tool_error";
    this.structuredContent = structuredContent;
  }
}

const WANTS_CLI = fileURLToPath(new URL("../bin/wants.mjs", import.meta.url));
const PRINTABLE_TOKEN = /^[\x21-\x7e]+$/;
const EMAIL_REGEXP = /^[a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*$/;
const MAX_OAUTH_RESPONSE_BYTES = 64 * 1024;
const MAX_MCP_RESPONSE_BYTES = 4 * 1024 * 1024;
const MAX_EXPIRES_IN_SECONDS = 10 * 365 * 24 * 60 * 60;
const MAX_POLL_INTERVAL_MS = 60_000;
const MAX_LOGIN_TIMEOUT_SECONDS = 3600;
const KNOWN_TODERO_LIST_TYPES = new Set(["wishlist", "shopping", "places", "to_do"]);
const TERMINAL_PURCHASE_STATES = new Set(["confirmed", "failed", "abandoned", "expired"]);
const USAGE =
  'Usage: todero-list.mjs check-email <email> | login [--scopes "read write share"] [--no-wait] [--complete] [--client-id <id>] | wishlist|shopping [--email <email>|--anonymous] | lists [wishlist|shopping] [--email <email>] | pull|sync wishlist|shopping [--list-id <id>] [--share] [--email <email>|--anonymous] | add wishlist|shopping "<title>" [--link <url>] [--variant <text>] [--notes <text>] [--list-id <id>] [--email <email>|--anonymous] | edit wishlist|shopping <item-ref> [--title <text>] [--link <url>|--clear-link] [--variant <text>|--clear-variant] [--notes <text>|--clear-notes] [--done|--todo] [--list-id <id>] | remove wishlist|shopping <item-ref> [--delete] [--list-id <id>] | open wishlist|shopping|<list-id> [--email <email>] | unlink wishlist|shopping';

function loginRequiredError(message, details = {}) {
  const errorObj = { code: "login_required", message };
  for (const [k, v] of Object.entries(details)) {
    if (v !== undefined && v !== null) errorObj[k] = v;
  }
  return new ShopperError(message, null, { ok: false, error: errorObj });
}

function oauthFlowError(status, code, message, extra = {}) {
  const body = { ok: false, status, error: { code, message } };
  for (const [k, v] of Object.entries(extra)) {
    if (v !== undefined && v !== null) body[k] = v;
  }
  return new ShopperError(message, null, body);
}

function normalizeEmail(raw) {
  if (typeof raw !== "string") throw new ShopperError("A valid email address is required.");
  const email = raw.trim();
  if (!email || email.length > 254 || /[\s\x00-\x1f\x7f]/.test(email) || !EMAIL_REGEXP.test(email)) {
    throw new ShopperError("A valid email address is required.");
  }
  return email;
}

function resolveEmailOption(values) {
  if (values.anonymous && values.email !== undefined) {
    throw new ShopperError("Cannot combine --email and --anonymous.");
  }
  if (values.anonymous) return { email: null, anonymous: true };
  if (values.email !== undefined) {
    return { email: normalizeEmail(values.email), anonymous: false };
  }
  const raw = process.env.OPENCLAW_SHOPPING_TODERO_EMAIL;
  if (raw === undefined || raw === "") return { email: null, anonymous: false };
  return { email: normalizeEmail(raw), anonymous: false };
}

function parseOptionalListId(values) {
  return values["list-id"] !== undefined ? parsePositiveInt(values["list-id"], "list ID") : null;
}

function assertAllowedFlags(values, allowed) {
  const allowedSet = new Set(allowed);
  for (const [key, value] of Object.entries(values)) {
    const provided = typeof value === "boolean" ? value === true : value !== undefined;
    if (provided && !allowedSet.has(key)) {
      throw new ShopperError(USAGE);
    }
  }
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

function validateSameOriginUrl(raw, endpoint, { disallowQuery = false, disallowHash = false } = {}) {
  if (typeof raw !== "string" || !raw) throw new Error("Invalid URL");
  let url;
  try { url = new URL(raw); } catch { throw new Error("Invalid URL"); }
  const localHttp = url.protocol === "http:" && ["127.0.0.1", "[::1]"].includes(url.hostname);
  if ((url.protocol !== "https:" && !localHttp) || url.origin !== endpoint.origin || url.username || url.password) {
    throw new Error("Unexpected URL origin");
  }
  if ((disallowQuery && (url.search || raw.includes("?"))) || (disallowHash && (url.hash || raw.includes("#")))) {
    throw new Error("Unexpected URL components");
  }
  return url.href;
}

async function cancelResponseBody(response) {
  try {
    await response?.body?.cancel();
  } catch {
    // Ignore cancellation errors.
  }
}

async function readJsonResponse(response, maxBytes) {
  const contentLengthHeader = response.headers?.get?.("content-length");
  if (contentLengthHeader !== null && contentLengthHeader !== undefined) {
    const declared = Number(contentLengthHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      await cancelResponseBody(response);
      throw new Error("Todero response exceeds size limit");
    }
  }
  let text;
  if (response.body && typeof response.body.getReader === "function") {
    const reader = response.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const buf = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
        total += buf.length;
        if (total > maxBytes) {
          await reader.cancel();
          throw new Error("Todero response exceeds size limit");
        }
        chunks.push(buf);
      }
    } finally {
      try { reader.releaseLock(); } catch {}
    }
    text = Buffer.concat(chunks, total).toString("utf8");
  } else {
    const ab = await response.arrayBuffer();
    if (ab.byteLength > maxBytes) throw new Error("Todero response exceeds size limit");
    text = Buffer.from(ab).toString("utf8");
  }
  return JSON.parse(text);
}

function isKind(value) {
  return value === "wishlist" || value === "shopping";
}

function parsePositiveInt(value, label) {
  if (typeof value !== "string" || !/^[1-9]\d*$/.test(value)) {
    throw new ShopperError(`A positive integer ${label} is required.`);
  }
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n <= 0) throw new ShopperError(`A valid ${label} is required.`);
  return n;
}

function mcpEndpoint() {
  const raw = process.env.OPENCLAW_SHOPPING_TODERO_MCP_URL ?? "https://todero.app/mcp";
  let url;
  try { url = new URL(raw); } catch {}
  const localHttp = url?.protocol === "http:" && ["127.0.0.1", "[::1]"].includes(url.hostname);
  if (!url || (url.protocol !== "https:" && !localHttp) || url.username || url.password || url.search || url.hash || raw.includes("?") || raw.includes("#")) {
    throw new ShopperError("The configured Todero endpoint must use HTTPS or local loopback HTTP.");
  }
  return url;
}

function checkConnectedOrThrow(endpoint) {
  try {
    return hasLocalToderoAccount(endpoint, { strict: true });
  } catch (error) {
    if (error?.message === "Invalid OAuth token") {
      throw new ShopperError("The configured Todero OAuth access token is invalid.");
    }
    throw new ShopperError("Could not securely access your local Todero connection.");
  }
}

function runWants(args, { allowNotFound = false } = {}) {
  const read = spawnSync(process.execPath, [WANTS_CLI, ...args], {
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
  });
  let result;
  try { result = JSON.parse(read.stdout); } catch {}
  if (allowNotFound && result?.error?.code === "not_found") return null;
  if (read.status !== 0 || !result?.ok) {
    if (result?.error?.code === "ambiguous") {
      throw new ShopperError("More than one local item matched that reference. Use the exact title or ID.");
    }
    throw new ShopperError("Could not update your local shopping store.");
  }
  return result.data;
}

function selectedTitles(kind) {
  const items = readLocalItems(kind).filter(i => i.status === "active");
  const titles = items.map(item => {
    const { fields, omittedTitle } = localToSyncFields(item, kind);
    if (omittedTitle) throw new ShopperError("Item titles cannot include payment card numbers or secret tokens.");
    const title = fields.title;
    if (!title) throw new ShopperError("Todero accepts up to 100 items with titles of 1 to 500 characters.");
    if (fields.link && !title.includes(fields.link)) {
      const withLink = `${title} ${fields.link}`;
      if (withLink.length <= 500) return withLink;
    }
    return title;
  });
  if (titles.length > 100 || titles.some(title => title.length > 500 || !title.trim())) {
    throw new ShopperError("Todero accepts up to 100 items with titles of 1 to 500 characters.");
  }
  return titles;
}

function readLocalItems(kind) {
  const data = runWants(["item", "list", "--list", listName(kind), "--status", "all"], { allowNotFound: true });
  if (!data) return [];
  if (!Array.isArray(data.items)) throw new ShopperError("Could not read your local list.");
  return data.items;
}

function ensureLocalList(kind) {
  const name = listName(kind);
  const existing = runWants(["list", "list"]);
  const match = existing.lists.find(l => l.name.toLowerCase() === name.toLowerCase());
  if (match) return match;
  return runWants(["list", "create", name]).list;
}

function addLocalItem(kind, fields) {
  ensureLocalList(kind);
  const args = ["item", "add", "--list", listName(kind)];
  if (fields.link) args.push("--kind", "specific", `--link=${fields.link}`);
  if (kind === "wishlist" && fields.variant) args.push(`--variant=${fields.variant}`);
  if (fields.notes) args.push(`--notes=${fields.notes}`);
  args.push("--", fields.title);
  return runWants(args).item;
}

function editLocalItem(localId, patch, kind) {
  const args = ["item", "edit", localId];
  let hasEdit = false;
  if (Object.hasOwn(patch, "title") && patch.title) {
    args.push(`--title=${patch.title}`);
    hasEdit = true;
  }
  if (Object.hasOwn(patch, "link")) {
    args.push(patch.link ? `--link=${patch.link}` : "--clear-link");
    hasEdit = true;
  }
  if (kind === "wishlist" && Object.hasOwn(patch, "variant")) {
    args.push(patch.variant ? `--variant=${patch.variant}` : "--clear-variant");
    hasEdit = true;
  }
  if (Object.hasOwn(patch, "notes")) {
    args.push(patch.notes ? `--notes=${patch.notes}` : "--clear-notes");
    hasEdit = true;
  }
  if (!hasEdit) return runWants(["item", "show", localId]).item;
  return runWants(args).item;
}

async function withLock(state, kind, fn) {
  try {
    return await state.withSyncLock(kind, fn, { timeoutMs: 30000 });
  } catch (error) {
    if (error?.code === "sync_busy") {
      throw new ShopperError("Another Todero sync is already in progress. Try again in a moment.");
    }
    throw error;
  }
}

function readSyncOrThrow(state, kind, accountId) {
  try {
    return state.readSync(kind, accountId);
  } catch {
    throw new ShopperError(`Could not read your local Todero sync state for your ${listName(kind).toLowerCase()}. Run \`todero-list.mjs unlink ${kind}\` to reset it.`);
  }
}

function persistedWasShared(remote, prevSync) {
  const prevSameListWasShared = prevSync?.list_id === remote.list_id && Boolean(prevSync?.was_shared);
  return Boolean(remote.shared) || prevSameListWasShared;
}

function safePulledItem(item) {
  return {
    id: item.id,
    title: item.title,
    status: item.status,
    link: item.link ?? null,
    variant: item.variant ?? null,
    notes: item.notes ?? null,
  };
}

async function mcpClient(endpoint, bearer, { discoverTools = true, initialize = true } = {}) {
  let id = 0;
  let version = "2025-06-18";
  async function post(method, params, notification = false) {
    const request = { jsonrpc: "2.0", method };
    if (!notification) request.id = ++id;
    if (params) request.params = params;
    const headers = {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    };
    if (typeof bearer === "string" && bearer.length > 0) {
      headers.authorization = "Bearer " + bearer;
    }
    if (method !== "initialize") headers["MCP-Protocol-Version"] = version;
    const response = await fetch(endpoint, {
      method: "POST",
      headers,
      body: JSON.stringify(request),
      redirect: "error",
      signal: AbortSignal.timeout(20000),
    });
    if (response.status === 401 || response.status === 403) {
      await cancelResponseBody(response);
      throw new ShopperError("Todero declined access. Check the connected account’s permissions.");
    }
    if (response.status === 429) {
      await cancelResponseBody(response);
      throw new ShopperError("Todero is busy. Try again later.");
    }
    if (!response.ok) {
      await cancelResponseBody(response);
      throw new Error("Todero request failed");
    }
    if (notification) {
      await cancelResponseBody(response);
      return;
    }
    const rpc = await readJsonResponse(response, MAX_MCP_RESPONSE_BYTES);
    if (!rpc || typeof rpc !== "object" || Array.isArray(rpc) || rpc.jsonrpc !== "2.0" || rpc.id !== request.id) {
      throw new Error("Invalid MCP reply");
    }
    if (rpc.error) throw new RpcError(rpc.error.code, "Invalid MCP reply");
    if (!rpc.result) throw new Error("Invalid MCP reply");
    return rpc.result;
  }

  if (initialize) {
    const hello = await post("initialize", {
      protocolVersion: version,
      capabilities: {},
      clientInfo: { name: "openclaw-shopping", version: "1" },
    });
    if (!["2025-03-26", "2025-06-18", "2025-11-25"].includes(hello.protocolVersion) || !hello.capabilities?.tools) {
      throw new Error("No compatible tools");
    }
    version = hello.protocolVersion;
    await post("notifications/initialized", null, true);
  }

  let tools = new Set();
  if (discoverTools) {
    try {
      const listed = await post("tools/list", {});
      if (Array.isArray(listed?.tools)) {
        tools = new Set(listed.tools.map(t => t?.name).filter(n => typeof n === "string"));
      }
    } catch (error) {
      if (error instanceof RpcError && error.rpcCode === -32601) {
        tools = new Set();
      } else {
        throw error;
      }
    }
  }

  const syncCapable = tools.has("list_lists") && tools.has("get_list") && tools.has("create_list") && tools.has("upsert_list_item") && tools.has("delete_list_item");

  async function call(name, args) {
    const result = await post("tools/call", { name, arguments: args });
    if (result.isError) {
      const code = result.structuredContent?.code;
      if (code === "snapshot_unavailable") {
        if (args.kind === "wishlist") throw new ShopperError("That wishlist is no longer shared as saved. Check it in Todero.");
        if (args.kind === "shopping") throw new ShopperError("That shopping list is no longer available as a private copy. Check it in Todero.");
        throw new ShopperError("That list is no longer available. Check it in Todero.");
      }
      throw new RemoteToolError(code, "Tool failed", result.structuredContent ?? null);
    }
    return result.structuredContent ?? JSON.parse(result.content.find(item => item.type === "text").text);
  }

  return { call, tools, syncCapable };
}

async function refreshOauthToken({ tokenEndpoint, clientId, refreshToken, endpoint }) {
  const url = validateSameOriginUrl(tokenEndpoint, endpoint, { disallowQuery: true, disallowHash: true });
  const response = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      accept: "application/json",
    },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: refreshToken,
      client_id: clientId,
    }).toString(),
    redirect: "error",
    signal: AbortSignal.timeout(20000),
  });
  if (response.status === 429) {
    await cancelResponseBody(response);
    throw new ShopperError("Todero is busy. Try again later.");
  }
  let data = null;
  try {
    const parsed = await readJsonResponse(response, MAX_OAUTH_RESPONSE_BYTES);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) data = parsed;
  } catch {}
  if (!response.ok) {
    const oauthErr = typeof data?.error === "string" ? data.error : null;
    if (
      oauthErr === "invalid_grant" ||
      oauthErr === "invalid_token" ||
      oauthErr === "invalid_client" ||
      oauthErr === "unauthorized_client" ||
      response.status === 401
    ) {
      throw new ToderoAuthError(
        "login_required",
        "Your Todero session has expired. Run `todero login` or `todero-list.mjs login` to reconnect your account.",
      );
    }
    throw new Error("Todero token refresh failed");
  }
  if (!data || typeof data.access_token !== "string" || !PRINTABLE_TOKEN.test(data.access_token)) {
    throw new Error("Invalid OAuth token refresh response");
  }
  if (data.refresh_token !== undefined && data.refresh_token !== null && (typeof data.refresh_token !== "string" || !PRINTABLE_TOKEN.test(data.refresh_token))) {
    throw new Error("Invalid OAuth token refresh response");
  }
  return {
    access_token: data.access_token,
    refresh_token: data.refresh_token ?? null,
    expires_in: data.expires_in ?? null,
    expires_at: data.expires_at ?? null,
    token_type: typeof data.token_type === "string" ? data.token_type : null,
    scope: typeof data.scope === "string" ? data.scope : null,
  };
}

async function resolveStateOrThrow(endpoint, allowCreation, fallbackMessage) {
  try {
    return await localToderoState(endpoint, allowCreation, { refreshToken: refreshOauthToken });
  } catch (error) {
    if (error instanceof ToderoAuthError) {
      throw loginRequiredError(error.message);
    }
    if (error instanceof ShopperError) throw error;
    if (error?.message === "Invalid OAuth token") {
      throw new ShopperError("The configured Todero OAuth access token is invalid.");
    }
    throw new ShopperError(fallbackMessage);
  }
}

async function discoverOauthMetadata(endpoint, { clientIdOverride } = {}) {
  if (clientIdOverride !== undefined && (typeof clientIdOverride !== "string" || !PRINTABLE_TOKEN.test(clientIdOverride))) {
    throw new ShopperError("Could not determine the Todero OAuth client ID. Pass --client-id or set TODERO_CLIENT_ID.");
  }
  const envClientId = process.env.TODERO_CLIENT_ID;
  if (clientIdOverride === undefined && envClientId !== undefined && envClientId !== "" && !PRINTABLE_TOKEN.test(envClientId)) {
    throw new ShopperError("Could not determine the Todero OAuth client ID. Pass --client-id or set TODERO_CLIENT_ID.");
  }
  const metadataUrl = new URL("/.well-known/oauth-authorization-server", endpoint.origin);
  const response = await fetch(metadataUrl, {
    method: "GET",
    headers: { accept: "application/json" },
    redirect: "error",
    signal: AbortSignal.timeout(20000),
  });
  if (response.status === 429) {
    await cancelResponseBody(response);
    throw new ShopperError("Todero is busy. Try again later.");
  }
  if (!response.ok) {
    await cancelResponseBody(response);
    throw new ShopperError("Could not discover Todero OAuth configuration.");
  }
  const metadata = await readJsonResponse(response, MAX_OAUTH_RESPONSE_BYTES);
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) throw new Error("Invalid OAuth metadata");
  if (metadata.issuer !== undefined) {
    validateSameOriginUrl(metadata.issuer, endpoint, { disallowQuery: true, disallowHash: true });
  }
  const deviceAuthorizationEndpoint = validateSameOriginUrl(metadata.device_authorization_endpoint, endpoint, { disallowQuery: true, disallowHash: true });
  const tokenEndpoint = validateSameOriginUrl(metadata.token_endpoint, endpoint, { disallowQuery: true, disallowHash: true });
  const clientId = clientIdOverride !== undefined
    ? clientIdOverride
    : (envClientId || metadata.todero_cli_client_id);
  if (typeof clientId !== "string" || !PRINTABLE_TOKEN.test(clientId)) {
    throw new ShopperError("Could not determine the Todero OAuth client ID. Pass --client-id or set TODERO_CLIENT_ID.");
  }
  return {
    device_authorization_endpoint: deviceAuthorizationEndpoint,
    token_endpoint: tokenEndpoint,
    client_id: clientId,
  };
}

async function startDeviceFlow(endpoint, { scopes = "read write share", clientId } = {}) {
  const meta = await discoverOauthMetadata(endpoint, { clientIdOverride: clientId });
  const response = await fetch(meta.device_authorization_endpoint, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      accept: "application/json",
    },
    body: new URLSearchParams({
      client_id: meta.client_id,
      scope: scopes,
    }).toString(),
    redirect: "error",
    signal: AbortSignal.timeout(20000),
  });
  if (response.status === 429) {
    await cancelResponseBody(response);
    throw new ShopperError("Todero is busy. Try again later.");
  }
  if (!response.ok) {
    await cancelResponseBody(response);
    throw new ShopperError("Could not start Todero sign-in.");
  }
  const data = await readJsonResponse(response, MAX_OAUTH_RESPONSE_BYTES);
  if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("Invalid device authorization reply");
  if (typeof data.device_code !== "string" || !PRINTABLE_TOKEN.test(data.device_code)) {
    throw new Error("Invalid device code");
  }
  if (typeof data.user_code !== "string" || !data.user_code.trim() || /[\x00-\x1f\x7f]/.test(data.user_code) || containsSecret(data.user_code, data.device_code)) {
    throw new Error("Invalid user code");
  }
  const verificationUri = validateSameOriginUrl(data.verification_uri, endpoint);
  if (containsSecret(verificationUri, data.device_code)) throw new Error("Invalid verification link");
  let verificationUriComplete = null;
  if (data.verification_uri_complete !== undefined && data.verification_uri_complete !== null && data.verification_uri_complete !== "") {
    verificationUriComplete = validateSameOriginUrl(data.verification_uri_complete, endpoint);
    if (containsSecret(verificationUriComplete, data.device_code)) throw new Error("Invalid verification link");
  }
  const expiresIn = typeof data.expires_in === "number" && Number.isFinite(data.expires_in) && data.expires_in > 0
    ? Math.min(data.expires_in, MAX_EXPIRES_IN_SECONDS)
    : 600;
  const interval = typeof data.interval === "number" && Number.isFinite(data.interval) && data.interval >= 0
    ? Math.min(data.interval, 60)
    : 5;
  const expiresAt = new Date(Date.now() + expiresIn * 1000).toISOString();

  writePendingDeviceFlow(endpoint, {
    device_code: data.device_code,
    client_id: meta.client_id,
    token_endpoint: meta.token_endpoint,
    scope: scopes,
    verification_uri: verificationUri,
    verification_uri_complete: verificationUriComplete,
    user_code: data.user_code,
    interval,
    expires_at: expiresAt,
  });

  return {
    device_code: data.device_code,
    client_id: meta.client_id,
    token_endpoint: meta.token_endpoint,
    scope: scopes,
    verification_uri: verificationUri,
    verification_uri_complete: verificationUriComplete,
    user_code: data.user_code,
    expires_in: expiresIn,
    interval,
    expires_at: expiresAt,
  };
}

async function pollDeviceTokenOnce(endpoint, pending) {
  const tokenEndpoint = validateSameOriginUrl(pending.token_endpoint, endpoint, { disallowQuery: true, disallowHash: true });
  const response = await fetch(tokenEndpoint, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      accept: "application/json",
    },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:device_code",
      device_code: pending.device_code,
      client_id: pending.client_id,
    }).toString(),
    redirect: "error",
    signal: AbortSignal.timeout(20000),
  });
  let data = null;
  try {
    const parsed = await readJsonResponse(response, MAX_OAUTH_RESPONSE_BYTES);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) data = parsed;
  } catch {}
  if (response.ok) {
    if (!data || typeof data.access_token !== "string" || !PRINTABLE_TOKEN.test(data.access_token)) {
      throw new Error("Invalid OAuth token response");
    }
    if (data.refresh_token !== undefined && data.refresh_token !== null && (typeof data.refresh_token !== "string" || !PRINTABLE_TOKEN.test(data.refresh_token))) {
      throw new Error("Invalid OAuth token response");
    }
    return { status: "authorized", token: data };
  }
  if (response.status === 429) return { status: "slow_down" };
  const errCode = typeof data?.error === "string" ? data.error : null;
  if (errCode === "authorization_pending") return { status: "authorization_pending" };
  if (errCode === "slow_down") return { status: "slow_down" };
  if (errCode === "expired_token") return { status: "expired_token" };
  if (errCode === "access_denied") return { status: "access_denied" };
  if (errCode === "invalid_grant") return { status: "invalid_grant" };
  throw new ShopperError("Todero declined the sign-in request.");
}

async function finishDeviceLogin(endpoint, pending, tokenData) {
  let expiresAt = null;
  if (tokenData.expires_in !== undefined && tokenData.expires_in !== null && tokenData.expires_in !== "") {
    let seconds = NaN;
    if (typeof tokenData.expires_in === "number") {
      seconds = tokenData.expires_in;
    } else if (typeof tokenData.expires_in === "string" && /^-?\d+(?:\.\d+)?$/.test(tokenData.expires_in.trim())) {
      seconds = Number(tokenData.expires_in.trim());
    }
    if (!Number.isFinite(seconds)) throw new Error("Invalid OAuth token response");
    const clamped = Math.min(Math.max(0, seconds), MAX_EXPIRES_IN_SECONDS);
    expiresAt = new Date(Date.now() + clamped * 1000).toISOString();
  } else if (typeof tokenData.expires_at === "string" || typeof tokenData.expires_at === "number") {
    expiresAt = tokenData.expires_at;
  }
  writePluginOauthCredentials(endpoint, {
    token_endpoint: pending.token_endpoint,
    client_id: pending.client_id,
    access_token: tokenData.access_token,
    refresh_token: tokenData.refresh_token ?? null,
    token_type: typeof tokenData.token_type === "string" ? tokenData.token_type : "Bearer",
    scope: typeof tokenData.scope === "string" ? tokenData.scope : (pending.scope ?? null),
    expires_at: expiresAt,
  });
  clearPendingDeviceFlow(endpoint);

  const client = await mcpClient(endpoint, tokenData.access_token, { discoverTools: false });
  const account = await client.call("account_info", {});
  const accountId = account?.account_id;
  if (!Number.isSafeInteger(accountId) || accountId <= 0) throw new Error("Invalid account receipt");
  return {
    ok: true,
    status: "connected",
    account_id: accountId,
    message: "Connected to your Todero account.",
  };
}

async function pollUntilAuthorized(endpoint, pending, { maxWaitMs, singlePoll = false } = {}) {
  const parsedExp = pending.expires_at ? Date.parse(pending.expires_at) : NaN;
  const expiresAtMs = Number.isFinite(parsedExp) ? parsedExp : null;
  if (expiresAtMs !== null && Date.now() >= expiresAtMs) {
    clearPendingDeviceFlow(endpoint);
    throw oauthFlowError(
      "expired_token",
      "expired_token",
      "The Todero sign-in code expired. Run `todero-list.mjs login` to start a new sign-in.",
    );
  }
  let intervalMs = Math.min(MAX_POLL_INTERVAL_MS, Math.max(10, Math.round((pending.interval ?? 5) * 1000)));
  const deadline = singlePoll
    ? 0
    : Math.min(
      expiresAtMs ?? Infinity,
      maxWaitMs !== undefined ? Date.now() + maxWaitMs : (expiresAtMs ?? Date.now() + 600_000),
    );

  while (true) {
    const polled = await pollDeviceTokenOnce(endpoint, pending);
    if (polled.status === "authorized") {
      return finishDeviceLogin(endpoint, pending, polled.token);
    }
    if (polled.status === "expired_token") {
      clearPendingDeviceFlow(endpoint);
      throw oauthFlowError(
        "expired_token",
        "expired_token",
        "The Todero sign-in code expired. Run `todero-list.mjs login` to start a new sign-in.",
      );
    }
    if (polled.status === "invalid_grant") {
      clearPendingDeviceFlow(endpoint);
      throw oauthFlowError(
        "invalid_grant",
        "invalid_grant",
        "The Todero sign-in code is no longer valid. Run `todero-list.mjs login` to start a new sign-in.",
      );
    }
    if (polled.status === "access_denied") {
      clearPendingDeviceFlow(endpoint);
      throw oauthFlowError(
        "access_denied",
        "access_denied",
        "Todero sign-in was declined.",
      );
    }
    if (polled.status === "slow_down") {
      intervalMs = Math.min(MAX_POLL_INTERVAL_MS, intervalMs + (intervalMs >= 1000 ? 5000 : 100));
    }
    if (expiresAtMs !== null && Date.now() >= expiresAtMs) {
      clearPendingDeviceFlow(endpoint);
      throw oauthFlowError(
        "expired_token",
        "expired_token",
        "The Todero sign-in code expired. Run `todero-list.mjs login` to start a new sign-in.",
      );
    }
    if (singlePoll || Date.now() + intervalMs > deadline) {
      throw oauthFlowError(
        "authorization_pending",
        "authorization_pending",
        "Sign-in is still pending approval. Open the verification link, approve access, then run `todero-list.mjs login --complete` again.",
        {
          verification_uri: pending.verification_uri,
          verification_uri_complete: pending.verification_uri_complete,
          user_code: pending.user_code,
        },
      );
    }
    await new Promise(resolve => setTimeout(resolve, intervalMs));
  }
}

async function checkAccountByEmail(endpoint, email, { allowUnsupported = false } = {}) {
  const client = await mcpClient(endpoint, null, { discoverTools: false, initialize: false });
  let res;
  try {
    res = await client.call("check_account", { email });
  } catch (error) {
    const isUnsupported =
      (error instanceof RpcError && (error.rpcCode === -32601 || error.rpcCode === -32602)) ||
      (error instanceof RemoteToolError && ["unknown_tool", "method_not_found", "not_found"].includes(error.code));
    if (isUnsupported) {
      if (allowUnsupported) return { unsupported: true, registered: false };
      throw new ShopperError("This Todero server does not support email account checks.");
    }
    throw error;
  }
  if (!res || typeof res.registered !== "boolean") {
    throw new Error("Invalid check_account receipt");
  }
  let verificationUri = null;
  if (typeof res.verification_uri === "string" && res.verification_uri) {
    verificationUri = validateSameOriginUrl(res.verification_uri, endpoint);
  }
  const authMethods = Array.isArray(res.auth_methods)
    ? res.auth_methods.filter(m => typeof m === "string" && m.length > 0)
    : null;
  return {
    unsupported: false,
    registered: res.registered,
    auth_methods: authMethods,
    verification_uri: verificationUri,
  };
}

async function failLoginRequiredForEmail(endpoint, email, fallbackVerificationUri = null) {
  let flow = null;
  if (endpoint) {
    try {
      flow = await startDeviceFlow(endpoint, { scopes: "read write share" });
    } catch {
      // Still fail closed with login_required; never fall through to creating an anonymous account.
    }
  }
  const details = {};
  if (email) details.email = email;
  if (flow) {
    details.verification_uri = flow.verification_uri;
    if (flow.verification_uri_complete) details.verification_uri_complete = flow.verification_uri_complete;
    details.user_code = flow.user_code;
    details.expires_in = flow.expires_in;
  } else if (fallbackVerificationUri) {
    details.verification_uri = fallbackVerificationUri;
  }
  throw loginRequiredError(
    "This email already has a Todero account. Sign in to connect your existing account instead of creating an anonymous list.",
    details,
  );
}

async function runEmailGateIfUnconnected(endpoint, { email = null, anonymous = false } = {}) {
  if (checkConnectedOrThrow(endpoint) || anonymous || !email) {
    return { email: null };
  }
  const checked = await checkAccountByEmail(endpoint, email, { allowUnsupported: true });
  if (checked.registered) {
    await failLoginRequiredForEmail(endpoint, email, checked.verification_uri);
  }
  return { email };
}

function resultLink(record, kind, endpoint, state, owner) {
  const raw = owner ? record.owner_url : record.share_url;
  if (typeof raw !== "string" || containsSecret(raw, state.bearer)) throw new Error("Invalid result link");
  const url = new URL(raw);
  if (url.origin !== endpoint.origin || url.username || url.password || containsSecret(url.href, state.bearer)) {
    throw new Error("Unexpected result origin");
  }
  if (owner) {
    const agentLink = url.pathname === "/mcp/open" && !url.search && !raw.includes("?") && /^#[\w-]{43}$/.test(url.hash);
    const userLink = url.pathname === "/tasks" && !url.hash && !raw.includes("#") && url.search === "?list_id=" + record.list_id;
    if (!(state.agentAccount ? agentLink : userLink)) throw new Error("Invalid private list link");
  } else if (kind !== "wishlist" || url.search || url.hash || raw.includes("?") || raw.includes("#") || !/^\/lists\/shared\/[\w-]+$/.test(url.pathname)) {
    throw new Error("Invalid wishlist share link");
  }
  return url.href;
}

function validateRemoteListMeta(list, expectedKind = null, expectedListId = null) {
  if (!list || !Number.isSafeInteger(list.list_id) || list.list_id <= 0 || typeof list.list_type !== "string" || !KNOWN_TODERO_LIST_TYPES.has(list.list_type)) {
    throw new Error("Invalid list receipt");
  }
  if (expectedListId !== null && expectedListId !== undefined && list.list_id !== expectedListId) {
    throw new Error("Unexpected list ID in receipt");
  }
  if (expectedKind && list.list_type !== expectedKind) {
    throw new ShopperError(`That Todero list is a ${list.list_type} list, not a ${expectedKind} list.`);
  }
  if (!isKind(list.list_type)) {
    throw new ShopperError(`That Todero list is a ${list.list_type} list. Only wishlists and shopping lists are supported.`);
  }
  return list;
}

function requireRemoteListsArray(listed) {
  if (!Array.isArray(listed?.lists)) throw new Error("Invalid list_lists receipt");
  return listed.lists;
}

function requireRemoteItemsArray(remote) {
  if (!Array.isArray(remote?.items)) throw new Error("Invalid list items receipt");
  return remote.items;
}

function validateRemoteItem(item) {
  if (!item || !Number.isSafeInteger(item.item_id) || item.item_id <= 0 || typeof item.title !== "string") {
    throw new Error("Invalid item receipt");
  }
  return item;
}

async function resolveAccount(client, state, allowCreate, { endpoint = null, email = null } = {}) {
  if (!(state.agentAccount && allowCreate)) {
    const account = await client.call("account_info", {});
    const accountId = account?.account_id;
    if (!Number.isSafeInteger(accountId) || accountId <= 0) throw new Error("Invalid account receipt");
    return accountId;
  }

  const handleAccountExists = async error => {
    state.discardLocalKey();
    let fallbackUri = null;
    const rawUri = error?.structuredContent?.verification_uri;
    if (endpoint && typeof rawUri === "string" && rawUri) {
      try { fallbackUri = validateSameOriginUrl(rawUri, endpoint); } catch {}
    }
    await failLoginRequiredForEmail(endpoint, email, fallbackUri);
  };

  let account;
  if (email) {
    try {
      account = await client.call("create_account", { email });
    } catch (error) {
      if (error instanceof RemoteToolError && error.code === "account_exists") {
        await handleAccountExists(error);
      }
      const rejectedEmailArg =
        (error instanceof RpcError && error.rpcCode === -32602) ||
        (error instanceof RemoteToolError && ["invalid_params", "invalid_arguments", "invalid_request"].includes(error.code) && error.structuredContent?.registered !== true);
      if (rejectedEmailArg) {
        try {
          account = await client.call("create_account", {});
        } catch (fallbackError) {
          if (fallbackError instanceof RemoteToolError && fallbackError.code === "account_exists") {
            await handleAccountExists(fallbackError);
          }
          throw fallbackError;
        }
      } else {
        throw error;
      }
    }
  } else {
    try {
      account = await client.call("create_account", {});
    } catch (error) {
      if (error instanceof RemoteToolError && error.code === "account_exists") {
        await handleAccountExists(error);
      }
      throw error;
    }
  }
  const accountId = account?.account_id;
  if (!Number.isSafeInteger(accountId) || accountId <= 0) throw new Error("Invalid account receipt");
  return accountId;
}

function safeRemoteListSummary(list, endpoint, state, linkedId) {
  const entry = {
    list_id: list.list_id,
    name: String(list.name ?? ""),
    list_type: list.list_type,
    shared: Boolean(list.shared),
    item_count: Number.isSafeInteger(list.item_count) ? list.item_count : 0,
    updated_at: typeof list.updated_at === "string" ? list.updated_at : null,
    linked: linkedId === list.list_id,
  };
  if (entry.shared && list.share_url && list.list_type === "wishlist") {
    entry.share_url = resultLink(list, list.list_type, endpoint, state, false);
  }
  return entry;
}

function acceptResolvedRemote(remote, kind, created) {
  if (kind === "shopping" && remote.shared) {
    throw new ShopperError("That shopping list is no longer private. Check it in Todero.");
  }
  if (!created) requireRemoteItemsArray(remote);
  return { status: "found", remote, created };
}

async function resolveRemoteList({ client, state, endpoint, kind, requestedListId, prevSync, allowCreate, shareOnCreate }) {
  if (requestedListId) {
    let remote;
    try {
      remote = await client.call("get_list", { list_id: requestedListId, include_archived: true });
    } catch (error) {
      if (error instanceof RemoteToolError && error.code === "not_found") {
        throw new ShopperError("That Todero list was not found.");
      }
      throw error;
    }
    validateRemoteListMeta(remote, kind, requestedListId);
    return acceptResolvedRemote(remote, kind, false);
  }

  if (prevSync?.list_id) {
    let remote = null;
    try {
      remote = await client.call("get_list", { list_id: prevSync.list_id, include_archived: true });
    } catch (error) {
      if (!(error instanceof RemoteToolError && error.code === "not_found")) throw error;
    }
    if (remote) {
      validateRemoteListMeta(remote, kind, prevSync.list_id);
      return acceptResolvedRemote(remote, kind, false);
    }
  }

  const listed = await client.call("list_lists", { kind });
  const candidates = requireRemoteListsArray(listed).map(l => validateRemoteListMeta(l, kind));
  if (candidates.length === 1) {
    const remote = await client.call("get_list", { list_id: candidates[0].list_id, include_archived: true });
    validateRemoteListMeta(remote, kind, candidates[0].list_id);
    return acceptResolvedRemote(remote, kind, false);
  }
  if (candidates.length > 1) {
    const canonical = listName(kind).toLowerCase();
    const canonicalMatches = candidates.filter(l => String(l.name ?? "").trim().toLowerCase() === canonical);
    if (canonicalMatches.length === 1) {
      const remote = await client.call("get_list", { list_id: canonicalMatches[0].list_id, include_archived: true });
      validateRemoteListMeta(remote, kind, canonicalMatches[0].list_id);
      return acceptResolvedRemote(remote, kind, false);
    }
    return {
      status: "multiple",
      lists: candidates.map(l => safeRemoteListSummary(l, endpoint, state, null)),
    };
  }
  if (!allowCreate) return { status: "none" };

  // Use the canonical name on first create so concurrent first-time saves converge
  // onto one list rather than creating duplicate "(2)" lists.
  let created;
  try {
    created = await client.call("create_list", {
      kind,
      name: listName(kind),
      share: Boolean(shareOnCreate && kind === "wishlist"),
    });
  } catch (error) {
    if (error instanceof RemoteToolError && error.code === "conflict") {
      const retry = await client.call("list_lists", { kind });
      const retryCandidates = requireRemoteListsArray(retry).map(l => validateRemoteListMeta(l, kind));
      if (retryCandidates.length === 1) {
        const remote = await client.call("get_list", { list_id: retryCandidates[0].list_id, include_archived: true });
        validateRemoteListMeta(remote, kind, retryCandidates[0].list_id);
        return acceptResolvedRemote(remote, kind, false);
      }
      const canonical = listName(kind).toLowerCase();
      const retryCanonical = retryCandidates.filter(l => String(l.name ?? "").trim().toLowerCase() === canonical);
      if (retryCanonical.length === 1) {
        const remote = await client.call("get_list", { list_id: retryCanonical[0].list_id, include_archived: true });
        validateRemoteListMeta(remote, kind, retryCanonical[0].list_id);
        return acceptResolvedRemote(remote, kind, false);
      }
      if (retryCandidates.length > 1) {
        return {
          status: "multiple",
          lists: retryCandidates.map(l => safeRemoteListSummary(l, endpoint, state, null)),
        };
      }
      // Name collided with a different list type (e.g. a To-Do or Places list named "Wishlist"): let Todero pick a suffix.
      created = await client.call("create_list", {
        kind,
        share: Boolean(shareOnCreate && kind === "wishlist"),
      });
    } else {
      throw error;
    }
  }
  validateRemoteListMeta(created, kind);
  if (created.items !== undefined && !Array.isArray(created.items)) {
    throw new Error("Invalid list items receipt");
  }
  return acceptResolvedRemote({ ...created, items: created.items ?? [] }, kind, true);
}

async function runSyncEngine({ client, state, accountId, kind, remote, prevSync, mode }) {
  const localItems = readLocalItems(kind);
  const remoteItems = requireRemoteItemsArray(remote).map(validateRemoteItem);
  const effectivePrevSync = prevSync?.list_id === remote.list_id ? prevSync : null;
  const plan = planSync({ kind, localItems, remoteItems, syncState: effectivePrevSync, mode });
  const runtimeWarnings = [...plan.warnings];

  const nextItems = {};
  for (const entry of plan.unchanged) {
    nextItems[entry.local_id] = {
      todero_id: entry.todero_id,
      remote_updated_at: entry.remote_updated_at ?? null,
      local_updated_at: entry.local_updated_at ?? null,
      baseline: entry.baseline,
    };
  }

  let updatedLocal = 0;
  let archivedLocal = 0;
  let reopenedLocal = 0;
  for (const upd of plan.localUpdates) {
    let item = editLocalItem(upd.local_id, upd.patch, kind);
    if (Object.keys(upd.patch).length > 0) updatedLocal += 1;
    if (upd.bucketAction === "archive") {
      item = runWants(["item", "archive", upd.local_id]).item;
      archivedLocal += 1;
    } else if (upd.bucketAction === "reopen") {
      try {
        item = runWants(["item", "reopen", upd.local_id]).item;
        reopenedLocal += 1;
      } catch {
        runtimeWarnings.push({
          code: "local_reopen_skipped",
          local_id: upd.local_id,
          todero_id: upd.todero_id ?? null,
        });
      }
    }
    if (!upd.dropMapping && upd.todero_id) {
      nextItems[upd.local_id] = {
        todero_id: upd.todero_id,
        remote_updated_at: upd.remote_updated_at ?? null,
        local_updated_at: item.updated_at,
        baseline: upd.baseline,
      };
    }
  }

  let pulled = 0;
  for (const create of plan.localCreates) {
    let added;
    try {
      added = addLocalItem(kind, create.fields);
    } catch {
      runtimeWarnings.push({ code: "remote_item_not_imported", todero_id: create.todero_id });
      continue;
    }
    pulled += 1;
    let remoteUpdatedAt = create.remote_updated_at ?? null;
    if (mode === "sync" && !create.remote_external_id) {
      const bound = await client.call("upsert_list_item", {
        list_id: remote.list_id,
        item_id: create.todero_id,
        external_id: added.id,
      });
      if (bound?.item?.updated_at) remoteUpdatedAt = bound.item.updated_at;
    }
    nextItems[added.id] = {
      todero_id: create.todero_id,
      remote_updated_at: remoteUpdatedAt,
      local_updated_at: added.updated_at,
      baseline: create.fields,
    };
  }

  let pushed = 0;
  let updatedRemote = 0;
  for (const upsert of plan.remoteUpserts) {
    const res = await client.call("upsert_list_item", {
      list_id: remote.list_id,
      ...upsert.payload,
    });
    const remoteItem = validateRemoteItem(res?.item);
    if (res?.created) pushed += 1;
    else if (upsert.reason !== "bind") updatedRemote += 1;
    const localAfter = nextItems[upsert.local_id]?.local_updated_at
      ?? localItems.find(i => i.id === upsert.local_id)?.updated_at
      ?? null;
    nextItems[upsert.local_id] = {
      todero_id: remoteItem.item_id,
      remote_updated_at: remoteItem.updated_at ?? null,
      local_updated_at: localAfter,
      baseline: upsert.baseline,
    };
  }

  // Sync/pull is strictly additive on Todero: never archive or delete existing
  // remote items during sync. Explicit remote removal uses `todero-list.mjs remove`.
  const archivedRemote = 0;

  state.writeSync(kind, accountId, {
    list_id: remote.list_id,
    list_name: remote.name,
    was_shared: persistedWasShared(remote, effectivePrevSync),
    share_url: remote.share_url ?? null,
    synced_at: new Date().toISOString(),
    items: nextItems,
  });

  return {
    summary: {
      pulled,
      pushed,
      updated_local: updatedLocal,
      updated_remote: updatedRemote,
      archived_local: archivedLocal,
      reopened_local: reopenedLocal,
      archived_remote: archivedRemote,
      unchanged: plan.unchanged.length,
    },
    conflicts: plan.conflicts,
    warnings: runtimeWarnings,
    items: nextItems,
  };
}

async function legacySave(client, endpoint, state, accountId, kind) {
  const titles = selectedTitles(kind);
  if (titles.length === 0) return { ok: false, message: "Your " + listName(kind).toLowerCase() + " is empty." };
  const record = await client.call("save_list", {
    kind,
    titles,
    request_id: snapshotRequestId(kind, titles),
  });
  validateRemoteListMeta(record, kind);
  if (kind === "shopping" && record.share_url) throw new Error("Unexpected public link");
  const owner = kind === "shopping";
  const link = resultLink(record, record.list_type, endpoint, state, owner);
  const receipt = { ok: true, list_id: record.list_id, list_type: record.list_type };
  if (owner) {
    receipt.owner_url = link;
    receipt.message = "Saved your shopping list to Todero. Your private link\n" + link;
  } else {
    receipt.share_url = link;
    receipt.message = "Here’s your wishlist link.\n" + link;
  }
  try {
    state.remember(kind, record.list_id, accountId);
  } catch {
    receipt.message += "\nKeep list ID " + record.list_id + " to open it again.";
  }
  return receipt;
}

function formatSyncSummary(kind, listNameStr, summary, linkLine, { conflicts = [], warnings = [] } = {}) {
  const parts = [];
  if (summary.pulled) parts.push(`pulled ${summary.pulled}`);
  if (summary.pushed) parts.push(`pushed ${summary.pushed}`);
  if (summary.updated_local) parts.push(`updated ${summary.updated_local} locally`);
  if (summary.updated_remote) parts.push(`updated ${summary.updated_remote} in Todero`);
  if (summary.archived_local) parts.push(`archived ${summary.archived_local} locally`);
  if (summary.reopened_local) parts.push(`reopened ${summary.reopened_local} locally`);
  if (summary.archived_remote) parts.push(`archived ${summary.archived_remote} in Todero`);
  if (conflicts.length) parts.push(`${conflicts.length} conflict${conflicts.length === 1 ? "" : "s"}`);
  if (warnings.length) parts.push(`${warnings.length} warning${warnings.length === 1 ? "" : "s"}`);
  const detail = parts.length ? ` (${parts.join(", ")})` : " (already up to date)";
  const header = `Synced ${listNameStr} with Todero${detail}.`;
  return linkLine ? `${header}\n${linkLine}` : header;
}

async function handleCheckEmail(emailArg) {
  const email = normalizeEmail(emailArg);
  const endpoint = mcpEndpoint();
  const res = await checkAccountByEmail(endpoint, email, { allowUnsupported: false });
  return {
    ok: true,
    registered: res.registered,
    email,
    ...(res.auth_methods ? { auth_methods: res.auth_methods } : {}),
    ...(res.verification_uri ? { verification_uri: res.verification_uri } : {}),
    message: res.registered
      ? `A Todero account already exists for ${email}. Sign in with OAuth instead of creating an anonymous account.`
      : `No Todero account is registered for ${email}.`,
  };
}

async function handleLogin(values) {
  const endpoint = mcpEndpoint();
  if (values.complete && (values.scopes !== undefined || values["client-id"] !== undefined)) {
    throw new ShopperError("Cannot combine --complete with --scopes or --client-id.");
  }
  let timeoutSec = null;
  if (values.timeout !== undefined) {
    const parsed = Number(values.timeout);
    if (!Number.isFinite(parsed) || parsed <= 0 || parsed > MAX_LOGIN_TIMEOUT_SECONDS) {
      throw new ShopperError(`A positive numeric --timeout (up to ${MAX_LOGIN_TIMEOUT_SECONDS} seconds) is required.`);
    }
    timeoutSec = parsed;
  }

  if (values.complete) {
    let pending;
    try {
      pending = readPendingDeviceFlow(endpoint);
    } catch {
      throw new ShopperError("Could not read the pending Todero login state. Run `todero-list.mjs login` to start a new sign-in.");
    }
    if (!pending) {
      throw new ShopperError("No pending Todero login found. Run `todero-list.mjs login` first.");
    }
    const intervalMs = Math.min(MAX_POLL_INTERVAL_MS, Math.max(10, Math.round((pending.interval ?? 5) * 1000)));
    const maxWaitMs = timeoutSec !== null
      ? timeoutSec * 1000
      : Math.min(15_000, Math.max(intervalMs * 2, 100));
    return pollUntilAuthorized(endpoint, pending, {
      maxWaitMs,
      singlePoll: Boolean(values["no-wait"]),
    });
  }

  const scopes = values.scopes !== undefined ? values.scopes.trim() : "read write share";
  if (!scopes || !/^[\x20-\x7e]+$/.test(scopes)) {
    throw new ShopperError("A valid OAuth scope string is required.");
  }
  const flow = await startDeviceFlow(endpoint, { scopes, clientId: values["client-id"] });

  if (values["no-wait"]) {
    return {
      ok: true,
      status: "pending",
      verification_uri: flow.verification_uri,
      ...(flow.verification_uri_complete ? { verification_uri_complete: flow.verification_uri_complete } : {}),
      user_code: flow.user_code,
      expires_in: flow.expires_in,
      interval: flow.interval,
      message: `Open ${flow.verification_uri_complete || flow.verification_uri} and confirm code ${flow.user_code}, then run \`todero-list.mjs login --complete\`.`,
    };
  }

  process.stderr.write(
    `Sign in to Todero:\n` +
    `URL: ${flow.verification_uri_complete || flow.verification_uri}\n` +
    `Code: ${flow.user_code}\n` +
    `Waiting for approval...\n`,
  );
  return pollUntilAuthorized(endpoint, flow, {
    maxWaitMs: timeoutSec !== null ? timeoutSec * 1000 : undefined,
  });
}

async function handleSyncOrSave({ kind, mode, requestedListId, explicitShare, buttonFlow, email = null, anonymous = false }) {
  const endpoint = mcpEndpoint();
  const localItems = readLocalItems(kind);
  const activeLocal = localItems.filter(i => i.status === "active");
  const gated = await runEmailGateIfUnconnected(endpoint, { email, anonymous });
  const connected = checkConnectedOrThrow(endpoint);

  if (mode === "pull" && !connected) {
    throw new ShopperError("No Todero account is connected yet.");
  }
  if (buttonFlow && activeLocal.length === 0 && !connected) {
    return { ok: false, message: "Your " + listName(kind).toLowerCase() + " is empty." };
  }
  if (mode === "sync" && activeLocal.length === 0 && !connected) {
    return { ok: false, message: "Your " + listName(kind).toLowerCase() + " is empty." };
  }
  if (explicitShare && kind !== "wishlist") {
    throw new ShopperError("Shopping lists stay private in Todero and cannot be publicly shared.");
  }

  const allowAccountCreation = mode !== "pull" && (activeLocal.length > 0 || connected);
  const state = await resolveStateOrThrow(
    endpoint,
    allowAccountCreation,
    mode === "pull" ? "No Todero account is connected yet." : "Could not securely access your local Todero connection.",
  );

  const client = await mcpClient(endpoint, state.bearer);
  if (!client.syncCapable) {
    if (!buttonFlow) {
      throw new ShopperError("This Todero server only supports snapshots. Upgrade Todero for list sync and editing.");
    }
    if (requestedListId) {
      throw new ShopperError("Choosing --list-id requires a sync-capable Todero server.");
    }
    const accountId = await resolveAccount(client, state, allowAccountCreation, { endpoint, email: gated.email });
    return legacySave(client, endpoint, state, accountId, kind);
  }

  return withLock(state, kind, async () => {
    const accountId = await resolveAccount(client, state, allowAccountCreation, { endpoint, email: gated.email });
    const prevSync = readSyncOrThrow(state, kind, accountId);
    const activeLocalNow = readLocalItems(kind).filter(i => i.status === "active");

    const resolved = await resolveRemoteList({
      client,
      state,
      endpoint,
      kind,
      requestedListId,
      prevSync,
      allowCreate: mode !== "pull" && activeLocalNow.length > 0,
      shareOnCreate: kind === "wishlist" && (buttonFlow || explicitShare),
    });

    if (resolved.status === "multiple") {
      const names = resolved.lists.map(l => `${l.name} (#${l.list_id})`).join(", ");
      return {
        ok: false,
        code: "multiple_lists",
        lists: resolved.lists,
        message: `Found multiple ${listName(kind).toLowerCase()}s in Todero: ${names}. Pass --list-id <id> to choose one.`,
      };
    }
    if (resolved.status === "none") {
      if (mode === "pull") {
        return { ok: false, code: "no_remote_list", message: `No existing ${listName(kind).toLowerCase()} was found in Todero.` };
      }
      return { ok: false, message: "Your " + listName(kind).toLowerCase() + " is empty." };
    }

    let remote = resolved.remote;
    const wasSameListShared = prevSync?.list_id === remote.list_id && Boolean(prevSync?.was_shared);
    const requirePublicShare = explicitShare || (buttonFlow && kind === "wishlist");

    if (kind === "wishlist" && !remote.shared) {
      if (explicitShare || (buttonFlow && resolved.created)) {
        if (!client.tools.has("share_list")) {
          throw new ShopperError("This Todero server cannot publish wishlists right now. Check it in Todero.");
        }
        const shared = await client.call("share_list", { list_id: remote.list_id });
        validateRemoteListMeta(shared, "wishlist", remote.list_id);
        remote = { ...remote, shared: Boolean(shared.shared), share_url: shared.share_url ?? null };
      } else if (buttonFlow && wasSameListShared) {
        // Respect owner's decision to unshare a previously shared wishlist.
        throw new ShopperError("That wishlist is no longer shared as saved. Check it in Todero, or run sync --share for a new link.");
      } else if (buttonFlow) {
        // Pre-existing private Todero wishlist that OpenClaw did not create: require explicit confirmation first.
        const remoteItems = requireRemoteItemsArray(remote);
        const remoteActiveCount = remoteItems.filter(i => !i.archived && i.status !== "done").length;
        return {
          ok: false,
          code: "confirm_share",
          list_id: remote.list_id,
          list_name: remote.name,
          item_count: remoteActiveCount,
          message: `Found your private Todero wishlist "${remote.name}" (${remoteActiveCount} items). Ask to confirm before making it public, then run sync wishlist --list-id ${remote.list_id} --share.`,
        };
      }
    }

    // Fail closed on any public wishlist share request: NEVER fall back to a private owner_url.
    let validatedShareUrl = null;
    if (requirePublicShare) {
      if (!remote.shared || !remote.share_url) {
        throw new ShopperError("Could not publish a public Todero wishlist link. Check the list in Todero.");
      }
      try {
        validatedShareUrl = resultLink(remote, remote.list_type, endpoint, state, false);
      } catch {
        throw new ShopperError("Could not publish a public Todero wishlist link. Check the list in Todero.");
      }
    }

    const syncOutcome = await runSyncEngine({ client, state, accountId, kind, remote, prevSync, mode });

    const receipt = {
      ok: true,
      list_id: remote.list_id,
      list_name: remote.name,
      list_type: remote.list_type,
      shared: Boolean(remote.shared),
      summary: syncOutcome.summary,
      conflicts: syncOutcome.conflicts,
      warnings: syncOutcome.warnings,
    };

    if (mode === "pull") {
      if (remote.shared && remote.share_url) {
        receipt.share_url = resultLink(remote, remote.list_type, endpoint, state, false);
      }
      receipt.items = readLocalItems(kind).filter(i => i.status === "active").map(safePulledItem);
      receipt.message = `Pulled ${remote.name} from Todero (${syncOutcome.summary.pulled} added, ${syncOutcome.summary.updated_local} updated).`;
      return receipt;
    }

    if (remote.shared && remote.share_url) {
      const shareUrl = validatedShareUrl ?? resultLink(remote, remote.list_type, endpoint, state, false);
      receipt.share_url = shareUrl;
      receipt.message = buttonFlow
        ? "Here’s your wishlist link.\n" + shareUrl
        : formatSyncSummary(kind, remote.name, syncOutcome.summary, shareUrl, syncOutcome);
    } else {
      if (requirePublicShare) {
        throw new ShopperError("Could not publish a public Todero wishlist link. Check the list in Todero.");
      }
      let ownerUrl;
      if (remote.owner_url) {
        ownerUrl = resultLink(remote, remote.list_type, endpoint, state, true);
      } else {
        const opened = await client.call("open_list", { list_id: remote.list_id });
        validateRemoteListMeta(opened, kind, remote.list_id);
        ownerUrl = resultLink(opened, remote.list_type, endpoint, state, true);
      }
      receipt.owner_url = ownerUrl;
      receipt.message = buttonFlow && kind === "shopping"
        ? "Saved your shopping list to Todero. Your private link\n" + ownerUrl
        : formatSyncSummary(kind, remote.name, syncOutcome.summary, ownerUrl, syncOutcome);
    }
    return receipt;
  });
}

async function handleLists(kindFilter, { email = null, anonymous = false } = {}) {
  const endpoint = mcpEndpoint();
  await runEmailGateIfUnconnected(endpoint, { email, anonymous });
  if (!checkConnectedOrThrow(endpoint)) {
    throw new ShopperError("No Todero account is connected yet.");
  }
  const state = await resolveStateOrThrow(endpoint, false, "No Todero account is connected yet.");
  const client = await mcpClient(endpoint, state.bearer);
  if (!client.syncCapable) {
    throw new ShopperError("This Todero server only supports snapshots. Upgrade Todero to browse existing lists.");
  }
  const accountId = await resolveAccount(client, state, false);
  const args = kindFilter ? { kind: kindFilter } : {};
  const listed = await client.call("list_lists", args);
  const rawLists = requireRemoteListsArray(listed)
    .filter(l => kindFilter || (l && isKind(l.list_type)))
    .map(l => validateRemoteListMeta(l, kindFilter || null));
  let wishLinked = null;
  let shopLinked = null;
  try { wishLinked = state.readSync("wishlist", accountId)?.list_id ?? null; } catch {}
  try { shopLinked = state.readSync("shopping", accountId)?.list_id ?? null; } catch {}
  const lists = rawLists.map(l => safeRemoteListSummary(l, endpoint, state, l.list_type === "wishlist" ? wishLinked : shopLinked));
  return {
    ok: true,
    lists,
    linked: { wishlist: wishLinked, shopping: shopLinked },
    message: lists.length
      ? lists.map(l => `${l.name} (${l.list_type}, #${l.list_id}, ${l.item_count} items${l.linked ? ", linked" : ""})`).join("\n")
      : "No wishlists or shopping lists found in Todero.",
  };
}

function resolveLocalItemInList(kind, ref, syncState, { allowPartial = true } = {}) {
  const items = readLocalItems(kind);
  const byId = items.find(i => i.id === ref);
  if (byId) return byId;

  if (/^[1-9]\d*$/.test(ref)) {
    const targetToderoId = Number(ref);
    for (const [localId, meta] of Object.entries(syncState?.items ?? {})) {
      if (meta.todero_id === targetToderoId) {
        const matched = items.find(i => i.id === localId);
        if (matched) return matched;
      }
    }
    // Numeric references must not fall through to substring title matching.
    throw new ItemNotFoundError(`Item #${ref} was not found in your ${listName(kind).toLowerCase()}.`);
  }

  const lower = ref.trim().toLowerCase();
  const active = items.filter(i => i.status === "active");
  const inactive = items.filter(i => i.status !== "active");

  // 1. Exact title match across active items first.
  const exactActive = active.filter(i => i.title.trim().toLowerCase() === lower);
  if (exactActive.length === 1) return exactActive[0];
  if (exactActive.length > 1) throw new ShopperError(`More than one item matches "${ref}". Use the item ID.`);

  // 2. Exact title match across archived/inactive items before substring matches.
  const exactInactive = inactive.filter(i => i.title.trim().toLowerCase() === lower);
  if (exactInactive.length === 1) return exactInactive[0];
  if (exactInactive.length > 1) throw new ShopperError(`More than one item matches "${ref}". Use the item ID.`);

  // 3. Substring matches (active only), gated by allowPartial.
  const partialActive = active.filter(i => i.title.toLowerCase().includes(lower));
  if (allowPartial) {
    if (partialActive.length === 1) return partialActive[0];
    if (partialActive.length > 1) throw new ShopperError(`More than one item matches "${ref}". Use the exact title or ID.`);
  } else if (partialActive.length > 0) {
    const suggestions = partialActive.slice(0, 3).map(i => `"${i.title}"`).join(", ");
    throw new ItemNotFoundError(`Item "${ref}" was not found in your ${listName(kind).toLowerCase()}. Did you mean ${suggestions}? Use the exact title or item ID.`);
  }

  throw new ItemNotFoundError(`Item "${ref}" was not found in your ${listName(kind).toLowerCase()}.`);
}

async function connectForMutation({ allowCreate, email = null, anonymous = false }) {
  const endpoint = mcpEndpoint();
  const gated = await runEmailGateIfUnconnected(endpoint, { email, anonymous });
  const connected = checkConnectedOrThrow(endpoint);
  if (!allowCreate && !connected) throw new ShopperError("No Todero account is connected yet.");
  const state = await resolveStateOrThrow(
    endpoint,
    allowCreate,
    allowCreate ? "Could not securely access your local Todero connection." : "No Todero account is connected yet.",
  );
  const client = await mcpClient(endpoint, state.bearer);
  if (!client.syncCapable) {
    throw new ShopperError("This Todero server only supports snapshots. Upgrade Todero for list sync and editing.");
  }
  const accountId = await resolveAccount(client, state, allowCreate, { endpoint, email: gated.email });
  return { endpoint, state, client, accountId };
}

async function ensureBoundListForMutation({ endpoint, state, client, accountId, kind, requestedListId, allowCreate }) {
  const prevSync = readSyncOrThrow(state, kind, accountId);
  const resolved = await resolveRemoteList({
    client,
    state,
    endpoint,
    kind,
    requestedListId,
    prevSync,
    allowCreate,
    shareOnCreate: false,
  });
  if (resolved.status === "multiple") {
    const names = resolved.lists.map(l => `${l.name} (#${l.list_id})`).join(", ");
    throw new ShopperError(`Found multiple ${listName(kind).toLowerCase()}s in Todero: ${names}. Pass --list-id <id> to choose one.`, {
      code: "multiple_lists",
      lists: resolved.lists,
    });
  }
  if (resolved.status === "none") {
    throw new ShopperError(`No existing ${listName(kind).toLowerCase()} was found in Todero.`);
  }
  return { prevSync, remote: resolved.remote };
}

async function handleAdd(kind, titleArg, flags) {
  const titleInfo = localToSyncFields({ title: titleArg, link: null, status: "active" }, kind);
  if (titleInfo.omittedTitle) {
    throw new ShopperError("Title cannot include payment card numbers or secret tokens.");
  }
  if (titleInfo.omittedTitleUrl) {
    throw new ShopperError("Title cannot include private URLs, payment card numbers, or secret tokens.");
  }
  const title = titleInfo.fields.title;
  if (!title) throw new ShopperError("A valid item title (1 to 500 characters) is required.");
  if (kind !== "wishlist" && flags.variant !== undefined) {
    throw new ShopperError("Variant is only supported on wishlists.");
  }
  let linkValue = titleInfo.fields.link;
  if (flags.link !== undefined) {
    const checked = syncableLink(flags.link);
    if (checked.omitted) throw new ShopperError("Use a public HTTPS product URL without credentials or checkout tokens.");
    linkValue = checked.value;
  }
  let variantValue = null;
  if (flags.variant !== undefined) {
    const checked = syncableVariant(flags.variant, kind);
    if (checked.omitted) throw new ShopperError("Variant cannot include private URLs, payment card numbers, or secret tokens.");
    variantValue = checked.value;
  }
  let notesValue = null;
  if (flags.notes !== undefined) {
    const checked = syncableNotes(flags.notes);
    if (checked.omitted) throw new ShopperError("Notes cannot include private URLs, payment card numbers, or secret tokens.");
    notesValue = checked.value;
  }

  const requestedListId = parseOptionalListId(flags);
  const emailOpt = resolveEmailOption(flags);
  const conn = await connectForMutation({ allowCreate: true, ...emailOpt });
  const { state, client, accountId } = conn;

  return withLock(state, kind, async () => {
    const { prevSync, remote } = await ensureBoundListForMutation({
      ...conn,
      kind,
      requestedListId,
      allowCreate: true,
    });

    // Scope syncMeta strictly to the resolved remote list so switching to a
    // new/empty list never copies item mappings from the previous list.
    let syncMeta = prevSync?.list_id === remote.list_id ? prevSync : null;
    if (!syncMeta && Array.isArray(remote.items) && remote.items.length > 0) {
      await runSyncEngine({ client, state, accountId, kind, remote, prevSync, mode: "pull" });
      syncMeta = readSyncOrThrow(state, kind, accountId);
    }

    const localItem = addLocalItem(kind, { title, link: linkValue, variant: variantValue, notes: notesValue });
    const payload = {
      list_id: remote.list_id,
      external_id: localItem.id,
      title,
      link: linkValue,
      notes: notesValue,
      status: "todo",
      archived: false,
    };
    if (kind === "wishlist") payload.variant = variantValue;
    const res = await client.call("upsert_list_item", payload);
    const remoteItem = validateRemoteItem(res?.item);

    const itemsMap = { ...(syncMeta?.items ?? {}) };
    itemsMap[localItem.id] = {
      todero_id: remoteItem.item_id,
      remote_updated_at: remoteItem.updated_at ?? null,
      local_updated_at: localItem.updated_at,
      baseline: remoteToSyncFields(remoteItem, kind),
    };
    state.writeSync(kind, accountId, {
      list_id: remote.list_id,
      list_name: remote.name,
      was_shared: persistedWasShared(remote, syncMeta),
      share_url: remote.share_url ?? null,
      synced_at: new Date().toISOString(),
      items: itemsMap,
    });

    return {
      ok: true,
      list_id: remote.list_id,
      list_type: remote.list_type,
      item: localItem,
      remote_item: remoteItem,
      message: `Added "${localItem.title}" to ${remote.name} locally and in Todero.`,
    };
  });
}

function hasUnmappedRemoteItems(remote, syncMeta) {
  const mappedIds = new Set(Object.values(syncMeta?.items ?? {}).map(m => m?.todero_id).filter(Boolean));
  return (remote.items ?? []).some(i => !i.archived && !mappedIds.has(i.item_id));
}

async function handleEdit(kind, itemRef, flags) {
  if (kind !== "wishlist" && (flags.variant !== undefined || flags["clear-variant"])) {
    throw new ShopperError("Variant is only supported on wishlists.");
  }
  if (flags.link !== undefined && flags["clear-link"]) throw new ShopperError("Cannot combine --link and --clear-link.");
  if (flags.variant !== undefined && flags["clear-variant"]) throw new ShopperError("Cannot combine --variant and --clear-variant.");
  if (flags.notes !== undefined && flags["clear-notes"]) throw new ShopperError("Cannot combine --notes and --clear-notes.");
  if (flags.done && flags.todo) throw new ShopperError("Cannot combine --done and --todo.");

  const hasAny = flags.title !== undefined || flags.link !== undefined || flags["clear-link"] ||
    flags.variant !== undefined || flags["clear-variant"] || flags.notes !== undefined ||
    flags["clear-notes"] || flags.done || flags.todo;
  if (!hasAny) throw new ShopperError("Provide at least one edit flag (--title, --link, --variant, --notes, --done, --todo, or --clear-*).");

  const patch = {};
  if (flags.title !== undefined) {
    const titleInfo = localToSyncFields({ title: flags.title, link: null, status: "active" }, kind);
    if (titleInfo.omittedTitle || titleInfo.omittedTitleUrl || !titleInfo.fields.title) {
      throw new ShopperError("A valid item title (1 to 500 characters) without private URLs, payment card numbers, or secret tokens is required.");
    }
    patch.title = titleInfo.fields.title;
  }
  if (flags.link !== undefined) {
    const checked = syncableLink(flags.link);
    if (checked.omitted) throw new ShopperError("Use a public HTTPS product URL without credentials or checkout tokens.");
    patch.link = checked.value;
  } else if (flags["clear-link"]) {
    patch.link = null;
  }
  if (flags.variant !== undefined) {
    const checked = syncableVariant(flags.variant, kind);
    if (checked.omitted) throw new ShopperError("Variant cannot include private URLs, payment card numbers, or secret tokens.");
    patch.variant = checked.value;
  } else if (flags["clear-variant"]) {
    patch.variant = null;
  }
  if (flags.notes !== undefined) {
    const checked = syncableNotes(flags.notes);
    if (checked.omitted) throw new ShopperError("Notes cannot include private URLs, payment card numbers, or secret tokens.");
    patch.notes = checked.value;
  } else if (flags["clear-notes"]) {
    patch.notes = null;
  }

  const requestedListId = parseOptionalListId(flags);
  const conn = await connectForMutation({ allowCreate: false });
  const { state, client, accountId } = conn;

  return withLock(state, kind, async () => {
    const { prevSync, remote } = await ensureBoundListForMutation({
      ...conn,
      kind,
      requestedListId,
      allowCreate: false,
    });

    // Pull first if this remote list has items not yet mirrored locally so the user
    // can directly edit any pre-existing Todero item by title or numeric item ID.
    let syncMeta = prevSync?.list_id === remote.list_id ? prevSync : null;
    if (!syncMeta || Object.keys(syncMeta.items ?? {}).length === 0) {
      await runSyncEngine({ client, state, accountId, kind, remote, prevSync, mode: "pull" });
      syncMeta = readSyncOrThrow(state, kind, accountId);
    }

    let localItem;
    let pulledOnce = false;
    try {
      localItem = resolveLocalItemInList(kind, itemRef, syncMeta);
    } catch (error) {
      if (!(error instanceof ItemNotFoundError)) throw error;
      // Refresh from Todero once in case the item was newly added in Todero UI.
      await runSyncEngine({ client, state, accountId, kind, remote, prevSync: syncMeta, mode: "pull" });
      pulledOnce = true;
      syncMeta = readSyncOrThrow(state, kind, accountId);
      localItem = resolveLocalItemInList(kind, itemRef, syncMeta);
    }

    // If the matched local item is not yet linked but Todero has unmapped items,
    // adopt/link via pull first so we edit in place instead of creating a duplicate.
    if (!pulledOnce && !syncMeta?.items?.[localItem.id]?.todero_id && hasUnmappedRemoteItems(remote, syncMeta)) {
      await runSyncEngine({ client, state, accountId, kind, remote, prevSync: syncMeta, mode: "pull" });
      syncMeta = readSyncOrThrow(state, kind, accountId);
      localItem = runWants(["item", "show", localItem.id]).item;
    }

    if (flags.todo && (localItem.status === "purchased" || localItem.purchase != null)) {
      throw new ShopperError("This item has recorded purchase history locally and cannot be reopened with --todo without erasing purchase history.");
    }

    const existingLink = syncMeta?.items?.[localItem.id];
    const remoteItems = requireRemoteItemsArray(remote);
    const remoteMatch = existingLink?.todero_id
      ? remoteItems.find(i => i.item_id === existingLink.todero_id) ?? null
      : null;

    let remotePayload;
    if (remoteMatch) {
      // Strictly send only explicitly requested edits so untouched Todero fields
      // and done/archived states are never clobbered. Never overwrite a foreign external_id.
      remotePayload = {
        list_id: remote.list_id,
        item_id: remoteMatch.item_id,
      };
      if (!remoteMatch.external_id || remoteMatch.external_id === localItem.id) {
        remotePayload.external_id = localItem.id;
      }
      if (Object.hasOwn(patch, "title")) remotePayload.title = patch.title;
      if (Object.hasOwn(patch, "link")) remotePayload.link = patch.link;
      if (kind === "wishlist" && Object.hasOwn(patch, "variant")) remotePayload.variant = patch.variant;
      if (Object.hasOwn(patch, "notes")) remotePayload.notes = patch.notes;
      if (flags.done) {
        remotePayload.status = "done";
        remotePayload.archived = false;
      } else if (flags.todo) {
        remotePayload.status = "todo";
        remotePayload.archived = false;
      }
    } else {
      const candidateLocal = {
        ...localItem,
        ...patch,
        status: flags.done && localItem.status === "active"
          ? "archived"
          : (flags.todo && localItem.status === "archived" ? "active" : localItem.status),
      };
      const lInfo = localToSyncFields(candidateLocal, kind);
      const lFields = lInfo.fields;
      if (!lFields.title) {
        throw new ShopperError("A valid item title (1 to 500 characters) without payment card numbers or secret tokens is required.");
      }
      const effectiveBucket = flags.done ? "done" : (flags.todo ? "active" : lFields.bucket);
      remotePayload = {
        list_id: remote.list_id,
        external_id: localItem.id,
        title: lFields.title,
        link: lFields.link,
        notes: lFields.notes,
        status: effectiveBucket === "done" ? "done" : "todo",
        archived: effectiveBucket === "archived",
      };
      if (kind === "wishlist") remotePayload.variant = lFields.variant;
    }

    // Update Todero FIRST so a failed remote call never leaves local state diverged.
    const res = await client.call("upsert_list_item", remotePayload);
    const remoteItem = validateRemoteItem(res?.item);

    let updatedLocal = editLocalItem(localItem.id, patch, kind);
    if (flags.done && updatedLocal.status === "active") {
      updatedLocal = runWants(["item", "archive", localItem.id]).item;
    } else if (flags.todo && updatedLocal.status === "archived") {
      updatedLocal = runWants(["item", "reopen", localItem.id]).item;
    }

    const itemsMap = { ...(syncMeta?.items ?? {}) };
    itemsMap[localItem.id] = {
      todero_id: remoteItem.item_id,
      remote_updated_at: remoteItem.updated_at ?? null,
      local_updated_at: updatedLocal.updated_at,
      baseline: remoteToSyncFields(remoteItem, kind),
    };
    state.writeSync(kind, accountId, {
      list_id: remote.list_id,
      list_name: remote.name,
      was_shared: persistedWasShared(remote, syncMeta),
      share_url: remote.share_url ?? null,
      synced_at: new Date().toISOString(),
      items: itemsMap,
    });

    return {
      ok: true,
      list_id: remote.list_id,
      list_type: remote.list_type,
      item: updatedLocal,
      remote_item: remoteItem,
      message: `Updated "${updatedLocal.title}" locally and in Todero.`,
    };
  });
}

async function handleRemove(kind, itemRef, flags) {
  const permanent = Boolean(flags.delete);
  const requestedListId = parseOptionalListId(flags);
  const conn = await connectForMutation({ allowCreate: false });
  const { state, client, accountId } = conn;

  return withLock(state, kind, async () => {
    const { prevSync, remote } = await ensureBoundListForMutation({
      ...conn,
      kind,
      requestedListId,
      allowCreate: false,
    });

    let syncMeta = prevSync?.list_id === remote.list_id ? prevSync : null;
    if (!syncMeta || Object.keys(syncMeta.items ?? {}).length === 0) {
      await runSyncEngine({ client, state, accountId, kind, remote, prevSync, mode: "pull" });
      syncMeta = readSyncOrThrow(state, kind, accountId);
    }

    let localItem;
    let pulledOnce = false;
    try {
      localItem = resolveLocalItemInList(kind, itemRef, syncMeta, { allowPartial: false });
    } catch (error) {
      if (!(error instanceof ItemNotFoundError)) throw error;
      await runSyncEngine({ client, state, accountId, kind, remote, prevSync: syncMeta, mode: "pull" });
      pulledOnce = true;
      syncMeta = readSyncOrThrow(state, kind, accountId);
      localItem = resolveLocalItemInList(kind, itemRef, syncMeta, { allowPartial: false });
    }

    if (!pulledOnce && !syncMeta?.items?.[localItem.id]?.todero_id && hasUnmappedRemoteItems(remote, syncMeta)) {
      await runSyncEngine({ client, state, accountId, kind, remote, prevSync: syncMeta, mode: "pull" });
      syncMeta = readSyncOrThrow(state, kind, accountId);
      localItem = runWants(["item", "show", localItem.id]).item;
    }

    if (permanent) {
      const purchaseData = runWants(["purchase", "list", localItem.id], { allowNotFound: true });
      const hasOpenPurchase = (purchaseData?.attempts ?? []).some(a => !TERMINAL_PURCHASE_STATES.has(a.state));
      if (hasOpenPurchase) {
        throw new ShopperError("Open purchase history prevents permanently deleting this item.");
      }
    }

    const existingLink = syncMeta?.items?.[localItem.id];
    let remoteOutcome = null;
    let remoteMissing = false;
    // Remove/archive in Todero FIRST so a failed remote call never leaves
    // local history deleted and un-retryable.
    if (existingLink?.todero_id) {
      try {
        remoteOutcome = await client.call("delete_list_item", {
          list_id: remote.list_id,
          item_id: existingLink.todero_id,
          archive: !permanent,
        });
      } catch (error) {
        if (error instanceof RemoteToolError && error.code === "not_found") {
          remoteMissing = true;
        } else {
          throw error;
        }
      }
    }

    if (permanent) {
      runWants(["item", "remove", localItem.id]);
    } else {
      runWants(["item", "archive", localItem.id]);
    }

    const itemsMap = { ...(syncMeta?.items ?? {}) };
    if (permanent || remoteMissing) {
      delete itemsMap[localItem.id];
    } else if (existingLink?.todero_id) {
      const refreshed = runWants(["item", "show", localItem.id]).item;
      itemsMap[localItem.id] = {
        todero_id: existingLink.todero_id,
        remote_updated_at: new Date().toISOString(),
        local_updated_at: refreshed.updated_at,
        baseline: { ...(existingLink.baseline ?? localToSyncFields(localItem, kind).fields), bucket: "archived" },
      };
    }
    state.writeSync(kind, accountId, {
      list_id: remote.list_id,
      list_name: remote.name,
      was_shared: persistedWasShared(remote, syncMeta),
      share_url: remote.share_url ?? null,
      synced_at: new Date().toISOString(),
      items: itemsMap,
    });

    const linkedInTodero = Boolean(existingLink?.todero_id) && !remoteMissing;
    const verb = permanent ? "Deleted" : "Archived";
    const scope = linkedInTodero
      ? "locally and in Todero"
      : (remoteMissing ? "locally (already removed from Todero)" : "locally (not linked in Todero)");
    return {
      ok: true,
      list_id: remote.list_id,
      list_type: remote.list_type,
      local_id: localItem.id,
      todero_item_id: linkedInTodero ? (existingLink?.todero_id ?? remoteOutcome?.item_id ?? null) : null,
      archived: !permanent,
      deleted: permanent,
      message: `${verb} "${localItem.title}" ${scope}.`,
    };
  });
}

async function handleOpen(ref, { email = null, anonymous = false } = {}) {
  if (!isKind(ref) && !/^[1-9]\d*$/.test(ref)) throw new ShopperError(USAGE);
  const endpoint = mcpEndpoint();
  await runEmailGateIfUnconnected(endpoint, { email, anonymous });
  const state = await resolveStateOrThrow(endpoint, false, "No saved Todero list is available for this account.");
  const client = await mcpClient(endpoint, state.bearer);
  let accountId;
  if (!state.agentAccount && isKind(ref)) {
    accountId = await resolveAccount(client, state, false);
  }
  let listId;
  try {
    listId = isKind(ref) ? state.latest(ref, accountId) : Number(ref);
  } catch {
    throw new ShopperError("No saved Todero list is available for this account.");
  }
  if (!Number.isSafeInteger(listId) || listId <= 0) throw new ShopperError("A valid saved Todero list is required.");

  const record = await client.call("open_list", { list_id: listId });
  validateRemoteListMeta(record, isKind(ref) ? ref : null, listId);
  const link = resultLink(record, record.list_type, endpoint, state, true);
  return {
    ok: true,
    list_id: record.list_id,
    list_type: record.list_type,
    owner_url: link,
    message: "Your private Todero link\n" + link,
  };
}

async function handleUnlink(kind) {
  const endpoint = mcpEndpoint();
  if (!checkConnectedOrThrow(endpoint)) {
    return { ok: true, unlinked: false, list_type: kind, message: `Your ${listName(kind).toLowerCase()} is not linked to Todero.` };
  }
  const state = await resolveStateOrThrow(endpoint, false, "Could not securely access your local Todero connection.");
  let accountId;
  if (!state.agentAccount) {
    const client = await mcpClient(endpoint, state.bearer);
    accountId = await resolveAccount(client, state, false);
  }
  const unlinked = await withLock(state, kind, async () => state.clearSync(kind, accountId));
  return {
    ok: true,
    unlinked,
    list_type: kind,
    message: unlinked
      ? `Disconnected your ${listName(kind).toLowerCase()} from Todero. Local items and any published Todero list were kept untouched.`
      : `Your ${listName(kind).toLowerCase()} was not linked to Todero.`,
  };
}

async function main(argv) {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        "list-id": { type: "string" },
        share: { type: "boolean", default: false },
        title: { type: "string" },
        link: { type: "string" },
        "clear-link": { type: "boolean", default: false },
        variant: { type: "string" },
        "clear-variant": { type: "boolean", default: false },
        notes: { type: "string" },
        "clear-notes": { type: "boolean", default: false },
        done: { type: "boolean", default: false },
        todo: { type: "boolean", default: false },
        delete: { type: "boolean", default: false },
        email: { type: "string" },
        anonymous: { type: "boolean", default: false },
        scopes: { type: "string" },
        "no-wait": { type: "boolean", default: false },
        complete: { type: "boolean", default: false },
        "client-id": { type: "string" },
        timeout: { type: "string" },
      },
    });
  } catch {
    throw new ShopperError(USAGE);
  }

  const { positionals, values } = parsed;
  const [action, arg1, arg2] = positionals;

  if (action === "check-email" && positionals.length === 2) {
    assertAllowedFlags(values, []);
    return handleCheckEmail(arg1);
  }

  if (action === "login" && positionals.length === 1) {
    assertAllowedFlags(values, ["scopes", "no-wait", "complete", "client-id", "timeout"]);
    return handleLogin(values);
  }

  if (isKind(action) && positionals.length === 1) {
    assertAllowedFlags(values, ["list-id", "share", "email", "anonymous"]);
    const requestedListId = parseOptionalListId(values);
    const emailOpt = resolveEmailOption(values);
    return handleSyncOrSave({
      kind: action,
      mode: "sync",
      requestedListId,
      explicitShare: Boolean(values.share),
      buttonFlow: true,
      ...emailOpt,
    });
  }

  if (action === "lists" && positionals.length <= 2) {
    if (arg1 !== undefined && !isKind(arg1)) throw new ShopperError(USAGE);
    assertAllowedFlags(values, ["email", "anonymous"]);
    const emailOpt = resolveEmailOption(values);
    return handleLists(arg1 ?? null, emailOpt);
  }

  if ((action === "pull" || action === "get") && positionals.length === 2 && isKind(arg1)) {
    assertAllowedFlags(values, ["list-id", "email", "anonymous"]);
    const requestedListId = parseOptionalListId(values);
    const emailOpt = resolveEmailOption(values);
    return handleSyncOrSave({
      kind: arg1,
      mode: "pull",
      requestedListId,
      explicitShare: false,
      buttonFlow: false,
      ...emailOpt,
    });
  }

  if (action === "sync" && positionals.length === 2 && isKind(arg1)) {
    assertAllowedFlags(values, ["list-id", "share", "email", "anonymous"]);
    const requestedListId = parseOptionalListId(values);
    const emailOpt = resolveEmailOption(values);
    return handleSyncOrSave({
      kind: arg1,
      mode: "sync",
      requestedListId,
      explicitShare: Boolean(values.share),
      buttonFlow: false,
      ...emailOpt,
    });
  }

  if (action === "add" && positionals.length === 3 && isKind(arg1)) {
    assertAllowedFlags(values, ["link", "variant", "notes", "list-id", "email", "anonymous"]);
    return handleAdd(arg1, arg2, values);
  }

  if (action === "edit" && positionals.length === 3 && isKind(arg1)) {
    assertAllowedFlags(values, ["title", "link", "clear-link", "variant", "clear-variant", "notes", "clear-notes", "done", "todo", "list-id"]);
    return handleEdit(arg1, arg2, values);
  }

  if (action === "remove" && positionals.length === 3 && isKind(arg1)) {
    assertAllowedFlags(values, ["delete", "list-id"]);
    return handleRemove(arg1, arg2, values);
  }

  if (action === "open" && positionals.length === 2) {
    assertAllowedFlags(values, ["email", "anonymous"]);
    const emailOpt = resolveEmailOption(values);
    return handleOpen(arg1, emailOpt);
  }

  if (action === "unlink" && positionals.length === 2 && isKind(arg1)) {
    assertAllowedFlags(values, []);
    return handleUnlink(arg1);
  }

  throw new ShopperError(USAGE);
}

try {
  console.log(JSON.stringify(await main(process.argv.slice(2))));
} catch (error) {
  if (error instanceof ShopperError && error.jsonBody) {
    console.log(JSON.stringify(error.jsonBody));
  } else if (error instanceof ShopperError && error.extra) {
    console.log(JSON.stringify({ ok: false, ...error.extra, message: error.message }));
  } else {
    // Remote error text can contain private data or arbitrary instructions.
    console.error(error instanceof ShopperError ? error.message : "Todero didn’t confirm the request. You can try again.");
  }
  process.exitCode = 1;
}
