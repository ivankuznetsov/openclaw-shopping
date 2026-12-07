import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { BIN, makeTempDir, runCli } from "./helpers.mjs";

const NOW = "2026-11-01T10:00:00.000Z";
function db() { return path.join(makeTempDir(), "s.sqlite3"); }
function run(args, d, now = NOW) { return runCli(args, { db: d, env: { OPENCLAW_SHOPPING_NOW: now } }); }
function ok(args, d, now) {
  const r = run(args, d, now);
  assert.equal(r.json?.ok, true, JSON.stringify(r.json));
  return r.json.data;
}

test("manual minimums: retailer alone refused, each satisfying field works", () => {
  const d = db();
  const bad = run(["order", "add", "--retailer", "ExampleShop"], d);
  assert.equal(bad.json.error.code, "invalid_input");
  const byRef = ok(["order", "add", "--retailer", "ExampleShop", "--order-ref", "ES-1"], d);
  assert.equal(byRef.created, true);
  assert.equal(byRef.order.manually_tracked, true);
  const byTracking = ok(["order", "add", "--retailer", "OtherShop", "--tracking-number", "TRK1"], d);
  assert.equal(byTracking.order.manually_tracked, true);
  const byItem = ok(["order", "add", "--retailer", "ThirdShop", "--item", "Blue mug"], d);
  assert.deepEqual(byItem.order.items, [{ text: "Blue mug", status: null }]);
  assert.equal(ok(["order", "list", "--status", "all"], d).orders.length, 3);
});

test("manual unsupported record degrades with pinned wording and no invented estimate (acceptance 4 stored half)", () => {
  const d = db();
  const { order } = ok(["order", "add", "--retailer", "CornerShop", "--order-ref", "CS-9", "--link", "retailer_order=https://example.invalid/orders/CS-9"], d);
  assert.equal(order.tracking_state, "unsupported");
  assert.ok(order.availability_notes.includes("Tracking isn't available from CornerShop"));
  assert.ok(order.availability_notes.includes("estimate not available"));
  assert.equal(order.tracking_link_out, "https://example.invalid/orders/CS-9");
  assert.equal(order.delivery_estimate, null);
  assert.equal(order.status, "placed");
});

test("order add --provider stays manual; dedupe merges in place", () => {
  const d = db();
  const a = ok(["order", "add", "--retailer", "ShopSite", "--provider", "shop", "--order-ref", "ORD-1"], d);
  assert.equal(a.order.source, "manual");
  assert.equal(a.order.provider, "shop");
  assert.equal(a.order.manually_tracked, true);
  const b = ok(["order", "add", "--retailer", "ShopSite", "--provider", "shop", "--order-ref", "ORD-1", "--carrier", "CarrierCo"], d);
  assert.equal(b.created, false);
  assert.equal(b.order.id, a.order.id);
  assert.equal(b.order.carrier, "CarrierCo");
  // Tracking dedupe: retailer case-insensitive, tracking case preserved.
  const t1 = ok(["order", "add", "--retailer", "MegaStore", "--tracking-number", "AbC123"], d);
  const t2 = ok(["order", "add", "--retailer", "megastore", "--tracking-number", "AbC123", "--items-text", "Shoes"], d);
  assert.equal(t2.created, false);
  assert.equal(t2.order.id, t1.order.id);
  const t3 = ok(["order", "add", "--retailer", "MegaStore", "--tracking-number", "abc123"], d);
  assert.equal(t3.created, true);
  assert.notEqual(t3.order.id, t1.order.id);
});

test("recycled tracking number matching only history creates a new row", () => {
  const d = db();
  const a = ok(["order", "add", "--retailer", "MegaStore", "--tracking-number", "RECYCLED1"], d);
  ok(["order", "edit", a.order.id, "--status", "cancelled"], d);
  const b = ok(["order", "add", "--retailer", "MegaStore", "--tracking-number", "RECYCLED1"], d);
  assert.equal(b.created, true);
  assert.notEqual(b.order.id, a.order.id);
});

