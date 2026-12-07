import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { makeTempDir, runCli, runSqliteChild } from "./helpers.mjs";

const T0 = "2026-02-01T10:00:00.000Z";
function day(d) { return `2026-02-${String(d).padStart(2, "0")}T10:00:00.000Z`; }
function setup(watchExtra = []) {
  const dir = makeTempDir();
  const db = path.join(dir, "s.sqlite3");
  const at = (args, when = T0) => runCli(args, { db, env: { OPENCLAW_SHOPPING_NOW: when } });
  const item = at(["item", "add", "Sony headphones", "--kind", "specific", "--model", "WH-1000XM5", "--variant", "black", "--budget-amount", "200", "--budget-currency", "GBP"]).json.data.item;
  const w = at(["watch", "add", item.id, "--target-amount", "120", "--include-shipping", ...watchExtra]).json.data.watch;
  return { dir, db, at, item, w };
}
function offer(extra = {}) {
  return {
    seller: "ShopA", link: "https://example.invalid/a?x=1", model: "WH-1000XM5", variant: "black",
    condition: "new", availability: "in_stock", price_amount: "115.00", price_currency: "GBP",
    delivery_amount: "5.00", total_amount: null, ...extra,
  };
}
function doc(offers, sourcesExtra = []) {
  return JSON.stringify({ format: "openclaw-shopping-check", format_version: 1, sources: [{ source: "shop", outcome: "ok", offers }, ...sourcesExtra] });
}
function rec(at, w, d, when) {
  const r = at(["watch", "record-check", w.id, "--input-json", d], when);
  assert.equal(r.status, 0, r.stdout);
  return r.json.data;
}
function atPrice(at, w, price, when, extra = {}) {
  return rec(at, w, doc([offer({ price_amount: price, delivery_amount: "0.00", ...extra })]), when);
}
// price with 0 delivery: compared = price
function confirm(at, id, when) { return at(["watch", "confirm-delivery", id], when); }
function fail(at, id, when) { return at(["watch", "fail-delivery", id], when); }
function queue(at) { return at(["watch", "notifications"]).json.data.notifications; }
function allNotes(at) { return at(["watch", "notifications", "--status", "all"]).json.data.notifications; }

test("first match creates one pending alert with fixed R11 content; combined alert cheapest first", () => {
  const { at, w } = setup();
  const data = rec(at, w, doc([
    offer({ price_amount: "115.00" }),
    offer({ seller: "ShopB", link: "https://example.invalid/b", price_amount: "110.00" }),
  ], [{ source: "broken", outcome: "failed", offers: [] }]), day(1));
  const n = data.notification;
  assert.ok(n, "notification");
  assert.equal(n.kind, "alert");
  assert.equal(n.status, "pending");
  assert.equal(n.payload.offers.length, 2);
  assert.equal(n.payload.offers[0].seller, "ShopB"); // cheapest first (115 vs 120)
  assert.equal(n.payload.offers[1].link, "https://example.invalid/a?x=1"); // verbatim
  assert.deepEqual(n.payload.target, { amount: "120.00", currency: "GBP" });
  assert.match(n.payload.text, /WH-1000XM5 \/ black/);
  assert.match(n.payload.text, /Best offer found among the sources checked: shop/);
  assert.match(n.payload.text, /Sources that could not be checked: broken/);
  assert.ok(!/Best offer found among the sources checked: [^\n]*broken/.test(n.payload.text));
  assert.match(n.payload.text, /pause or stop/);
  assert.match(n.payload.text, /Checked at 2026-02-01T10:00:00.000Z/);
});

test("dedup: same price and 119 silent, exactly 5pct alerts, 4.99pct silent, new seller alerts listing only new", () => {
  const { at, w } = setup();
  let d = atPrice(at, w, "120.00", day(1));
  assert.ok(d.notification);
  assert.equal(confirm(at, d.notification.id).status, 0);
  d = atPrice(at, w, "120.00", day(2));
  assert.equal(d.notification, null);
  d = atPrice(at, w, "119.00", day(3));
  assert.equal(d.notification, null);
  d = atPrice(at, w, "114.01", day(4));
  assert.equal(d.notification, null);
  d = atPrice(at, w, "114.00", day(5));
  assert.ok(d.notification, "exactly 5% below alerts");
  confirm(at, d.notification.id);
  // new seller at 120 (above lowest 114, but new identity)
  d = rec(at, w, doc([offer({ price_amount: "120.00", delivery_amount: "0.00" }), offer({ seller: "ShopC", link: "https://example.invalid/c", price_amount: "118.00", delivery_amount: "0.00" })]), day(6));
  assert.ok(d.notification);
  assert.deepEqual(d.notification.payload.offers.map((o) => o.seller), ["ShopC"]);
});

