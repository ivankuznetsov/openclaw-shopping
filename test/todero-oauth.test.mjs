import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { once } from "node:events";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { runCli } from "./helpers.mjs";

const run = promisify(execFile);
const cli = fileURLToPath(new URL("../scripts/todero-list.mjs", import.meta.url));

const SYNC_TOOLS = [
  "check_account", "account_info", "create_account", "save_list", "open_list",
  "list_lists", "get_list", "create_list", "share_list", "upsert_list_item", "delete_list_item",
].map(name => ({ name }));

async function oauthFixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "todero-oauth-"));
  const db = join(dir, "shop.sqlite");
  const state = join(dir, "state");
  const configHome = join(dir, "config");
  const home = join(dir, "home");
  mkdirSync(configHome, { recursive: true, mode: 0o700 });
  mkdirSync(home, { recursive: true, mode: 0o700 });

  const calls = [];
  const httpCalls = [];
  let nextAccountId = 200;
  let nextListId = 500;
  let nextItemId = 5000;
  let nextDeviceSeq = 0;

  const accountsByBearer = new Map();
  const refreshTokens = new Map(); // refresh_token -> { clientId, accountId, scope }
  const deviceCodes = new Map(); // device_code -> { clientId, scope, userCode, status, accountId, pollCount, approveAfterPolls, slowDownOnce }
  const registeredEmails = new Set();
  const listsById = new Map();

  const setup = {
    dir,
    db,
    state,
    configHome,
    home,
    calls,
    httpCalls,
    accountsByBearer,
    refreshTokens,
    deviceCodes,
    registeredEmails,
    listsById,
    cliClientId: "todero-cli-client-v1",
    deviceInterval: 0.02,
    deviceExpiresIn: 300,
    metadataOverride: null,
    deviceCodeReplyOverride: null,
    rejectEmailArgOnCreateAccount: false,
    forceAccountExistsOnCreateAccount: false,
    checkAccountUnsupported: false,
  };

  setup.addOauthAccount = (accessToken, accountId, { refreshToken = null, clientId = setup.cliClientId, scope = "read write share" } = {}) => {
    accountsByBearer.set("Bearer " + accessToken, { id: accountId, oauth: true });
    if (refreshToken) {
      refreshTokens.set(refreshToken, { clientId, accountId, scope });
    }
  };

  setup.writeCliCredentials = (obj, { mode = 0o600 } = {}) => {
    const credDir = join(configHome, "todero");
    mkdirSync(credDir, { recursive: true, mode: 0o700 });
    const file = join(credDir, "credentials.json");
    writeFileSync(file, JSON.stringify(obj, null, 2) + "\n", { mode });
    chmodSync(file, mode);
    return file;
  };

  setup.seedRemoteList = ({ userId, name, list_type, shared = false, items = [] }) => {
    const list_id = ++nextListId;
    const share_token = shared ? "share-" + list_id : null;
    const nowIso = new Date().toISOString();
    const list = {
      list_id,
      user_id: userId,
      name,
      list_type,
      shared,
      share_token,
      updated_at: nowIso,
      items: items.map((item, idx) => ({
        item_id: ++nextItemId,
        external_id: item.external_id ?? null,
        title: item.title,
        link: item.link ?? null,
        variant: list_type === "wishlist" ? (item.variant ?? null) : null,
        notes: item.notes ?? null,
        status: item.status ?? "todo",
        archived: Boolean(item.archived),
        position: idx + 1,
        updated_at: item.updated_at ?? nowIso,
      })),
    };
    listsById.set(list_id, list);
    return list;
  };

  const serializeList = (list, includeItems = false, includeArchived = false) => {
    const activeCount = list.items.filter(i => !i.archived && i.status === "todo").length;
    const base = {
      list_id: list.list_id,
      name: list.name,
      list_type: list.list_type,
      shared: list.shared,
      share_url: list.shared ? setup.endpoint.origin + "/lists/shared/" + list.share_token : null,
      item_count: activeCount,
      updated_at: list.updated_at,
    };
    if (includeItems) {
      base.items = list.items.filter(i => includeArchived || !i.archived).map(i => ({ ...i }));
    }
    return base;
  };

  const ownerUrlFor = (acct, listId) =>
    acct.oauth
      ? setup.endpoint.origin + "/tasks?list_id=" + listId
      : setup.endpoint.origin + "/mcp/open#" + "h".repeat(43);

  const okTool = obj => ({ structuredContent: obj, content: [{ type: "text", text: JSON.stringify(obj) }], isError: false });
  const errTool = (code, msg, extra = {}) => ({ structuredContent: { code, ...extra }, content: [{ type: "text", text: msg }], isError: true });

  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    httpCalls.push({ method: req.method, path: req.url, authorization: req.headers.authorization, contentType: req.headers["content-type"], body });

    if (req.method === "GET" && req.url === "/.well-known/oauth-authorization-server") {
      const meta = {
        issuer: setup.endpoint.origin,
        device_authorization_endpoint: setup.endpoint.origin + "/oauth/device_codes",
        token_endpoint: setup.endpoint.origin + "/oauth/token",
        todero_cli_client_id: setup.cliClientId,
        ...(setup.metadataOverride ?? {}),
      };
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(meta));
      return;
    }

    if (req.method === "POST" && req.url === "/oauth/device_codes") {
      const params = new URLSearchParams(body);
      const clientId = params.get("client_id");
      const scope = params.get("scope") || "read write share";
      if (!clientId) {
        res.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ error: "invalid_client" }));
        return;
      }
      const seq = ++nextDeviceSeq;
      const deviceCode = `dev-secret-code-${seq}`;
      const userCode = `ABCD-${String(seq).padStart(4, "0")}`;
      const record = {
        clientId,
        scope,
        userCode,
        status: setup.defaultDeviceStatus ?? "pending",
        accountId: setup.defaultDeviceAccountId ?? 301,
        pollCount: 0,
        approveAfterPolls: setup.approveAfterPolls ?? null,
        slowDownOnce: Boolean(setup.slowDownOnce),
      };
      deviceCodes.set(deviceCode, record);
      setup.lastDeviceCode = deviceCode;
      const reply = {
        device_code: deviceCode,
        user_code: userCode,
        verification_uri: setup.endpoint.origin + "/oauth/device",
        verification_uri_complete: setup.endpoint.origin + "/oauth/device?user_code=" + userCode,
        expires_in: setup.deviceExpiresIn,
        interval: setup.deviceInterval,
        ...(setup.deviceCodeReplyOverride ?? {}),
      };
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(reply));
      return;
    }

    if (req.method === "POST" && req.url === "/oauth/token") {
      const params = new URLSearchParams(body);
      const grantType = params.get("grant_type");
      const clientId = params.get("client_id");

      if (grantType === "refresh_token") {
        const tok = params.get("refresh_token");
        const entry = refreshTokens.get(tok);
        if (!entry || entry.clientId !== clientId) {
          res.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ error: "invalid_grant", error_description: "Refresh token revoked" }));
          return;
        }
        // Rotate tokens: revoke old refresh token, mint new access + refresh tokens.
        refreshTokens.delete(tok);
        const seq = ++nextDeviceSeq;
        const newAccess = `access-rotated-${seq}`;
        const newRefresh = `refresh-rotated-${seq}`;
        accountsByBearer.set("Bearer " + newAccess, { id: entry.accountId, oauth: true });
        refreshTokens.set(newRefresh, { clientId, accountId: entry.accountId, scope: entry.scope });
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
          access_token: newAccess,
          refresh_token: newRefresh,
          token_type: "Bearer",
          scope: entry.scope,
          expires_in: 3600,
        }));
        return;
      }

      if (grantType === "urn:ietf:params:oauth:grant-type:device_code") {
        const dc = params.get("device_code");
        const entry = deviceCodes.get(dc);
        if (!entry || entry.clientId !== clientId) {
          res.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ error: "expired_token" }));
          return;
        }
        entry.pollCount += 1;
        if (entry.slowDownOnce) {
          entry.slowDownOnce = false;
          res.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ error: "slow_down" }));
          return;
        }
        if (entry.approveAfterPolls && entry.pollCount >= entry.approveAfterPolls && entry.status === "pending") {
          entry.status = "approved";
        }
        if (entry.status === "pending") {
          res.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ error: "authorization_pending" }));
          return;
        }
        if (entry.status === "denied") {
          deviceCodes.delete(dc);
          res.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ error: "access_denied" }));
          return;
        }
        if (entry.status === "expired") {
          deviceCodes.delete(dc);
          res.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ error: "expired_token" }));
          return;
        }
        if (entry.status === "approved") {
          deviceCodes.delete(dc);
          const seq = ++nextDeviceSeq;
          const accessToken = `oauth-device-access-${seq}`;
          const refreshToken = `oauth-device-refresh-${seq}`;
          accountsByBearer.set("Bearer " + accessToken, { id: entry.accountId, oauth: true });
          refreshTokens.set(refreshToken, { clientId, accountId: entry.accountId, scope: entry.scope });
          setup.lastMintedTokens = { accessToken, refreshToken };
          res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
            access_token: accessToken,
            refresh_token: refreshToken,
            token_type: "Bearer",
            scope: entry.scope,
            expires_in: setup.mintedExpiresIn ?? 3600,
          }));
          return;
        }
      }

      res.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ error: "unsupported_grant_type" }));
      return;
    }

    if (req.method !== "POST" || req.url !== "/mcp") {
      res.writeHead(404).end();
      return;
    }

    const rpc = JSON.parse(body);
    const auth = req.headers.authorization;
    calls.push({ rpc, authorization: auth, path: req.url });
    if (rpc.method === "notifications/initialized") {
      res.writeHead(202).end();
      return;
    }

    let result;
    if (rpc.method === "initialize") {
      if (!auth) {
        res.writeHead(401, {
          "content-type": "application/json",
          "www-authenticate": `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource", scope="read write share"`,
        }).end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, error: { code: -32001, message: "Authentication required." } }));
        return;
      }
      result = { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "Todero", version: "1" } };
    } else if (rpc.method === "tools/list") {
      result = { tools: SYNC_TOOLS };
    } else if (rpc.method === "tools/call") {
      const { name, arguments: args = {} } = rpc.params;
      if (name === "check_account") {
        if (setup.checkAccountUnsupported) {
          res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
            jsonrpc: "2.0",
            id: rpc.id,
            error: { code: -32601, message: "Unknown tool" },
          }));
          return;
        }
        const email = String(args.email || "").trim().toLowerCase();
        if (registeredEmails.has(email)) {
          result = okTool({
            registered: true,
            auth_methods: ["oauth_authorization_code", "oauth_device_code"],
            oauth_metadata_url: setup.endpoint.origin + "/.well-known/oauth-authorization-server",
            device_authorization_endpoint: setup.endpoint.origin + "/oauth/device_codes",
            verification_uri: setup.checkAccountVerificationUri ?? (setup.endpoint.origin + "/oauth/device"),
          });
        } else {
          result = okTool({ registered: false });
        }
      } else if (name === "create_account") {
        if (setup.forceAccountExistsOnCreateAccount || (args.email && registeredEmails.has(String(args.email).trim().toLowerCase()))) {
          result = errTool("account_exists", "An account already exists for that email.", {
            registered: true,
            verification_uri: setup.endpoint.origin + "/oauth/device",
          });
        } else if (setup.rejectEmailArgOnCreateAccount && Object.hasOwn(args, "email")) {
          res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
            jsonrpc: "2.0",
            id: rpc.id,
            error: { code: -32602, message: "Unexpected parameter: email" },
          }));
          return;
        } else {
          let acct = accountsByBearer.get(auth);
          if (!acct) {
            acct = { id: ++nextAccountId, oauth: false, email: args.email ?? null };
            accountsByBearer.set(auth, acct);
          }
          result = okTool({ account_id: acct.id });
        }
      } else {
        const acct = accountsByBearer.get(auth);
        if (!acct) {
          res.writeHead(401, { "content-type": "application/json" }).end(JSON.stringify({ error: "unauthorized" }));
          return;
        }
        if (name === "account_info") {
          result = okTool({ account_id: acct.id });
        } else if (name === "list_lists") {
          const matches = [...listsById.values()]
            .filter(l => l.user_id === acct.id && (!args.kind || l.list_type === args.kind))
            .map(l => serializeList(l, false));
          result = okTool({ lists: matches });
        } else if (name === "get_list") {
          const list = listsById.get(args.list_id);
          if (!list || list.user_id !== acct.id) result = errTool("not_found", "List not found.");
          else result = okTool(serializeList(list, true, Boolean(args.include_archived)));
        } else if (name === "create_list") {
          const requested = args.name || (args.kind === "wishlist" ? "Wishlist" : "Shopping list");
          const list = setup.seedRemoteList({
            userId: acct.id,
            name: requested,
            list_type: args.kind,
            shared: Boolean(args.share && args.kind === "wishlist"),
          });
          const out = serializeList(list, true, true);
          if (!list.shared) out.owner_url = ownerUrlFor(acct, list.list_id);
          result = okTool(out);
        } else if (name === "share_list") {
          const list = listsById.get(args.list_id);
          if (!list || list.user_id !== acct.id) result = errTool("not_found", "List not found.");
          else {
            list.shared = true;
            list.share_token = list.share_token || "share-" + list.list_id;
            result = okTool(serializeList(list, false));
          }
        } else if (name === "open_list") {
          const list = listsById.get(args.list_id);
          if (!list || list.user_id !== acct.id) result = errTool("not_found", "List not found.");
          else result = okTool({ list_id: list.list_id, list_type: list.list_type, owner_url: ownerUrlFor(acct, list.list_id) });
        } else if (name === "upsert_list_item") {
          const list = listsById.get(args.list_id);
          if (!list || list.user_id !== acct.id) {
            result = errTool("not_found", "List not found.");
          } else {
            let item = args.item_id
              ? list.items.find(i => i.item_id === args.item_id)
              : (args.external_id ? list.items.find(i => i.external_id === args.external_id) : null);
            if (!item) {
              item = {
                item_id: ++nextItemId,
                external_id: args.external_id ?? null,
                title: args.title,
                link: args.link ?? null,
                variant: list.list_type === "wishlist" ? (args.variant ?? null) : null,
                notes: args.notes ?? null,
                status: args.status ?? "todo",
                archived: Boolean(args.archived),
                position: list.items.length + 1,
                updated_at: new Date().toISOString(),
              };
              list.items.push(item);
              result = okTool({ created: true, list_id: list.list_id, item: { ...item } });
            } else {
              if (Object.hasOwn(args, "title")) item.title = args.title;
              if (Object.hasOwn(args, "link")) item.link = args.link;
              if (list.list_type === "wishlist" && Object.hasOwn(args, "variant")) item.variant = args.variant;
              if (Object.hasOwn(args, "notes")) item.notes = args.notes;
              if (Object.hasOwn(args, "status")) item.status = args.status;
              if (Object.hasOwn(args, "archived")) item.archived = Boolean(args.archived);
              if (args.external_id) item.external_id = args.external_id;
              item.updated_at = new Date().toISOString();
              result = okTool({ created: false, list_id: list.list_id, item: { ...item } });
            }
          }
        } else if (name === "delete_list_item") {
          const list = listsById.get(args.list_id);
          if (!list || list.user_id !== acct.id) result = errTool("not_found", "List not found.");
          else {
            const idx = list.items.findIndex(i => i.item_id === args.item_id);
            if (idx === -1) result = errTool("not_found", "Item not found.");
            else {
              list.items[idx].archived = true;
              result = okTool({ deleted: false, archived: true, list_id: list.list_id, item_id: list.items[idx].item_id });
            }
          }
        }
      }
    }
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result }));
  });

  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  setup.endpoint = new URL("http://127.0.0.1:" + server.address().port + "/mcp");

  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  });

  setup.wants = (...args) => {
    const r = runCli(args, { db });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    return r.json.data;
  };

  setup.invoke = (args, override = {}) => {
    const env = {
      ...process.env,
      HOME: home,
      XDG_CONFIG_HOME: configHome,
      XDG_STATE_HOME: state,
      OPENCLAW_SHOPPING_DB: db,
      OPENCLAW_SHOPPING_TODERO_MCP_URL: setup.endpoint.href,
    };
    delete env.OPENCLAW_SHOPPING_TODERO_ACCESS_TOKEN;
    delete env.OPENCLAW_SHOPPING_TODERO_EMAIL;
    delete env.TODERO_CLIENT_ID;
    return run(process.execPath, [cli, ...args], { env: { ...env, ...override } });
  };

  setup.invokeExpectFail = async (args, override = {}) => {
    try {
      await setup.invoke(args, override);
      assert.fail(`Expected command to fail: ${args.join(" ")}`);
    } catch (error) {
      return error;
    }
  };

  setup.stateFiles = () => {
    const toderoDir = join(state, "openclaw-shopping", "todero");
    return existsSync(toderoDir) ? readdirSync(toderoDir) : [];
  };

  return setup;
}

