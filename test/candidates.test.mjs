import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { makeTempDir, runCli, runSqliteChild } from "./helpers.mjs";

function freshDb() {
  return path.join(makeTempDir(), "s.sqlite3");
}

function seedItem(db, title = "headphones") {
  const r = runCli(["item", "add", title], { db });
  assert.equal(r.status, 0, r.stdout);
  return r.json.data.item;
}

const CHECKED = "2026-11-05T10:00:00Z";
function addCandidate(db, itemRef, extra = []) {
  return runCli([
    "candidate", "add", itemRef,
    "--seller", "Shop A", "--link", "https://example.invalid/a",
    "--checked-at", CHECKED, "--evidence", "Shop A listing|https://example.invalid/a",
    ...extra,
  ], { db });
}

test("happy path: create returns full view; list and show round-trip", () => {
  const db = freshDb();
  const item = seedItem(db);
  const r = addCandidate(db, item.id, [
    "--title", "Offer A", "--model", "XM5", "--variant", "black", "--condition", "new",
    "--price-amount", "19.99", "--price-currency", "GBP",
    "--delivery-amount", "0.01", "--delivery-currency", "GBP",
    "--availability", "in_stock", "--pro", "quiet", "--con", "heavy", "--unknown", "warranty length",
  ]);
  assert.equal(r.status, 0, r.stdout);
  assert.equal(r.json.data.created, true);
  const c = r.json.data.candidate;
  assert.deepEqual(Object.keys(c), ["id", "item_id", "title", "model", "variant", "condition", "seller", "link", "price", "delivery", "delivered_total", "availability", "pros", "cons", "unknowns", "evidence", "notes", "checked_at", "current_observation_id", "purchase_flow_status", "purchase_flow_reason", "purchase_flow_checked_at", "archived", "history", "created_at", "updated_at"]);
  assert.equal(c.item_id, item.id);
  assert.deepEqual(c.price, { amount: "19.99", currency: "GBP" });
  assert.deepEqual(c.delivery, { amount: "0.01", currency: "GBP" });
  assert.deepEqual(c.delivered_total, { amount: "20.00", currency: "GBP" });
  assert.deepEqual(c.pros, ["quiet"]);
  assert.deepEqual(c.cons, ["heavy"]);
  assert.deepEqual(c.unknowns, ["warranty length"]);
  assert.deepEqual(c.evidence, [{ label: "Shop A listing", url: "https://example.invalid/a" }]);
  assert.equal(c.checked_at, "2026-11-05T10:00:00.000Z");
  assert.equal(c.archived, false);
  assert.deepEqual(c.history, []);
  const list = runCli(["candidate", "list", item.id], { db });
  assert.equal(list.json.data.candidates.length, 1);
  assert.deepEqual(list.json.data.candidates[0], c);
  const show = runCli(["candidate", "show", c.id], { db });
  assert.deepEqual(show.json.data.candidate, c);
});

test("refusals persist nothing", () => {
  const db = freshDb();
  const item = seedItem(db);
  const base = ["candidate", "add", item.id, "--seller", "S", "--link", "https://example.invalid/x", "--checked-at", CHECKED, "--evidence", "https://example.invalid/x"];
  const without = (flag) => {
    const args = [...base];
    const i = args.indexOf(flag);
    args.splice(i, 2);
    return args;
  };
  assert.equal(runCli(without("--seller"), { db }).status, 2);
  assert.equal(runCli(without("--link"), { db }).status, 2);
  assert.equal(runCli(without("--checked-at"), { db }).status, 2);
  const noEvidence = [...base];
  noEvidence.splice(noEvidence.indexOf("--evidence"), 2);
  assert.equal(runCli(noEvidence, { db }).status, 2);
  for (const bad of ["2026-11-05", "2026-11-05T10:00:00", "Nov 5 2026", "2026-02-30T10:00:00Z"]) {
    const args = [...base];
    args[args.indexOf("--checked-at") + 1] = bad;
    const r = runCli(args, { db });
    assert.equal(r.status, 2, `${bad}: ${r.stdout}`);
  }
  assert.equal(runCli([...base, "--condition", "mint"], { db }).status, 2);
  assert.equal(runCli([...base, "--availability", "maybe"], { db }).status, 2);
  assert.equal(runCli([...base, "--price-amount", "10"], { db }).status, 2);
  assert.equal(runCli([...base, "--price-currency", "GBP"], { db }).status, 2);
  assert.equal(runCli([...base, "--delivery-amount", "1"], { db }).status, 2);
  assert.equal(runCli([...base, "--delivery-currency", "GBP"], { db }).status, 2);
  const missing = runCli(["candidate", "add", "no-such-item-xyz", "--seller", "S", "--link", "L", "--checked-at", CHECKED, "--evidence", "L"], { db });
  assert.equal(missing.status, 3);
  assert.deepEqual(runCli(["candidate", "list", item.id], { db }).json.data.candidates, []);
});