test("rise-and-return re-arms; without rise silent; failed return delivery re-arms again", () => {
  const { at, w } = setup();
  let d = atPrice(at, w, "120.00", day(1));
  confirm(at, d.notification.id);
  d = atPrice(at, w, "120.00", day(2));
  assert.equal(d.notification, null); // no rise
  d = atPrice(at, w, "125.00", day(3));
  assert.equal(d.notification, null);
  d = atPrice(at, w, "120.00", day(4));
  assert.ok(d.notification, "rise-and-return alerts");
  fail(at, d.notification.id);
  d = atPrice(at, w, "120.00", day(5));
  assert.ok(d.notification, "rearm survives failed delivery");
  confirm(at, d.notification.id);
  d = atPrice(at, w, "120.00", day(6));
  assert.equal(d.notification, null);
});

test("undelivered alert does not set baseline; confirm after fail rejected", () => {
  const { at, w } = setup();
  let d = atPrice(at, w, "120.00", day(1));
  fail(at, d.notification.id);
  assert.equal(confirm(at, d.notification.id).status, 2);
  d = atPrice(at, w, "120.00", day(2));
  assert.ok(d.notification, "re-alerts after undelivered");
});

test("pending supersede: better price replaces; invalidated pending vanishes; partial carry; failed source keeps queue", () => {
  const { at, w } = setup();
  let d = atPrice(at, w, "120.00", day(1));
  const firstId = d.notification.id;
  d = atPrice(at, w, "110.00", day(2));
  assert.ok(d.notification);
  assert.notEqual(d.notification.id, firstId);
  assert.equal(allNotes(at).find((n) => n.id === firstId).status, "superseded");
  // pending invalidated: same offer now above target
  d = atPrice(at, w, "125.00", day(3));
  assert.equal(d.notification, null);
  assert.equal(queue(at).length, 0);
  // partial: two offers pending, one proven above, other's source fails
  const docTwo = JSON.stringify({
    format: "openclaw-shopping-check", format_version: 1,
    sources: [
      { source: "shop", outcome: "ok", offers: [offer({ price_amount: "120.00", delivery_amount: "0.00" })] },
      { source: "other", outcome: "ok", offers: [offer({ seller: "ShopB", link: "https://example.invalid/b", price_amount: "119.00", delivery_amount: "0.00" })] },
    ],
  });
  d = rec(at, w, docTwo, day(4));
  assert.equal(d.notification.payload.offers.length, 2);
  const docPartial = JSON.stringify({
    format: "openclaw-shopping-check", format_version: 1,
    sources: [
      { source: "shop", outcome: "ok", offers: [offer({ price_amount: "125.00", delivery_amount: "0.00" })] },
      { source: "other", outcome: "failed", offers: [] },
    ],
  });
  d = rec(at, w, docPartial, day(5));
  const q = queue(at);
  assert.equal(q.length, 1);
  assert.deepEqual(q[0].payload.offers.map((o) => o.seller), ["ShopB"]);
});

test("delivery after pause/stop/purchase/archive/edit supersedes; expired notice still confirmable", () => {
  for (const action of ["pause", "stop", "purchase", "archive", "target-edit", "destination-edit"]) {
    const { at, w, item } = setup(["--destination", "#a"]);
    const d = atPrice(at, w, "120.00", day(1));
    const nid = d.notification.id;
    if (action === "pause") at(["watch", "pause", w.id]);
    if (action === "stop") at(["watch", "stop", w.id]);
    if (action === "purchase") at(["item", "purchase", item.id]);
    if (action === "archive") at(["item", "archive", item.id]);
    if (action === "target-edit") at(["watch", "edit", w.id, "--target-amount", "100"]);
    if (action === "destination-edit") at(["watch", "edit", w.id, "--destination", "#b"]);
    assert.equal(allNotes(at).find((n) => n.id === nid).status, "superseded", action);
    assert.ok(!queue(at).some((n) => n.id === nid), action);
    assert.equal(confirm(at, nid).status, 2, action);
  }
  // hand-revived stale pending caught by confirm-time re-read
  const { at, w, db } = setup(["--destination", "#a"]);
  const d = atPrice(at, w, "120.00", day(1));
  at(["watch", "edit", w.id, "--target-amount", "100"]); // supersedes + generation bump
  runSqliteChild("exec", { db, sql: "UPDATE watch_notifications SET status='pending' WHERE id=?", params: [d.notification.id] });
  const c = confirm(at, d.notification.id);
  assert.equal(c.status, 2, c.stdout);
  assert.equal(allNotes(at).find((n) => n.id === d.notification.id).status, "superseded");
});

