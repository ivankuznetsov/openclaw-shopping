import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { makeTempDir, runCli, runSqliteChild } from "./helpers.mjs";

const T0 = "2026-02-01T10:00:00.000Z";
function setup() {
  const dir = makeTempDir();
  const db = path.join(dir, "s.sqlite3");
  const at = (args, when = T0, extra = {}) => runCli(args, { db, env: { OPENCLAW_SHOPPING_NOW: when, ...extra } });
  const item = at(["item", "add", "Sony headphones", "--kind", "specific", "--model", "WH-1000XM5", "--variant", "black", "--budget-amount", "200", "--budget-currency", "GBP"]).json.data.item;
  return { dir, db, at, item };
}
function addWatch(at, itemId, extra = []) {
  const r = at(["watch", "add", itemId, "--target-amount", "120", ...extra]);
  assert.equal(r.status, 0, r.stdout);
  return r.json.data.watch;
}
function offer(extra = {}) {
  return {
    seller: "ShopA", link: "https://example.invalid/a", model: "WH-1000XM5", variant: "black",
    condition: "new", availability: "in_stock", price_amount: "115.00", price_currency: "GBP",
    delivery_amount: "5.00", total_amount: null, ...extra,
  };
}
function checkDoc(offers, extra = {}) {
  return JSON.stringify({ format: "openclaw-shopping-check", format_version: 1, sources: [{ source: "shop", outcome: "ok", offers }], ...extra });
}
function record(at, watchId, doc, when) {
  return at(["watch", "record-check", watchId, "--input-json", doc], when);
}

test("delivered watch: 115+5=120 matches at boundary; 123 above; stated total preferred", () => {
  const { at, item } = setup();
  const w = addWatch(at, item.id, ["--include-shipping"]);
  let r = record(at, w.id, checkDoc([offer()]));
  assert.equal(r.status, 0, r.stdout);
  assert.equal(r.json.data.observations[0].matched, true);
  assert.equal(r.json.data.observations[0].compared_amount, "120.00");
  r = record(at, w.id, checkDoc([offer({ price_amount: "118.00" })]), "2026-02-02T10:00:00.000Z");
  assert.equal(r.json.data.observations[0].matched, false);
  assert.equal(r.json.data.observations[0].non_match_reason, "above_target");
  r = record(at, w.id, checkDoc([offer({ price_amount: "130.00", total_amount: "119.00" })]), "2026-02-03T10:00:00.000Z");
  assert.equal(r.json.data.observations[0].matched, true);
  assert.equal(r.json.data.observations[0].compared_amount, "119.00");
});

test("item-only watch matches on price alone; unknown shipping on delivered watch is shipping_unknown", () => {
  const { at, item } = setup();
  const w = addWatch(at, item.id);
  let r = record(at, w.id, checkDoc([offer({ price_amount: "120.00", delivery_amount: "10.00" })]));
  assert.equal(r.json.data.observations[0].matched, true);
  const w2 = addWatch(at, item.id, ["--include-shipping", "--target-amount", "120"]);
  r = record(at, w2.id, checkDoc([offer({ price_amount: "100.00", delivery_amount: null })]));
  assert.equal(r.json.data.observations[0].matched, false);
  assert.equal(r.json.data.observations[0].non_match_reason, "shipping_unknown");
  assert.equal(r.json.data.observations[0].compared_amount, null);
  assert.equal(r.json.data.notification, null);
});