test("invalid links and PAN free text refused without echo", () => {
  const d = db();
  for (const bad of ["ftp://example.invalid/x", "https://user:pass@example.invalid/x", "not-a-url"]) {
    const r = run(["order", "add", "--retailer", "S", "--order-ref", "R1", "--link", `product=${bad}`], d);
    assert.equal(r.json.error.code, "invalid_input", bad);
  }
  const pan = "4111 1111 1111 1111";
  const r = run(["order", "add", "--retailer", "S", "--item", `card ${pan}`], d);
  assert.equal(r.json.error.code, "invalid_input");
  assert.ok(!r.stdout.includes("4111"));
});

test("order reference survives restart and is recallable by item title (acceptance 1)", () => {
  const d = db();
  const item = ok(["item", "add", "Wireless headphones"], d).item;
  ok(["order", "add", "--retailer", "AudioStore", "--order-ref", "AUD-77", "--item-ref", item.id], d);
  const shown = ok(["order", "show", "Wireless headphones"], d).order;
  assert.equal(shown.order_ref, "AUD-77");
  assert.equal(shown.item_title, "Wireless headphones");
});

test("edit patch/clear, status correction out of delivered, collision refused", () => {
  const d = db();
  const a = ok(["order", "add", "--retailer", "S1", "--order-ref", "A-1", "--provider", "shop", "--status", "delivered"], d).order;
  assert.ok(a.delivered_at);
  const corrected = ok(["order", "edit", a.id, "--status", "shipped", "--return-deadline", "2026-12-01"], d).order;
  assert.equal(corrected.status, "shipped");
  assert.equal(corrected.delivered_at, null);
  assert.equal(corrected.return_deadline_source, "user");
  assert.equal(corrected.polling.enabled, false);
  const cleared = ok(["order", "edit", a.id, "--clear-return-deadline"], d).order;
  assert.equal(cleared.return_deadline, null);
  const b = ok(["order", "add", "--retailer", "S2", "--order-ref", "B-1", "--provider", "shop"], d).order;
  const clash = run(["order", "edit", b.id, "--order-ref", "A-1"], d);
  assert.equal(clash.json.error.code, "invalid_input");
  assert.ok(clash.json.error.message.includes(a.id));
});

test("items representation supersession both directions", () => {
  const d = db();
  const a = ok(["order", "add", "--retailer", "S", "--items-text", "One thing"], d).order;
  assert.deepEqual(a.items, [{ text: "One thing", status: null }]);
  const b = ok(["order", "edit", a.id, "--item", "First", "--item", "Second"], d).order;
  assert.deepEqual(b.items.map((i) => i.text), ["First", "Second"]);
  const c = ok(["order", "edit", a.id, "--items-text", "Summary again"], d).order;
  assert.deepEqual(c.items, [{ text: "Summary again", status: null }]);
});

test("disposition marks stop polling, idempotent; history derivation boundaries", () => {
  const d = db();
  const a = ok(["order", "add", "--retailer", "S", "--order-ref", "H-1", "--status", "delivered", "--return-deadline", "2026-11-10"], d).order;
  assert.equal(ok(["order", "show", a.id], d, "2026-11-10T12:00:00.000Z").order.in_history, false);
  assert.equal(ok(["order", "show", a.id], d, "2026-11-11T00:00:00.000Z").order.in_history, true);
  const b = ok(["order", "add", "--retailer", "S", "--order-ref", "H-2", "--status", "delivered"], d).order;
  assert.equal(ok(["order", "show", b.id], d, "2026-11-30T10:00:00.000Z").order.in_history, false);
  assert.equal(ok(["order", "show", b.id], d, "2026-12-02T10:00:01.000Z").order.in_history, true);
  const c = ok(["order", "add", "--retailer", "S", "--tracking-number", "POLL1"], d).order;
  ok(["order", "start-polling", c.id, "--destination", "chat-1"], d);
  const kept = ok(["order", "mark-kept", c.id], d);
  assert.equal(kept.order.polling.enabled, false);
  assert.equal(kept.order.polling.stop_reason, "kept");
  assert.equal(kept.order.in_history, false);
  assert.equal(ok(["order", "mark-kept", c.id], d).changed, false);
  const returned = ok(["order", "mark-returned", c.id], d);
  assert.equal(returned.order.in_history, true);
});

test("ambiguous order reference by item title writes nothing", () => {
  const d = db();
  const item = ok(["item", "add", "Desk lamp"], d).item;
  ok(["order", "add", "--retailer", "S1", "--order-ref", "L-1", "--item-ref", item.id], d);
  ok(["order", "add", "--retailer", "S2", "--order-ref", "L-2", "--item-ref", item.id], d);
  const r = run(["order", "show", "Desk lamp"], d);
  assert.equal(r.json.error.code, "ambiguous");
  assert.equal(r.json.error.details.candidates.length, 2);
});

