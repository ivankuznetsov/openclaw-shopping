import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { makeTempDir, runCli, runSqliteChild } from "./helpers.mjs";

function freshDb() {
  return path.join(makeTempDir(), "s.sqlite3");
}
const CHECKED = "2026-01-01T00:00:00Z";

function addItem(db, title, extra = []) {
  const r = runCli(["item", "add", title, ...extra], { db });
  assert.equal(r.status, 0, r.stdout);
  return r.json.data.item;
}
function addCand(db, itemId, seller, extra = [], opts = {}) {
  const link = opts.link || `https://example.invalid/${encodeURIComponent(seller)}`;
  const r = runCli(["candidate", "add", itemId, "--seller", seller, "--link", link,
    "--checked-at", opts.checkedAt || CHECKED, "--evidence", opts.evidence || link, ...extra],
  { db, env: opts.env });
  assert.equal(r.status, 0, r.stdout);
  return r.json.data.candidate;
}
function compare(db, itemId, opts = {}) {
  const r = runCli(["candidate", "compare", itemId], { db, env: opts.env });
  assert.equal(r.status, 0, r.stdout);
  return r.json.data;
}
function resume(db, itemId) {
  const r = runCli(["item", "resume", itemId], { db });
  assert.equal(r.status, 0, r.stdout);
  return r.json.data;
}
function groupOf(data, currency) {
  return data.groups.find((g) => g.currency === currency);
}
function codes(list) {
  return list.map((w) => w.code);
}

test("firm-max excludes on delivered total; target only warns", () => {
  const db = freshDb();
  const firm = addItem(db, "firm item", ["--budget-amount", "70", "--budget-currency", "GBP", "--budget-kind", "firm_max"]);
  addCand(db, firm.id, "Pricey", ["--price-amount", "65", "--price-currency", "GBP", "--delivery-amount", "15", "--delivery-currency", "GBP"]);
  addCand(db, firm.id, "Cheap", ["--price-amount", "40", "--price-currency", "GBP", "--delivery-amount", "5", "--delivery-currency", "GBP"]);
  let data = compare(db, firm.id);
  assert.equal(data.excluded.length, 1);
  assert.equal(data.excluded[0].candidate.seller, "Pricey");
  assert.deepEqual(codes(data.excluded[0].reasons), ["over_firm_budget"]);
  assert.deepEqual(groupOf(data, "GBP").candidates.map((c) => c.seller), ["Cheap"]);

  const target = addItem(db, "target item", ["--budget-amount", "70", "--budget-currency", "GBP", "--budget-kind", "target"]);
  addCand(db, target.id, "Pricey", ["--price-amount", "80", "--price-currency", "GBP"]);
  data = compare(db, target.id);
  assert.equal(data.excluded.length, 0);
  assert.ok(codes(groupOf(data, "GBP").candidates[0].warnings).includes("over_target_budget"));
});

test("currency grouping by price currency; mismatched delivery is price-only tier", () => {
  const db = freshDb();
  const item = addItem(db, "grouped", ["--budget-amount", "100", "--budget-currency", "GBP", "--budget-kind", "firm_max"]);
  addCand(db, item.id, "EuroShop", ["--price-amount", "10", "--price-currency", "EUR"]);
  addCand(db, item.id, "Mismatch", ["--price-amount", "60", "--price-currency", "GBP", "--delivery-amount", "5", "--delivery-currency", "EUR"]);
  addCand(db, item.id, "Delivered", ["--price-amount", "65", "--price-currency", "GBP", "--delivery-amount", "0", "--delivery-currency", "GBP"]);
  addCand(db, item.id, "Unpriced", ["--delivery-amount", "3", "--delivery-currency", "EUR"]);
  const data = compare(db, item.id);
  assert.deepEqual(data.groups.map((g) => g.currency), ["GBP", "EUR", null]);
  const gbp = groupOf(data, "GBP");
  assert.deepEqual(gbp.candidates.map((c) => c.seller), ["Delivered", "Mismatch"], "delivered tier before price-only tier");
  const mismatch = gbp.candidates[1];
  assert.equal(mismatch.delivered_total, null);
  assert.ok(codes(mismatch.warnings).includes("delivery_currency_differs"));
  assert.ok(!codes(mismatch.warnings).includes("delivery_unknown"));
  assert.equal(data.excluded.length, 0, "mismatched delivery budget-evaluated on price only (60 <= 100)");
  const unpriced = groupOf(data, null).candidates[0];
  assert.equal(unpriced.seller, "Unpriced");
  assert.ok(codes(unpriced.warnings).includes("price_unknown"));
  assert.ok(codes(unpriced.warnings).includes("delivery_currency_differs"));
});

