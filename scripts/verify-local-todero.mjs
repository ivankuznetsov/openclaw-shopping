#!/usr/bin/env node
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const usage = "Usage: node scripts/verify-local-todero.mjs http://127.0.0.1:PORT/mcp";
const root = fileURLToPath(new URL("../", import.meta.url));
const endpoint = new URL(process.argv[2] ?? "about:blank");
if (process.argv.length !== 3 || !["127.0.0.1", "[::1]"].includes(endpoint.hostname) ||
    !["http:", "https:"].includes(endpoint.protocol) || endpoint.pathname !== "/mcp" ||
    endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
  console.error(usage);
  process.exit(2);
}

const dir = mkdtempSync(join(tmpdir(), "shopping-todero-e2e-"));
const env = {
  PATH: process.env.PATH, HOME: dir, XDG_STATE_HOME: join(dir, "state"), XDG_DATA_HOME: join(dir, "data"),
  OPENCLAW_SHOPPING_DB: join(dir, "shopping.sqlite"), OPENCLAW_SHOPPING_TODERO_MCP_URL: endpoint.href,
};
function cli(script, ...args) {
  return JSON.parse(execFileSync(process.execPath, [join(root, script), ...args], {env, encoding:"utf8", timeout:60_000}));
}
function wants(...args) {
  assert.equal(cli("bin/wants.mjs", ...args).ok, true);
}
function tap(message, label) {
  const button = message.presentation.blocks.flatMap(block => block.buttons ?? []).find(button => button.label === label);
  assert.ok(button, `Missing ${label} button`);
  return cli("bin/shopping-card.mjs", "tap", button.action.value);
}
function sameOrigin(value) {
  const url = new URL(value);
  assert.ok(url.origin === endpoint.origin && !url.username && !url.password, "Unexpected link origin");
  return url;
}

async function verify() {
  const wish = "Orange Rhodia pocket notebook";
  const groceries = "Oat milk";
  const listTypes = {Wishlist:"wishlist", "Shopping list":"shopping"};
  for (const name of Object.keys(listTypes)) wants("list", "create", name);
  wants("item", "add", wish, "--list", "Wishlist", "--notes", "Anniversary surprise", "--link", "https://example.invalid/private_checkout");
  wants("item", "add", "Invisible pen", "--list", "Wishlist");
  wants("item", "archive", "Invisible pen");
  wants("item", "add", groceries, "--list", "Shopping list");

  const receipts = {};
  for (const [name, kind] of Object.entries(listTypes)) {
    const view = cli("scripts/shopping-list.mjs", "view", kind).messages.at(-1);
    const share = tap(view, "Share");
    assert.deepEqual(share, {action:"share", list:name});
    const preview = cli("scripts/shopping-list.mjs", share.action, listTypes[share.list]);
    assert.equal(preview.messages[0].message, `My ${name.toLowerCase()}\n• ${kind === "wishlist" ? wish : groceries}`);
    const action = tap(view, kind === "wishlist" ? "Share to Todero" : "Save to Todero");
    assert.deepEqual(action, {action:"todero", list:name});
    const save = () => cli("scripts/todero-list.mjs", listTypes[action.list]);
    const first = save();
    const repeat = save();
    assert.equal(repeat.ok, true);
    assert.equal(repeat.list_type, kind);
    assert.ok(first.ok && Number.isSafeInteger(first.list_id) && first.list_id === repeat.list_id,
      "Repeating the tap must reuse the saved list");
    receipts[kind] = repeat;
  }
  const publicUrl = sameOrigin(receipts.wishlist.share_url);
  assert.ok(publicUrl.pathname.startsWith("/lists/shared/"));
  const publicPage = await fetch(publicUrl, {redirect:"manual", signal:AbortSignal.timeout(10_000)});
  assert.equal(publicPage.status, 200);
  const html = await publicPage.text();
  assert.ok(html.includes(wish) && html.includes("gift_reservations"), "Signed-out wishlist or gift controls missing");
  for (const privateText of [groceries, "Anniversary surprise", "private_checkout", "Invisible pen", "/mcp/open"]) {
    assert.ok(!html.includes(privateText), "Private data appeared on the shared page");
  }

  assert.ok(!receipts.shopping.share_url, "Shopping lists must remain private");
  const ownerUrl = sameOrigin(receipts.shopping.owner_url);
  assert.equal(ownerUrl.pathname, "/mcp/open");
  assert.ok(ownerUrl.hash.length > 1);
  const landing = await fetch(ownerUrl, {redirect:"manual", signal:AbortSignal.timeout(10_000)});
  assert.equal(landing.status, 200);
  const form = await landing.text();
  assert.ok(!form.includes(groceries) && !form.includes(ownerUrl.hash.slice(1)),
    "A link preview must not reveal the list or sign anyone in");
  assert.ok(form.includes("/mcp/open") && form.includes("Open my list"), "Owner handoff form missing");

  const csrfInput = form.match(/<input\b[^>]*\bname="authenticity_token"[^>]*>/u);
  const csrfToken = csrfInput?.[0].match(/\bvalue="([^"]+)"/u)?.[1];
  assert.ok(csrfToken, "Owner form is missing its CSRF token");
  const cookies = new Map();
  function readCookies(response) {
    for (const value of response.headers.getSetCookie()) {
      const pair = value.split(";", 1)[0];
      const separator = pair.indexOf("=");
      cookies.set(pair.slice(0, separator), pair);
    }
  }
  readCookies(landing);
  const enter = await fetch(new URL("/mcp/open", endpoint), {
    method:"POST", redirect:"manual", signal:AbortSignal.timeout(10_000),
    headers:{Cookie:[...cookies.values()].join("; "), Origin:endpoint.origin},
    body:new URLSearchParams({authenticity_token:csrfToken, token:ownerUrl.hash.slice(1)}),
  });
  assert.equal(enter.status, 303);
  readCookies(enter);
  const destination = sameOrigin(enter.headers.get("location"));
  assert.equal(destination.pathname, "/tasks");
  assert.equal(destination.searchParams.get("list_id"), String(receipts.shopping.list_id));
  const guest = await fetch(destination, {redirect:"manual", signal:AbortSignal.timeout(10_000)});
  assert.ok(!(await guest.text()).includes(groceries), "A signed-out visitor read the private shopping list");
  const owned = await fetch(destination, {
    headers:{Cookie:[...cookies.values()].join("; ")}, redirect:"manual", signal:AbortSignal.timeout(10_000),
  });
  assert.equal(owned.status, 200);
  assert.ok((await owned.text()).includes(groceries), "The owner could not read the saved shopping item");

  console.log("Verified local Share, opt-in Todero callbacks, free-account wishlist sharing, private shopping-list owner access, and duplicate-tap handling.");
}

try {
  await verify();
} finally {
  rmSync(dir, {recursive:true, force:true});
}