test("generation reset on target edit re-alerts; destination-only edit does not", () => {
  const { at, w } = setup();
  let d = atPrice(at, w, "120.00", day(1));
  confirm(at, d.notification.id);
  at(["watch", "edit", w.id, "--destination", "#x"]);
  d = atPrice(at, w, "120.00", day(2));
  assert.equal(d.notification, null);
  at(["watch", "edit", w.id, "--target-amount", "110"]);
  d = atPrice(at, w, "110.00", day(3));
  assert.ok(d.notification, "new generation ignores old baseline");
});

test("failing streak: 3rd creates one, 4th none, success resets, undelivered re-arms, incomplete coverage ignored", () => {
  const { at, w } = setup(["--source", "shop", "--source", "other"]);
  const failDoc = JSON.stringify({ format: "openclaw-shopping-check", format_version: 1, sources: [{ source: "shop", outcome: "failed", offers: [] }, { source: "other", outcome: "failed", offers: [] }] });
  const partialDoc = JSON.stringify({ format: "openclaw-shopping-check", format_version: 1, sources: [{ source: "shop", outcome: "failed", offers: [] }] });
  for (let i = 1; i <= 3; i++) {
    const r = at(["watch", "record-check", w.id, "--input-json", partialDoc], day(i));
    assert.equal(r.status, 0, r.stdout);
  }
  assert.equal(allNotes(at).filter((n) => n.kind === "failing").length, 0); // incomplete coverage
  let d = null;
  for (let i = 4; i <= 6; i++) d = rec(at, w, failDoc, day(i));
  assert.ok(d.notification && d.notification.kind === "failing");
  d = rec(at, w, failDoc, day(7));
  assert.equal(d.notification, null);
  fail(at, allNotes(at).find((n) => n.kind === "failing").id);
  d = rec(at, w, failDoc, day(8));
  assert.ok(d.notification && d.notification.kind === "failing", "undelivered re-arms");
  confirm(at, d.notification.id);
  // success resets
  rec(at, w, doc([offer({ price_amount: "125.00", delivery_amount: "0.00" })], [{ source: "other", outcome: "no_matching_offer", offers: [] }]), day(9));
  for (let i = 10; i <= 12; i++) d = rec(at, w, failDoc, day(i));
  assert.ok(d.notification && d.notification.kind === "failing", "fresh notice after reset");
});

test("expiry notice content and undelivered retry; paused watch accrues nothing", () => {
  const { at, w, item } = setup(["--expires-at", "2026-02-10T10:00:00Z"]);
  // above-target best 118 via total? target 120: 118 matches; use wrong-variant cheaper 90 must not be best
  let d = rec(at, w, doc([offer({ price_amount: "118.00", delivery_amount: "0.00" }), offer({ variant: "white", price_amount: "90.00", delivery_amount: "0.00", link: "https://example.invalid/wrong" })]), day(1));
  confirm(at, d.notification.id);
  const due = at(["watch", "due"], "2026-02-11T10:00:00.000Z");
  assert.deepEqual(due.json.data.expired, [w.id]);
  let notes = allNotes(at).filter((n) => n.kind === "expired");
  assert.equal(notes.length, 1);
  assert.equal(notes[0].payload.any_alert_delivered, true);
  assert.equal(notes[0].payload.best_observation.compared_amount, "118.00");
  // retry flow
  fail(at, notes[0].id);
  assert.deepEqual(queue(at).map((n) => n.id), [notes[0].id]);
  assert.equal(fail(at, notes[0].id).json.data.changed, false);
  assert.equal(confirm(at, notes[0].id).status, 0);
  assert.equal(allNotes(at).filter((n) => n.kind === "expired").length, 1);
  // never matched, all failed -> best null
  const s2 = setup(["--expires-at", "2026-02-05T10:00:00Z"]);
  s2.at(["watch", "due"], "2026-02-06T10:00:00.000Z");
  notes = s2.at(["watch", "notifications", "--status", "all"]).json.data.notifications.filter((n) => n.kind === "expired");
  assert.equal(notes[0].payload.best_observation, null);
  assert.equal(notes[0].payload.any_alert_delivered, false);
  // paused accrues nothing
  const s3 = setup();
  s3.at(["watch", "pause", s3.w.id]);
  assert.equal(s3.at(["watch", "record-check", s3.w.id, "--input-json", doc([offer()])], day(2)).status, 5);
  assert.equal(s3.at(["watch", "notifications", "--status", "all"]).json.data.notifications.length, 0);
  assert.ok(item);
});