test("ordering: delivered totals ascending, price-only after delivered, checked_at tiebreak", () => {
  const db = freshDb();
  const item = addItem(db, "ordered");
  addCand(db, item.id, "Sixty", ["--price-amount", "60", "--price-currency", "GBP", "--delivery-amount", "0", "--delivery-currency", "GBP"]);
  addCand(db, item.id, "Fifty", ["--price-amount", "50", "--price-currency", "GBP", "--delivery-amount", "0", "--delivery-currency", "GBP"]);
  addCand(db, item.id, "PriceOnlyLow", ["--price-amount", "10", "--price-currency", "GBP"]);
  addCand(db, item.id, "FiftyFresh", ["--price-amount", "50", "--price-currency", "GBP", "--delivery-amount", "0", "--delivery-currency", "GBP"], { checkedAt: "2026-01-02T00:00:00Z" });
  const data = compare(db, item.id);
  const gbp = groupOf(data, "GBP");
  assert.deepEqual(gbp.candidates.map((c) => c.seller), ["FiftyFresh", "Fifty", "Sixty", "PriceOnlyLow"]);
  assert.ok(codes(gbp.candidates[3].warnings).includes("delivery_unknown"));
});

test("compliance demotion: variant, condition, avoid violations; must only warns", () => {
  const db = freshDb();
  const item = addItem(db, "picky", ["--variant", "black", "--condition", "new", "--must", "waterproof", "--avoid", "pods"]);
  addCand(db, item.id, "CompliantPricy", ["--variant", "black", "--condition", "new", "--price-amount", "90", "--price-currency", "GBP", "--delivery-amount", "0", "--delivery-currency", "GBP", "--notes", "waterproof shell"]);
  addCand(db, item.id, "WrongVariant", ["--variant", "white", "--condition", "new", "--price-amount", "10", "--price-currency", "GBP", "--delivery-amount", "0", "--delivery-currency", "GBP"]);
  addCand(db, item.id, "UsedPods", ["--variant", "black", "--condition", "used", "--price-amount", "5", "--price-currency", "GBP", "--delivery-amount", "0", "--delivery-currency", "GBP", "--con", "needs pods weekly"]);
  const data = compare(db, item.id);
  const gbp = groupOf(data, "GBP");
  assert.equal(gbp.candidates[0].seller, "CompliantPricy", "violating candidates rank below compliant ones");
  const wrong = gbp.candidates.find((c) => c.seller === "WrongVariant");
  assert.ok(codes(wrong.violations).includes("variant_mismatch"));
  assert.ok(codes(wrong.warnings).includes("must_unconfirmed"));
  assert.ok(!codes(wrong.violations).includes("must_unconfirmed"));
  const used = gbp.candidates.find((c) => c.seller === "UsedPods");
  assert.ok(codes(used.violations).includes("condition_mismatch"));
  assert.ok(codes(used.violations).includes("avoid_match"));
});

test("rejections exclude and surface in resume; reversals restore; chosen gated", () => {
  const db = freshDb();
  const item = addItem(db, "decision item");
  const a = addCand(db, item.id, "Shop A", ["--model", "XM5"]);
  const b = addCand(db, item.id, "Shop B", ["--model", "Other"]);
  runCli(["decision", "add", item.id, "--decision", "accepted", "--candidate", a.id], { db });
  runCli(["decision", "add", item.id, "--decision", "rejected", "--candidate", b.id, "--reason", "bad returns"], { db });
  let data = compare(db, item.id);
  assert.equal(data.excluded.length, 1);
  assert.equal(data.excluded[0].candidate.seller, "Shop B");
  assert.ok(data.excluded[0].reasons[0].message.includes("bad returns"));
  let res = resume(db, item.id);
  assert.equal(res.chosen_candidate.id, a.id);
  assert.deepEqual(res.live_candidates.map((c) => c.seller), ["Shop A"]);
  assert.equal(res.rejected.length, 1);
  assert.equal(res.rejected[0].scope, "offer");
  assert.equal(res.rejected[0].candidate.seller, "Shop B");
  assert.equal(res.rejected[0].reason, "bad returns");
  assert.equal(res.rejected[0].needs_rereview, false);

  // Product rejection of the chosen model gates chosen in resume.
  runCli(["decision", "add", item.id, "--decision", "rejected", "--scope", "product", "--model", "XM5", "--reason", "recall"], { db });
  res = resume(db, item.id);
  assert.equal(res.chosen_candidate, null);
  assert.deepEqual(res.live_candidates, []);
  assert.ok(res.rejected.some((r) => r.scope === "product" && r.model === "XM5"));
  assert.equal(res.item.shortlisted, true, "shortlist history intact");
  // A candidate recorded after the product rejection is excluded too.
  addCand(db, item.id, "Shop C", ["--model", "XM5"]);
  data = compare(db, item.id);
  assert.ok(data.excluded.some((e) => e.candidate.seller === "Shop C" && codes(e.reasons).includes("product_rejected")));
  // Reversals restore liveness and chosen.
  runCli(["decision", "add", item.id, "--decision", "accepted", "--scope", "product", "--model", "XM5"], { db });
  runCli(["decision", "add", item.id, "--decision", "accepted", "--candidate", b.id], { db });
  res = resume(db, item.id);
  assert.equal(res.chosen_candidate.id, b.id, "newest offer acceptance chooses");
  assert.equal(res.live_candidates.length, 3);
  assert.deepEqual(res.rejected, []);
});