test("offset checked-at canonicalizes to Z; bare evidence URL gets label = URL", () => {
  const db = freshDb();
  const item = seedItem(db);
  const r = runCli(["candidate", "add", item.id, "--seller", "S", "--link", "https://example.invalid/y",
    "--checked-at", "2026-11-05T10:00:00+02:00", "--evidence", "https://example.invalid/y"], { db });
  assert.equal(r.status, 0, r.stdout);
  assert.equal(r.json.data.candidate.checked_at, "2026-11-05T08:00:00.000Z");
  assert.deepEqual(r.json.data.candidate.evidence, [{ label: "https://example.invalid/y", url: "https://example.invalid/y" }]);
});

test("minimal candidate gets all six canonical unknowns and null money", () => {
  const db = freshDb();
  const item = seedItem(db);
  const r = addCandidate(db, item.id);
  assert.equal(r.status, 0, r.stdout);
  const c = r.json.data.candidate;
  assert.equal(c.condition, "unknown");
  assert.equal(c.availability, "unknown");
  assert.equal(c.price, null);
  assert.equal(c.delivery, null);
  assert.equal(c.delivered_total, null);
  assert.deepEqual(c.unknowns, [
    "price not confirmed", "delivery cost not confirmed", "availability not confirmed",
    "exact model not confirmed", "exact variant not confirmed", "condition not confirmed",
  ]);
});

test("auto-unknown lifecycle through edit; delivered total currency rules", () => {
  const db = freshDb();
  const item = seedItem(db);
  const c = addCandidate(db, item.id, ["--unknown", "custom"]).json.data.candidate;
  assert.ok(c.unknowns[0] === "custom");
  const priced = runCli(["candidate", "edit", c.id, "--price-amount", "10", "--price-currency", "GBP",
    "--delivery-amount", "2", "--delivery-currency", "EUR"], { db });
  assert.equal(priced.status, 0, priced.stdout);
  const pc = priced.json.data.candidate;
  assert.equal(pc.delivered_total, null, "different currencies never total");
  assert.ok(!pc.unknowns.includes("price not confirmed"));
  assert.ok(!pc.unknowns.includes("delivery cost not confirmed"));
  assert.ok(pc.unknowns.includes("custom"));
  const cleared = runCli(["candidate", "edit", c.id, "--clear-price", "--clear-delivery"], { db }).json.data.candidate;
  assert.equal(cleared.price, null);
  assert.equal(cleared.delivery, null);
  assert.ok(cleared.unknowns.includes("price not confirmed"));
  assert.ok(cleared.unknowns.includes("delivery cost not confirmed"));
  assert.ok(cleared.unknowns.includes("custom"));
});

test("re-record updates in place with history; variant or seller change creates new", () => {
  const db = freshDb();
  const item = seedItem(db);
  const first = addCandidate(db, item.id, ["--price-amount", "50", "--price-currency", "GBP"]).json.data.candidate;
  const again = addCandidate(db, item.id, ["--price-amount", "45", "--price-currency", "GBP"]);
  assert.equal(again.json.data.created, false);
  assert.equal(again.json.data.candidate.id, first.id);
  assert.deepEqual(again.json.data.candidate.price, { amount: "45.00", currency: "GBP" });
  assert.deepEqual(again.json.data.candidate.history, [
    { price: { amount: "50.00", currency: "GBP" }, delivery: null, checked_at: "2026-11-05T10:00:00.000Z" },
  ]);
  assert.equal(runCli(["candidate", "list", item.id], { db }).json.data.candidates.length, 1);
  const variant = addCandidate(db, item.id, ["--variant", "blue"]);
  assert.equal(variant.json.data.created, true);
  const otherSeller = runCli(["candidate", "add", item.id, "--seller", "Shop B", "--link", "https://example.invalid/a",
    "--checked-at", CHECKED, "--evidence", "https://example.invalid/a"], { db });
  assert.equal(otherSeller.json.data.created, true);
  assert.equal(runCli(["candidate", "list", item.id], { db }).json.data.candidates.length, 3);
});

