import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("../scripts/verify-local-todero.mjs", import.meta.url));

function runVerifier(args) {
  return spawnSync(process.execPath, [script, ...args], { encoding: "utf8", timeout: 10_000 });
}

function runVerifierAsync(args) {
  return new Promise((resolve, reject) => {
    const proc = spawn(process.execPath, [script, ...args]);
    let stdout = "", stderr = "";
    proc.stdout.on("data", chunk => { stdout += chunk; });
    proc.stderr.on("data", chunk => { stderr += chunk; });
    proc.on("error", reject);
    proc.on("close", status => resolve({ status, stdout, stderr }));
  });
}

function startMockTodero({ relativeLocation = false, failUpdatedPage = false, badOwnerRedirectSecret = null } = {}) {
  const lists = new Map();
  let nextListId = 10;
  let nextItemId = 100;
  const ownerToken = "OWNER_SECRET_TOKEN_1234567890_ABCDEFGHIJKLM";
  const csrfToken = "CSRF_TOKEN_XYZ789";
  let serverOrigin = "";
  const nowIso = () => new Date().toISOString();
  const serializeList = (list, includeItems = false) => ({
    list_id: list.list_id,
    name: list.name,
    list_type: list.list_type,
    shared: list.shared,
    share_url: list.shared ? `${serverOrigin}/lists/shared/${list.list_id}` : null,
    item_count: list.items.filter(i => !i.archived && i.status === "todo").length,
    updated_at: list.updated_at,
    ...(includeItems ? { items: list.items.filter(i => !i.archived).map(i => ({ ...i })) } : {}),
  });

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", c => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      const url = new URL(req.url, serverOrigin || "http://127.0.0.1");

      if (req.method === "POST" && url.pathname === "/mcp") {
        const rpc = JSON.parse(body);
        const send = result => {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result }));
        };
        if (rpc.method === "initialize") {
          return send({ protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "mock-todero", version: "1" } });
        }
        if (rpc.method === "notifications/initialized") {
          res.writeHead(202);
          res.end();
          return;
        }
        if (rpc.method === "tools/list") {
          return send({
            tools: [
              "account_info", "create_account", "save_list", "open_list",
              "list_lists", "get_list", "create_list", "share_list", "upsert_list_item", "delete_list_item",
            ].map(name => ({ name })),
          });
        }
        if (rpc.method === "tools/call") {
          const { name, arguments: args = {} } = rpc.params;
          const ok = obj => send({ structuredContent: obj, content: [{ type: "text", text: JSON.stringify(obj) }], isError: false });
          if (name === "create_account" || name === "account_info") return ok({ account_id: 1 });
          if (name === "list_lists") {
            const out = [...lists.values()]
              .filter(l => !args.kind || l.list_type === args.kind)
              .map(l => serializeList(l, false));
            return ok({ lists: out });
          }
          if (name === "create_list") {
            const list_id = nextListId++;
            const list = {
              list_id,
              name: args.name || (args.kind === "wishlist" ? "Wishlist" : "Shopping list"),
              list_type: args.kind,
              shared: Boolean(args.share && args.kind === "wishlist"),
              updated_at: nowIso(),
              items: [],
            };
            lists.set(list_id, list);
            const out = serializeList(list, true);
            if (!list.shared) out.owner_url = `${serverOrigin}/mcp/open#${ownerToken}`;
            return ok(out);
          }
          if (name === "share_list") {
            const list = lists.get(args.list_id);
            list.shared = true;
            return ok(serializeList(list, false));
          }
          if (name === "open_list") {
            const list = lists.get(args.list_id);
            return ok({ list_id: list.list_id, list_type: list.list_type, owner_url: `${serverOrigin}/mcp/open#${ownerToken}` });
          }
          if (name === "get_list") {
            const list = lists.get(args.list_id);
            return ok(serializeList(list, true));
          }
          if (name === "upsert_list_item") {
            const list = lists.get(args.list_id);
            let item = args.item_id
              ? list.items.find(i => i.item_id === args.item_id)
              : args.external_id ? list.items.find(i => i.external_id === args.external_id) : null;
            const now = nowIso();
            if (!item) {
              item = {
                item_id: nextItemId++,
                title: args.title,
                link: args.link ?? null,
                variant: list.list_type === "wishlist" ? (args.variant ?? null) : null,
                notes: args.notes ?? null,
                external_id: args.external_id ?? null,
                status: "todo",
                archived: false,
                position: list.items.length + 1,
                updated_at: now,
              };
              list.items.push(item);
            } else {
              if ("title" in args) item.title = args.title;
              if ("link" in args) item.link = args.link ?? null;
              if ("variant" in args && list.list_type === "wishlist") item.variant = args.variant ?? null;
              if ("notes" in args) item.notes = args.notes ?? null;
              if ("external_id" in args) item.external_id = args.external_id ?? null;
              item.updated_at = now;
            }
            list.updated_at = now;
            return ok({ item_id: item.item_id, item });
          }
          if (name === "delete_list_item") {
            const list = lists.get(args.list_id);
            list.items = list.items.filter(i => i.item_id !== args.item_id);
            return ok({ deleted: true, item_id: args.item_id });
          }
        }
      }

      if (req.method === "GET" && url.pathname.startsWith("/lists/shared/")) {
        const listId = Number(url.pathname.split("/").at(-1));
        const list = lists.get(listId);
        if (failUpdatedPage && list?.items.some(i => i.title === "Fountain pen ink")) {
          res.writeHead(500, { "content-type": "text/html" });
          res.end("<html>Orange Rhodia A5 notebook A5 dotted orange Fountain pen ink</html>");
          return;
        }
        const rendered = (list?.items ?? []).map(i =>
          `<div data-feature="gift_reservations">${i.title} ${i.variant ?? ""} ${i.notes ?? ""} ${i.link ?? ""}</div>`
        ).join("\n");
        res.writeHead(200, { "content-type": "text/html" });
        res.end(`<html><body>${rendered}</body></html>`);
        return;
      }

      if (req.method === "GET" && url.pathname === "/mcp/open") {
        res.writeHead(200, {
          "content-type": "text/html",
          "set-cookie": ["malformed_cookie_without_equals", "_todero_session=landing123; Path=/; HttpOnly"],
        });
        res.end(`<form action='/mcp/open' method='post'><input type='hidden' name='authenticity_token' value='${csrfToken}'><button>Open my list</button></form>`);
        return;
      }

      if (req.method === "POST" && url.pathname === "/mcp/open") {
        const form = new URLSearchParams(body);
        assert.equal(form.get("authenticity_token"), csrfToken);
        assert.equal(form.get("token"), ownerToken);
        const shopping = [...lists.values()].find(l => l.list_type === "shopping");
        const location = badOwnerRedirectSecret
          ? `https://evil.example/mcp/open#${badOwnerRedirectSecret}`
          : relativeLocation
            ? `/tasks?list_id=${shopping.list_id}`
            : `${serverOrigin}/tasks?list_id=${shopping.list_id}`;
        res.writeHead(303, {
          location,
          "set-cookie": ["_todero_session=authed456; Path=/; HttpOnly"],
        });
        res.end();
        return;
      }

      if (req.method === "GET" && url.pathname === "/tasks") {
        const listId = Number(url.searchParams.get("list_id"));
        const list = lists.get(listId);
        const authed = (req.headers.cookie ?? "").includes("_todero_session=authed456");
        if (!authed) {
          res.writeHead(302, { location: "/login" });
          res.end("Please sign in");
          return;
        }
        res.writeHead(200, { "content-type": "text/html" });
        res.end(`<html><body>${(list?.items ?? []).map(i => i.title).join("\n")}</body></html>`);
        return;
      }

      res.writeHead(404);
      res.end("not found");
    });
  });

  return new Promise(resolve => {
    server.listen(0, "127.0.0.1", () => {
      serverOrigin = `http://127.0.0.1:${server.address().port}`;
      resolve({ server, endpoint: `${serverOrigin}/mcp` });
    });
  });
}