test("each mismatch reason produced exactly", () => {
  const { at, item } = setup();
  const w = addWatch(at, item.id, ["--source", "shop", "--exclude-seller", "BadSeller"]);
  const cases = [
    [offer({ model: "OtherModel" }), "model_mismatch"],
    [offer({ model: "WH-1000XM4", variant: "black" }), "model_mismatch"], // same variant, different model
    [offer({ variant: "white" }), "variant_mismatch"],
    [offer({ condition: "like-new" }), "condition_mismatch"],
    [offer({ condition: null }), "condition_mismatch"],
    [offer({ price_currency: "EUR" }), "currency_mismatch"],
    [offer({ availability: "out_of_stock" }), "out_of_stock"],
    [offer({ availability: "preorder" }), "out_of_stock"],
    [offer({ availability: "backorder" }), "out_of_stock"],
    [offer({ availability: "In stock" }), "out_of_stock"], // non-enum string -> unknown
    [offer({ seller: "badseller" }), "excluded"],
  ];
  let day = 2;
  for (const [o, reason] of cases) {
    const r = record(at, w.id, checkDoc([o]), `2026-02-${String(day++).padStart(2, "0")}T10:00:00.000Z`);
    assert.equal(r.status, 0, r.stdout);
    assert.equal(r.json.data.observations[0].non_match_reason, reason, JSON.stringify(o));
  }
  // source outside non-empty include
  const docB = JSON.stringify({ format: "openclaw-shopping-check", format_version: 1, sources: [{ source: "other", outcome: "ok", offers: [offer()] }] });
  const rB = record(at, w.id, docB, "2026-02-20T10:00:00.000Z");
  assert.equal(rB.json.data.observations[0].non_match_reason, "excluded");
  // excluded source
  const w2 = addWatch(at, item.id, ["--exclude-source", "Shop"]);
  const r2 = record(at, w2.id, checkDoc([offer()]), "2026-02-21T10:00:00.000Z");
  assert.equal(r2.json.data.observations[0].non_match_reason, "excluded");
  // empty include admits any; case folding of include
  const w3 = addWatch(at, item.id, ["--source", "SHOP"]);
  const r3 = record(at, w3.id, checkDoc([offer()]), "2026-02-22T10:00:00.000Z");
  assert.equal(r3.json.data.observations[0].matched, true);
  // non-string availability is structural
  const bad = checkDoc([offer({ availability: 5 })]);
  assert.equal(record(at, w.id, bad, "2026-02-23T10:00:00.000Z").json.error.code, "invalid_input");
});

test("failed sources: no observations for them; all-failed flag; malformed docs write nothing", () => {
  const { at, item, db } = setup();
  const w = addWatch(at, item.id);
  const doc = JSON.stringify({
    format: "openclaw-shopping-check", format_version: 1,
    sources: [
      { source: "shop", outcome: "ok", offers: [offer()] },
      { source: "broken", outcome: "failed", offers: [] },
    ],
  });
  let r = record(at, w.id, doc);
  assert.deepEqual(r.json.data.check_run.sources_failed, ["broken"]);
  assert.equal(r.json.data.check_run.all_sources_failed, false);
  assert.equal(r.json.data.observations.length, 1);
  const allFail = JSON.stringify({ format: "openclaw-shopping-check", format_version: 1, sources: [{ source: "shop", outcome: "failed", offers: [] }] });
  r = record(at, w.id, allFail, "2026-02-02T10:00:00.000Z");
  assert.equal(r.json.data.check_run.all_sources_failed, true);
  assert.equal(r.json.data.observations.length, 0);
  const counts = () => runSqliteChild("query", { db, sql: "SELECT (SELECT COUNT(*) FROM watch_check_runs) AS runs, (SELECT COUNT(*) FROM watch_observations) AS obs" }).json.rows[0];
  const before = counts();
  for (const bad of [
    "{nope",
    JSON.stringify({ format: "openclaw-shopping-check", format_version: 1, sources: [], bogus: 1 }),
    JSON.stringify({ format: "openclaw-shopping-check", format_version: 1, sources: [] }),
    JSON.stringify({ format: "openclaw-shopping-check", format_version: 1, sources: [{ source: "a", outcome: "failed", offers: [] }, { source: "A", outcome: "failed", offers: [] }] }),
    checkDoc([offer({ price_amount: "abc" })]),
  ]) {
    const rb = record(at, w.id, bad, "2026-02-03T10:00:00.000Z");
    assert.equal(rb.json.error.code, "invalid_input", bad);
  }
  assert.deepEqual(counts(), before);
});