test("reuses ~/.config/todero/credentials.json matching origin, rejects mismatched origin or unsafe mode, auto-refreshes expiring tokens atomically, and fails closed on invalid_grant", async t => {
  const f = await oauthFixture(t);
  f.addOauthAccount("cli-access-initial", 420, { refreshToken: "cli-refresh-1" });
  const remoteShop = f.seedRemoteList({
    userId: 420,
    name: "Shopping list",
    list_type: "shopping",
    shared: false,
    items: [{ title: "Oat milk" }],
  });

  // 1. Mismatched origin in CLI credentials is ignored (no token sent to wrong origin!).
  f.writeCliCredentials({
    base_url: "https://other-todero.example",
    access_token: "cli-access-initial",
    refresh_token: "cli-refresh-1",
    client_id: f.cliClientId,
    expires_at: new Date(Date.now() + 3600_000).toISOString(),
  });
  await assert.rejects(f.invoke(["lists"]), err => /No Todero account is connected/.test(err.stderr));
  assert.equal(f.calls.length, 0);

  // 2. Non-owner-only (0644) CLI credentials file is ignored even when origin matches!
  f.writeCliCredentials({
    base_url: f.endpoint.origin,
    access_token: "cli-access-initial",
    refresh_token: "cli-refresh-1",
    client_id: f.cliClientId,
    expires_at: new Date(Date.now() + 3600_000).toISOString(),
  }, { mode: 0o644 });
  await assert.rejects(f.invoke(["lists"]), err => /No Todero account is connected/.test(err.stderr));
  assert.equal(f.calls.length, 0);

  // 3. Valid 0600 matching-origin CLI credentials work automatically without creating a .key!
  const credFile = f.writeCliCredentials({
    base_url: f.endpoint.origin + "/",
    access_token: "cli-access-initial",
    refresh_token: "cli-refresh-1",
    client_id: f.cliClientId,
    user_email: "alice@example.com",
    expires_at: new Date(Date.now() + 3600_000).toISOString(),
  }, { mode: 0o600 });

  const listed = JSON.parse((await f.invoke(["lists"])).stdout);
  assert.equal(listed.ok, true);
  assert.equal(listed.lists.length, 1);
  assert.equal(listed.lists[0].list_id, remoteShop.list_id);
  assert.equal(f.calls.some(c => c.rpc.params?.name === "create_account"), false);
  assert.equal(f.stateFiles().some(n => n.endsWith(".key")), false);

  // Pull & sync using CLI OAuth -> owner URL is /tasks?list_id=... (OAuth user link, not /mcp/open#).
  const synced = JSON.parse((await f.invoke(["sync", "shopping"])).stdout);
  assert.equal(synced.ok, true);
  assert.equal(synced.owner_url, f.endpoint.origin + "/tasks?list_id=" + remoteShop.list_id);
  assert.equal(JSON.stringify(synced).includes("cli-access-initial"), false);

  // 4. Priority 1: OPENCLAW_SHOPPING_TODERO_ACCESS_TOKEN overrides CLI credentials.
  f.addOauthAccount("env-override-token", 999);
  const envListed = JSON.parse((await f.invoke(["lists"], { OPENCLAW_SHOPPING_TODERO_ACCESS_TOKEN: "env-override-token" })).stdout);
  assert.equal(envListed.ok, true);
  assert.equal(envListed.lists.length, 0);

  // 5. Auto-refresh when expires_at is within 60 seconds (e.g., 30s left): rotates token atomically & preserves extra fields & sync receipt!
  f.writeCliCredentials({
    base_url: f.endpoint.origin,
    access_token: "cli-access-initial",
    refresh_token: "cli-refresh-1",
    client_id: f.cliClientId,
    user_email: "alice@example.com",
    expires_at: new Date(Date.now() + 30_000).toISOString(),
  }, { mode: 0o600 });
  // Invalidate old access token on server so the request MUST use the newly refreshed token!
  f.accountsByBearer.delete("Bearer cli-access-initial");

  const opened = await f.invoke(["open", "shopping"]);
  const openedJson = JSON.parse(opened.stdout);
  assert.equal(openedJson.ok, true);
  assert.equal(openedJson.list_id, remoteShop.list_id);
  assert.equal(openedJson.owner_url, f.endpoint.origin + "/tasks?list_id=" + remoteShop.list_id);

  // Verify credentials.json was atomically updated with rotated tokens, 0600 mode, and extra fields preserved!
  assert.equal(statSync(credFile).mode & 0o077, 0);
  const updatedCreds = JSON.parse(readFileSync(credFile, "utf8"));
  assert.notEqual(updatedCreds.access_token, "cli-access-initial");
  assert.notEqual(updatedCreds.refresh_token, "cli-refresh-1");
  assert.equal(updatedCreds.user_email, "alice@example.com");
  assert.equal(updatedCreds.base_url, f.endpoint.origin);
  assert.ok(Date.parse(updatedCreds.expires_at) > Date.now() + 3000_000);
  // Zero token leaks in stdout or stderr!
  for (const secret of ["cli-access-initial", "cli-refresh-1", updatedCreds.access_token, updatedCreds.refresh_token]) {
    assert.equal(opened.stdout.includes(secret), false);
    assert.equal(opened.stderr.includes(secret), false);
  }

  // 6. Expired refresh_token failing with invalid_grant -> returns structured login_required and NEVER creates a .key!
  f.writeCliCredentials({
    base_url: f.endpoint.origin,
    access_token: updatedCreds.access_token,
    refresh_token: "revoked-refresh-token",
    client_id: f.cliClientId,
    expires_at: new Date(Date.now() - 60_000).toISOString(),
  }, { mode: 0o600 });
  f.wants("list", "create", "Wishlist");
  f.wants("item", "add", "Should not mint anon key", "--list", "Wishlist");

  const beforeFailCalls = f.calls.length;
  const fail = await f.invokeExpectFail(["wishlist"]);
  const failJson = JSON.parse(fail.stdout);
  assert.equal(failJson.ok, false);
  assert.equal(failJson.error.code, "login_required");
  assert.match(failJson.error.message, /todero login|todero-list\.mjs login/);
  assert.equal(fail.stdout.includes("revoked-refresh-token"), false);
  assert.equal(fail.stderr.includes("revoked-refresh-token"), false);
  assert.equal(f.stateFiles().some(n => n.endsWith(".key")), false);
  assert.equal(f.calls.slice(beforeFailCalls).some(c => c.rpc.params?.name === "create_account"), false);
});