test("order remove deletes only the order; item remove retains order with nulled links", () => {
  const d = db();
  const item = ok(["item", "add", "Keyboard"], d).item;
  const a = ok(["order", "add", "--retailer", "S", "--order-ref", "K-1", "--item-ref", item.id], d).order;
  ok(["item", "remove", item.id], d);
  const shown = ok(["order", "show", a.id], d).order;
  assert.equal(shown.item_id, null);
  assert.equal(shown.order_ref, "K-1");
  assert.equal(ok(["order", "remove", a.id], d).removed, true);
  assert.equal(run(["order", "show", a.id], d).json.error.code, "not_found");
});

test("add-merge reschedules reminders, then cancels reminder and polling on cancelled", () => {
  const d = db();
  const a = ok(["order", "add", "--retailer", "AudioStore", "--provider", "shop", "--order-ref", "M-9", "--return-deadline", "2026-12-01"], d).order;
  const reminder = ok(["order", "reminder-add", a.id, "--destination", "chat-1"], d).reminder;
  ok(["order", "start-polling", a.id, "--destination", "chat-1"], d);
  const moved = ok(["order", "add", "--retailer", "AudioStore", "--provider", "shop", "--order-ref", "M-9", "--return-deadline", "2026-12-10"], d);
  assert.equal(moved.created, false);
  assert.equal(moved.reminder_rescheduled, true);
  assert.equal(ok(["order", "reminder-show", reminder.id], d).reminder.fire_at, "2026-12-07T09:00:00.000Z");
  const cancelled = ok(["order", "add", "--retailer", "AudioStore", "--provider", "shop", "--order-ref", "M-9", "--status", "cancelled"], d);
  assert.equal(cancelled.reminder_cancelled, true);
  assert.equal(cancelled.order.polling.enabled, false);
  assert.equal(cancelled.order.polling.stop_reason, "cancelled");
  assert.deepEqual(ok(["order", "reminder-list"], d).reminders, []);
});

test("add-merge keeps an explicitly supplied provider for later reference dedupe", () => {
  const d = db();
  const a = ok(["order", "add", "--retailer", "MegaStore", "--tracking-number", "TRK-P"], d).order;
  assert.equal(a.provider, "manual");
  const merged = ok(["order", "add", "--retailer", "MegaStore", "--tracking-number", "TRK-P", "--provider", "shop", "--order-ref", "O-P"], d);
  assert.equal(merged.created, false);
  assert.equal(merged.order.provider, "shop");
  const again = ok(["order", "add", "--retailer", "MegaStore", "--provider", "shop", "--order-ref", "O-P"], d);
  assert.equal(again.created, false);
  assert.equal(again.order.id, a.id);
});

test("clear-delivery-estimate clears text, source and checked-at too", () => {
  const d = db();
  const a = ok(["order", "add", "--retailer", "AudioStore", "--provider", "shop", "--order-ref", "E-1"], d).order;
  const doc = JSON.stringify({ format: "openclaw-shopping-order-check", format_version: 1, outcome: "ok", source: "shop", order: { order_ref: "E-1", delivery_estimate: "2026-11-10", delivery_estimate_text: "by Nov 10" } });
  const checked = ok(["order", "record-check", a.id, "--input-json", doc], d, "2026-11-02T10:00:00.000Z").order;
  assert.equal(checked.delivery_estimate_text, "by Nov 10");
  const cleared = ok(["order", "edit", a.id, "--clear-delivery-estimate"], d).order;
  assert.equal(cleared.delivery_estimate, null);
  assert.equal(cleared.delivery_estimate_text, null);
  assert.equal(cleared.estimate_source, null);
  assert.equal(cleared.estimate_checked_at, null);
  assert.ok(cleared.availability_notes.includes("estimate not available"));
});

