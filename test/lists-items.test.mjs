import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { makeTempDir, runCli, runSqliteChild } from "./helpers.mjs";

function freshDb() {
  const dir = makeTempDir();
  return path.join(dir, "s.sqlite3");
}

test("minimal capture lands in Wants and persists across processes", () => {
  const db = freshDb();
  const add = runCli(["item", "add", "headphones"], { db });
  assert.equal(add.status, 0, add.stdout);
  const item = add.json.data.item;
  assert.equal(item.list_name, "Wants");
  assert.equal(item.status, "active");
  assert.equal(item.kind, "need");
  assert.equal(item.quantity, 1);
  assert.equal(item.budget, null);
  assert.deepEqual(item.requirements, { must: [], prefer: [], avoid: [] });
  assert.equal(item.id.length, 26);
  const list = runCli(["item", "list"], { db });
  assert.equal(list.json.data.items.length, 1);
  assert.equal(list.json.data.items[0].id, item.id);
  // Saving creates no watch/reserved side effects: export reserved arrays stay empty.
  const exp = runCli(["export"], { db });
  for (const t of ["watches", "candidate_offers", "decisions"]) assert.deepEqual(exp.json.data.data[t], []);
});

test("multi-spawn minting yields distinct ULIDs (F3)", () => {
  const db = freshDb();
  const ids = new Set();
  for (let i = 0; i < 6; i++) {
    const r = runCli(["item", "add", `thing-${i}`], { db });
    assert.equal(r.status, 0, r.stdout);
    ids.add(r.json.data.item.id);
  }
  assert.equal(ids.size, 6);
});

test("capture variants round-trip every field", () => {
  const db = freshDb();
  const specific = runCli(["item", "add", "Sony headphones", "--kind", "specific", "--model", "WH-1000XM5", "--variant", "black", "--link", "https://example.invalid/x"], { db });
  assert.equal(specific.status, 0, specific.stdout);
  let shown = runCli(["item", "show", specific.json.data.item.id], { db }).json.data.item;
  assert.equal(shown.kind, "specific");
  assert.equal(shown.model, "WH-1000XM5");
  assert.equal(shown.variant, "black");
  assert.equal(shown.link, "https://example.invalid/x");

  const gift = runCli(["item", "add", "birthday present", "--recipient", "Alex", "--budget-amount", "70", "--budget-currency", "gbp"], { db });
  assert.equal(gift.status, 0, gift.stdout);
  shown = runCli(["item", "show", gift.json.data.item.id], { db }).json.data.item;
  assert.equal(shown.recipient, "Alex");
  assert.deepEqual(shown.budget, { amount: "70.00", currency: "GBP", kind: "target" });

  const gift2 = runCli(["item", "add", "firm gift", "--budget-amount", "25", "--budget-currency", "GBP", "--budget-kind", "firm_max"], { db });
  assert.equal(runCli(["item", "show", gift2.json.data.item.id], { db }).json.data.item.budget.kind, "firm_max");

  const need = runCli(["item", "add", "espresso machine", "--category", "kitchen", "--must", "compact", "--must", "15 bar", "--prefer", "steel", "--avoid", "pods"], { db });
  shown = runCli(["item", "show", need.json.data.item.id], { db }).json.data.item;
  assert.equal(shown.category, "kitchen");
  assert.deepEqual(shown.requirements, { must: ["compact", "15 bar"], prefer: ["steel"], avoid: ["pods"] });
});

test("lists: create uniqueness, rename by name and ULID, default rename keeps capture", () => {
  const db = freshDb();
  assert.equal(runCli(["list", "create", "Gifts"], { db }).status, 0);
  const dup = runCli(["list", "create", "gifts"], { db });
  assert.equal(dup.status, 5);
  assert.equal(dup.json.error.code, "name_exists");
  assert.equal(runCli(["list", "create", "GIFTS"], { db }).status, 5);
  assert.equal(runCli(["list", "rename", "gifts", "--name", "Presents"], { db }).status, 0);
  const lists = runCli(["list", "list"], { db }).json.data.lists;
  const presents = lists.find((l) => l.name === "Presents");
  assert.equal(runCli(["list", "rename", presents.id, "--name", "Gifts"], { db }).status, 0);
  assert.equal(runCli(["list", "create", "Other"], { db }).status, 0);
  assert.equal(runCli(["list", "rename", "Other", "--name", "gifts"], { db }).status, 5);
  // rename default; capture still lands there
  assert.equal(runCli(["list", "rename", "Wants", "--name", "My Wants"], { db }).status, 0);
  const add = runCli(["item", "add", "post-rename"], { db });
  assert.equal(add.json.data.item.list_name, "My Wants");
});