test("verify-local-todero rejects invalid URLs and bare query/hash/userinfo with exit 2 and supports --help", () => {
  const help = runVerifier(["--help"]);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /^Usage:/);

  for (const bad of [
    [],
    ["not-a-url"],
    [""],
    ["http://127.0.0.1:3301/mcp?"],
    ["http://127.0.0.1:3301/mcp#"],
    ["http://:@127.0.0.1:3301/mcp"],
    ["http://[::1]:3301/mcp?"],
    ["http://127.0.0.1:3301/mcp/"],
    ["http://localhost:3301/mcp"],
    ["http://127.0.0.1:3301/mcp", "extra"],
  ]) {
    const res = runVerifier(bad);
    assert.equal(res.status, 2, `Expected exit 2 for ${JSON.stringify(bad)}, got ${res.status}: ${res.stderr}`);
    assert.match(res.stderr, /^Usage:/);
    assert.ok(!res.stderr.includes("TypeError"), "must not dump stack trace");
  }
});

test("verify-local-todero accepts relative Location, enforces HTTP 200 on updated page, and redacts secrets on failure", async t => {
  // 1. Happy path with relative Location redirect, single-quoted CSRF input, and malformed Set-Cookie header.
  const okMock = await startMockTodero({ relativeLocation: true });
  t.after(() => okMock.server.close());
  const okRun = await runVerifierAsync([okMock.endpoint]);
  assert.equal(okRun.status, 0, okRun.stderr);
  assert.match(okRun.stdout, /Verified two-way Todero/);

  // 2. Non-200 status on updated shared wishlist page must fail even if body contains the item text.
  const badPageMock = await startMockTodero({ failUpdatedPage: true });
  t.after(() => badPageMock.server.close());
  const badPageRun = await runVerifierAsync([badPageMock.endpoint]);
  assert.equal(badPageRun.status, 1);

  // 3. Failure on bad redirect URL must not leak private /mcp/open#<token> secrets and must clean up temp dir.
  const beforeTmp = new Set(fs.readdirSync(os.tmpdir()).filter(n => n.startsWith("shopping-todero-e2e-")));
  const secret = "LEAK_TEST_OWNER_SECRET_999";
  const leakMock = await startMockTodero({ badOwnerRedirectSecret: secret });
  t.after(() => leakMock.server.close());
  const leakRun = await runVerifierAsync([leakMock.endpoint]);
  assert.equal(leakRun.status, 1);
  assert.ok(!(leakRun.stdout + leakRun.stderr).includes(secret), "private token must never leak to output");
  assert.ok(!leakRun.stderr.includes("AssertionError"), "must print concise error message, not raw stack trace");
  const afterTmp = fs.readdirSync(os.tmpdir()).filter(n => n.startsWith("shopping-todero-e2e-") && !beforeTmp.has(n));
  assert.deepEqual(afterTmp, [], "temp directory must be cleaned up on failure");
});