test("re-record volatile reset: omitted price becomes unknown, edit omission patches", () => {
  const db = freshDb();
  const item = seedItem(db);
  const first = addCandidate(db, item.id, [
    "--price-amount", "50", "--price-currency", "GBP",
    "--delivery-amount", "5", "--delivery-currency", "GBP", "--availability", "in_stock",
  ]).json.data.candidate;
  assert.deepEqual(first.delivered_total, { amount: "55.00", currency: "GBP" });
  const reset = addCandidate(db, item.id).json.data.candidate;
  assert.equal(reset.price, null);
  assert.equal(reset.delivery, null);
  assert.equal(reset.delivered_total, null);
  assert.equal(reset.availability, "unknown");
  for (const t of ["price not confirmed", "delivery cost not confirmed", "availability not confirmed"]) {
    assert.ok(reset.unknowns.includes(t), t);
  }
  assert.deepEqual(reset.history[0].price, { amount: "50.00", currency: "GBP" });
  // Edit contrast: restore money, then a notes-only edit leaves it untouched.
  runCli(["candidate", "edit", first.id, "--price-amount", "60", "--price-currency", "GBP"], { db });
  const noted = runCli(["candidate", "edit", first.id, "--notes", "checked the page again"], { db }).json.data.candidate;
  assert.deepEqual(noted.price, { amount: "60.00", currency: "GBP" });
});

test("archived match: re-record keeps ID, stays archived, warns", () => {
  const db = freshDb();
  const item = seedItem(db);
  const c = addCandidate(db, item.id).json.data.candidate;
  assert.equal(runCli(["candidate", "archive", c.id], { db }).json.data.changed, true);
  const again = addCandidate(db, item.id, ["--price-amount", "9", "--price-currency", "GBP"]);
  assert.equal(again.json.data.created, false);
  assert.equal(again.json.data.candidate.id, c.id);
  assert.equal(again.json.data.candidate.archived, true);
  assert.ok((again.json.warnings || []).some((w) => w.code === "archived_match"), JSON.stringify(again.json));
  assert.equal(runCli(["candidate", "list", item.id], { db }).json.data.candidates.length, 0);
  const incl = runCli(["candidate", "list", item.id, "--include-archived"], { db }).json.data.candidates;
  assert.equal(incl.length, 1);
  const un = runCli(["candidate", "unarchive", c.id], { db });
  assert.equal(un.json.data.candidate.id, c.id);
  assert.equal(runCli(["candidate", "list", item.id], { db }).json.data.candidates.length, 1);
  assert.equal(runCli(["candidate", "archive", c.id], { db }).json.data.changed, true);
  assert.equal(runCli(["candidate", "archive", c.id], { db }).json.data.changed, false);
});

test("edit replace semantics, contradictions, and identity collision", () => {
  const db = freshDb();
  const item = seedItem(db);
  const a = addCandidate(db, item.id, ["--pro", "p1", "--con", "c1"]).json.data.candidate;
  const b = runCli(["candidate", "add", item.id, "--seller", "Shop B", "--link", "https://example.invalid/b",
    "--checked-at", CHECKED, "--evidence", "https://example.invalid/b"], { db }).json.data.candidate;
  const edited = runCli(["candidate", "edit", a.id, "--pro", "p2"], { db }).json.data.candidate;
  assert.deepEqual(edited.pros, ["p2"]);
  assert.deepEqual(edited.cons, ["c1"]);
  assert.equal(runCli(["candidate", "edit", a.id, "--title", "T", "--clear-title"], { db }).status, 2);
  assert.equal(runCli(["candidate", "edit", a.id, "--clear-price", "--price-amount", "1"], { db }).status, 2);
  const collide = runCli(["candidate", "edit", b.id, "--seller", "shop a", "--link", "https://example.invalid/a"], { db });
  assert.equal(collide.status, 2, collide.stdout);
  assert.ok(collide.json.error.message.includes(a.id), collide.json.error.message);
  assert.equal(runCli(["candidate", "show", b.id], { db }).json.data.candidate.seller, "Shop B");
  assert.equal(runCli(["candidate", "edit", a.id, "--notes", "own tuple kept"], { db }).status, 0);
  assert.equal(runCli(["candidate", "show", "not-a-ulid"], { db }).status, 3);
});

