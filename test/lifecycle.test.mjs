import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { makeTempDir, runCli } from "./helpers.mjs";

function freshDb() {
  return path.join(makeTempDir(), "s.sqlite3");
}
function titles(r) {
  return r.json.data.items.map((i) => i.title);
}

test("move between lists by text and ULID; same-list no-op; unknown list leaves item", () => {
  const db = freshDb();
  runCli(["list", "create", "Gifts"], { db });
  const a = runCli(["item", "add", "mug"], { db }).json.data.item;
  const moved = runCli(["item", "move", "mug", "--to", "Gifts"], { db });
  assert.equal(moved.status, 0, moved.stdout);
  assert.equal(moved.json.data.moved, true);
  assert.equal(moved.json.data.item.list_name, "Gifts");
  const noop = runCli(["item", "move", a.id, "--to", "Gifts"], { db });
  assert.equal(noop.status, 0);
  assert.equal(noop.json.data.moved, false);
  const bad = runCli(["item", "move", a.id, "--to", "Nowhere"], { db });
  assert.equal(bad.status, 3);
  assert.equal(runCli(["item", "show", a.id], { db }).json.data.item.list_name, "Gifts");
  const counts = runCli(["list", "list"], { db }).json.data.lists;
  assert.equal(counts.find((l) => l.name === "Gifts").item_count, 1);
  assert.equal(counts.find((l) => l.name === "Wants").item_count, 0);
});

test("archive/reopen of never-purchased preserves fields; idempotent", () => {
  const db = freshDb();
  runCli(["item", "add", "lamp", "--notes", "warm", "--priority", "high"], { db });
  assert.equal(runCli(["item", "archive", "lamp"], { db }).status, 0);
  assert.equal(runCli(["item", "archive", "lamp"], { db }).json.data.changed, false);
  assert.deepEqual(titles(runCli(["item", "list"], { db })), []);
  assert.deepEqual(titles(runCli(["item", "list", "--status", "archived"], { db })), ["lamp"]);
  assert.equal(runCli(["item", "reopen", "lamp"], { db }).status, 0);
  assert.equal(runCli(["item", "reopen", "lamp"], { db }).json.data.changed, false);
  const item = runCli(["item", "show", "lamp"], { db }).json.data.item;
  assert.equal(item.notes, "warm");
  assert.equal(item.priority, "high");
  assert.deepEqual(titles(runCli(["item", "list"], { db })), ["lamp"]);
});

test("purchase full details, defaults, pair rule, re-purchase update", () => {
  const db = freshDb();
  runCli(["item", "add", "headphones"], { db });
  const bad = runCli(["item", "purchase", "headphones", "--price", "10"], { db });
  assert.equal(bad.status, 2);
  assert.equal(runCli(["item", "show", "headphones"], { db }).json.data.item.status, "active");
  const p = runCli(["item", "purchase", "headphones", "--date", "2026-11-01", "--price", "59.99", "--currency", "GBP", "--where", "local shop"], { db });
  assert.equal(p.status, 0, p.stdout);
  assert.deepEqual(p.json.data.item.purchase, { date: "2026-11-01", amount: "59.99", currency: "GBP", where: "local shop" });
  assert.deepEqual(titles(runCli(["item", "list"], { db })), []);
  const p2 = runCli(["item", "purchase", "headphones", "--price", "49.99", "--currency", "GBP"], { db });
  assert.equal(p2.json.data.item.purchase.amount, "49.99");
  runCli(["item", "add", "socks"], { db });
  const p3 = runCli(["item", "purchase", "socks"], { db, env: { OPENCLAW_SHOPPING_NOW: "2026-05-05T10:00:00.000Z" } });
  assert.equal(p3.json.data.item.purchase.date, "2026-05-05");
  assert.equal(p3.json.data.item.purchase.amount, null);
});