test("sources_checked always present; staleness flips after 7 days; needs_rereview rules", () => {
  const db = freshDb();
  const item = addItem(db, "fresh item");
  let data = compare(db, item.id);
  assert.deepEqual(data.sources_checked, []);
  assert.equal(data.checked_at_oldest, null);
  assert.equal(data.checked_at_newest, null);
  assert.deepEqual(data.groups, []);
  const ev = "Shared source|https://example.invalid/shared";
  const a = addCand(db, item.id, "Shop A", [], { evidence: ev });
  addCand(db, item.id, "Shop B", [], { evidence: ev });
  data = compare(db, item.id);
  assert.deepEqual(data.sources_checked, [{ label: "Shared source", url: "https://example.invalid/shared" }]);
  assert.equal(data.checked_at_oldest, "2026-01-01T00:00:00.000Z");
  const freshEntry = data.groups.flatMap((g) => g.candidates).find((c) => c.seller === "Shop A");
  assert.equal(freshEntry.stale, false);
  const later = compare(db, item.id, { env: { OPENCLAW_SHOPPING_NOW: "2026-01-20T00:00:00.000Z" } });
  const staleEntry = later.groups.flatMap((g) => g.candidates).find((c) => c.seller === "Shop A");
  assert.equal(staleEntry.stale, true);
  // needs_rereview: false at decision time and after a later decision; true after item edit.
  runCli(["decision", "add", item.id, "--decision", "rejected", "--candidate", a.id, "--reason", "no"], { db });
  assert.equal(resume(db, item.id).rejected[0].needs_rereview, false);
  const bId = runCli(["candidate", "list", item.id], { db }).json.data.candidates.find((c) => c.seller === "Shop B").id;
  runCli(["decision", "add", item.id, "--decision", "accepted", "--candidate", bId], { db });
  assert.equal(resume(db, item.id).rejected[0].needs_rereview, false, "a later decision does not flag re-review");
  runCli(["item", "edit", item.id, "--budget-amount", "10", "--budget-currency", "GBP"], { db });
  assert.equal(resume(db, item.id).rejected[0].needs_rereview, true);
});

test("legacy incomplete candidate reads stale with checked_at_unknown; snapshot reads stay coherent", () => {
  const db = freshDb();
  const item = addItem(db, "legacy host", ["--budget-amount", "50", "--budget-currency", "GBP"]);
  const ins = runSqliteChild("insert-reserved", {
    db, table: "candidate_offers",
    row: {
      id: "01ARZ3NDEKTSV4RRFFQ69G5FB9", item_id: item.id, title: null, model: null, variant: null,
      condition: "unknown", seller: null, link: null, price_amount: null, price_currency: null,
      delivery_amount: null, delivery_currency: null, availability: "unknown", checked_at: null,
      notes: null, archived_at: null,
      created_at: "2026-01-01T00:00:00.000Z", updated_at: "2026-01-01T00:00:00.000Z",
    },
  });
  assert.equal(ins.json.ok, true);
  const data = compare(db, item.id);
  const entry = data.groups.flatMap((g) => g.candidates)[0];
  assert.equal(entry.stale, true);
  assert.ok(codes(entry.warnings).includes("checked_at_unknown"));
  assert.equal(data.checked_at_oldest, null);
  // Deferred read transactions keep one snapshot (compare/resume assemble inside BEGIN...COMMIT).
  const snap = runSqliteChild("read-snapshot", { db, itemId: item.id, newAmount: "99.00" });
  assert.equal(snap.json.ok, true, JSON.stringify(snap.json));
  assert.equal(snap.json.first, "50.00");
  assert.equal(snap.json.second, "50.00", "interleaved write invisible inside the read snapshot");
  assert.equal(snap.json.third, "99.00");
});

test("resume after restart shows requirements, live candidate and rejection", () => {
  const db = freshDb();
  const item = addItem(db, "espresso machine", ["--must", "compact", "--budget-amount", "200", "--budget-currency", "GBP"]);
  const good = addCand(db, item.id, "Good Shop", ["--notes", "compact countertop model"]);
  const bad = addCand(db, item.id, "Bad Shop", []);
  runCli(["decision", "add", item.id, "--decision", "rejected", "--candidate", bad.id, "--reason", "seller has poor reviews"], { db });
  const res = resume(db, item.id);
  assert.deepEqual(res.item.requirements.must, ["compact"]);
  assert.deepEqual(res.item.budget, { amount: "200.00", currency: "GBP", kind: "target" });
  assert.deepEqual(res.live_candidates.map((c) => c.id), [good.id]);
  assert.equal(res.live_candidates[0].checked_at, "2026-01-01T00:00:00.000Z");
  assert.equal(res.rejected[0].reason, "seller has poor reviews");
  assert.equal(res.rejected[0].candidate.id, bad.id);
  assert.equal(runCli(["candidate", "compare", "no-such-item-xyz"], { db }).status, 3);
  assert.equal(runCli(["item", "resume", "no-such-item-xyz"], { db }).status, 3);
});