test("todero-list.mjs check-email works pre-auth without Authorization header for registered and unregistered emails, and rejects cross-origin links", async t => {
  const f = await oauthFixture(t);
  f.registeredEmails.add("registered@example.com");

  const reg = JSON.parse((await f.invoke(["check-email", "registered@example.com"])).stdout);
  assert.equal(reg.ok, true);
  assert.equal(reg.registered, true);
  assert.equal(reg.email, "registered@example.com");
  assert.deepEqual(reg.auth_methods, ["oauth_authorization_code", "oauth_device_code"]);
  assert.equal(reg.verification_uri, f.endpoint.origin + "/oauth/device");
  // Verify ZERO Authorization header was sent!
  const checkCall = f.calls.find(c => c.rpc.params?.name === "check_account");
  assert.ok(checkCall);
  assert.equal(checkCall.authorization, undefined);

  const unreg = JSON.parse((await f.invoke(["check-email", "newuser@example.com"])).stdout);
  assert.equal(unreg.ok, true);
  assert.equal(unreg.registered, false);
  assert.equal(unreg.email, "newuser@example.com");

  // Invalid email fails locally without network requests.
  const beforeInvalid = f.calls.length;
  await assert.rejects(f.invoke(["check-email", "not-an-email"]), err => /valid email/i.test(err.stderr));
  assert.equal(f.calls.length, beforeInvalid);

  // Cross-origin verification_uri from remote is rejected!
  f.checkAccountVerificationUri = "https://phishing.example/oauth/device";
  await assert.rejects(f.invoke(["check-email", "registered@example.com"]));
});