test("duplicate observations of one offer identity are listed once in the alert", () => {
  const { at, w } = setup();
  const dupDoc = JSON.stringify({
    format: "openclaw-shopping-check", format_version: 1,
    sources: [
      { source: "shop", outcome: "ok", offers: [offer({ price_amount: "115.00" }), offer({ price_amount: "115.00" })] },
      { source: "other", outcome: "ok", offers: [offer({ price_amount: "116.00" })] },
    ],
  });
  const d = rec(at, w, dupDoc, day(1));
  assert.ok(d.notification);
  assert.equal(d.notification.payload.offers.length, 1);
  assert.equal(d.notification.payload.offers[0].compared_amount, "120.00"); // cheapest kept (115+5)
});

test("carried-only pending keeps original checked_at and source lists after a failed run", () => {
  const { at, w } = setup();
  let d = atPrice(at, w, "120.00", day(1));
  const originalText = d.notification.payload.text;
  const failDoc = JSON.stringify({ format: "openclaw-shopping-check", format_version: 1, sources: [{ source: "shop", outcome: "failed", offers: [] }] });
  d = rec(at, w, failDoc, day(2));
  const q = queue(at);
  assert.equal(q.length, 1);
  assert.equal(q[0].payload.checked_at, day(1));
  assert.deepEqual(q[0].payload.sources_checked, ["shop"]);
  assert.deepEqual(q[0].payload.sources_failed, []);
  assert.equal(q[0].payload.text, originalText);
  assert.match(q[0].payload.text, /Best offer found among the sources checked: shop/);
  assert.ok(!/could not be checked/.test(q[0].payload.text));
});

test("combined alert keeps carried offer's original source and checked_at per offer", () => {
  const { at, w } = setup();
  // Day 1: pending offer from "other" (ShopB)
  const docOther = JSON.stringify({
    format: "openclaw-shopping-check", format_version: 1,
    sources: [{ source: "other", outcome: "ok", offers: [offer({ seller: "ShopB", link: "https://example.invalid/b", price_amount: "119.00", delivery_amount: "0.00" })] }],
  });
  let d = rec(at, w, docOther, day(1));
  assert.ok(d.notification);
  // Day 2: "other" fails, "shop" finds a new match -> combined alert
  const docCombined = JSON.stringify({
    format: "openclaw-shopping-check", format_version: 1,
    sources: [
      { source: "shop", outcome: "ok", offers: [offer({ price_amount: "120.00", delivery_amount: "0.00" })] },
      { source: "other", outcome: "failed", offers: [] },
    ],
  });
  d = rec(at, w, docCombined, day(2));
  assert.ok(d.notification);
  assert.equal(d.notification.payload.checked_at, day(2));
  const bySeller = Object.fromEntries(d.notification.payload.offers.map((o) => [o.seller, o]));
  assert.equal(bySeller.ShopB.source, "other");
  assert.equal(bySeller.ShopB.checked_at, day(1));
  assert.equal(bySeller.ShopA.source, "shop");
  assert.equal(bySeller.ShopA.checked_at, day(2));
  assert.match(d.notification.payload.text, /ShopB:.*\[source: other, checked at 2026-02-01T10:00:00\.000Z\]/);
});

