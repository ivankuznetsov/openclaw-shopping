import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { once } from "node:events";
import { mkdtempSync, realpathSync, rmSync, readdirSync, readFileSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { runCli } from "./helpers.mjs";

const run = promisify(execFile);
const cli = fileURLToPath(new URL("../scripts/todero-list.mjs", import.meta.url));

const LEGACY_TOOLS = ["account_info", "create_account", "save_list", "open_list"].map(name => ({ name }));
const SYNC_TOOLS = [
  "account_info", "create_account", "save_list", "open_list",
  "list_lists", "get_list", "create_list", "share_list", "upsert_list_item", "delete_list_item",
].map(name => ({ name }));

async function legacyFixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "todero-legacy-"));
  const db = join(dir, "shop.sqlite");
  const state = join(dir, "state");
  const calls = [];
  const setup = { calls, state };
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const rpc = JSON.parse(body);
    calls.push({ rpc, authorization: req.headers.authorization, path: req.url });
    if (setup.redirect && req.url === "/mcp") {
      res.writeHead(307, { location: "/redirect-target" }).end();
      return;
    }
    if (rpc.method === "notifications/initialized") {
      res.writeHead(202).end();
      return;
    }
    let result;
    if (rpc.method === "initialize") {
      result = { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "Todero", version: "1" } };
    } else if (rpc.method === "tools/list") {
      result = { tools: LEGACY_TOOLS };
    } else if (rpc.params.name === "account_info") {
      const accountId = setup.oauthAccounts?.get(req.headers.authorization);
      result = accountId ? { structuredContent: { account_id: accountId }, content: [] } : { isError: true, content: [] };
    } else if (rpc.params.name === "create_account") {
      result = { structuredContent: { account_id: 87 }, content: [] };
    } else if (setup.dropResponse) {
      req.socket.destroy();
      return;
    } else {
      const kind = rpc.params.arguments.kind || "wishlist";
      let record = { list_id: 37, list_type: kind };
      if (rpc.params.name === "open_list" || kind === "shopping") record.owner_url = setup.endpoint.origin + "/mcp/open#" + "z".repeat(43);
      else record.share_url = setup.endpoint.origin + "/lists/shared/gift-card-abc";
      if (setup.reply) record = setup.reply(record, req, rpc);
      result = setup.toolError
        ? { isError: true, structuredContent: { code: "snapshot_unavailable" }, content: [{ type: "text", text: "private server detail" }] }
        : { content: [{ type: "text", text: JSON.stringify(record) }] };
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
  setup.seed = (...args) => {
    const r = runCli(args, { db });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    return r.json;
  };
  setup.invoke = (args, override = {}) => {
    const env = { ...process.env, OPENCLAW_SHOPPING_DB: db, XDG_STATE_HOME: state, OPENCLAW_SHOPPING_TODERO_MCP_URL: setup.endpoint.href };
    delete env.OPENCLAW_SHOPPING_TODERO_ACCESS_TOKEN;
    return run(process.execPath, [cli, ...args], { env: { ...env, ...override } });
  };
  return setup;
}

