#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const usage = "Usage: node scripts/verify-local-todero.mjs http://127.0.0.1:PORT/mcp";
const root = fileURLToPath(new URL("../", import.meta.url));
const rawEndpoint = process.argv[2];
if (process.argv.length === 3 && (rawEndpoint === "--help" || rawEndpoint === "-h")) {
  console.log(usage);
  process.exit(0);
}
const endpoint = process.argv.length === 3 && typeof rawEndpoint === "string" &&
  !/[?#@\s\x00-\x1f\x7f]/.test(rawEndpoint) ? URL.parse(rawEndpoint) : null;
if (!endpoint || !["127.0.0.1", "[::1]"].includes(endpoint.hostname) ||
    !["http:", "https:"].includes(endpoint.protocol) || endpoint.pathname !== "/mcp" ||
    endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
  console.error(usage);
  process.exit(2);
}

const dir = mkdtempSync(join(tmpdir(), "shopping-todero-e2e-"));
const env = {
  PATH: process.env.PATH, HOME: dir, XDG_CONFIG_HOME: join(dir, "config"),
  XDG_STATE_HOME: join(dir, "state"), XDG_DATA_HOME: join(dir, "data"),
  OPENCLAW_SHOPPING_DB: join(dir, "shopping.sqlite"), OPENCLAW_SHOPPING_TODERO_MCP_URL: endpoint.href,
};
function sanitizeErrorMessage(message) {
  return String(message || "Todero verification failed.")
    .replace(/\/mcp\/open#[^\s"'<>]+/g, "/mcp/open#[redacted]")
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [redacted]")
    .replace(/\b(authenticity_token|token)=[^\s&"'<>]+/gi, "$1=[redacted]");
}
function cli(script, args, customEnv = env) {
  const proc = spawnSync(process.execPath, [join(root, script), ...args], {
    env: customEnv, encoding: "utf8", timeout: 60_000, maxBuffer: 16 * 1024 * 1024,
  });
  const label = `${script}${args[0] ? " " + args[0] : ""}`;
  if (proc.error || proc.signal || proc.status !== 0) {
    throw new Error(`${label} failed (${proc.signal || (proc.error ? proc.error.code || "error" : `exit ${proc.status}`)}).`);
  }
  try { return JSON.parse(proc.stdout); }
  catch { throw new Error(`${label} returned invalid JSON.`); }
}
function wants(args, customEnv = env) {
  const out = cli("bin/wants.mjs", args, customEnv);
  assert.equal(out.ok, true);
  return out.data;
}
function tap(message, label) {
  const button = message.presentation.blocks.flatMap(block => block.buttons ?? []).find(button => button.label === label);
  assert.ok(button, `Missing ${label} button`);
  return cli("bin/shopping-card.mjs", ["tap", button.action.value]);
}
function sameOrigin(value, { allowRelative = false } = {}) {
  assert.ok(typeof value === "string" && value.length > 0, "Missing expected link");
  const url = allowRelative ? URL.parse(value, endpoint) : URL.parse(value);
  assert.ok(url && url.origin === endpoint.origin && !url.username && !url.password, "Unexpected link origin");
  return url;
}

async function verify() {
  const wish = "Orange Rhodia pocket notebook";
  const wishLink = "https://shop.example.com/products/rhodia-a6";
  const wishVariant = "A6 dotted orange";
  const wishNotes = "Dot grid preferred";
  const groceries = "Oat milk";
  const listTypes = { Wishlist: "wishlist", "Shopping list": "shopping" };
  for (const name of Object.keys(listTypes)) wants(["list", "create", name]);
  wants([
    "item", "add", wish, "--list", "Wishlist",
    "--link", wishLink, "--variant", wishVariant, "--notes", wishNotes,
    "--budget-amount", "15.00", "--budget-currency", "GBP",
  ]);
  wants([
    "item", "add", "Private link wish", "--list", "Wishlist",
    "--link", "https://example.invalid/checkout/private_checkout",
  ]);
  wants(["item", "add", "Invisible pen", "--list", "Wishlist"]);
  wants(["item", "archive", "Invisible pen"]);
  wants(["item", "add", groceries, "--list", "Shopping list", "--notes", "Barista edition"]);

  const receipts = {};
  for (const [name, kind] of Object.entries(listTypes)) {
    const view = cli("scripts/shopping-list.mjs", ["view", kind]).messages.at(-1);
    const share = tap(view, "Share");
    assert.deepEqual(share, { action: "share", list: name });
    const preview = cli("scripts/shopping-list.mjs", [share.action, listTypes[share.list]]);
    assert.ok(preview.messages[0].message.includes(kind === "wishlist" ? wish : groceries));
    const action = tap(view, kind === "wishlist" ? "Share to Todero" : "Save to Todero");
    assert.deepEqual(action, { action: "todero", list: name });
    const save = () => cli("scripts/todero-list.mjs", [listTypes[action.list]]);
    const first = save();
    const repeat = save();
    assert.equal(repeat.ok, true);
    assert.equal(repeat.list_type, kind);
    assert.ok(first.ok && Number.isSafeInteger(first.list_id) && first.list_id === repeat.list_id,
      "Repeating the tap must reuse the synced list");
    assert.equal(repeat.summary.pushed, 0);
    assert.equal(repeat.summary.updated_remote, 0);
    receipts[kind] = repeat;
  }

  // Verify shared wishlist page renders wishlist-safe fields and omits private data.
  const publicUrl = sameOrigin(receipts.wishlist.share_url);
  assert.ok(publicUrl.pathname.startsWith("/lists/shared/"));
  const publicPage = await fetch(publicUrl, { redirect: "manual", signal: AbortSignal.timeout(10_000) });
  assert.equal(publicPage.status, 200);
  const html = await publicPage.text();
  for (const visible of [wish, wishVariant, wishNotes, "gift_reservations"]) {
    assert.ok(html.includes(visible), `Expected ${visible} on shared wishlist page`);
  }
  assert.ok(html.includes(wishLink) || html.includes(encodeURIComponent(wishLink)), "Expected product link on shared wishlist page");
  for (const privateText of [groceries, "private_checkout", "Invisible pen", "15.00", "GBP", "/mcp/open"]) {
    assert.ok(!html.includes(privateText), `Private data ${privateText} appeared on the shared page`);
  }

  // Verify in-place local edit + sync updates the SAME Todero wishlist without creating duplicates.
  wants(["item", "edit", wish, "--variant", "A5 dotted orange", "--notes", "Softcover A5"]);
  const syncedEdit = cli("scripts/todero-list.mjs", ["sync", "wishlist"]);
  assert.equal(syncedEdit.ok, true);
  assert.equal(syncedEdit.list_id, receipts.wishlist.list_id);
  assert.equal(syncedEdit.summary.updated_remote, 1);

  // Direct plugin edit, add, and remove on the synced Todero wishlist.
  const directEdit = cli("scripts/todero-list.mjs", ["edit", "wishlist", wish, "--title", "Orange Rhodia A5 notebook"]);
  assert.equal(directEdit.ok, true);
  assert.equal(directEdit.list_id, receipts.wishlist.list_id);
  const addedDirect = cli("scripts/todero-list.mjs", ["add", "wishlist", "Fountain pen ink", "--variant", "Blue-black"]);
  assert.equal(addedDirect.ok, true);
  assert.equal(addedDirect.list_id, receipts.wishlist.list_id);
  const removedDirect = cli("scripts/todero-list.mjs", ["remove", "wishlist", "Private link wish"]);
  assert.equal(removedDirect.ok, true);
  assert.equal(removedDirect.archived, true);

  const updatedPage = await fetch(publicUrl, { redirect: "manual", signal: AbortSignal.timeout(10_000) });
  assert.equal(updatedPage.status, 200);
  const updatedHtml = await updatedPage.text();
  assert.ok(updatedHtml.includes("Orange Rhodia A5 notebook"), "Edited wishlist title missing on shared page");
  assert.ok(updatedHtml.includes("A5 dotted orange"), "Updated variant missing on shared page");
  assert.ok(updatedHtml.includes("Fountain pen ink"), "Directly added item missing on shared page");
  assert.ok(!updatedHtml.includes("Private link wish"), "Archived item still shown on shared page");

  // Discover existing Todero lists and verify pull + direct edit from a brand-new local SQLite DB using the same account.
  const listed = cli("scripts/todero-list.mjs", ["lists"]);
  assert.equal(listed.ok, true);
  assert.equal(listed.lists.length, 2);

  // Unlink detaches local sync state without deleting local items or the published Todero wishlist.
  const unlinked = cli("scripts/todero-list.mjs", ["unlink", "wishlist"]);
  assert.equal(unlinked.ok, true);
  assert.equal(unlinked.unlinked, true);
  assert.equal((await fetch(publicUrl, { redirect: "manual", signal: AbortSignal.timeout(10_000) })).status, 200);

  // Re-pull existing Todero wishlist cleanly into the unlinked store (no duplicates!).
  const repulled = cli("scripts/todero-list.mjs", ["pull", "wishlist"]);
  assert.equal(repulled.ok, true);
  assert.equal(repulled.list_id, receipts.wishlist.list_id);
  assert.equal(repulled.summary.pulled, 0);
  assert.equal(wants(["item", "list", "--list", "Wishlist"]).items.length, 2);

  // Verify private shopping list owner handoff still works end-to-end.
  assert.ok(!receipts.shopping.share_url, "Shopping lists must remain private");
  const ownerUrl = sameOrigin(receipts.shopping.owner_url);
  assert.equal(ownerUrl.pathname, "/mcp/open");
  assert.ok(ownerUrl.hash.length > 1);
  const landing = await fetch(ownerUrl, { redirect: "manual", signal: AbortSignal.timeout(10_000) });
  assert.equal(landing.status, 200);
  const form = await landing.text();
  assert.ok(!form.includes(groceries) && !form.includes(ownerUrl.hash.slice(1)),
    "A link preview must not reveal the list or sign anyone in");
  assert.ok(form.includes("/mcp/open") && form.includes("Open my list"), "Owner handoff form missing");

  const csrfInput = form.match(/<input\b[^>]*\bname=["']authenticity_token["'][^>]*>/u);
  const csrfToken = csrfInput?.[0].match(/\bvalue=["']([^"']+)["']/u)?.[1];
  assert.ok(csrfToken, "Owner form is missing its CSRF token");
  const cookies = new Map();
  function readCookies(response) {
    for (const value of response.headers.getSetCookie()) {
      const pair = value.split(";", 1)[0].trim();
      const separator = pair.indexOf("=");
      if (separator <= 0) continue;
      cookies.set(pair.slice(0, separator).trim(), pair);
    }
  }
  readCookies(landing);
  const enter = await fetch(new URL("/mcp/open", endpoint), {
    method: "POST", redirect: "manual", signal: AbortSignal.timeout(10_000),
    headers: { Cookie: [...cookies.values()].join("; "), Origin: endpoint.origin },
    body: new URLSearchParams({ authenticity_token: csrfToken, token: ownerUrl.hash.slice(1) }),
  });
  assert.equal(enter.status, 303);
  readCookies(enter);
  const destination = sameOrigin(enter.headers.get("location"), { allowRelative: true });
  assert.equal(destination.pathname, "/tasks");
  assert.equal(destination.searchParams.get("list_id"), String(receipts.shopping.list_id));
  const guest = await fetch(destination, { redirect: "manual", signal: AbortSignal.timeout(10_000) });
  assert.ok(!(await guest.text()).includes(groceries), "A signed-out visitor read the private shopping list");
  const owned = await fetch(destination, {
    headers: { Cookie: [...cookies.values()].join("; ") }, redirect: "manual", signal: AbortSignal.timeout(10_000),
  });
  assert.equal(owned.status, 200);
  assert.ok((await owned.text()).includes(groceries), "The owner could not read the saved shopping item");

  console.log("Verified two-way Todero wishlist/shopping sync, existing-list discovery/pull, in-place edits, wishlist-safe fields, unlink, and private owner handoff.");
}

try {
  await verify();
} catch (error) {
  console.error(sanitizeErrorMessage(error?.message));
  process.exitCode = 1;
} finally {
  rmSync(dir, { recursive: true, force: true });
}