test("blank --model/--variant are stored as null with canonical unknowns (add and edit)", () => {
  const db = freshDb();
  const item = seedItem(db);
  const r = addCandidate(db, item.id, ["--model", "", "--variant", "  "]);
  assert.equal(r.status, 0, r.stdout);
  const c = r.json.data.candidate;
  assert.equal(c.model, null);
  assert.equal(c.variant, null);
  assert.ok(c.unknowns.includes("exact model not confirmed"));
  assert.ok(c.unknowns.includes("exact variant not confirmed"));
  const withModel = runCli(["candidate", "edit", c.id, "--model", "XM5"], { db }).json.data.candidate;
  assert.equal(withModel.model, "XM5");
  assert.ok(!withModel.unknowns.includes("exact model not confirmed"));
  const blanked = runCli(["candidate", "edit", c.id, "--model", " "], { db }).json.data.candidate;
  assert.equal(blanked.model, null);
  assert.ok(blanked.unknowns.includes("exact model not confirmed"));
});

test("re-record changing the model recomputes the chosen candidate", () => {
  const db = freshDb();
  const item = seedItem(db);
  const c = addCandidate(db, item.id, ["--model", "ModelX"]).json.data.candidate;
  assert.equal(runCli(["decision", "add", item.id, "--decision", "accepted", "--candidate", c.id], { db }).status, 0);
  assert.equal(runCli(["item", "show", item.id], { db }).json.data.item.chosen_candidate_id, c.id);
  assert.equal(runCli(["decision", "add", item.id, "--decision", "rejected", "--scope", "product", "--model", "ModelY", "--reason", "not that one"], { db }).status, 0);
  const again = addCandidate(db, item.id, ["--model", "ModelY"]);
  assert.equal(again.status, 0, again.stdout);
  assert.equal(again.json.data.created, false);
  assert.equal(again.json.data.candidate.model, "ModelY");
  // The accepted offer is now under a standing product rejection.
  assert.equal(runCli(["item", "show", item.id], { db }).json.data.item.chosen_candidate_id, null);
  assert.equal(runCli(["export"], { db }).status, 0, "export stays consistent with decisions");
});

test("re-record of a legacy candidate with unknown checked_at requires repair, invents nothing", () => {
  const db = freshDb();
  const item = seedItem(db);
  const legacyId = "01ARZ3NDEKTSV4RRFFQ69G5FB1";
  const ins = runSqliteChild("insert-reserved", {
    db, table: "candidate_offers",
    row: {
      id: legacyId, item_id: item.id, title: null, model: null, variant: null,
      condition: "unknown", seller: "Shop A", link: "https://example.invalid/a",
      price_amount: "50.00", price_currency: "GBP",
      delivery_amount: null, delivery_currency: null, availability: "unknown", checked_at: null,
      notes: null, archived_at: null,
      created_at: "2026-01-01T00:00:00.000Z", updated_at: "2026-01-01T00:00:00.000Z",
    },
  });
  assert.equal(ins.json.ok, true, JSON.stringify(ins.json));
  const r = addCandidate(db, item.id, ["--price-amount", "45", "--price-currency", "GBP"]);
  assert.equal(r.status, 2, r.stdout);
  assert.equal(r.json.error.code, "invalid_input");
  assert.ok(r.json.error.message.includes("candidate edit --checked-at"), r.json.error.message);
  const shown = runCli(["candidate", "show", legacyId], { db }).json.data.candidate;
  assert.deepEqual(shown.price, { amount: "50.00", currency: "GBP" });
  assert.equal(shown.checked_at, null);
  assert.deepEqual(shown.history, []);
});