test("checked_at bounds; omitted defaults to clock; overdue single catch-up", () => {
  const { at, item } = setup();
  const w = addWatch(at, item.id);
  let r = record(at, w.id, checkDoc([offer()], { checked_at: "2026-02-05T10:00:00.000Z" }), "2026-02-02T10:00:00.000Z");
  assert.equal(r.json.error.code, "invalid_input"); // after now
  r = record(at, w.id, checkDoc([offer()]), "2026-02-04T10:00:00.000Z"); // 3 days overdue daily
  assert.equal(r.status, 0, r.stdout);
  assert.equal(r.json.data.watch.last_checked_at, "2026-02-04T10:00:00.000Z");
  assert.equal(r.json.data.watch.next_due_at, "2026-02-05T10:00:00.000Z");
  r = record(at, w.id, checkDoc([offer()], { checked_at: "2026-02-03T10:00:00.000Z" }), "2026-02-06T10:00:00.000Z");
  assert.equal(r.json.error.code, "invalid_input"); // before last_checked_at
});

test("stop-during-run and paused/incomplete guards; expiry at record-check commits", () => {
  const { at, item, db } = setup();
  const w = addWatch(at, item.id);
  at(["watch", "due"]);
  at(["watch", "stop", w.id]);
  let r = record(at, w.id, checkDoc([offer()]));
  assert.equal(r.status, 5, r.stdout);
  assert.equal(r.json.error.code, "watch_not_active");
  assert.equal(runSqliteChild("query", { db, sql: "SELECT COUNT(*) AS c FROM watch_check_runs" }).json.rows[0].c, 0);
  const w2 = addWatch(at, item.id, ["--target-amount", "90"]);
  at(["watch", "pause", w2.id]);
  assert.equal(record(at, w2.id, checkDoc([offer()])).json.error.code, "watch_not_active");
  // incomplete legacy
  runSqliteChild("insert-reserved", {
    db, table: "watches",
    row: { id: "01ARZ3NDEKTSV4RRFFQ69G5FC2", item_id: item.id, status: "active", created_at: T0, updated_at: T0 },
  });
  assert.equal(record(at, "01ARZ3NDEKTSV4RRFFQ69G5FC2", checkDoc([offer()])).json.error.code, "watch_not_active");
  // expiry at check time, checked_at pre-expiry but now past expiry: committed
  const w3 = addWatch(at, item.id, ["--target-amount", "80", "--expires-at", "2026-02-01T12:00:00Z"]);
  at(["watch", "due"]);
  r = record(at, w3.id, checkDoc([offer()], { checked_at: "2026-02-01T11:00:00.000Z" }), "2026-02-01T13:00:00.000Z");
  assert.equal(r.json.error.code, "watch_not_active");
  assert.equal(at(["watch", "show", w3.id]).json.data.watch.status, "expired");
  const notes = at(["watch", "notifications", "--status", "all", "--watch", w3.id]).json.data.notifications;
  assert.equal(notes.length, 1);
  assert.equal(notes[0].kind, "expired");
});

test("record-check by item title: stopped/expired is watch_not_active, not not_found", () => {
  const { at, item } = setup();
  const w = addWatch(at, item.id);
  at(["watch", "stop", w.id]);
  let r = record(at, "Sony headphones", checkDoc([offer()]));
  assert.equal(r.status, 5, r.stdout);
  assert.equal(r.json.error.code, "watch_not_active");
  // paused by title also resolves (eligible) and is watch_not_active
  const w2 = addWatch(at, item.id, ["--target-amount", "90"]);
  at(["watch", "pause", w2.id]);
  r = record(at, "Sony headphones", checkDoc([offer()]));
  assert.equal(r.status, 5, r.stdout);
  assert.equal(r.json.error.code, "watch_not_active");
  // terminal history does not make the single eligible watch ambiguous
  at(["watch", "resume", w2.id]);
  r = record(at, "Sony headphones", checkDoc([offer()]));
  assert.equal(r.status, 0, r.stdout);
  assert.equal(r.json.data.watch.id, w2.id);
});