async function syncFixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "todero-sync-"));
  const db = join(dir, "shop.sqlite");
  const state = join(dir, "state");
  const calls = [];
  let nextAccountId = 10;
  let nextListId = 100;
  let nextItemId = 1000;
  const accountsByBearer = new Map(); // bearer -> { id, oauth }
  const listsById = new Map(); // list_id -> { list_id, user_id, name, list_type, shared, share_token, updated_at, items: [] }

  const setup = { calls, state, db, accountsByBearer, listsById };
  const nowIso = () => new Date().toISOString();

  setup.addOauthAccount = (token, accountId) => {
    accountsByBearer.set("Bearer " + token, { id: accountId, oauth: true });
  };

  setup.seedRemoteList = ({ userId, name, list_type, shared = false, items = [] }) => {
    const list_id = ++nextListId;
    const share_token = shared ? "share-" + list_id : null;
    const list = {
      list_id,
      user_id: userId,
      name,
      list_type,
      shared,
      share_token,
      updated_at: nowIso(),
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
        updated_at: item.updated_at ?? nowIso(),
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
  const errTool = (code, msg) => ({ structuredContent: { code }, content: [{ type: "text", text: msg }], isError: true });

  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const rpc = JSON.parse(body);
    const auth = req.headers.authorization;
    calls.push({ rpc, authorization: auth, path: req.url });
    if (rpc.method === "notifications/initialized") {
      res.writeHead(202).end();
      return;
    }
    let result;
    if (rpc.method === "initialize") {
      result = { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "Todero", version: "1" } };
    } else if (rpc.method === "tools/list") {
      if (setup.toolsListHttpStatus) {
        res.writeHead(setup.toolsListHttpStatus, { "content-type": "application/json" }).end(JSON.stringify({ error: "unavailable" }));
        return;
      }
      if (setup.toolsListRpcError) {
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, error: setup.toolsListRpcError }));
        return;
      }
      result = { tools: setup.toolsOverride ?? SYNC_TOOLS };
    } else if (rpc.method === "tools/call") {
      const { name, arguments: args = {} } = rpc.params;
      if (setup.onToolCall) {
        const custom = await setup.onToolCall({ name, args, auth, okTool, errTool, rpc });
        if (custom !== undefined) {
          res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: custom }));
          return;
        }
      }
      let acct = accountsByBearer.get(auth);
      if (name === "create_account") {
        if (!acct) {
          acct = { id: ++nextAccountId, oauth: false };
          accountsByBearer.set(auth, acct);
        }
        result = okTool({ account_id: acct.id });
      } else if (!acct) {
        result = errTool("invalid_request", "Unauthorized");
      } else if (name === "account_info") {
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
        const exists = [...listsById.values()].some(l => l.user_id === acct.id && l.name.toLowerCase() === requested.toLowerCase());
        if (args.name && exists) {
          result = errTool("conflict", "A list with that name already exists.");
        } else {
          const list = setup.seedRemoteList({
            userId: acct.id,
            name: requested,
            list_type: args.kind,
            shared: Boolean(args.share && args.kind === "wishlist"),
          });
          const out = serializeList(list, true, true);
          if (!list.shared) out.owner_url = ownerUrlFor(acct, list.list_id);
          result = okTool(out);
        }
      } else if (name === "share_list") {
        const list = listsById.get(args.list_id);
        if (!list || list.user_id !== acct.id) result = errTool("not_found", "List not found.");
        else if (list.list_type !== "wishlist") result = errTool("invalid_request", "Only wishlists can be shared.");
        else {
          if (!list.shared) {
            list.shared = true;
            list.share_token = "share-" + list.list_id;
          }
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
        } else if (list.list_type !== "wishlist" && args.variant != null) {
          result = errTool("invalid_request", "Variant only on wishlists.");
        } else {
          let item = args.item_id
            ? list.items.find(i => i.item_id === args.item_id)
            : (args.external_id ? list.items.find(i => i.external_id === args.external_id) : null);
          if (args.item_id && !item) {
            result = errTool("not_found", "Item not found.");
          } else if (!item) {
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
              updated_at: nowIso(),
            };
            list.items.push(item);
            result = okTool({ created: true, list_id: list.list_id, item: { ...item } });
          } else {
            if (args.external_id) {
              if (item.external_id && item.external_id !== args.external_id) {
                result = errTool("conflict", "Item is already bound to a different external_id.");
              } else {
                item.external_id = args.external_id;
              }
            }
            if (!result) {
              if (Object.hasOwn(args, "title")) item.title = args.title;
              if (Object.hasOwn(args, "link")) item.link = args.link;
              if (list.list_type === "wishlist" && Object.hasOwn(args, "variant")) item.variant = args.variant;
              if (Object.hasOwn(args, "notes")) item.notes = args.notes;
              if (Object.hasOwn(args, "status")) item.status = args.status;
              if (Object.hasOwn(args, "archived")) item.archived = Boolean(args.archived);
              item.updated_at = nowIso();
              result = okTool({ created: false, list_id: list.list_id, item: { ...item } });
            }
          }
        }
      } else if (name === "delete_list_item") {
        const list = listsById.get(args.list_id);
        if (!list || list.user_id !== acct.id) {
          result = errTool("not_found", "List not found.");
        } else {
          const idx = list.items.findIndex(i => (args.item_id && i.item_id === args.item_id) || (args.external_id && i.external_id === args.external_id));
          if (idx === -1) result = errTool("not_found", "Item not found.");
          else if (args.archive !== false) {
            list.items[idx].archived = true;
            list.items[idx].updated_at = nowIso();
            result = okTool({ deleted: false, archived: true, list_id: list.list_id, item_id: list.items[idx].item_id, external_id: list.items[idx].external_id });
          } else {
            const [removed] = list.items.splice(idx, 1);
            result = okTool({ deleted: true, archived: false, list_id: list.list_id, item_id: removed.item_id, external_id: removed.external_id });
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
    const env = { ...process.env, OPENCLAW_SHOPPING_DB: db, XDG_STATE_HOME: state, OPENCLAW_SHOPPING_TODERO_MCP_URL: setup.endpoint.href };
    delete env.OPENCLAW_SHOPPING_TODERO_ACCESS_TOKEN;
    return run(process.execPath, [cli, ...args], { env: { ...env, ...override } });
  };
  return setup;
}

// --- Legacy snapshot fallback & security tests ---

test("empty and unknown selections make no requests or local account", async t => {
  const f = await legacyFixture(t);
  const empty = JSON.parse((await f.invoke(["wishlist"])).stdout);
  assert.equal(empty.message, "Your wishlist is empty.");
  await assert.rejects(f.invoke(["open", "wishlist"]));
  await assert.rejects(f.invoke(["open", "37"]));
  await assert.rejects(f.invoke(["orders"]));
  await assert.rejects(f.invoke(["pull", "wishlist"]));
  await assert.rejects(f.invoke(["lists"]));
  assert.deepEqual(f.calls, []);
});

test("legacy snapshot server: failed response and concurrent retries reuse account and sanitized wishlist snapshot", async t => {
  const f = await legacyFixture(t);
  f.seed("list", "create", "Wishlist");
  f.seed("item", "add", "Gift https://example.com/checkout/secret", "--list", "Wishlist", "--notes", "private note");
  f.seed("item", "add", "Archived gift", "--list", "Wishlist");
  f.seed("item", "archive", "Archived gift");
  f.seed("item", "add", "Unrelated milk");
  f.dropResponse = true;
  await assert.rejects(f.invoke(["wishlist"]), error => !error.stdout && !error.stderr.includes("checkout/secret"));
  f.dropResponse = false;
  const receipts = await Promise.all([f.invoke(["wishlist"]), f.invoke(["wishlist"])]);
  for (const { stdout } of receipts) {
    const r = JSON.parse(stdout);
    assert.equal(r.share_url, f.endpoint.origin + "/lists/shared/gift-card-abc");
    assert.equal(r.owner_url, undefined);
    assert.equal(r.list_type, "wishlist");
    assert.equal(stdout.includes(f.calls[0].authorization.slice(7)), false);
  }
  assert.equal(new Set(f.calls.map(c => c.authorization)).size, 1);
  const saves = f.calls.filter(c => c.rpc.params?.name === "save_list");
  assert.equal(saves.length, 3);
  assert.equal(new Set(saves.map(c => c.rpc.params.arguments.request_id)).size, 1);
  for (const { rpc } of saves) {
    assert.deepEqual(rpc.params.arguments.titles, ["Gift [link omitted]"]);
    assert.deepEqual(Object.keys(rpc.params.arguments).sort(), ["kind", "request_id", "titles"]);
  }
  assert.match(f.calls[0].authorization, /^Bearer [A-Za-z0-9_-]{43}$/);
  const dir = join(f.state, "openclaw-shopping", "todero");
  for (const file of readdirSync(dir)) assert.equal(statSync(join(dir, file)).mode & 0o077, 0);
  const before = f.calls.length;
  const opened = JSON.parse((await f.invoke(["open", "wishlist"])).stdout);
  assert.match(opened.owner_url, /\/mcp\/open#/);
  assert.deepEqual(f.calls.slice(before).filter(c => c.rpc.method === "tools/call").map(c => c.rpc.params.name), ["open_list"]);
  await assert.rejects(f.invoke(["pull", "wishlist"]), error => /snapshots/i.test(error.stderr));
});

test("legacy snapshot server: private shopping list uses OAuth account without provisioning", async t => {
  const f = await legacyFixture(t);
  f.seed("list", "create", "Shopping list");
  f.seed("item", "add", "Tea", "--list", "Shopping list");
  f.oauthAccounts = new Map([["Bearer test-user-grant", 64]]);
  f.reply = record => ({ ...record, owner_url: f.endpoint.origin + "/tasks?list_id=37" });
  const r = JSON.parse((await f.invoke(["shopping"], { OPENCLAW_SHOPPING_TODERO_ACCESS_TOKEN: "test-user-grant" })).stdout);
  assert.equal(r.owner_url, f.endpoint.origin + "/tasks?list_id=37");
  assert.equal(r.share_url, undefined);
  assert.equal(r.list_type, "shopping");
  assert.deepEqual(f.calls.filter(c => c.rpc.method === "tools/call").map(c => c.rpc.params.name), ["account_info", "save_list"]);
});

test("invalid endpoints, substituted links and credential echoes never become success receipts", async t => {
  const f = await legacyFixture(t);
  f.seed("list", "create", "Wishlist");
  f.seed("item", "add", "Notebook", "--list", "Wishlist");
  await assert.rejects(f.invoke(["wishlist"], { OPENCLAW_SHOPPING_TODERO_MCP_URL: "http://example.org/mcp" }));
  assert.equal(f.calls.length, 0);
  for (const alter of [
    () => "https://outside.example/lists/shared/abc",
    () => f.endpoint.origin + "/mcp/open#secrets",
    (_r, req) => f.endpoint.origin + "/lists/shared/" + req.headers.authorization.slice(7),
  ]) {
    f.reply = (record, req) => ({ ...record, share_url: alter(record, req) });
    await assert.rejects(f.invoke(["wishlist"]), error => !error.stdout && !error.stderr.includes(f.calls[0].authorization.slice(7)));
  }
});

test("server redirects stop before forwarding credentials, and withdrawn shares get a safe error", async t => {
  const f = await legacyFixture(t);
  f.seed("list", "create", "Wishlist");
  f.seed("item", "add", "Notebook", "--list", "Wishlist");
  f.redirect = true;
  await assert.rejects(f.invoke(["wishlist"]));
  assert.deepEqual(f.calls.map(c => c.path), ["/mcp"]);
  f.redirect = false;
  f.toolError = true;
  await assert.rejects(f.invoke(["wishlist"]), error => {
    assert.equal(error.stdout, "");
    assert.match(error.stderr, /wishlist.*no longer shared/);
    assert.doesNotMatch(error.stderr, /private server detail/);
    return true;
  });
});

test("refreshing OAuth preserves the last saved list and switching accounts isolates the receipt", async t => {
  const f = await legacyFixture(t);
  f.seed("list", "create", "Shopping list");
  f.seed("item", "add", "Tea", "--list", "Shopping list");
  f.oauthAccounts = new Map([["Bearer old-token", 1], ["Bearer other-token", 2]]);
  const invoke = (action, token) => f.invoke(action, { OPENCLAW_SHOPPING_TODERO_ACCESS_TOKEN: token });
  f.reply = (record, req, rpc) => {
    const account = f.oauthAccounts.get(req.headers.authorization);
    const id = account * 100;
    if (rpc.params.name === "open_list") assert.equal(rpc.params.arguments.list_id, id);
    return { ...record, list_type: "shopping", list_id: id, owner_url: f.endpoint.origin + "/tasks?list_id=" + id };
  };
  const saved = JSON.parse((await invoke(["shopping"], "old-token")).stdout);
  f.oauthAccounts.delete("Bearer old-token");
  f.oauthAccounts.set("Bearer refreshed-token", 1);
  const reopened = JSON.parse((await invoke(["open", "shopping"], "refreshed-token")).stdout);
  assert.equal(reopened.owner_url, saved.owner_url);
  const beforeSwitch = f.calls.length;
  await assert.rejects(invoke(["open", "shopping"], "other-token"), error => /No saved Todero list/.test(error.stderr));
  assert.deepEqual(f.calls.slice(beforeSwitch).filter(c => c.rpc.method === "tools/call").map(c => c.rpc.params.name), ["account_info"]);
  await invoke(["shopping"], "other-token");
  assert.equal(JSON.parse((await invoke(["open", "shopping"], "refreshed-token")).stdout).list_id, 100);
  assert.equal(JSON.parse((await invoke(["open", "shopping"], "other-token")).stdout).list_id, 200);
  assert.equal(f.calls.some(c => c.rpc.params?.name === "create_account"), false);
});

// --- Full sync, existing-list discovery, and in-place editing tests ---

test("pulls an existing Todero wishlist into local wants and edits its items in place", async t => {
  const f = await syncFixture(t);
  f.addOauthAccount("oauth-1", 42);
  const remote = f.seedRemoteList({
    userId: 42,
    name: "Birthday Wishlist",
    list_type: "wishlist",
    shared: true,
    items: [
      { title: "Espresso tamper", link: "https://shop.example.com/tamper", variant: "58mm walnut", notes: "Flat base" },
      { title: "Pour-over kettle", link: "https://shop.example.com/kettle", variant: "Matte black", notes: null },
    ],
  });
  const env = { OPENCLAW_SHOPPING_TODERO_ACCESS_TOKEN: "oauth-1" };

  // Discover existing lists in Todero.
  const listed = JSON.parse((await f.invoke(["lists", "wishlist"], env)).stdout);
  assert.equal(listed.ok, true);
  assert.equal(listed.lists.length, 1);
  assert.equal(listed.lists[0].list_id, remote.list_id);
  assert.equal(listed.lists[0].linked, false);

  // Pull existing wishlist into an empty local store (zero remote writes).
  const beforePull = f.calls.length;
  const pulled = JSON.parse((await f.invoke(["pull", "wishlist"], env)).stdout);
  assert.equal(pulled.ok, true);
  assert.equal(pulled.list_id, remote.list_id);
  assert.equal(pulled.summary.pulled, 2);
  assert.equal(pulled.share_url, f.endpoint.origin + "/lists/shared/" + remote.share_token);
  assert.equal(f.calls.slice(beforePull).some(c => c.rpc.params?.name === "upsert_list_item"), false);

  const localItems = f.wants("item", "list", "--list", "Wishlist").items;
  assert.equal(localItems.length, 2);
  const tamper = localItems.find(i => i.title === "Espresso tamper");
  assert.equal(tamper.link, "https://shop.example.com/tamper");
  assert.equal(tamper.variant, "58mm walnut");
  assert.equal(tamper.notes, "Flat base");

  // Edit existing item in place via plugin (updates both local and Todero without duplicating).
  const edited = JSON.parse((await f.invoke([
    "edit", "wishlist", "Espresso tamper",
    "--title", "Espresso tamper pro",
    "--variant", "58.5mm walnut",
    "--notes", "Calibrated spring",
  ], env)).stdout);
  assert.equal(edited.ok, true);
  assert.equal(edited.item.title, "Espresso tamper pro");
  assert.equal(edited.remote_item.item_id, remote.items[0].item_id);
  assert.equal(remote.items.length, 2);
  assert.equal(remote.items[0].title, "Espresso tamper pro");
  assert.equal(remote.items[0].variant, "58.5mm walnut");
  assert.equal(remote.items[0].notes, "Calibrated spring");

  // Add a new item via plugin -> lands in BOTH local and the SAME Todero list.
  const added = JSON.parse((await f.invoke([
    "add", "wishlist", "Dosing cup",
    "--link", "https://shop.example.com/cup",
    "--variant", "58mm black",
  ], env)).stdout);
  assert.equal(added.ok, true);
  assert.equal(added.list_id, remote.list_id);
  assert.equal(remote.items.length, 3);
  assert.equal(f.wants("item", "list", "--list", "Wishlist").items.length, 3);

  // Remove (archive) an item via plugin -> archived in both local and Todero.
  const removed = JSON.parse((await f.invoke(["remove", "wishlist", "Pour-over kettle"], env)).stdout);
  assert.equal(removed.ok, true);
  assert.equal(removed.archived, true);
  assert.equal(remote.items[1].archived, true);
  assert.equal(f.wants("item", "list", "--list", "Wishlist").items.length, 2);

  // Permanent delete removes from both sides.
  const deleted = JSON.parse((await f.invoke(["remove", "wishlist", "Dosing cup", "--delete"], env)).stdout);
  assert.equal(deleted.ok, true);
  assert.equal(deleted.deleted, true);
  assert.equal(remote.items.length, 2);
});

test("multiple existing Todero wishlists require explicit --list-id instead of guessing", async t => {
  const f = await syncFixture(t);
  f.addOauthAccount("oauth-multi", 55);
  const w1 = f.seedRemoteList({ userId: 55, name: "Home Wishlist", list_type: "wishlist", shared: false, items: [{ title: "Lamp" }] });
  const w2 = f.seedRemoteList({ userId: 55, name: "Tech Wishlist", list_type: "wishlist", shared: true, items: [{ title: "Keyboard" }] });
  const env = { OPENCLAW_SHOPPING_TODERO_ACCESS_TOKEN: "oauth-multi" };

  const ambiguous = JSON.parse((await f.invoke(["pull", "wishlist"], env)).stdout);
  assert.equal(ambiguous.ok, false);
  assert.equal(ambiguous.code, "multiple_lists");
  assert.deepEqual(ambiguous.lists.map(l => l.list_id).sort(), [w1.list_id, w2.list_id].sort());

  // Selecting one explicitly binds and pulls its items.
  const picked = JSON.parse((await f.invoke(["pull", "wishlist", "--list-id", String(w2.list_id)], env)).stdout);
  assert.equal(picked.ok, true);
  assert.equal(picked.list_id, w2.list_id);
  assert.deepEqual(f.wants("item", "list", "--list", "Wishlist").items.map(i => i.title), ["Keyboard"]);
});

test("two-way sync updates in place without duplicating, merges edits, protects private data, and unlink disconnects cleanly", async t => {
  const f = await syncFixture(t);
  f.wants("list", "create", "Wishlist");
  const added = f.wants(
    "item", "add", "Orange Rhodia pad",
    "--list", "Wishlist",
    "--kind", "specific",
    "--model", "Rhodia-A6",
    "--link", "https://shop.example.com/rhodia?utm_source=newsletter&mc_eid=sub999",
    "--variant", "A6 dotted",
    "--notes", "Softcover",
    "--recipient", "Alex SecretRecipient",
    "--must", "AcidFreePaperMust",
    "--budget-amount", "15.00",
    "--budget-currency", "GBP",
  ).item;
  // Seed candidate offers, decisions, price watch, and manual order to verify strict outbound privacy boundary!
  const cand = f.wants(
    "candidate", "add", added.id,
    "--seller", "PrivateMerchantXYZ",
    "--link", "https://private-merchant.example/rhodia-secret-offer",
    "--checked-at", "2026-12-04T10:00:00Z",
    "--evidence", "PrivateEvidenceLabel",
    "--price-amount", "12.50",
    "--price-currency", "GBP",
    "--model", "Rhodia-A6",
    "--variant", "A6 dotted",
  ).candidate;
  f.wants("decision", "add", added.id, "--decision", "rejected", "--candidate", cand.id, "--reason", "SecretRejectReason");
  f.wants(
    "watch", "add", added.id,
    "--target-amount", "9.99",
    "--target-currency", "GBP",
    "--model", "Rhodia-A6",
    "--variant", "A6 dotted",
    "--destination", "private-telegram-chat-999",
  );
  f.wants(
    "order", "add",
    "--retailer", "SecretOrderRetailer",
    "--order-ref", "ORD-SECRET-777",
    "--tracking-number", "TRK-SECRET-888",
    "--item-ref", added.id,
  );
  f.wants(
    "item", "add", "Secret checkout item",
    "--list", "Wishlist",
    "--link", "https://shop.example.com/checkout/opaque-token",
    "--notes", "Card 4111 1111 1111 1111",
  );
  f.wants("item", "add", "Private pantry item"); // default list, never synced

  // Concurrent first-time wishlist sync converges on ONE account and ONE Todero wishlist with zero duplicates.
  const [r1, r2] = (await Promise.all([f.invoke(["wishlist"]), f.invoke(["wishlist"])])).map(r => JSON.parse(r.stdout));
  assert.equal(r1.ok, true);
  assert.equal(r2.ok, true);
  assert.equal(r1.list_id, r2.list_id);
  assert.equal(f.listsById.size, 1);

  // Strict privacy-boundary audit across EVERY outbound RPC call (O-19):
  const ALLOWED_TOOL_KEYS = {
    create_account: [],
    account_info: [],
    list_lists: ["kind"],
    get_list: ["list_id", "include_archived"],
    create_list: ["kind", "name", "share"],
    share_list: ["list_id"],
    open_list: ["list_id"],
    upsert_list_item: ["list_id", "item_id", "external_id", "title", "link", "variant", "notes", "status", "archived"],
    delete_list_item: ["list_id", "item_id", "external_id", "archive"],
  };
  const toolCalls = f.calls.filter(c => c.rpc.method === "tools/call");
  assert.ok(toolCalls.length > 0);
  for (const { rpc } of toolCalls) {
    const allowed = ALLOWED_TOOL_KEYS[rpc.params.name];
    assert.ok(allowed, `unexpected tool call ${rpc.params.name}`);
    for (const key of Object.keys(rpc.params.arguments ?? {})) {
      assert.ok(allowed.includes(key), `disallowed outbound arg key "${key}" on ${rpc.params.name}`);
    }
  }
  const allOutboundJson = JSON.stringify(toolCalls.map(c => c.rpc.params));
  for (const secret of [
    "15.00", "GBP", "Alex SecretRecipient", "AcidFreePaperMust",
    "PrivateMerchantXYZ", "rhodia-secret-offer", "PrivateEvidenceLabel",
    "SecretRejectReason", "9.99", "private-telegram-chat-999",
    "SecretOrderRetailer", "ORD-SECRET-777", "TRK-SECRET-888",
    "opaque-token", "4111", "Private pantry item", "utm_source", "sub999",
  ]) {
    assert.equal(allOutboundJson.includes(secret), false, `private data "${secret}" leaked in outbound RPC arguments!`);
  }

  const remote = f.listsById.get(r1.list_id);
  assert.equal(remote.items.length, 2);
  const remotePad = remote.items.find(i => i.external_id === added.id);
  assert.equal(remotePad.title, "Orange Rhodia pad");
  assert.equal(remotePad.link, "https://shop.example.com/rhodia");
  assert.equal(remotePad.variant, "A6 dotted");
  assert.equal(remotePad.notes, "Softcover");
  assert.equal(remotePad.budget_amount, undefined);

  const remoteSecret = remote.items.find(i => i.title === "Secret checkout item");
  assert.equal(remoteSecret.link, null);
  assert.equal(remoteSecret.notes, null);
  // Raw private local link & notes must remain untouched locally!
  const localSecretAfter = f.wants("item", "list", "--list", "Wishlist").items.find(i => i.title === "Secret checkout item");
  assert.equal(localSecretAfter.link, "https://shop.example.com/checkout/opaque-token");
  assert.equal(localSecretAfter.notes, "Card 4111 1111 1111 1111");

  // Repeat sync with no changes makes ZERO remote upsert calls.
  const beforeNoop = f.calls.length;
  const noop = JSON.parse((await f.invoke(["sync", "wishlist"])).stdout);
  assert.equal(noop.ok, true);
  assert.equal(noop.summary.pushed, 0);
  assert.equal(noop.summary.updated_remote, 0);
  assert.equal(noop.summary.pulled, 0);
  assert.equal(f.calls.slice(beforeNoop).some(c => c.rpc.params?.name === "upsert_list_item"), false);

  // Local edit + remote edit on different fields + new remote item all reconcile cleanly in one sync!
  f.wants("item", "edit", added.id, "--notes", "Hardcover preferred");
  remotePad.variant = "A5 dotted";
  remotePad.updated_at = new Date(Date.now() + 2000).toISOString();
  remote.items.push({
    item_id: 9999,
    external_id: null,
    title: "Added in Todero UI",
    link: "https://shop.example.com/new-wish",
    variant: "Blue",
    notes: "Gift idea",
    status: "todo",
    archived: false,
    position: 3,
    updated_at: new Date().toISOString(),
  });

  const synced = JSON.parse((await f.invoke(["sync", "wishlist"])).stdout);
  assert.equal(synced.ok, true);
  assert.equal(synced.list_id, remote.list_id);
  assert.equal(synced.summary.pulled, 1);
  assert.equal(synced.summary.updated_local, 1);
  assert.equal(synced.summary.updated_remote, 1);
  assert.equal(remote.items.length, 3);
  assert.equal(remotePad.variant, "A5 dotted");
  assert.equal(remotePad.notes, "Hardcover preferred");

  const localPad = f.wants("item", "show", added.id).item;
  assert.equal(localPad.variant, "A5 dotted");
  assert.equal(localPad.notes, "Hardcover preferred");
  assert.equal(localPad.budget.amount, "15.00"); // local-only budget untouched!
  const pulledUi = f.wants("item", "list", "--list", "Wishlist").items.find(i => i.title === "Added in Todero UI");
  assert.ok(pulledUi);
  assert.equal(pulledUi.variant, "Blue");

  // Unsharing the wishlist in Todero is respected on button tap unless --share is explicitly requested.
  remote.shared = false;
  remote.share_token = null;
  await assert.rejects(f.invoke(["wishlist"]), error => /no longer shared/.test(error.stderr));
  // Plain sync keeps it private and still syncs cleanly!
  const privateSync = JSON.parse((await f.invoke(["sync", "wishlist"])).stdout);
  assert.equal(privateSync.ok, true);
  assert.equal(privateSync.shared, false);
  assert.match(privateSync.owner_url, /\/mcp\/open#/);

  // Unlink disconnects locally without deleting local items or the remote Todero list.
  const unlinked = JSON.parse((await f.invoke(["unlink", "wishlist"])).stdout);
  assert.equal(unlinked.ok, true);
  assert.equal(unlinked.unlinked, true);
  assert.ok(f.listsById.has(remote.list_id));
  assert.equal(f.wants("item", "list", "--list", "Wishlist").items.length, 3);
});

test("shopping lists stay private, omit variants, and support existing-list editing by remote item ID", async t => {
  const f = await syncFixture(t);
  f.addOauthAccount("oauth-shop", 77);
  const env = { OPENCLAW_SHOPPING_TODERO_ACCESS_TOKEN: "oauth-shop" };
  const remoteShop = f.seedRemoteList({
    userId: 77,
    name: "Groceries",
    list_type: "shopping",
    shared: false,
    items: [{ title: "Oat milk", notes: "2 cartons" }],
  });
  const remoteItemId = remoteShop.items[0].item_id;

  // Shopping cannot be shared or carry variants.
  await assert.rejects(f.invoke(["sync", "shopping", "--share"], env), error => /private/.test(error.stderr));
  await assert.rejects(f.invoke(["add", "shopping", "Apples", "--variant", "Pink Lady"], env), error => /wishlists/.test(error.stderr));

  // Edit an existing Todero shopping item directly by its Todero numeric item_id (auto-pulls first!).
  const edited = JSON.parse((await f.invoke(["edit", "shopping", String(remoteItemId), "--notes", "3 cartons barista", "--done"], env)).stdout);
  assert.equal(edited.ok, true);
  assert.equal(edited.list_id, remoteShop.list_id);
  assert.equal(remoteShop.items[0].notes, "3 cartons barista");
  assert.equal(remoteShop.items[0].status, "done");
  assert.equal(f.wants("item", "list", "--list", "Shopping list", "--status", "archived").items.length, 1);

  // Subsequent sync keeps the remotely checked-off item done without archiving it in Todero!
  const afterSync = JSON.parse((await f.invoke(["sync", "shopping"], env)).stdout);
  assert.equal(afterSync.ok, true);
  assert.equal(afterSync.shared, false);
  assert.equal(afterSync.owner_url, f.endpoint.origin + "/tasks?list_id=" + remoteShop.list_id);
  assert.equal(remoteShop.items[0].status, "done");
  assert.equal(remoteShop.items[0].archived, false);
});

test("additive deduplicated sync into an existing Todero wishlist preserves existing items, fills missing links, and never deletes on local removal", async t => {
  const f = await syncFixture(t);
  f.addOauthAccount("oauth-merge", 88);
  const env = { OPENCLAW_SHOPPING_TODERO_ACCESS_TOKEN: "oauth-merge" };

  // Pre-existing Todero wishlist with 3 items: one unique to Todero, one overlapping by
  // normalized punctuation (missing link), one overlapping by canonical URL (different wording),
  // and one already received/done.
  const remote = f.seedRemoteList({
    userId: 88,
    name: "Wishlist",
    list_type: "wishlist",
    shared: true,
    items: [
      {
        title: "Existing Todero Treasure",
        link: "https://shop.example.com/treasure",
        variant: "Gold",
        notes: "Keep forever",
        updated_at: "2026-12-01T08:00:00.000Z",
      },
      {
        title: "Rhodia A6 - black",
        link: null,
        variant: null,
        notes: "Original Todero note",
        updated_at: "2026-12-01T08:00:00.000Z",
      },
      {
        title: "Espresso Tamper https://shop.example.com/tamper",
        link: "https://shop.example.com/tamper",
        variant: "Walnut",
        notes: null,
        updated_at: "2026-12-01T08:00:00.000Z",
      },
      {
        title: "Received Ceramic Mug",
        link: "https://shop.example.com/mug",
        status: "done",
        updated_at: "2026-12-01T08:00:00.000Z",
      },
    ],
  });

  // Local OpenClaw wishlist has overlapping items + a brand-new item with link/variant/notes.
  f.wants("list", "create", "Wishlist");
  f.wants(
    "item", "add", "Rhodia A6 — black",
    "--list", "Wishlist",
    "--link", "https://shop.example.com/products/rhodia-a6",
    "--variant", "A6 dotted",
    "--notes", "Should not overwrite Todero note",
  );
  f.wants(
    "card", "save", "Fancy Tamper",
    "--list", "wishlist",
    "--link", "https://www.shop.example.com/tamper/?utm_source=telegram&utm_medium=chat",
  );
  f.wants(
    "item", "add", "Ceramic Mug",
    "--list", "Wishlist",
    "--link", "https://shop.example.com/mug?utm_campaign=gift",
  );
  const newItem = f.wants(
    "item", "add", "Fountain pen",
    "--list", "Wishlist",
    "--link", "https://shop.example.com/products/fountain-pen?variant=12",
    "--variant", "Fine nib",
    "--notes", "Blue-black ink",
  ).item;

  // Running `wishlist` (or `sync wishlist`) merges additively into the existing Todero list!
  const merged = JSON.parse((await f.invoke(["wishlist"], env)).stdout);
  assert.equal(merged.ok, true);
  assert.equal(merged.list_id, remote.list_id);
  assert.equal(f.listsById.size, 1);
  assert.equal(merged.summary.pushed, 1);
  assert.equal(merged.summary.pulled, 1);
  assert.equal(merged.summary.archived_remote, 0);

  // All 4 pre-existing Todero items remain intact + 1 new item added = 5 total.
  assert.equal(remote.items.length, 5);
  assert.equal(remote.items[0].title, "Existing Todero Treasure");
  assert.equal(remote.items[0].notes, "Keep forever");
  assert.equal(remote.items[0].archived, false);

  // Rhodia A6 - black preserved Todero's title & notes while gaining OpenClaw's missing link & variant!
  assert.equal(remote.items[1].title, "Rhodia A6 - black");
  assert.equal(remote.items[1].notes, "Original Todero note");
  assert.equal(remote.items[1].link, "https://shop.example.com/products/rhodia-a6");
  assert.equal(remote.items[1].variant, "A6 dotted");

  // Tamper matched by canonical URL -> Todero title & variant preserved untouched!
  assert.equal(remote.items[2].title, "Espresso Tamper https://shop.example.com/tamper");
  assert.equal(remote.items[2].variant, "Walnut");

  // Done mug stayed done and was NOT duplicated!
  assert.equal(remote.items[3].title, "Received Ceramic Mug");
  assert.equal(remote.items[3].status, "done");
  assert.equal(remote.items[3].archived, false);

  // New item was added with its link, variant, and notes!
  const remotePen = remote.items[4];
  assert.equal(remotePen.external_id, newItem.id);
  assert.equal(remotePen.title, "Fountain pen");
  assert.equal(remotePen.link, "https://shop.example.com/products/fountain-pen?variant=12");
  assert.equal(remotePen.variant, "Fine nib");
  assert.equal(remotePen.notes, "Blue-black ink");

  // Existing Todero item was pulled locally so OpenClaw knows about everything in Todero.
  const localActive = f.wants("item", "list", "--list", "Wishlist").items;
  assert.ok(localActive.some(i => i.title === "Existing Todero Treasure" && i.link === "https://shop.example.com/treasure"));
  assert.equal(localActive.length, 4); // 4 active items (done mug was archived locally)

  // Immediate repeat sync is a clean zero-write no-op.
  const beforeRepeat = f.calls.length;
  const repeat = JSON.parse((await f.invoke(["sync", "wishlist"], env)).stdout);
  assert.equal(repeat.ok, true);
  assert.equal(repeat.summary.pushed, 0);
  assert.equal(repeat.summary.pulled, 0);
  assert.equal(repeat.summary.updated_remote, 0);
  assert.equal(repeat.summary.updated_local, 0);
  assert.equal(f.calls.slice(beforeRepeat).some(c => c.rpc.params?.name === "upsert_list_item" || c.rpc.params?.name === "delete_list_item"), false);

  // Local deletion (`wants item remove`) MUST NOT delete or archive the remote Todero item on sync!
  f.wants("item", "remove", newItem.id);
  const beforeLocalDelSync = f.calls.length;
  const afterLocalDel = JSON.parse((await f.invoke(["sync", "wishlist"], env)).stdout);
  assert.equal(afterLocalDel.ok, true);
  assert.equal(afterLocalDel.summary.archived_remote, 0);
  assert.equal(afterLocalDel.summary.pulled, 1);
  assert.equal(f.calls.slice(beforeLocalDelSync).some(c => c.rpc.params?.name === "delete_list_item"), false);
  assert.equal(remote.items.find(i => i.title === "Fountain pen").archived, false);

  // Only explicit `todero-list.mjs remove` archives/deletes on Todero!
  const explicitRemove = JSON.parse((await f.invoke(["remove", "wishlist", "Fountain pen"], env)).stdout);
  assert.equal(explicitRemove.ok, true);
  assert.equal(explicitRemove.archived, true);
  assert.equal(remote.items.find(i => i.title === "Fountain pen").archived, true);
});

test("multiple Todero lists automatically merge into the canonical Wishlist or Shopping list when unambiguous", async t => {
  const f = await syncFixture(t);
  f.addOauthAccount("oauth-canonical", 91);
  const env = { OPENCLAW_SHOPPING_TODERO_ACCESS_TOKEN: "oauth-canonical" };

  f.seedRemoteList({
    userId: 91,
    name: "Birthday Wishlist",
    list_type: "wishlist",
    shared: false,
    items: [{ title: "Birthday Cake" }],
  });
  const canonicalWish = f.seedRemoteList({
    userId: 91,
    name: "Wishlist",
    list_type: "wishlist",
    shared: true,
    items: [{ title: "Pre-existing Wish", link: "https://shop.example.com/pre" }],
  });

  f.wants("list", "create", "Wishlist");
  f.wants("item", "add", "OpenClaw Wish", "--list", "Wishlist", "--link", "https://shop.example.com/oc");

  const synced = JSON.parse((await f.invoke(["wishlist"], env)).stdout);
  assert.equal(synced.ok, true);
  assert.equal(synced.list_id, canonicalWish.list_id);
  assert.equal(f.listsById.size, 2); // No 3rd wishlist created!
  assert.deepEqual(canonicalWish.items.map(i => i.title), ["Pre-existing Wish", "OpenClaw Wish"]);
  assert.equal(canonicalWish.items[1].link, "https://shop.example.com/oc");
});

test("legacy snapshot server preserves public HTTPS product links while still omitting private checkout URLs", async t => {
  const f = await legacyFixture(t);
  f.seed("list", "create", "Wishlist");
  f.seed("item", "add", "Rhodia A6", "--list", "Wishlist", "--link", "https://shop.example.com/products/rhodia-a6");
  f.seed("item", "add", "Private item", "--list", "Wishlist", "--link", "https://shop.example.com/checkout/secret-token");
  const r = JSON.parse((await f.invoke(["wishlist"])).stdout);
  assert.equal(r.ok, true);
  const saveCall = f.calls.find(c => c.rpc.params?.name === "save_list");
  assert.deepEqual(saveCall.rpc.params.arguments.titles, [
    "Rhodia A6 https://shop.example.com/products/rhodia-a6",
    "Private item",
  ]);
});

test("direct add promotes pasted public HTTPS links and switching --list-id merges additively without archiving local items", async t => {
  const f = await syncFixture(t);
  f.addOauthAccount("oauth-switch", 95);
  const env = { OPENCLAW_SHOPPING_TODERO_ACCESS_TOKEN: "oauth-switch" };

  const w1 = f.seedRemoteList({ userId: 95, name: "Home Wishlist", list_type: "wishlist", shared: true, items: [] });
  const w2 = f.seedRemoteList({
    userId: 95,
    name: "Travel Wishlist",
    list_type: "wishlist",
    shared: true,
    items: [{ title: "Packing cubes", link: "https://shop.example.com/cubes" }],
  });

  // Add item with URL pasted inside the title -> link reaches both local wants and Todero!
  const added = JSON.parse((await f.invoke([
    "add", "wishlist", "Rhodia A6 https://shop.example.com/products/rhodia-a6",
    "--list-id", String(w1.list_id),
  ], env)).stdout);
  assert.equal(added.ok, true);
  assert.equal(added.item.link, "https://shop.example.com/products/rhodia-a6");
  assert.equal(added.remote_item.link, "https://shop.example.com/products/rhodia-a6");

  // Switching --list-id to w2 merges additively without archiving local items or deleting w2's items.
  const switched = JSON.parse((await f.invoke([
    "sync", "wishlist", "--list-id", String(w2.list_id),
  ], env)).stdout);
  assert.equal(switched.ok, true);
  assert.equal(switched.list_id, w2.list_id);
  assert.equal(switched.summary.archived_local, 0);
  assert.equal(switched.summary.archived_remote, 0);
  assert.equal(w2.items.length, 2);
  assert.ok(w2.items.some(i => i.title === "Packing cubes"));
  assert.ok(w2.items.some(i => i.link === "https://shop.example.com/products/rhodia-a6"));
});

test("O-1 & O-2: add wishlist creates a private list, and buttonFlow returns confirm_share before publishing pre-existing private wishlists", async t => {
  const f = await syncFixture(t);
  // O-1: `add wishlist` on a fresh account creates a PRIVATE wishlist (not shared).
  const added = JSON.parse((await f.invoke(["add", "wishlist", "Private First Wish"])).stdout);
  assert.equal(added.ok, true);
  const createdList = f.listsById.get(added.list_id);
  assert.equal(createdList.shared, false);
  assert.equal(createdList.share_token, null);

  // O-2: Pre-existing private Todero wishlist discovered on buttonFlow returns confirm_share without calling share_list!
  const f2 = await syncFixture(t);
  f2.addOauthAccount("oauth-priv", 101);
  const env = { OPENCLAW_SHOPPING_TODERO_ACCESS_TOKEN: "oauth-priv" };
  const preExisting = f2.seedRemoteList({
    userId: 101,
    name: "Secret Birthday Ideas",
    list_type: "wishlist",
    shared: false,
    items: [{ title: "Watch" }, { title: "Scarf" }, { title: "Done item", status: "done" }],
  });
  f2.wants("list", "create", "Wishlist");
  f2.wants("item", "add", "Book", "--list", "Wishlist");

  const confirm = JSON.parse((await f2.invoke(["wishlist"], env)).stdout);
  assert.equal(confirm.ok, false);
  assert.equal(confirm.code, "confirm_share");
  assert.equal(confirm.list_id, preExisting.list_id);
  assert.equal(confirm.list_name, "Secret Birthday Ideas");
  assert.equal(confirm.item_count, 2);
  assert.match(confirm.message, /sync wishlist --list-id \d+ --share/);
  assert.equal(preExisting.shared, false);
  assert.equal(preExisting.items.length, 3); // Zero items pushed before confirmation!
  assert.equal(f2.calls.some(c => c.rpc.params?.name === "share_list"), false);

  // After explicit shopper confirmation, `sync wishlist --list-id <id> --share` publishes and syncs!
  const published = JSON.parse((await f2.invoke(["sync", "wishlist", "--list-id", String(preExisting.list_id), "--share"], env)).stdout);
  assert.equal(published.ok, true);
  assert.equal(published.shared, true);
  assert.match(published.share_url, /\/lists\/shared\//);
  assert.equal(preExisting.shared, true);
  assert.equal(preExisting.items.length, 4);
});

test("O-3: shared shopping lists rejected before transfer across all operations, wishlist share fails closed, and was_shared stays monotonic", async t => {
  // 1. Shared shopping list rejected on shopping/sync/pull/add/edit/remove BEFORE any transfer!
  const f = await syncFixture(t);
  f.addOauthAccount("oauth-shop-shared", 102);
  const env = { OPENCLAW_SHOPPING_TODERO_ACCESS_TOKEN: "oauth-shop-shared" };
  const badShop = f.seedRemoteList({
    userId: 102,
    name: "Shopping list",
    list_type: "shopping",
    shared: true,
    items: [{ title: "Eggs" }],
  });
  f.wants("list", "create", "Shopping list");
  f.wants("item", "add", "Secret groceries", "--list", "Shopping list");

  for (const args of [
    ["shopping"],
    ["sync", "shopping"],
    ["pull", "shopping"],
    ["add", "shopping", "Bread"],
    ["edit", "shopping", "Secret groceries", "--notes", "x"],
    ["remove", "shopping", "Secret groceries"],
  ]) {
    await assert.rejects(f.invoke(args, env), err => /no longer private/i.test(err.stderr));
  }
  assert.equal(f.calls.some(c => c.rpc.params?.name === "upsert_list_item" || c.rpc.params?.name === "delete_list_item"), false);
  assert.equal(badShop.items.length, 1);

  // 2. Wishlist share fails closed (never falls back to private owner_url) when share_list missing or returns unshared!
  const fFail = await syncFixture(t);
  fFail.addOauthAccount("oauth-fail-share", 103);
  const envFail = { OPENCLAW_SHOPPING_TODERO_ACCESS_TOKEN: "oauth-fail-share" };
  const privWish = fFail.seedRemoteList({ userId: 103, name: "Wishlist", list_type: "wishlist", shared: false, items: [] });
  fFail.toolsOverride = SYNC_TOOLS.filter(tool => tool.name !== "share_list");
  await assert.rejects(
    fFail.invoke(["sync", "wishlist", "--list-id", String(privWish.list_id), "--share"], envFail),
    err => !err.stdout && !err.stderr.includes("/mcp/open") && /cannot publish|publish/i.test(err.stderr),
  );
  // Even when share_list exists, if it returns shared: false / missing share_url, fail closed!
  fFail.toolsOverride = SYNC_TOOLS;
  fFail.onToolCall = ({ name, okTool }) => {
    if (name === "share_list") return okTool({ list_id: privWish.list_id, name: privWish.name, list_type: "wishlist", shared: false, share_url: null });
  };
  await assert.rejects(
    fFail.invoke(["sync", "wishlist", "--list-id", String(privWish.list_id), "--share"], envFail),
    err => !err.stdout && !err.stderr.includes("/mcp/open") && /Could not publish/i.test(err.stderr),
  );

  // 3. Monotonic was_shared: sync/pull/add/edit/remove after unshare MUST NOT erase unshare protection!
  const fMono = await syncFixture(t);
  fMono.wants("list", "create", "Wishlist");
  fMono.wants("item", "add", "Pen", "--list", "Wishlist");
  const initial = JSON.parse((await fMono.invoke(["wishlist"])).stdout);
  assert.equal(initial.shared, true);
  const remoteList = fMono.listsById.get(initial.list_id);

  // Owner unshares in Todero UI:
  remoteList.shared = false;
  remoteList.share_token = null;

  // Run ordinary sync, pull, add, edit, remove:
  assert.equal(JSON.parse((await fMono.invoke(["sync", "wishlist"])).stdout).ok, true);
  assert.equal(JSON.parse((await fMono.invoke(["pull", "wishlist"])).stdout).ok, true);
  assert.equal(JSON.parse((await fMono.invoke(["add", "wishlist", "Ink"])).stdout).ok, true);
  assert.equal(JSON.parse((await fMono.invoke(["edit", "wishlist", "Ink", "--notes", "Blue"])).stdout).ok, true);
  assert.equal(JSON.parse((await fMono.invoke(["remove", "wishlist", "Ink"])).stdout).ok, true);

  // Button tap MUST STILL refuse to re-share because was_shared persisted monotonically!
  await assert.rejects(fMono.invoke(["wishlist"]), err => /no longer shared/i.test(err.stderr));
  assert.equal(remoteList.shared, false);

  // Renewed explicit --share works cleanly!
  const reshared = JSON.parse((await fMono.invoke(["sync", "wishlist", "--share"])).stdout);
  assert.equal(reshared.ok, true);
  assert.equal(reshared.shared, true);
  assert.match(reshared.share_url, /\/lists\/shared\//);
});

test("O-4 & O-5: handleAdd clears stale mappings when switching lists, and handleEdit sends only explicit flags without clobbering done/untouched fields", async t => {
  const f = await syncFixture(t);
  f.addOauthAccount("oauth-45", 104);
  const env = { OPENCLAW_SHOPPING_TODERO_ACCESS_TOKEN: "oauth-45" };
  const w1 = f.seedRemoteList({
    userId: 104,
    name: "List One",
    list_type: "wishlist",
    shared: true,
    items: [{ title: "Done Mug", link: "https://shop.example.com/mug", variant: "White", notes: "Old note", status: "done" }],
  });
  const w2 = f.seedRemoteList({
    userId: 104,
    name: "List Two",
    list_type: "wishlist",
    shared: false,
    items: [],
  });

  // Bind w1 by adding an item to w1.
  const addW1 = JSON.parse((await f.invoke(["add", "wishlist", "Lamp", "--list-id", String(w1.list_id)], env)).stdout);
  assert.equal(addW1.ok, true);

  // O-5: Edit ONLY --notes on the mapped item "Lamp" after marking it done in Todero ->
  // must NOT send status/archived/title/link/variant and must keep status: "done"!
  const remoteLamp = w1.items.find(i => i.title === "Lamp");
  remoteLamp.status = "done";
  remoteLamp.variant = "Brass from Todero UI";
  const beforeEdit = f.calls.length;
  const edited = JSON.parse((await f.invoke(["edit", "wishlist", "Lamp", "--notes", "Updated note only", "--list-id", String(w1.list_id)], env)).stdout);
  assert.equal(edited.ok, true);
  const editRpc = f.calls.slice(beforeEdit).find(c => c.rpc.params?.name === "upsert_list_item");
  assert.deepEqual(Object.keys(editRpc.rpc.params.arguments).sort(), ["external_id", "item_id", "list_id", "notes"]);
  assert.equal(remoteLamp.status, "done");
  assert.equal(remoteLamp.variant, "Brass from Todero UI");
  assert.equal(remoteLamp.notes, "Updated note only");

  // O-4: Now add an item to empty w2 -> .sync.json MUST NOT carry over w1's item mappings!
  const addW2 = JSON.parse((await f.invoke(["add", "wishlist", "Travel Mug", "--list-id", String(w2.list_id)], env)).stdout);
  assert.equal(addW2.ok, true);
  const stateDir = join(f.state, "openclaw-shopping", "todero");
  const syncFiles = readdirSync(stateDir).filter(n => n.endsWith(".sync.json"));
  assert.equal(syncFiles.length, 1);
  const syncDoc = JSON.parse(readFileSync(join(stateDir, syncFiles[0]), "utf8"));
  assert.equal(syncDoc.list_id, w2.list_id);
  assert.deepEqual(Object.keys(syncDoc.items), [addW2.item.id]);
});

test("O-8: direct add/edit rejects private URLs in notes/variant and secrets in title/variant/notes, and strips tracking params from link", async t => {
  const f = await syncFixture(t);
  await assert.rejects(f.invoke(["add", "wishlist", "Use card 4111 1111 1111 1111"]), err => /payment card|secret/i.test(err.stderr));
  await assert.rejects(f.invoke(["add", "wishlist", "Mug", "--notes", "https://shop.example.com/checkout/abc"]), err => /private URLs|secret/i.test(err.stderr));
  await assert.rejects(f.invoke(["add", "wishlist", "Mug", "--variant", "https://127.0.0.1/internal"]), err => /private URLs|secret/i.test(err.stderr));
  await assert.rejects(f.invoke(["add", "wishlist", "Mug", "--variant", "sk_live_abcdefghijklmno"]), err => /private URLs|secret/i.test(err.stderr));
  await assert.rejects(f.invoke(["add", "wishlist", "Mug", "--link", "https://shop.example.com/item#access_token=abc"]), err => /public HTTPS/i.test(err.stderr));

  const added = JSON.parse((await f.invoke([
    "add", "wishlist", "Mug",
    "--link", "https://shop.example.com/mug?utm_source=ig&mc_eid=123&variant=5",
  ])).stdout);
  assert.equal(added.ok, true);
  assert.equal(added.remote_item.link, "https://shop.example.com/mug?variant=5");

  await assert.rejects(f.invoke(["edit", "wishlist", "Mug", "--notes", "https://localhost/secret"]), err => /private URLs|secret/i.test(err.stderr));
  await assert.rejects(f.invoke(["edit", "wishlist", "Mug", "--variant", "Bearer supersecrettoken1234"]), err => /private URLs|secret/i.test(err.stderr));
  await assert.rejects(f.invoke(["edit", "wishlist", "Mug", "--title", "Card 4111 1111 1111 1111"]), err => /title/i.test(err.stderr));
});

test("O-9 & O-17: receipt validation rejects mismatched list_id and non-array lists/items; tools/list only falls back on -32601", async t => {
  // Mismatched list_id in get_list & non-array items/lists rejected:
  const f = await syncFixture(t);
  f.addOauthAccount("oauth-val", 105);
  const env = { OPENCLAW_SHOPPING_TODERO_ACCESS_TOKEN: "oauth-val" };
  const list = f.seedRemoteList({ userId: 105, name: "Wishlist", list_type: "wishlist", shared: true, items: [{ title: "Keep Me" }] });
  assert.equal(JSON.parse((await f.invoke(["pull", "wishlist"], env)).stdout).ok, true);

  // 1. Missing items array on get_list MUST throw instead of coercing to [] and archiving all local items!
  f.onToolCall = ({ name, okTool }) => {
    if (name === "get_list") return okTool({ list_id: list.list_id, name: list.name, list_type: "wishlist", shared: true });
  };
  await assert.rejects(f.invoke(["sync", "wishlist"], env));
  assert.equal(f.wants("item", "list", "--list", "Wishlist").items.length, 1);

  // 2. Mismatched list_id on get_list MUST throw!
  f.onToolCall = ({ name, okTool }) => {
    if (name === "get_list") return okTool({ list_id: list.list_id + 999, name: list.name, list_type: "wishlist", shared: true, items: [] });
  };
  await assert.rejects(f.invoke(["sync", "wishlist", "--list-id", String(list.list_id)], env));

  // 3. Non-array lists on list_lists MUST throw!
  f.onToolCall = ({ name, okTool }) => {
    if (name === "list_lists") return okTool({ lists: "not-an-array" });
  };
  await assert.rejects(f.invoke(["lists"], env));

  // 4. O-17: Transient HTTP 500 or 429 on tools/list MUST rethrow and NEVER fall back to legacy save_list!
  f.onToolCall = null;
  const before500 = f.calls.length;
  f.toolsListHttpStatus = 500;
  await assert.rejects(f.invoke(["wishlist"], env));
  assert.equal(f.calls.slice(before500).some(c => c.rpc.params?.name === "save_list"), false);
  f.toolsListHttpStatus = 429;
  await assert.rejects(f.invoke(["wishlist"], env), err => /busy/i.test(err.stderr));
  f.toolsListHttpStatus = null;

  // JSON-RPC -32601 on tools/list DOES fall back to legacy snapshot mode!
  const fOld = await legacyFixture(t);
  fOld.seed("list", "create", "Wishlist");
  fOld.seed("item", "add", "Old Server Item", "--list", "Wishlist");
  // Override via syncFixture with -32601 + save_list handler:
  const f32601 = await syncFixture(t);
  f32601.wants("list", "create", "Wishlist");
  f32601.wants("item", "add", "Fallback Item", "--list", "Wishlist");
  f32601.toolsListRpcError = { code: -32601, message: "Method not found" };
  f32601.onToolCall = ({ name, args, okTool }) => {
    if (name === "save_list") {
      return okTool({ list_id: 777, list_type: args.kind, share_url: f32601.endpoint.origin + "/lists/shared/legacy-ok" });
    }
  };
  const fallback = JSON.parse((await f32601.invoke(["wishlist"])).stdout);
  assert.equal(fallback.ok, true);
  assert.equal(fallback.share_url, f32601.endpoint.origin + "/lists/shared/legacy-ok");
});

test("O-10: CLI -- end-of-options handles flag-like titles and per-item pull import errors warn without aborting batch", async t => {
  const f = await syncFixture(t);
  // Direct wants CLI test with `--` end-of-options (including `--db` after `--`).
  const addedDbTitle = f.wants("item", "add", "--list", "Wants", "--", "--db").item;
  assert.equal(addedDbTitle.title, "--db");
  const addedFlagTitle = f.wants("item", "add", "--list", "Wants", "--", "--help").item;
  assert.equal(addedFlagTitle.title, "--help");

  // Pulling remote items with flag-like titles and an oversized astral title imports valid items and warns on invalid one!
  f.addOauthAccount("oauth-dash", 106);
  const env = { OPENCLAW_SHOPPING_TODERO_ACCESS_TOKEN: "oauth-dash" };
  const remote = f.seedRemoteList({
    userId: 106,
    name: "Wishlist",
    list_type: "wishlist",
    shared: true,
    items: [
      { title: "--db=fake" },
      { title: "🎁".repeat(260) }, // 260 codepoints = 520 UTF-16 code units -> cannot be stored in wants!
      { title: "Normal Gift" },
    ],
  });
  const pulled = JSON.parse((await f.invoke(["pull", "wishlist"], env)).stdout);
  assert.equal(pulled.ok, true);
  assert.equal(pulled.summary.pulled, 2);
  assert.ok(pulled.warnings.some(w => w.code === "remote_item_not_imported" && w.todero_id === remote.items[1].item_id));
  const localTitles = f.wants("item", "list", "--list", "Wishlist").items.map(i => i.title).sort();
  assert.deepEqual(localTitles, ["--db=fake", "Normal Gift"]);
});

test("O-11 & O-12: purchased item resists --todo, remote-first remove protects local on error, and exact/numeric resolution avoids destructive false matches", async t => {
  const f = await syncFixture(t);
  f.addOauthAccount("oauth-1112", 107);
  const env = { OPENCLAW_SHOPPING_TODERO_ACCESS_TOKEN: "oauth-1112" };
  const remote = f.seedRemoteList({
    userId: 107,
    name: "Shopping list",
    list_type: "shopping",
    shared: false,
    items: [
      { title: "Oat milk" },
      { title: "Model 42" },
      { title: "Coffee grinder" },
    ],
  });
  assert.equal(JSON.parse((await f.invoke(["pull", "shopping"], env)).stdout).ok, true);

  // Add an archived exact "Coffee" item locally and a purchased item locally.
  const coffee = f.wants("item", "add", "Coffee", "--list", "Shopping list").item;
  f.wants("item", "archive", coffee.id);
  const bought = f.wants("item", "add", "Tea Kettle", "--list", "Shopping list").item;
  f.wants("item", "purchase", bought.id, "--price", "35.00", "--currency", "GBP", "--where", "Local Shop");
  const unlinked = f.wants("item", "add", "Local Only Butter", "--list", "Shopping list").item;

  // O-11: `edit --todo` on locally purchased item MUST refuse without mutating local or Todero!
  await assert.rejects(f.invoke(["edit", "shopping", "Tea Kettle", "--todo"], env), err => /purchase history/i.test(err.stderr));
  assert.equal(f.wants("item", "show", bought.id).item.status, "purchased");

  // O-12: Numeric ref "42" MUST NOT fall through to substring title match "Model 42"!
  await assert.rejects(f.invoke(["edit", "shopping", "42", "--notes", "wrong"], env), err => /Item #42 was not found/i.test(err.stderr));
  assert.equal(remote.items.find(i => i.title === "Model 42").notes, null);

  // O-12: Exact archived title "Coffee" resolves before substring active "Coffee grinder"!
  const editedCoffee = JSON.parse((await f.invoke(["edit", "shopping", "Coffee", "--notes", "Decaf"], env)).stdout);
  assert.equal(editedCoffee.ok, true);
  assert.equal(editedCoffee.item.id, coffee.id);

  // O-12: Destructive `remove shopping "Milk"` MUST NOT delete "Oat milk" (suggests "Oat milk" instead)!
  await assert.rejects(f.invoke(["remove", "shopping", "Milk", "--delete"], env), err => /Did you mean "Oat milk"/i.test(err.stderr));
  assert.ok(f.wants("item", "list", "--list", "Shopping list").items.some(i => i.title === "Oat milk"));

  // O-12: Remote delete_list_item failure leaves local store untouched so shopper can retry!
  f.onToolCall = ({ name, errTool }) => {
    if (name === "delete_list_item") return errTool("internal", "Temporary outage");
  };
  await assert.rejects(f.invoke(["remove", "shopping", "Oat milk", "--delete"], env));
  assert.ok(f.wants("item", "list", "--list", "Shopping list").items.some(i => i.title === "Oat milk"));
  f.onToolCall = null;

  // O-12: Removing an unlinked local item reports "locally (not linked in Todero)"!
  const unlinkedRes = JSON.parse((await f.invoke(["remove", "shopping", unlinked.id], env)).stdout);
  assert.equal(unlinkedRes.ok, true);
  assert.match(unlinkedRes.message, /locally \(not linked in Todero\)/);
});

test("O-13, O-15, O-16, O-19 & O-20: sync lock prevents concurrent pull duplicates, corrupt sync state fails loudly, delete-all cleans Todero state, step-3 remote delete works, pull projects safe fields, and summary reports conflicts/warnings", async t => {
  const f = await syncFixture(t);
  f.addOauthAccount("oauth-all", 108);
  const env = { OPENCLAW_SHOPPING_TODERO_ACCESS_TOKEN: "oauth-all" };
  const remote = f.seedRemoteList({
    userId: 108,
    name: "Wishlist",
    list_type: "wishlist",
    shared: true,
    items: [
      { title: "Camera Lens", link: "https://shop.example.com/lens", variant: "50mm", notes: "Prime" },
      { title: "Tripod", link: "https://shop.example.com/tripod" },
    ],
  });

  // O-13: Concurrent pulls into an empty local store serialize via withSyncLock -> zero duplicate local items!
  const [p1, p2] = (await Promise.all([f.invoke(["pull", "wishlist"], env), f.invoke(["pull", "wishlist"], env)])).map(r => JSON.parse(r.stdout));
  assert.equal(p1.ok, true);
  assert.equal(p2.ok, true);
  assert.equal(p1.summary.pulled + p2.summary.pulled, 2);
  const localAfterPull = f.wants("item", "list", "--list", "Wishlist").items;
  assert.equal(localAfterPull.length, 2);

  // O-20: Pull receipt projects ONLY safe minimal fields (no budget, recipient, requirements, purchase)!
  const lensLocal = localAfterPull.find(i => i.title === "Camera Lens");
  f.wants("item", "edit", lensLocal.id, "--budget-amount", "450.00", "--budget-currency", "GBP", "--recipient", "PrivateName", "--must", "WeatherSealed");
  const pullSafe = JSON.parse((await f.invoke(["pull", "wishlist"], env)).stdout);
  for (const item of pullSafe.items) {
    assert.deepEqual(Object.keys(item).sort(), ["id", "link", "notes", "status", "title", "variant"]);
    assert.equal(item.budget, undefined);
    assert.equal(item.recipient, undefined);
    assert.equal(item.requirements, undefined);
    assert.equal(item.purchase, undefined);
  }

  // O-19 + O-20: Step-3 remote deletion integration + conflict/warning counts in formatSyncSummary!
  // Delete Tripod (unchanged locally) and Camera Lens (modified locally) on Todero:
  const tripodLocal = localAfterPull.find(i => i.title === "Tripod");
  f.wants("item", "edit", lensLocal.id, "--notes", "Edited locally after remote delete");
  f.wants("item", "add", "Secret warning item", "--list", "Wishlist", "--link", "https://shop.example.com/checkout/warn-secret");
  remote.items = []; // Both deleted on Todero UI!
  const syncedDel = JSON.parse((await f.invoke(["sync", "wishlist"], env)).stdout);
  assert.equal(syncedDel.ok, true);
  assert.equal(syncedDel.summary.archived_local, 1);
  assert.equal(f.wants("item", "show", tripodLocal.id).item.status, "archived");
  assert.equal(f.wants("item", "show", lensLocal.id).item.status, "active");
  assert.ok(syncedDel.conflicts.some(c => c.local_id === lensLocal.id && c.reason === "remote_deleted_local_modified"));
  assert.ok(syncedDel.warnings.some(w => w.code === "private_link_omitted"));
  assert.match(syncedDel.message, /1 conflict/);
  assert.match(syncedDel.message, /1 warning/);

  // O-13: Stale .lock file (dead PID & old mtime) on the real lock path is automatically reaped!
  const stateDir = join(f.state, "openclaw-shopping", "todero");
  const syncFile = readdirSync(stateDir).find(n => n.endsWith(".sync.json"));
  const prefix = syncFile.slice(0, 25);
  const realLockHash = createHash("sha256").update(JSON.stringify([realpathSync(f.db), "wishlist"])).digest("hex");
  const realLockPath = join(stateDir, `${prefix}${realLockHash}.lock`);
  writeFileSync(realLockPath, JSON.stringify({ pid: 999999, hostname: "local", token: "dead" }), { mode: 0o600 });
  const oldTime = new Date(Date.now() - 120_000);
  utimesSync(realLockPath, oldTime, oldTime);
  assert.equal(JSON.parse((await f.invoke(["pull", "wishlist"], env)).stdout).ok, true);
  // Leave an extra store-scoped .lock file to confirm delete-all cleans up .lock files too.
  writeFileSync(join(stateDir, `${prefix}leftover.lock`), "{}", { mode: 0o600 });

  // O-15: Corrupt .sync.json fails loudly instead of silently losing list identity!
  const syncPath = join(stateDir, syncFile);
  const originalSync = readFileSync(syncPath, "utf8");
  writeFileSync(syncPath, "{corrupt json", { mode: 0o600 });
  await assert.rejects(f.invoke(["sync", "wishlist"], env), err => /sync state|unlink/i.test(err.stderr));
  await assert.rejects(f.invoke(["pull", "wishlist"], env), err => /sync state|unlink/i.test(err.stderr));
  writeFileSync(syncPath, originalSync, { mode: 0o600 });

  // O-15: Sync state > 1 MiB (e.g., 1.5 MiB) succeeds under the 4 MiB cap!
  const bigDoc = JSON.parse(originalSync);
  bigDoc.items["PADDING_ITEM"] = { todero_id: 999999, baseline: { title: "x", link: null, variant: null, notes: "a".repeat(1_500_000), bucket: "active" } };
  writeFileSync(syncPath, JSON.stringify(bigDoc), { mode: 0o600 });
  const bigSync = JSON.parse((await f.invoke(["pull", "wishlist"], env)).stdout);
  assert.equal(bigSync.ok, true);

  // O-16: `wants delete-all --confirm-delete-all` cleans up this store's Todero sidecars
  // without touching another store's Todero files or making any remote calls!
  const otherFile = join(stateDir, "aaaaaaaaaaaaaaaaaaaaaaaa-otherstore.sync.json");
  writeFileSync(otherFile, "{}", { mode: 0o600 });
  const beforeDeleteCalls = f.calls.length;
  const del = runCli(["delete-all", "--confirm-delete-all"], {
    db: f.db,
    env: { XDG_STATE_HOME: f.state },
  });
  assert.equal(del.status, 0, del.stdout + del.stderr);
  assert.equal(f.calls.length, beforeDeleteCalls); // Zero remote Todero calls!
  const remaining = readdirSync(stateDir);
  assert.equal(remaining.some(n => n.startsWith(prefix)), false, `expected all store sidecars deleted, remaining: ${remaining}`);
  assert.ok(remaining.includes("aaaaaaaaaaaaaaaaaaaaaaaa-otherstore.sync.json"));
});

test("QA03-S09-02 & QA03-S09-04: multi-store external_id never conflicts on sync/pull/edit/adopt, and read-write OAuth without share scope syncs shared wishlists cleanly", async t => {
  const f = await syncFixture(t);
  f.addOauthAccount("oauth-ms", 201);
  const baseEnv = { OPENCLAW_SHOPPING_TODERO_ACCESS_TOKEN: "oauth-ms" };

  // Store A creates an item bound to Store A's external_id:
  f.wants("list", "create", "Wishlist");
  f.wants("item", "add", "MultiStore Watch", "--list", "Wishlist", "--link", "https://shop.example.com/watch");
  const syncA = JSON.parse((await f.invoke(["sync", "wishlist"], baseEnv)).stdout);
  assert.equal(syncA.ok, true);
  const remoteList = f.listsById.get(syncA.list_id);
  const storeAExtId = remoteList.items[0].external_id;
  assert.ok(storeAExtId);

  // Store B (separate DB + state) runs fresh sync -> pulls Store A's item without rebinding external_id!
  const dirB = mkdtempSync(join(tmpdir(), "todero-ms-b-"));
  const dirC = mkdtempSync(join(tmpdir(), "todero-ms-c-"));
  const dirD = mkdtempSync(join(tmpdir(), "todero-ms-d-"));
  t.after(() => {
    rmSync(dirB, { recursive: true, force: true });
    rmSync(dirC, { recursive: true, force: true });
    rmSync(dirD, { recursive: true, force: true });
  });
  const envB = { ...baseEnv, OPENCLAW_SHOPPING_DB: join(dirB, "shop.sqlite"), XDG_STATE_HOME: join(dirB, "state") };
  const syncB = JSON.parse((await f.invoke(["sync", "wishlist"], envB)).stdout);
  assert.equal(syncB.ok, true);
  assert.equal(syncB.summary.pulled, 1);
  assert.equal(remoteList.items[0].external_id, storeAExtId);

  // Store C pulls and edits Store A's item without sending conflicting external_id!
  const envC = { ...baseEnv, OPENCLAW_SHOPPING_DB: join(dirC, "shop.sqlite"), XDG_STATE_HOME: join(dirC, "state") };
  assert.equal(JSON.parse((await f.invoke(["pull", "wishlist"], envC)).stdout).ok, true);
  const editC = JSON.parse((await f.invoke(["edit", "wishlist", "MultiStore Watch", "--notes", "Edited from C"], envC)).stdout);
  assert.equal(editC.ok, true);
  assert.equal(remoteList.items[0].notes, "Edited from C");
  assert.equal(remoteList.items[0].external_id, storeAExtId);

  // Store D has matching local item and adopts Store A's remote item without conflict!
  const dbD = join(dirD, "shop.sqlite");
  const envD = { ...baseEnv, OPENCLAW_SHOPPING_DB: dbD, XDG_STATE_HOME: join(dirD, "state") };
  assert.equal(runCli(["list", "create", "Wishlist"], { db: dbD }).status, 0);
  assert.equal(runCli(["item", "add", "Watch Copy", "--list", "Wishlist", "--link", "https://www.shop.example.com/watch/?utm_source=x"], { db: dbD }).status, 0);
  const syncD = JSON.parse((await f.invoke(["sync", "wishlist"], envD)).stdout);
  assert.equal(syncD.ok, true);
  assert.equal(syncD.summary.pushed, 0);
  assert.equal(remoteList.items.length, 1);

  // QA03-S09-04: OAuth read+write token (without share scope) gets shared:true, share_url:null from Todero.
  // Plain `sync wishlist` succeeds with owner_url; `--share` fails closed without leaking owner_url!
  remoteList.shared = true;
  remoteList.share_token = "hidden-tok";
  f.onToolCall = ({ name, args, okTool }) => {
    if (name === "get_list" && args.list_id === remoteList.list_id) {
      return okTool({
        list_id: remoteList.list_id,
        name: remoteList.name,
        list_type: "wishlist",
        shared: true,
        share_url: null,
        item_count: remoteList.items.length,
        updated_at: remoteList.updated_at,
        items: remoteList.items.map(i => ({ ...i })),
      });
    }
  };
  const noShareSync = JSON.parse((await f.invoke(["sync", "wishlist"], baseEnv)).stdout);
  assert.equal(noShareSync.ok, true);
  assert.equal(noShareSync.shared, true);
  assert.equal(noShareSync.share_url, undefined);
  assert.match(noShareSync.owner_url, /\/tasks\?list_id=/);
  await assert.rejects(
    f.invoke(["sync", "wishlist", "--share"], baseEnv),
    err => !err.stdout && !err.stderr.includes("/tasks") && /Could not publish/i.test(err.stderr),
  );
  f.onToolCall = null;
});

test("QA03-S09-06: places/to_do type errors, empty --list-id rejection, private title URL rejection, remote-first edit, unmapped adoption on edit/remove, remove not_found & open-purchase guard, conflict multi-list, legacy --list-id, and 10-way parallel sync", async t => {
  const f = await syncFixture(t);
  f.addOauthAccount("oauth-s09-6", 202);
  const env = { OPENCLAW_SHOPPING_TODERO_ACCESS_TOKEN: "oauth-s09-6" };
  const wish = f.seedRemoteList({ userId: 202, name: "Wishlist", list_type: "wishlist", shared: true, items: [{ title: "Remote Lamp" }] });
  const places = f.seedRemoteList({ userId: 202, name: "Places", list_type: "places", shared: false, items: [] });
  const todo = f.seedRemoteList({ userId: 202, name: "To-Do", list_type: "to_do", shared: false, items: [] });

  // `lists` ignores places and to_do cleanly without throwing:
  const listed = JSON.parse((await f.invoke(["lists"], env)).stdout);
  assert.deepEqual(listed.lists.map(l => l.list_type), ["wishlist"]);

  // `--list-id` pointing to places / to_do returns clear type-mismatch ShopperError:
  await assert.rejects(f.invoke(["sync", "wishlist", "--list-id", String(places.list_id)], env), err => /places list, not a wishlist list/.test(err.stderr));
  await assert.rejects(f.invoke(["sync", "wishlist", "--list-id", String(todo.list_id)], env), err => /to_do list, not a wishlist list/.test(err.stderr));
  await assert.rejects(f.invoke(["open", String(places.list_id)], env), err => /places list\. Only wishlists and shopping lists/.test(err.stderr));

  // Empty `--list-id ""` is rejected instead of silently ignored:
  await assert.rejects(f.invoke(["sync", "wishlist", "--list-id", ""], env), err => /positive integer list ID/i.test(err.stderr));
  await assert.rejects(f.invoke(["pull", "wishlist", "--list-id", ""], env), err => /positive integer list ID/i.test(err.stderr));
  await assert.rejects(f.invoke(["add", "wishlist", "Cup", "--list-id", ""], env), err => /positive integer list ID/i.test(err.stderr));

  // Direct add/edit reject private URLs in title (consistent with link/variant/notes):
  await assert.rejects(f.invoke(["add", "wishlist", "Gift https://shop.example.com/checkout/secret"], env), err => /private URLs/i.test(err.stderr));
  await assert.rejects(f.invoke(["edit", "wishlist", "Remote Lamp", "--title", "Gift https://127.0.0.1/admin"], env), err => /private URLs/i.test(err.stderr));

  // Pull first, then test remote-first handleEdit: if Todero upsert fails, local SQLite stays UNTOUCHED!
  assert.equal(JSON.parse((await f.invoke(["pull", "wishlist"], env)).stdout).ok, true);
  f.onToolCall = ({ name, errTool }) => {
    if (name === "upsert_list_item") return errTool("internal", "Temporary outage");
  };
  await assert.rejects(f.invoke(["edit", "wishlist", "Remote Lamp", "--notes", "Should Not Persist"], env));
  assert.equal(f.wants("item", "list", "--list", "Wishlist").items[0].notes, null);
  f.onToolCall = null;

  // Editing an unlinked local item that matches a newly added remote Todero item edits IN PLACE (no duplicate!):
  wish.items.push({
    item_id: 9876,
    external_id: null,
    title: "Desk Mat",
    link: null,
    variant: null,
    notes: null,
    status: "todo",
    archived: false,
    position: 2,
    updated_at: new Date().toISOString(),
  });
  f.wants("item", "add", "Desk Mat", "--list", "Wishlist");
  const editedAdopted = JSON.parse((await f.invoke(["edit", "wishlist", "Desk Mat", "--notes", "Wool felt"], env)).stdout);
  assert.equal(editedAdopted.ok, true);
  assert.equal(editedAdopted.remote_item.item_id, 9876);
  assert.equal(wish.items.filter(i => i.title === "Desk Mat").length, 1);

  // Removing when remote delete returns not_found drops dead mapping & reports already removed from Todero:
  wish.items = wish.items.filter(i => i.item_id !== 9876);
  const removedGone = JSON.parse((await f.invoke(["remove", "wishlist", "Desk Mat"], env)).stdout);
  assert.equal(removedGone.ok, true);
  assert.equal(removedGone.todero_item_id, null);
  assert.match(removedGone.message, /already removed from Todero/);

  // Permanent `--delete` on an item with an open purchase attempt fails BEFORE calling remote delete_list_item!
  const lampLocal = f.wants("item", "list", "--list", "Wishlist").items.find(i => i.title === "Remote Lamp");
  f.wants("item", "edit", lampLocal.id, "--kind", "specific", "--model", "Lamp-1");
  const cand = f.wants(
    "candidate", "add", lampLocal.id,
    "--seller", "Shop", "--link", "https://shop.example.com/lamp",
    "--checked-at", "2026-01-01T00:00:00.000Z", "--evidence", "web",
    "--price-amount", "40.00", "--price-currency", "GBP", "--model", "Lamp-1",
    "--availability", "in_stock",
  ).candidate;
  f.wants("decision", "add", lampLocal.id, "--decision", "accepted", "--candidate", cand.id);
  f.wants(
    "purchase", "prepare", lampLocal.id,
    "--candidate", cand.id, "--shop", "shop.example.com",
    "--product-id", "p1", "--variant-id", "v1",
    "--price-minor", "4000", "--currency", "GBP", "--country", "GB",
    "--checked-at", "2026-01-01T00:00:00.000Z",
    "--checkout-id", "chk_1", "--continue-url", "https://shop.example.com/checkouts/chk_1",
  );
  const beforeDelCalls = f.calls.length;
  await assert.rejects(f.invoke(["remove", "wishlist", "Remote Lamp", "--delete"], env), err => /Open purchase history/i.test(err.stderr));
  assert.equal(f.calls.slice(beforeDelCalls).some(c => c.rpc.params?.name === "delete_list_item"), false);
  assert.equal(wish.items.length, 1);

  // create_list conflict retry returns multiple_lists when >1 non-canonical lists appear instead of creating a 3rd list:
  const fConf = await syncFixture(t);
  fConf.addOauthAccount("oauth-conf", 203);
  const envConf = { OPENCLAW_SHOPPING_TODERO_ACCESS_TOKEN: "oauth-conf" };
  fConf.wants("list", "create", "Wishlist");
  fConf.wants("item", "add", "Conflict Item", "--list", "Wishlist");
  let listListsCount = 0;
  fConf.onToolCall = ({ name, okTool, errTool }) => {
    if (name === "list_lists") {
      listListsCount += 1;
      if (listListsCount === 1) return okTool({ lists: [] });
      return okTool({
        lists: [
          { list_id: 501, name: "Home Wishes", list_type: "wishlist", shared: false, share_url: null, item_count: 1, updated_at: "2026-12-07T09:00:00.000Z" },
          { list_id: 502, name: "Tech Wishes", list_type: "wishlist", shared: false, share_url: null, item_count: 1, updated_at: "2026-12-07T09:00:00.000Z" },
        ],
      });
    }
    if (name === "create_list") return errTool("conflict", "A list with that name already exists.");
  };
  const confRes = JSON.parse((await fConf.invoke(["sync", "wishlist"], envConf)).stdout);
  assert.equal(confRes.ok, false);
  assert.equal(confRes.code, "multiple_lists");
  assert.equal(fConf.calls.filter(c => c.rpc.params?.name === "create_list").length, 1);

  // Legacy snapshot server rejects `--list-id` loudly instead of ignoring it:
  const fLeg = await legacyFixture(t);
  fLeg.seed("list", "create", "Wishlist");
  fLeg.seed("item", "add", "Legacy Item", "--list", "Wishlist");
  await assert.rejects(fLeg.invoke(["wishlist", "--list-id", "37"]), err => /--list-id requires a sync-capable/i.test(err.stderr));

  // 10 parallel `sync wishlist` processes converge on 1 remote wishlist with 0 duplicate items:
  const fRace = await syncFixture(t);
  fRace.wants("list", "create", "Wishlist");
  fRace.wants("item", "add", "Parallel 1", "--list", "Wishlist", "--link", "https://shop.example.com/p1");
  fRace.wants("item", "add", "Parallel 2", "--list", "Wishlist", "--link", "https://shop.example.com/p2");
  const ten = (await Promise.all(Array.from({ length: 10 }, () => fRace.invoke(["sync", "wishlist"])))).map(r => JSON.parse(r.stdout));
  assert.equal(new Set(ten.map(r => r.list_id)).size, 1);
  assert.equal(ten.reduce((s, r) => s + r.summary.pushed, 0), 2);
  assert.equal(fRace.listsById.size, 1);
  assert.equal([...fRace.listsById.values()][0].items.length, 2);
});