test("purchase from archived (F6); reopen clears purchase — direct and via archive (F2)", () => {
  const db = freshDb();
  runCli(["item", "add", "desk"], { db });
  runCli(["item", "archive", "desk"], { db });
  const p = runCli(["item", "purchase", "desk", "--price", "100", "--currency", "GBP"], { db });
  assert.equal(p.status, 0, p.stdout);
  assert.equal(p.json.data.item.status, "purchased");
  assert.deepEqual(titles(runCli(["item", "list", "--status", "archived"], { db })), []);
  // purchase -> archive keeps fields while archived -> reopen clears
  runCli(["item", "archive", "desk"], { db });
  let item = runCli(["item", "show", "desk"], { db }).json.data.item;
  assert.equal(item.status, "archived");
  assert.equal(item.purchase.amount, "100.00");
  runCli(["item", "reopen", "desk"], { db });
  item = runCli(["item", "show", "desk"], { db }).json.data.item;
  assert.equal(item.status, "active");
  assert.equal(item.purchase, null);
  assert.deepEqual(titles(runCli(["item", "list"], { db })), ["desk"]);
  // direct purchase -> reopen
  runCli(["item", "purchase", "desk", "--price", "5", "--currency", "GBP"], { db });
  runCli(["item", "reopen", "desk"], { db });
  item = runCli(["item", "show", "desk"], { db }).json.data.item;
  assert.equal(item.purchase, null);
});

test("remove is permanent; unknown remove is not_found", () => {
  const db = freshDb();
  runCli(["item", "add", "gone"], { db });
  const r = runCli(["item", "remove", "gone"], { db });
  assert.equal(r.status, 0);
  assert.equal(r.json.data.removed, true);
  assert.equal(r.json.data.item.title, "gone");
  assert.equal(runCli(["item", "show", "gone"], { db }).status, 3);
  assert.equal(runCli(["item", "remove", "gone"], { db }).status, 3);
  assert.deepEqual(titles(runCli(["item", "list", "--status", "all"], { db })), []);
});

test("shortlist flag travels with move and is listable", () => {
  const db = freshDb();
  runCli(["list", "create", "Gifts"], { db });
  runCli(["item", "add", "book", "--list", "Gifts"], { db });
  runCli(["item", "add", "pen", "--list", "Gifts"], { db });
  assert.equal(runCli(["item", "edit", "book", "--shortlist"], { db }).status, 0);
  assert.deepEqual(titles(runCli(["item", "list", "--list", "Gifts", "--shortlisted"], { db })), ["book"]);
  runCli(["item", "move", "book", "--to", "Wants"], { db });
  assert.deepEqual(titles(runCli(["item", "list", "--shortlisted"], { db })), ["book"]);
});

test("list delete: refusal, move-items-to, archive-items reassignment, default protection", () => {
  const db = freshDb();
  runCli(["list", "create", "Temp"], { db });
  runCli(["item", "add", "one", "--list", "Temp"], { db });
  runCli(["item", "add", "two", "--list", "Temp"], { db });
  runCli(["item", "purchase", "two"], { db });
  const refused = runCli(["list", "delete", "Temp"], { db });
  assert.equal(refused.status, 5);
  assert.equal(refused.json.error.code, "list_not_empty");
  assert.equal(refused.json.error.details.item_count, 2);
  assert.equal(runCli(["list", "delete", "Wants"], { db }).json.error.code, "default_list");
  // archive-items: active->archived, purchased stays, all to default
  assert.equal(runCli(["list", "delete", "Temp", "--archive-items"], { db }).status, 0);
  const one = runCli(["item", "show", "one"], { db }).json.data.item;
  const two = runCli(["item", "show", "two"], { db }).json.data.item;
  assert.equal(one.status, "archived");
  assert.equal(one.list_name, "Wants");
  assert.equal(two.status, "purchased");
  assert.equal(two.list_name, "Wants");
  // move-items-to
  runCli(["list", "create", "Temp2"], { db });
  runCli(["list", "create", "Dest"], { db });
  runCli(["item", "add", "three", "--list", "Temp2", "--shortlisted"], { db });
  assert.equal(runCli(["list", "delete", "Temp2", "--move-items-to", "Temp2"], { db }).status, 2);
  assert.equal(runCli(["list", "delete", "Temp2", "--move-items-to", "Dest"], { db }).status, 0);
  const three = runCli(["item", "show", "three"], { db }).json.data.item;
  assert.equal(three.list_name, "Dest");
  assert.equal(three.shortlisted, true);
  assert.equal(three.status, "active");
  // empty list deletes fine; default (even conceptually) never
  runCli(["list", "create", "Empty"], { db });
  assert.equal(runCli(["list", "delete", "Empty"], { db }).status, 0);
  assert.equal(runCli(["list", "delete", "Wants"], { db }).status, 5);
});
