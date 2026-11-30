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
async function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "todero-list-"));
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
      res.writeHead(307, {location: "/redirect-target"}).end();
      return;
    }
    if (rpc.method === "notifications/initialized") {
      res.writeHead(202).end();
      return;
    }
    let result;
    if (rpc.method === "initialize") {
      result = { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "Todero", version: "1" } };
    } else if (rpc.params.name === "account_info") {
      const accountId = setup.oauthAccounts?.get(req.headers.authorization);
      result = accountId ? {structuredContent: {account_id: accountId}, content: []} : {isError: true, content: []};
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
        ? {isError: true, structuredContent: {code: "snapshot_unavailable"}, content: [{type: "text", text: "private server detail"}]}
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
  };
  setup.invoke = (args, override = {}) => {
    const env = { ...process.env, OPENCLAW_SHOPPING_DB: db, XDG_STATE_HOME: state, OPENCLAW_SHOPPING_TODERO_MCP_URL: setup.endpoint.href };
    delete env.OPENCLAW_SHOPPING_TODERO_ACCESS_TOKEN;
    return run(process.execPath, [cli, ...args], { env: { ...env, ...override } });
  };
  return setup;
}

test("empty and unknown selections make no requests or local account", async t => {
  const f = await fixture(t);
  const empty = JSON.parse((await f.invoke(["wishlist"])).stdout);
  assert.equal(empty.message, "Your wishlist is empty.");
  await assert.rejects(f.invoke(["open", "wishlist"]));
  await assert.rejects(f.invoke(["open", "37"]));
  await assert.rejects(f.invoke(["orders"]));
  assert.deepEqual(f.calls, []);
});

test("a failed response and concurrent retries reuse the account and sanitized wishlist snapshot", async t => {
  const f = await fixture(t);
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
    assert.deepEqual(Object.keys(rpc.params.arguments).sort(), ["kind","request_id","titles"]);
  }
  assert.match(f.calls[0].authorization, /^Bearer [A-Za-z0-9_-]{43}$/);
  const dir = join(f.state, "openclaw-shopping", "todero");
  for (const file of readdirSync(dir)) assert.equal(statSync(join(dir,file)).mode & 0o077, 0);
  const before = f.calls.length;
  const opened = JSON.parse((await f.invoke(["open", "wishlist"])).stdout);
  assert.match(opened.owner_url, /\/mcp\/open#/);
  assert.deepEqual(f.calls.slice(before).filter(c => c.rpc.method === "tools/call").map(c => c.rpc.params.name), ["open_list"]);
  f.seed("item", "add", "Another gift", "--list", "Wishlist");
  await f.invoke(["wishlist"]);
  assert.notEqual(f.calls.at(-1).rpc.params.arguments.request_id, saves[0].rpc.params.arguments.request_id);
});

test("a private shopping list uses shopping kind and an authorized OAuth account without provisioning", async t => {
  const f = await fixture(t);
  f.seed("list", "create", "Shopping list");
  f.seed("item", "add", "Tea", "--list", "Shopping list");
  f.oauthAccounts = new Map([["Bearer test-user-grant", 64]]);
  f.reply = record => ({...record, owner_url: f.endpoint.origin + "/tasks?list_id=37"});
  const r = JSON.parse((await f.invoke(["shopping"], {OPENCLAW_SHOPPING_TODERO_ACCESS_TOKEN: "test-user-grant"})).stdout);
  assert.equal(r.owner_url, f.endpoint.origin + "/tasks?list_id=37");
  assert.equal(r.share_url, undefined);
  assert.equal(r.list_type, "shopping");
  assert.deepEqual(f.calls.filter(c => c.rpc.method === "tools/call").map(c => c.rpc.params.name), ["account_info", "save_list"]);
  assert.equal(f.calls.at(-1).rpc.params.arguments.kind, "shopping");
});

test("invalid endpoints, substituted links and credential echoes never become success receipts", async t => {
  const f = await fixture(t);
  f.seed("list", "create", "Wishlist");
  f.seed("item", "add", "Notebook", "--list", "Wishlist");
  await assert.rejects(f.invoke(["wishlist"], {OPENCLAW_SHOPPING_TODERO_MCP_URL: "http://example.org/mcp"}));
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

test("two simultaneous first-time saves initialize one durable credential", async t => {
  const f = await fixture(t);
  f.seed("list", "create", "Wishlist");
  f.seed("item", "add", "Soup bowls", "--list", "Wishlist");
  await Promise.all([f.invoke(["wishlist"]), f.invoke(["wishlist"])]);
  assert.equal(new Set(f.calls.map(c => c.authorization)).size, 1);
  assert.equal(new Set(f.calls.filter(c => c.rpc.params?.name === "save_list").map(c => c.rpc.params.arguments.request_id)).size, 1);
});

test("server redirects stop before forwarding credentials, and withdrawn shares get a safe error", async t => {
  const f = await fixture(t);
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
  const f = await fixture(t);
  f.seed("list", "create", "Shopping list");
  f.seed("item", "add", "Tea", "--list", "Shopping list");
  f.oauthAccounts = new Map([["Bearer old-token", 1], ["Bearer other-token", 2]]);
  const invoke = (action, token) => f.invoke(action, {OPENCLAW_SHOPPING_TODERO_ACCESS_TOKEN: token});
  f.reply = (record, req, rpc) => {
    const account = f.oauthAccounts.get(req.headers.authorization);
    const id = account * 100;
    if (rpc.params.name === "open_list") assert.equal(rpc.params.arguments.list_id, id);
    return {...record, list_type: "shopping", list_id: id, owner_url: f.endpoint.origin + "/tasks?list_id=" + id};
  };
  const saved = JSON.parse((await invoke(["shopping"], "old-token")).stdout);
  f.oauthAccounts.delete("Bearer old-token");
  f.oauthAccounts.set("Bearer refreshed-token", 1);
  const reopened = JSON.parse((await invoke(["open","shopping"], "refreshed-token")).stdout);
  assert.equal(reopened.owner_url, saved.owner_url);
  const beforeSwitch = f.calls.length;
  await assert.rejects(invoke(["open","shopping"], "other-token"), error => /No saved Todero list/.test(error.stderr));
  assert.deepEqual(f.calls.slice(beforeSwitch).filter(c => c.rpc.method === "tools/call").map(c => c.rpc.params.name), ["account_info"]);
  await invoke(["shopping"], "other-token");
  assert.equal(JSON.parse((await invoke(["open","shopping"], "refreshed-token")).stdout).list_id, 100);
  assert.equal(JSON.parse((await invoke(["open","shopping"], "other-token")).stdout).list_id, 200);
  assert.equal(f.calls.some(c => c.rpc.params?.name === "create_account"), false);
});

test("a shopping snapshot that lost its private status produces a shopping-specific error", async t => {
  const f = await fixture(t);
  f.seed("list", "create", "Shopping list");
  f.seed("item", "add", "Bread", "--list", "Shopping list");
  f.toolError = true;
  await assert.rejects(f.invoke(["shopping"]), error => {
    assert.equal(error.stdout, "");
    assert.match(error.stderr, /shopping list.*private/);
    assert.doesNotMatch(error.stderr, /wishlist|private server detail/);
    return true;
  });
});