test("edit: fields, kind, requirement replace, clears, contradictions and invalid values write nothing", () => {
  const db = freshDb();
  const add = runCli(["item", "add", "kettle", "--must", "fast", "--prefer", "quiet", "--notes", "old note"], { db });
  const id = add.json.data.item.id;
  assert.equal(runCli(["item", "edit", id, "--kind", "specific", "--model", "K-200", "--priority", "high"], { db }).status, 0);
  assert.equal(runCli(["item", "edit", id, "--must", "very fast"], { db }).status, 0);
  let item = runCli(["item", "show", id], { db }).json.data.item;
  assert.equal(item.kind, "specific");
  assert.equal(item.model, "K-200");
  assert.deepEqual(item.requirements.must, ["very fast"]);
  assert.deepEqual(item.requirements.prefer, ["quiet"]);
  assert.equal(runCli(["item", "edit", id, "--clear-notes", "--clear-model"], { db }).status, 0);
  item = runCli(["item", "show", id], { db }).json.data.item;
  assert.equal(item.notes, null);
  assert.equal(item.model, null);
  const before = JSON.stringify(runCli(["item", "show", id], { db }).json.data.item);
  assert.equal(runCli(["item", "edit", id, "--shortlist", "--unshortlist"], { db }).status, 2);
  assert.equal(runCli(["item", "edit", id, "--priority", "urgent"], { db }).status, 2);
  assert.equal(runCli(["item", "edit", id, "--budget-amount", "10", "--budget-currency", "GB"], { db }).status, 2);
  assert.equal(runCli(["item", "edit", id, "--quantity", "0"], { db }).status, 2);
  assert.equal(runCli(["item", "edit", id, "--budget-amount", "1.234", "--budget-currency", "GBP"], { db }).status, 2);
  const after = JSON.stringify(runCli(["item", "show", id], { db }).json.data.item);
  assert.equal(after, before);
});

test("budget edges: pair required, zero allowed, normalization, negatives rejected", () => {
  const db = freshDb();
  assert.equal(runCli(["item", "add", "a", "--budget-amount", "10"], { db }).status, 2);
  assert.equal(runCli(["item", "add", "a", "--budget-currency", "GBP"], { db }).status, 2);
  const zero = runCli(["item", "add", "zero-budget", "--budget-amount", "0", "--budget-currency", "GBP"], { db });
  assert.equal(zero.status, 0, zero.stdout);
  assert.equal(zero.json.data.item.budget.amount, "0.00");
  const half = runCli(["item", "add", "half", "--budget-amount", "70.5", "--budget-currency", "GBP"], { db });
  assert.equal(half.json.data.item.budget.amount, "70.50");
  assert.equal(runCli(["item", "add", "neg", "--budget-amount", "-5", "--budget-currency", "GBP"], { db }).status, 2);
  assert.equal(runCli(["item", "add", "  "], { db }).status, 2);
});

test("partial budget/purchase edits do not overwrite a concurrent commit (re-read inside write txn)", () => {
  const db = freshDb();
  const r = runSqliteChild("partial-merge-race", { db });
  assert.equal(r.json?.ok, true, `${r.stdout} ${r.stderr}`);
  // Kind-only budget edit keeps the concurrently committed amount.
  assert.deepEqual(r.json.budget, { amount: "20.00", currency: "GBP", kind: "firm_max" });
  // Where-only repeat purchase keeps the concurrently committed price.
  assert.equal(r.json.purchase.amount, "20.00");
  assert.equal(r.json.purchase.currency, "EUR");
  assert.equal(r.json.purchase.where, "shop-b");
});

test("ordering and filters: priority then created, purchased excluded by default", () => {
  const db = freshDb();
  runCli(["item", "add", "low-one", "--priority", "low"], { db });
  runCli(["item", "add", "high-one", "--priority", "high"], { db });
  runCli(["item", "add", "med-one"], { db });
  runCli(["item", "purchase", "high-one"], { db });
  const outstanding = runCli(["item", "list"], { db }).json.data.items.map((i) => i.title);
  assert.deepEqual(outstanding, ["med-one", "low-one"]);
  const all = runCli(["item", "list", "--status", "all"], { db }).json.data.items.map((i) => i.title);
  assert.deepEqual(all, ["high-one", "med-one", "low-one"]);
  const purchased = runCli(["item", "list", "--status", "purchased"], { db }).json.data.items.map((i) => i.title);
  assert.deepEqual(purchased, ["high-one"]);
});