test("email-check gate blocks anonymous .key creation for registered email, starts pending device flow, and connects cleanly via login --complete", async t => {
  const f = await oauthFixture(t);
  f.registeredEmails.add("alice@example.com");
  f.defaultDeviceAccountId = 512;
  const existingWish = f.seedRemoteList({
    userId: 512,
    name: "Wishlist",
    list_type: "wishlist",
    shared: true,
    items: [{ title: "Existing Todero Wish" }],
  });

  f.wants("list", "create", "Wishlist");
  f.wants("item", "add", "Local OpenClaw Wish", "--list", "Wishlist");

  // 1. Passing --email for a registered user refuses anonymous .key creation and starts device flow!
  const blocked = await f.invokeExpectFail(["wishlist", "--email", "alice@example.com"]);
  const blockedJson = JSON.parse(blocked.stdout);
  assert.equal(blockedJson.ok, false);
  assert.equal(blockedJson.error.code, "login_required");
  assert.equal(blockedJson.error.email, "alice@example.com");
  assert.equal(blockedJson.error.verification_uri, f.endpoint.origin + "/oauth/device");
  assert.match(blockedJson.error.verification_uri_complete, /\/oauth\/device\?user_code=ABCD-/);
  assert.match(blockedJson.error.user_code, /^ABCD-\d{4}$/);
  assert.equal(blockedJson.error.expires_in, f.deviceExpiresIn);
  // Device secret must NEVER leak in stdout or stderr!
  assert.equal(blocked.stdout.includes(f.lastDeviceCode), false);
  assert.equal(blocked.stderr.includes(f.lastDeviceCode), false);

  // CRITICAL: NO .key file created and create_account NEVER called!
  assert.equal(f.stateFiles().some(n => n.endsWith(".key")), false);
  assert.equal(f.stateFiles().some(n => n.endsWith(".device.json")), true);
  assert.equal(f.calls.some(c => c.rpc.params?.name === "create_account"), false);

  // Verify OPENCLAW_SHOPPING_TODERO_EMAIL env fallback also gates `lists` and `pull`!
  const envBlocked = await f.invokeExpectFail(["lists"], { OPENCLAW_SHOPPING_TODERO_EMAIL: "alice@example.com" });
  const envBlockedJson = JSON.parse(envBlocked.stdout);
  assert.equal(envBlockedJson.ok, false);
  assert.equal(envBlockedJson.error.code, "login_required");
  assert.equal(f.stateFiles().some(n => n.endsWith(".key")), false);

  // 2. User approves the pending device code -> `login --complete` finishes login and saves 0600 .oauth.json!
  f.deviceCodes.get(f.lastDeviceCode).status = "approved";
  const completed = await f.invoke(["login", "--complete"]);
  const completedJson = JSON.parse(completed.stdout);
  assert.equal(completedJson.ok, true);
  assert.equal(completedJson.status, "connected");
  assert.equal(completedJson.account_id, 512);
  // Zero token leaks!
  assert.equal(completed.stdout.includes(f.lastMintedTokens.accessToken), false);
  assert.equal(completed.stdout.includes(f.lastMintedTokens.refreshToken), false);
  assert.equal(completed.stderr.includes(f.lastMintedTokens.accessToken), false);
  assert.equal(completed.stderr.includes(f.lastMintedTokens.refreshToken), false);

  // .device.json removed, .oauth.json created with 0600, STILL no .key!
  const stateDir = join(f.state, "openclaw-shopping", "todero");
  assert.equal(f.stateFiles().some(n => n.endsWith(".device.json")), false);
  assert.equal(f.stateFiles().some(n => n.endsWith(".key")), false);
  const oauthFiles = f.stateFiles().filter(n => n.endsWith(".oauth.json"));
  assert.equal(oauthFiles.length, 1);
  assert.equal(statSync(join(stateDir, oauthFiles[0])).mode & 0o077, 0);

  // 3. Now `wishlist` merges into Alice's EXISTING Todero wishlist using OAuth!
  const synced = await f.invoke(["wishlist"]);
  const syncedJson = JSON.parse(synced.stdout);
  assert.equal(syncedJson.ok, true);
  assert.equal(syncedJson.list_id, existingWish.list_id);
  assert.equal(existingWish.items.length, 2);
  assert.equal(synced.stdout.includes(f.lastMintedTokens.accessToken), false);
});