test("default sources snapshot: verbatim include string alerts, paraphrase is excluded", () => {
  const dir = makeTempDir();
  const db = path.join(dir, "s.sqlite3");
  const at = (args, when = T0) => runCli(args, { db, env: { OPENCLAW_SHOPPING_NOW: when } });
  const item = at(["item", "add", "Sony headphones", "--kind", "specific", "--model", "WH-1000XM5", "--variant", "black", "--budget-amount", "200", "--budget-currency", "GBP"]).json.data.item;
  const cand = at(["candidate", "add", item.id, "--seller", "Sound Shop", "--link", "https://example.invalid/a", "--checked-at", T0, "--evidence", "Sound Shop listing|https://example.invalid/a"]);
  assert.equal(cand.status, 0, cand.stdout);
  const w = at(["watch", "add", item.id, "--target-amount", "120", "--include-shipping"]).json.data.watch;
  assert.deepEqual(w.sources.include, ["Sound Shop listing"]);
  // Paraphrased channel name does not match the include string
  let d = rec(at, w, doc([offer({ price_amount: "120.00", delivery_amount: "0.00" })]), day(2));
  assert.equal(d.notification, null);
  assert.equal(d.observations[0].non_match_reason, "excluded");
  // Verbatim copy of the include string alerts
  const verbatim = JSON.stringify({ format: "openclaw-shopping-check", format_version: 1, sources: [{ source: "Sound Shop listing", outcome: "ok", offers: [offer({ price_amount: "120.00", delivery_amount: "0.00" })] }] });
  d = rec(at, w, verbatim, day(3));
  assert.ok(d.notification, "verbatim source name alerts");
});

test("0.00 delivered offer stays silent on repeat; same-run above_target does not trigger rise-and-return", () => {
  const { at, w } = setup();
  // Zero-price offer must not re-alert on every subsequent check
  let d = atPrice(at, w, "0.00", day(1));
  assert.ok(d.notification);
  assert.equal(confirm(at, d.notification.id, day(1)).status, 0);
  d = atPrice(at, w, "0.00", day(2));
  assert.equal(d.notification, null, "0.00 offer stays silent after delivery");

  // Same-run above_target on another source must NOT count as a prior rise
  const s2 = setup();
  let d2 = atPrice(s2.at, s2.w, "120.00", day(1));
  assert.equal(confirm(s2.at, d2.notification.id, day(1)).status, 0);
  const sameRun = JSON.stringify({
    format: "openclaw-shopping-check", format_version: 1,
    sources: [
      { source: "shop", outcome: "ok", offers: [offer({ price_amount: "120.00", delivery_amount: "0.00" })] },
      { source: "other", outcome: "ok", offers: [offer({ price_amount: "125.00", delivery_amount: "0.00" })] },
    ],
  });
  d2 = rec(s2.at, s2.w, sameRun, day(2));
  assert.equal(d2.notification, null, "same-run above_target must not re-alert");
});

test("same-timestamp multi-process checks preserve insertion order for rise-and-return and failing streak", () => {
  for (let trial = 0; trial < 5; trial++) {
    const { at, w } = setup();
    // All checks executed with identical OPENCLAW_SHOPPING_NOW across separate CLI processes
    const d1 = atPrice(at, w, "120.00", T0);
    assert.ok(d1.notification);
    assert.equal(confirm(at, d1.notification.id, T0).status, 0);
    // Rise then return at identical timestamp
    assert.equal(atPrice(at, w, "125.00", T0).notification, null);
    const d3 = atPrice(at, w, "120.00", T0);
    assert.ok(d3.notification, `trial ${trial}: rise-and-return must fire at identical timestamp`);
    assert.equal(confirm(at, d3.notification.id, T0).status, 0);
    // 3 consecutive full failures at identical timestamp must queue exactly 1 failing notice
    const failDoc = JSON.stringify({ format: "openclaw-shopping-check", format_version: 1, sources: [{ source: "shop", outcome: "failed", offers: [] }] });
    rec(at, w, failDoc, T0);
    rec(at, w, failDoc, T0);
    const df3 = rec(at, w, failDoc, T0);
    assert.equal(df3.notification?.kind, "failing", `trial ${trial}: 3rd failure at identical timestamp must queue failing notice`);
    assert.equal(rec(at, w, failDoc, T0).notification, null, `trial ${trial}: 4th failure must not duplicate`);
  }
});