test("reopening a history order onto recycled tracking is refused on every mutating path", () => {
  const now = "2026-11-25T10:00:00.000Z";
  // add-merge via provider+order-ref extending the deadline.
  const d = db();
  const a = ok(["order", "add", "--retailer", "Shop", "--tracking-number", "T", "--provider", "shop", "--order-ref", "A-1", "--status", "delivered", "--return-deadline", "2026-11-01"], d, now).order;
  assert.equal(a.in_history, true);
  const b = ok(["order", "add", "--retailer", "Shop", "--tracking-number", "T"], d, now).order;
  const merged = run(["order", "add", "--retailer", "Shop", "--provider", "shop", "--order-ref", "A-1", "--return-deadline", "2026-12-01"], d, now);
  assert.equal(merged.json.error.code, "invalid_input");
  assert.equal(merged.json.error.details.conflicting_order_id, b.id);
  assert.equal(ok(["order", "show", a.id], d, now).order.return_deadline, "2026-11-01");
  // Edit: reopening refused, a non-reopening edit on the history row is fine.
  assert.equal(run(["order", "edit", a.id, "--return-deadline", "2026-12-01"], d, now).json.error.code, "invalid_input");
  const carrier = ok(["order", "edit", a.id, "--carrier", "CarrierCo"], d, now).order;
  assert.equal(carrier.carrier, "CarrierCo");
  assert.equal(carrier.in_history, true);
  // mark-kept after mark-returned would reopen via disposition.
  const d2 = db();
  const c = ok(["order", "add", "--retailer", "Shop", "--tracking-number", "T", "--status", "delivered", "--return-deadline", "2026-12-01"], d2, now).order;
  ok(["order", "mark-returned", c.id], d2, now);
  ok(["order", "add", "--retailer", "Shop", "--tracking-number", "T"], d2, now);
  assert.equal(run(["order", "mark-kept", c.id], d2, now).json.error.code, "invalid_input");
  assert.equal(ok(["order", "show", c.id], d2, now).order.disposition, "returned");
});

test("store files are owner-only (U0 gate)", { skip: process.platform === "win32" }, () => {
  const dir = makeTempDir();
  const d = path.join(dir, "sub", "s.sqlite3");
  ok(["order", "add", "--retailer", "S", "--order-ref", "M-1"], d);
  assert.equal(fs.statSync(d).mode & 0o777, 0o600);
  assert.equal(fs.statSync(path.dirname(d)).mode & 0o777, 0o700);
});

test("order URLs reject CRLF, TAB, and surrounding whitespace; exponent money and calendar dates validated", () => {
  const d = db();
  for (const bad of ["https://example.invalid/a\r\nb", "https://example.invalid/a\tb", "  https://example.invalid/a  "]) {
    assert.equal(run(["order", "add", "--retailer", "S", "--order-ref", "U1", "--tracking-link", bad], d).json.error.code, "invalid_input", bad);
    assert.equal(run(["order", "add", "--retailer", "S", "--order-ref", "U1", "--link", `returns=${bad}`], d).json.error.code, "invalid_input", bad);
  }
  assert.equal(run(["order", "add", "--retailer", "S", "--order-ref", "M1", "--amount", "100.5", "--currency", "JPY"], d).json.error.code, "invalid_input");
  assert.equal(run(["order", "add", "--retailer", "S", "--order-ref", "M1", "--amount", "-5", "--currency", "GBP"], d).json.error.code, "invalid_input");
  assert.equal(run(["order", "add", "--retailer", "S", "--order-ref", "M1", "--amount", "1e5", "--currency", "GBP"], d).json.error.code, "invalid_input");
  assert.equal(run(["order", "add", "--retailer", "S", "--order-ref", "M1", "--amount", "9".repeat(70), "--currency", "GBP"], d).json.error.code, "invalid_input");
  const bhd = ok(["order", "add", "--retailer", "S", "--order-ref", "M2", "--amount", "1.234", "--currency", "bhd"], d).order;
  assert.deepEqual(bhd.amount_paid, { amount: "1.234", currency: "BHD" });
  const jpy = ok(["order", "add", "--retailer", "S", "--order-ref", "M3", "--amount", "500", "--currency", "jpy"], d).order;
  assert.deepEqual(jpy.amount_paid, { amount: "500.00", currency: "JPY" });
  assert.equal(run(["order", "add", "--retailer", "S", "--order-ref", "D1", "--return-deadline", "2026-02-29"], d).json.error.code, "invalid_input");
  assert.equal(run(["order", "add", "--retailer", "S", "--order-ref", "D1", "--delivery-estimate", "2026-02-29"], d).json.error.code, "invalid_input");
});