test("todero-list.mjs login --no-wait -> login --complete handles pending, slow_down, approval, auto-refresh of .oauth.json, blocking login, denied/expired flows, and open-redirect checks", async t => {
  const f = await oauthFixture(t);
  f.defaultDeviceAccountId = 601;
  const remote = f.seedRemoteList({
    userId: 601,
    name: "Shopping list",
    list_type: "shopping",
    shared: false,
    items: [{ title: "Coffee beans" }],
  });

  // 1. Open-redirect protection: reject cross-origin verification_uri or verification_uri_complete!
  f.deviceCodeReplyOverride = { verification_uri: "https://evil.example/phish" };
  await assert.rejects(f.invoke(["login", "--no-wait"]));
  f.deviceCodeReplyOverride = { verification_uri_complete: "https://evil.example/phish?user_code=123" };
  await assert.rejects(f.invoke(["login", "--no-wait"]));
  f.deviceCodeReplyOverride = null;

  // Cross-origin token_endpoint in OAuth metadata is rejected!
  f.metadataOverride = { token_endpoint: "https://evil.example/oauth/token" };
  await assert.rejects(f.invoke(["login", "--no-wait"]));
  f.metadataOverride = null;

  // 2. Non-blocking login --no-wait saves 0600 .device.json and prints pending JSON without device_code!
  const started = await f.invoke(["login", "--no-wait"]);
  const startedJson = JSON.parse(started.stdout);
  assert.equal(startedJson.ok, true);
  assert.equal(startedJson.status, "pending");
  assert.equal(startedJson.verification_uri, f.endpoint.origin + "/oauth/device");
  assert.match(startedJson.verification_uri_complete, /user_code=ABCD-/);
  assert.match(startedJson.user_code, /^ABCD-/);
  assert.equal(startedJson.expires_in, f.deviceExpiresIn);
  assert.equal(startedJson.interval, f.deviceInterval);
  assert.equal(started.stdout.includes(f.lastDeviceCode), false);
  assert.equal(started.stderr.includes(f.lastDeviceCode), false);

  const stateDir = join(f.state, "openclaw-shopping", "todero");
  const deviceFiles = f.stateFiles().filter(n => n.endsWith(".device.json"));
  assert.equal(deviceFiles.length, 1);
  assert.equal(statSync(join(stateDir, deviceFiles[0])).mode & 0o077, 0);

  // 3. Calling `login --complete --no-wait` before approval returns authorization_pending and keeps .device.json!
  const pendingRes = await f.invokeExpectFail(["login", "--complete", "--no-wait"]);
  const pendingJson = JSON.parse(pendingRes.stdout);
  assert.equal(pendingJson.ok, false);
  assert.equal(pendingJson.status, "authorization_pending");
  assert.equal(pendingJson.error.code, "authorization_pending");
  assert.equal(f.stateFiles().some(n => n.endsWith(".device.json")), true);

  // 4. Server sends slow_down once then approves on poll 3 -> `login --complete` succeeds!
  const devEntry = f.deviceCodes.get(f.lastDeviceCode);
  devEntry.slowDownOnce = true;
  devEntry.approveAfterPolls = 3;
  const done = await f.invoke(["login", "--complete", "--timeout", "5"]);
  const doneJson = JSON.parse(done.stdout);
  assert.equal(doneJson.ok, true);
  assert.equal(doneJson.status, "connected");
  assert.equal(doneJson.account_id, 601);
  assert.equal(done.stdout.includes(f.lastMintedTokens.accessToken), false);
  assert.equal(done.stdout.includes(f.lastMintedTokens.refreshToken), false);
  assert.equal(f.stateFiles().some(n => n.endsWith(".device.json")), false);

  // 5. Sync works with plugin .oauth.json, and auto-refreshes plugin .oauth.json when expiring!
  const pulled = JSON.parse((await f.invoke(["pull", "shopping"])).stdout);
  assert.equal(pulled.ok, true);
  assert.equal(pulled.list_id, remote.list_id);

  const oauthFile = join(stateDir, f.stateFiles().find(n => n.endsWith(".oauth.json")));
  const oauthDoc = JSON.parse(readFileSync(oauthFile, "utf8"));
  const oldPluginAccess = oauthDoc.access_token;
  const oldPluginRefresh = oauthDoc.refresh_token;
  // Expire plugin token locally & revoke old access token on server:
  oauthDoc.expires_at = new Date(Date.now() - 5000).toISOString();
  writeFileSync(oauthFile, JSON.stringify(oauthDoc, null, 2) + "\n", { mode: 0o600 });
  f.accountsByBearer.delete("Bearer " + oldPluginAccess);

  const opened = await f.invoke(["open", "shopping"]);
  const openedJson = JSON.parse(opened.stdout);
  assert.equal(openedJson.ok, true);
  assert.equal(openedJson.list_id, remote.list_id);
  const refreshedDoc = JSON.parse(readFileSync(oauthFile, "utf8"));
  assert.notEqual(refreshedDoc.access_token, oldPluginAccess);
  assert.notEqual(refreshedDoc.refresh_token, oldPluginRefresh);
  assert.equal(statSync(oauthFile).mode & 0o077, 0);
  for (const s of [oldPluginAccess, oldPluginRefresh, refreshedDoc.access_token, refreshedDoc.refresh_token]) {
    assert.equal(opened.stdout.includes(s), false);
    assert.equal(opened.stderr.includes(s), false);
  }

  // 6. Expired CLI credentials with invalid_grant fall through to valid plugin .oauth.json so `todero-list.mjs login` unblocks the user!
  const cliCredFile = f.writeCliCredentials({
    base_url: f.endpoint.origin,
    access_token: "stale-cli-access",
    refresh_token: "revoked-cli-refresh",
    client_id: f.cliClientId,
    expires_at: new Date(Date.now() - 60_000).toISOString(),
  }, { mode: 0o600 });
  const recovered = JSON.parse((await f.invoke(["lists"])).stdout);
  assert.equal(recovered.ok, true);
  assert.equal(recovered.lists[0].list_id, remote.list_id);

  // 7. Blocking interactive `login` (without --no-wait) prints verification URI + code to stderr and polls until approved!
  f.approveAfterPolls = 2;
  const interactive = await f.invoke(["login", "--scopes", "read write"]);
  const interactiveJson = JSON.parse(interactive.stdout);
  assert.equal(interactiveJson.ok, true);
  assert.equal(interactiveJson.status, "connected");
  assert.equal(interactiveJson.account_id, 601);
  assert.match(interactive.stderr, /\/oauth\/device/);
  assert.match(interactive.stderr, /ABCD-/);
  assert.equal(interactive.stderr.includes(f.lastDeviceCode), false);
  assert.equal(interactive.stderr.includes(f.lastMintedTokens.accessToken), false);
  assert.equal(interactive.stdout.includes(f.lastMintedTokens.accessToken), false);
  f.approveAfterPolls = null;

  // 8. access_denied and expired_token clean up .device.json and return structured errors!
  await f.invoke(["login", "--no-wait"]);
  f.deviceCodes.get(f.lastDeviceCode).status = "denied";
  const denied = await f.invokeExpectFail(["login", "--complete"]);
  assert.equal(JSON.parse(denied.stdout).error.code, "access_denied");
  assert.equal(f.stateFiles().some(n => n.endsWith(".device.json")), false);

  await f.invoke(["login", "--no-wait"]);
  f.deviceCodes.get(f.lastDeviceCode).status = "expired";
  const expired = await f.invokeExpectFail(["login", "--complete"]);
  assert.equal(JSON.parse(expired.stdout).error.code, "expired_token");
  assert.equal(f.stateFiles().some(n => n.endsWith(".device.json")), false);

  // 9. `wants delete-all` removes plugin .oauth.json & .device.json without touching shared ~/.config/todero/credentials.json!
  await f.invoke(["login", "--no-wait"]);
  assert.equal(f.stateFiles().some(n => n.endsWith(".oauth.json")), true);
  assert.equal(f.stateFiles().some(n => n.endsWith(".device.json")), true);
  const del = runCli(["delete-all", "--confirm-delete-all"], {
    db: f.db,
    env: { XDG_STATE_HOME: f.state, XDG_CONFIG_HOME: f.configHome, HOME: f.home },
  });
  assert.equal(del.status, 0, del.stdout + del.stderr);
  assert.equal(f.stateFiles().some(n => n.endsWith(".oauth.json") || n.endsWith(".device.json")), false);
  assert.equal(existsSync(cliCredFile), true);
});