test("exact BigInt money arithmetic prevents precision loss and Infinity.NaN corruption", () => {
  const { at, item } = setup();
  // Individual amounts above MAX_SAFE_INTEGER minor units are rejected cleanly
  let bad = at(["watch", "add", item.id, "--model", "WH-1000XM5", "--variant", "Black", "--condition", "new",
    "--target-amount", "90071992547409.92", "--target-currency", "GBP", "--frequency", "daily", "--source", "shop"]);
  assert.equal(bad.status, 2, bad.stdout);
  assert.equal(bad.json.error.code, "invalid_input");

  const w = addWatch(at, item.id, ["--include-shipping", "--target-amount", "90071992547409.91"]);
  // Sum 0.01 above Number.MAX_SAFE_INTEGER/100 stays exact BigInt and must NOT match
  let r = record(at, w.id, checkDoc([offer({ price_amount: "90071992547409.90", delivery_amount: "0.02" })]), "2026-02-01T10:00:00.000Z");
  assert.equal(r.status, 0, r.stdout);
  assert.equal(r.json.data.observations[0].matched, false);
  assert.equal(r.json.data.observations[0].non_match_reason, "above_target");
  assert.equal(r.json.data.observations[0].compared_amount, "90071992547409.92");
  // Exact boundary matches
  r = record(at, w.id, checkDoc([offer({ price_amount: "90071992547409.90", delivery_amount: "0.01" })]), "2026-02-02T10:00:00.000Z");
  assert.equal(r.status, 0, r.stdout);
  assert.equal(r.json.data.observations[0].matched, true);
  assert.equal(r.json.data.observations[0].compared_amount, "90071992547409.91");
  // Sum far above Number.MAX_SAFE_INTEGER stays exact decimal (never scientific notation or Infinity.NaN)
  r = record(at, w.id, checkDoc([offer({ price_amount: "90071992547409.91", delivery_amount: "90071992547409.91" })]), "2026-02-03T10:00:00.000Z");
  assert.equal(r.status, 0, r.stdout);
  assert.equal(r.json.data.observations[0].matched, false);
  assert.equal(r.json.data.observations[0].non_match_reason, "above_target");
  assert.equal(r.json.data.observations[0].compared_amount, "180143985094819.82");
  // Huge raw input is rejected instead of corrupting into Infinity.NaN
  const huge = "1" + "0".repeat(308);
  r = record(at, w.id, checkDoc([offer({ price_amount: huge, delivery_amount: "1.00" })]), "2026-02-04T10:00:00.000Z");
  assert.equal(r.status, 2, r.stdout);
  assert.equal(r.json.error.code, "invalid_input");
});

test("parseCheckDocument rejects non-string currency, control chars, overlong fields, and expanded-year timestamps", () => {
  const { at, item, db } = setup();
  const w = addWatch(at, item.id);
  const badDocs = [
    checkDoc([offer({ price_currency: ["gbp"] })]),
    checkDoc([offer({ seller: "Shop\u0000A" })]),
    checkDoc([offer({ seller: "ShopA\nInjected line" })]),
    checkDoc([offer({ link: "https://example.invalid/a\r\nX" })]),
    checkDoc([offer({ model: "WH-1000XM5\nfake" })]),
    checkDoc([offer({ seller: "A".repeat(600) })]),
    checkDoc([offer({ link: "https://example.invalid/" + "a".repeat(9000) })]),
    JSON.stringify({ format: "openclaw-shopping-check", format_version: 1, sources: [{ source: "shop\nfake", outcome: "failed", offers: [] }] }),
    checkDoc([offer()], { checked_at: "9999-12-31T23:59:59-05:00" }),
  ];
  for (const bad of badDocs) {
    const r = record(at, w.id, bad, "2026-02-02T10:00:00.000Z");
    assert.equal(r.status, 2, `expected invalid_input for ${bad.slice(0, 80)}: ${r.stdout}`);
    assert.equal(r.json.error.code, "invalid_input");
  }
  assert.equal(runSqliteChild("query", { db, sql: "SELECT COUNT(*) AS c FROM watch_check_runs" }).json.rows[0].c, 0);
});

test("omitted checked_at rejects backward clock skew before last_checked_at", () => {
  const { at, item } = setup();
  const w = addWatch(at, item.id);
  let r = record(at, w.id, checkDoc([offer()]), "2026-02-05T10:00:00.000Z");
  assert.equal(r.status, 0, r.stdout);
  // Clock steps back 5 minutes with checked_at omitted
  r = record(at, w.id, checkDoc([offer()]), "2026-02-05T09:55:00.000Z");
  assert.equal(r.status, 2, r.stdout);
  assert.equal(r.json.error.code, "invalid_input");
  assert.equal(at(["watch", "show", w.id]).json.data.watch.last_checked_at, "2026-02-05T10:00:00.000Z");
});