test("multi-hop carried-only alert keeps true origin run attribution; multi-run carried excludes succeeded sources from failed", () => {
  const { at, w } = setup();
  // Day 1: "other" succeeds with ShopB @ 119.00
  const d1 = rec(at, w, JSON.stringify({
    format: "openclaw-shopping-check", format_version: 1,
    sources: [{ source: "other", outcome: "ok", offers: [offer({ seller: "ShopB", link: "https://example.invalid/b", price_amount: "119.00", delivery_amount: "0.00" })] }],
  }), day(1));
  const origText = d1.notification.payload.text;
  // Day 2: "other" fails, "shop" succeeds with ShopA @ 120.00 -> combined alert
  rec(at, w, JSON.stringify({
    format: "openclaw-shopping-check", format_version: 1,
    sources: [
      { source: "shop", outcome: "ok", offers: [offer({ price_amount: "120.00", delivery_amount: "0.00" })] },
      { source: "other", outcome: "failed", offers: [] },
    ],
  }), day(2));
  // Day 3: "shop" invalidates ShopA (130), "other" fails -> carried-only ShopB must revert to Day 1's attribution
  const d3 = rec(at, w, JSON.stringify({
    format: "openclaw-shopping-check", format_version: 1,
    sources: [
      { source: "shop", outcome: "ok", offers: [offer({ price_amount: "130.00", delivery_amount: "0.00" })] },
      { source: "other", outcome: "failed", offers: [] },
    ],
  }), day(3));
  assert.ok(d3.notification);
  assert.equal(d3.notification.payload.checked_at, day(1));
  assert.deepEqual(d3.notification.payload.sources_checked, ["other"]);
  assert.deepEqual(d3.notification.payload.sources_failed, []);
  assert.equal(d3.notification.payload.text, origText);

  // Two carried offers from two distinct origin runs where s1 succeeded in run 1 and s2 in run 2, while s3 failed in both
  const s2 = setup();
  rec(s2.at, s2.w, JSON.stringify({
    format: "openclaw-shopping-check", format_version: 1,
    sources: [
      { source: "s1", outcome: "ok", offers: [offer({ seller: "ShopA", link: "https://example.invalid/a", price_amount: "119.00", delivery_amount: "0.00" })] },
      { source: "s2", outcome: "failed", offers: [] },
      { source: "s3", outcome: "failed", offers: [] },
    ],
  }), day(1));
  rec(s2.at, s2.w, JSON.stringify({
    format: "openclaw-shopping-check", format_version: 1,
    sources: [
      { source: "s1", outcome: "failed", offers: [] },
      { source: "s2", outcome: "ok", offers: [offer({ seller: "ShopB", link: "https://example.invalid/b", price_amount: "118.00", delivery_amount: "0.00" })] },
      { source: "s3", outcome: "failed", offers: [] },
    ],
  }), day(2));
  const bothCarried = rec(s2.at, s2.w, JSON.stringify({
    format: "openclaw-shopping-check", format_version: 1,
    sources: [
      { source: "s1", outcome: "failed", offers: [] },
      { source: "s2", outcome: "failed", offers: [] },
      { source: "s3", outcome: "failed", offers: [] },
    ],
  }), day(3));
  const p = bothCarried.notification.payload;
  assert.equal(p.checked_at, day(2));
  assert.deepEqual(p.sources_checked, ["s1", "s2", "s3"]);
  assert.deepEqual(p.sources_failed, ["s3"]);
  assert.match(p.text, /Best offer found among the sources checked: s1, s2/);
  assert.match(p.text, /Sources that could not be checked: s3/);
});

test("recovery supersedes pending failing notice so queue clears and next streak does not duplicate", () => {
  const { at, w } = setup();
  const failDoc = JSON.stringify({ format: "openclaw-shopping-check", format_version: 1, sources: [{ source: "shop", outcome: "failed", offers: [] }] });
  const okDoc = JSON.stringify({ format: "openclaw-shopping-check", format_version: 1, sources: [{ source: "shop", outcome: "no_matching_offer", offers: [] }] });
  for (let d = 1; d <= 3; d++) rec(at, w, failDoc, day(d));
  assert.equal(queue(at).length, 1);
  const firstFailId = queue(at)[0].id;
  // Day 4 succeeds while failing notice is still pending -> pending failing notice must be superseded
  rec(at, w, okDoc, day(4));
  assert.equal(queue(at).length, 0);
  assert.equal(allNotes(at).find((n) => n.id === firstFailId).status, "superseded");
  // Next 3 failures queue exactly one new failing notice
  for (let d = 5; d <= 7; d++) rec(at, w, failDoc, day(d));
  assert.equal(queue(at).length, 1);
  assert.equal(queue(at)[0].kind, "failing");
  assert.notEqual(queue(at)[0].id, firstFailId);
});