test("unregistered email proceeds to free account creation (with fallback on older servers), create_account account_exists rolls back local .key, and --anonymous skips email check", async t => {
  // 1. Unregistered email -> check_account returns registered: false -> creates free account cleanly!
  const f1 = await oauthFixture(t);
  f1.wants("list", "create", "Wishlist");
  f1.wants("item", "add", "Notebook", "--list", "Wishlist");
  const created = JSON.parse((await f1.invoke(["wishlist", "--email", "brandnew@example.com"])).stdout);
  assert.equal(created.ok, true);
  assert.match(created.share_url, /\/lists\/shared\//);
  assert.equal(f1.stateFiles().some(n => n.endsWith(".key")), true);
  const createCall1 = f1.calls.find(c => c.rpc.params?.name === "create_account");
  assert.deepEqual(createCall1.rpc.params.arguments, { email: "brandnew@example.com" });

  // 2. Older server rejecting `email` arg on create_account (-32602) falls back to `{}` cleanly!
  const f2 = await oauthFixture(t);
  f2.rejectEmailArgOnCreateAccount = true;
  f2.wants("list", "create", "Shopping list");
  f2.wants("item", "add", "Bread", "--list", "Shopping list");
  const fallbackRes = JSON.parse((await f2.invoke(["shopping", "--email", "fresh@example.com"])).stdout);
  assert.equal(fallbackRes.ok, true);
  const createCalls2 = f2.calls.filter(c => c.rpc.params?.name === "create_account");
  assert.equal(createCalls2.length, 2);
  assert.deepEqual(createCalls2[0].rpc.params.arguments, { email: "fresh@example.com" });
  assert.deepEqual(createCalls2[1].rpc.params.arguments, {});

  // 3. If create_account itself returns `account_exists` (e.g., server without check_account or race),
  //    the newly created local .key MUST be deleted and structured login_required returned!
  const f3 = await oauthFixture(t);
  f3.checkAccountUnsupported = true;
  f3.forceAccountExistsOnCreateAccount = true;
  f3.wants("list", "create", "Wishlist");
  f3.wants("item", "add", "Headphones", "--list", "Wishlist");
  const existsFail = await f3.invokeExpectFail(["wishlist", "--email", "race@example.com"]);
  const existsJson = JSON.parse(existsFail.stdout);
  assert.equal(existsJson.ok, false);
  assert.equal(existsJson.error.code, "login_required");
  assert.equal(existsJson.error.email, "race@example.com");
  assert.equal(existsJson.error.verification_uri, f3.endpoint.origin + "/oauth/device");
  assert.match(existsJson.error.user_code, /^ABCD-/);
  assert.equal(f3.stateFiles().some(n => n.endsWith(".key")), false);

  // 4. --anonymous explicitly bypasses OPENCLAW_SHOPPING_TODERO_EMAIL without calling check_account!
  const f4 = await oauthFixture(t);
  f4.registeredEmails.add("registered@example.com");
  f4.wants("list", "create", "Shopping list");
  f4.wants("item", "add", "Apples", "--list", "Shopping list");
  await assert.rejects(f4.invoke(["shopping", "--email", "registered@example.com", "--anonymous"]), err => /Cannot combine/i.test(err.stderr));
  const anon = JSON.parse((await f4.invoke(["shopping", "--anonymous"], { OPENCLAW_SHOPPING_TODERO_EMAIL: "registered@example.com" })).stdout);
  assert.equal(anon.ok, true);
  assert.equal(f4.calls.some(c => c.rpc.params?.name === "check_account"), false);
  assert.equal(f4.stateFiles().some(n => n.endsWith(".key")), true);
});

test("concurrent expiring CLI token refresh serializes via lock without double-refresh, preserves numeric expires_at, enforces full credential priority order, and gates add/open with --email", async t => {
  const f = await oauthFixture(t);
  f.addOauthAccount("cli-num-old", 707, { refreshToken: "cli-num-refresh-1" });
  const remoteList = f.seedRemoteList({
    userId: 707,
    name: "Wishlist",
    list_type: "wishlist",
    shared: true,
    items: [{ title: "Ceramic Vase" }],
  });

  // Numeric Unix-seconds expires_at (already expired) -> concurrent calls serialize refresh cleanly!
  const credFile = f.writeCliCredentials({
    base_url: f.endpoint.origin,
    access_token: "cli-num-old",
    refresh_token: "cli-num-refresh-1",
    client_id: f.cliClientId,
    expires_at: Math.floor(Date.now() / 1000) - 30,
  }, { mode: 0o600 });
  f.accountsByBearer.delete("Bearer cli-num-old");

  const [r1, r2] = (await Promise.all([f.invoke(["lists"]), f.invoke(["lists"])])).map(r => JSON.parse(r.stdout));
  assert.equal(r1.ok, true);
  assert.equal(r2.ok, true);
  assert.equal(r1.lists[0].list_id, remoteList.list_id);
  assert.equal(r2.lists[0].list_id, remoteList.list_id);
  const refreshPosts = f.httpCalls.filter(c => c.method === "POST" && c.path === "/oauth/token");
  assert.equal(refreshPosts.length, 1);

  // Numeric expires_at format is preserved as Unix seconds!
  const savedAfter = JSON.parse(readFileSync(credFile, "utf8"));
  assert.equal(typeof savedAfter.expires_at, "number");
  assert.ok(savedAfter.expires_at > Math.floor(Date.now() / 1000) + 3000);

  // Verify --client-id override on login --no-wait and full priority order:
  // env > CLI credentials > plugin .oauth.json > existing .key
  const fPrio = await oauthFixture(t);
  fPrio.wants("list", "create", "Shopping list");
  fPrio.wants("item", "add", "Milk", "--list", "Shopping list");
  // Create a local anonymous .key first:
  assert.equal(JSON.parse((await fPrio.invoke(["shopping"])).stdout).ok, true);
  assert.equal(fPrio.stateFiles().some(n => n.endsWith(".key")), true);

  // Now login via plugin device flow with custom --client-id -> plugin .oauth.json takes precedence over .key!
  fPrio.defaultDeviceAccountId = 808;
  fPrio.seedRemoteList({ userId: 808, name: "Plugin Account List", list_type: "shopping", shared: false, items: [] });
  await fPrio.invoke(["login", "--no-wait", "--client-id", "custom-client-id"]);
  assert.equal(fPrio.deviceCodes.get(fPrio.lastDeviceCode).clientId, "custom-client-id");
  fPrio.deviceCodes.get(fPrio.lastDeviceCode).status = "approved";
  assert.equal(JSON.parse((await fPrio.invoke(["login", "--complete"])).stdout).account_id, 808);
  const pluginLists = JSON.parse((await fPrio.invoke(["lists"])).stdout);
  assert.equal(pluginLists.lists[0].name, "Plugin Account List");

  // Adding CLI credentials overrides plugin .oauth.json!
  fPrio.addOauthAccount("cli-prio-access", 809);
  fPrio.seedRemoteList({ userId: 809, name: "CLI Account List", list_type: "shopping", shared: false, items: [] });
  fPrio.writeCliCredentials({
    base_url: fPrio.endpoint.origin,
    access_token: "cli-prio-access",
    expires_at: new Date(Date.now() + 3600_000).toISOString(),
  }, { mode: 0o600 });
  const cliLists = JSON.parse((await fPrio.invoke(["lists"])).stdout);
  assert.equal(cliLists.lists[0].name, "CLI Account List");

  // Env token overrides CLI credentials!
  fPrio.addOauthAccount("env-prio-access", 810);
  fPrio.seedRemoteList({ userId: 810, name: "Env Account List", list_type: "shopping", shared: false, items: [] });
  const envLists = JSON.parse((await fPrio.invoke(["lists"], { OPENCLAW_SHOPPING_TODERO_ACCESS_TOKEN: "env-prio-access" })).stdout);
  assert.equal(envLists.lists[0].name, "Env Account List");

  // Email-check gate also covers `add` and `open` without creating any local item or .key!
  const fGate = await oauthFixture(t);
  fGate.registeredEmails.add("bob@example.com");
  const addBlocked = await fGate.invokeExpectFail(["add", "wishlist", "Desk Lamp", "--email", "bob@example.com"]);
  assert.equal(JSON.parse(addBlocked.stdout).error.code, "login_required");
  assert.equal(fGate.stateFiles().some(n => n.endsWith(".key")), false);
  assert.equal(fGate.wants("item", "list").items.length, 0);

  const openBlocked = await fGate.invokeExpectFail(["open", "wishlist", "--email", "bob@example.com"]);
  assert.equal(JSON.parse(openBlocked.stdout).error.code, "login_required");
  assert.equal(fGate.stateFiles().some(n => n.endsWith(".key")), false);
});