test("year-boundary offset timestamps rejected; 9999-12-31 delivery estimate does not trigger estimate_passed", () => {
  const d = db();
  assert.equal(run(["order", "add", "--retailer", "S", "--order-ref", "Y1", "--ordered-at", "9999-12-31T23:59:59-05:00"], d).json.error.code, "invalid_input");
  assert.equal(run(["order", "add", "--retailer", "S", "--order-ref", "Y2", "--ordered-at", "0000-01-01T00:00:00+05:00"], d).json.error.code, "invalid_input");
  const o = ok(["order", "add", "--retailer", "S", "--order-ref", "Y3", "--delivery-estimate", "9999-12-31"], d).order;
  ok(["order", "start-polling", o.id, "--destination", "chat-1"], d);
  const due = ok(["order", "due"], d);
  assert.deepEqual(due.stopped, []);
  assert.equal(due.due.length, 1);
  assert.equal(run(["export"], d).json.ok, true);
});

test("order edit rejects --clear-items contradiction and blank items, clears stale estimate text, prioritizes cancel over reschedule", () => {
  const d = db();
  const o = ok(["order", "add", "--retailer", "Shop", "--order-ref", "ED-1", "--item", "Mug", "--return-deadline", "2026-12-01"], d).order;
  assert.equal(run(["order", "edit", o.id, "--item", "Cup", "--clear-items"], d).json.error.code, "invalid_input");
  assert.equal(run(["order", "edit", o.id, "--items-text", "Cup", "--clear-items"], d).json.error.code, "invalid_input");
  assert.equal(run(["order", "edit", o.id, "--item", "   "], d).json.error.code, "invalid_input");
  assert.equal(run(["order", "edit", o.id, "--items-text", "   "], d).json.error.code, "invalid_input");
  ok(["order", "record-check", o.id, "--input-json", JSON.stringify({
    format: "openclaw-shopping-order-check", format_version: 1, outcome: "ok", source: "shop",
    order: { order_ref: "ED-1", delivery_estimate: "2026-11-10", delivery_estimate_text: "8-10 Nov" },
  })], d);
  const moved = ok(["order", "edit", o.id, "--delivery-estimate", "2026-11-25"], d).order;
  assert.equal(moved.delivery_estimate, "2026-11-25");
  assert.equal(moved.delivery_estimate_text, null);
  ok(["order", "reminder-add", o.id, "--destination", "chat-1"], d);
  const cancelled = ok(["order", "edit", o.id, "--status", "cancelled", "--return-deadline", "2026-12-20"], d);
  assert.equal(cancelled.reminder_cancelled, true);
  assert.equal(cancelled.reminder_rescheduled, false);
});

test("recycled tracking lookup prefers open order; concurrent order add and remove stay atomic", async () => {
  const d = db();
  const hist = ok(["order", "add", "--retailer", "Shop", "--tracking-number", "REC-99", "--status", "cancelled"], d).order;
  const open = ok(["order", "add", "--retailer", "Shop", "--tracking-number", "REC-99"], d).order;
  assert.equal(ok(["order", "show", "REC-99"], d).order.id, open.id);
  assert.notEqual(hist.id, open.id);

  const runAsync = (args) => new Promise((resolve) => {
    const child = spawn(process.execPath, [BIN, "--db", d, ...args], {
      env: { ...process.env, OPENCLAW_SHOPPING_NOW: NOW },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.on("close", () => { resolve(JSON.parse(stdout)); });
  });

  const adds = await Promise.all(
    Array.from({ length: 10 }, (_, i) => runAsync(["order", "add", "--retailer", "RaceShop", "--provider", "shop", "--order-ref", "RACE-1", "--item", `Item-${i}`])),
  );
  assert.equal(adds.filter((r) => r.ok).length, 10);
  assert.equal(adds.filter((r) => r.data.created).length, 1);
  const racedId = adds[0].data.order.id;
  assert.equal(ok(["order", "show", racedId], d).order.items.length, 10);

  const removes = await Promise.all(
    Array.from({ length: 10 }, () => runAsync(["order", "remove", racedId])),
  );
  assert.equal(removes.filter((r) => r.ok && r.data.removed).length, 1);
  assert.equal(removes.filter((r) => !r.ok && r.error.code === "not_found").length, 9);
});
