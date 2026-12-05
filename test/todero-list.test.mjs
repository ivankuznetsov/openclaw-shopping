import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { once } from "node:events";
import { mkdtempSync, rmSync, readdirSync, statSync } from "node:fs";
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
      result = { tools: SYNC_TOOLS };
    } else if (rpc.method === "tools/call") {
      const { name, arguments: args = {} } = rpc.params;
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
            if (Object.hasOwn(args, "title")) item.title = args.title;
            if (Object.hasOwn(args, "link")) item.link = args.link;
            if (list.list_type === "wishlist" && Object.hasOwn(args, "variant")) item.variant = args.variant;
            if (Object.hasOwn(args, "notes")) item.notes = args.notes;
            if (Object.hasOwn(args, "status")) item.status = args.status;
            if (Object.hasOwn(args, "archived")) item.archived = Boolean(args.archived);
            if (args.external_id) item.external_id = args.external_id;
            item.updated_at = nowIso();
            result = okTool({ created: false, list_id: list.list_id, item: { ...item } });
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
    "--link", "https://shop.example.com/rhodia",
    "--variant", "A6 dotted",
    "--notes", "Softcover",
    "--budget-amount", "15.00",
    "--budget-currency", "GBP",
  ).item;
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
