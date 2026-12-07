import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { makeTempDir, runCli } from "./helpers.mjs";

const T0 = "2026-11-01T10:00:00.000Z";
function db() { return path.join(makeTempDir(), "s.sqlite3"); }
function run(args, d, now = T0, extra = {}) { return runCli(args, { db: d, env: { OPENCLAW_SHOPPING_NOW: now }, ...extra }); }
function ok(args, d, now, extra) { const r = run(args, d, now, extra); assert.equal(r.json?.ok, true, JSON.stringify(r.json)); return r.json.data; }

function buildStore(d) {
  const item = ok(["item", "add", "Wireless headphones"], d).item;
  const o = ok(["order", "add", "--retailer", "AudioStore", "--provider", "shop", "--order-ref", "AUD-1",
    "--item-ref", item.id, "--item", "Wireless headphones", "--return-deadline", "2026-12-01",
    "--amount", "99.50", "--currency", "GBP", "--link", "returns=https://example.invalid/returns"], d).order;
  ok(["order", "start-polling", o.id, "--destination", "chat-1"], d);
  ok(["order", "record-check", o.id, "--scheduled", "--input-json", JSON.stringify({
    format: "openclaw-shopping-order-check", format_version: 1, outcome: "ok", source: "shop",
    order: { order_ref: "AUD-1", status: "shipped", delivery_estimate: "2026-11-10" },
  })], d, "2026-11-02T10:00:00.000Z");
  ok(["order", "record-check", o.id, "--input-json", JSON.stringify({
    format: "openclaw-shopping-order-check", format_version: 1, outcome: "failed", source: "shop",
  })], d, "2026-11-03T10:00:00.000Z");
  const r1 = ok(["order", "reminder-add", o.id, "--destination", "chat-A"], d, "2026-11-03T11:00:00.000Z").reminder;
  const m = ok(["order", "add", "--retailer", "CornerShop", "--tracking-number", "CS-TRK", "--return-deadline", "2026-12-05"], d).order;
  const r2 = ok(["order", "reminder-add", m.id, "--at", "2026-11-20T09:00:00.000Z", "--destination", "chat-B"], d, "2026-11-03T11:00:00.000Z").reminder;
  return { o, m, r1, r2 };
}

test("export/import round-trip restores orders, notifications, reminders verbatim", () => {
  const d = db();
  buildStore(d);
  const beforeOrders = ok(["order", "list", "--status", "all"], d, "2026-11-03T12:00:00.000Z").orders;
  const beforeReminders = ok(["order", "reminder-list", "--status", "all"], d).reminders;
  const beforeNotifs = ok(["order", "notifications", "--status", "all"], d).notifications;
  assert.ok(beforeNotifs.length >= 1);
  const out = path.join(makeTempDir(), "export.json");
  const exported = ok(["export", "--out", out], d);
  assert.equal(exported.counts.orders, 2);
  assert.equal(exported.counts.order_reminders, 2);
  assert.ok(exported.counts.order_notifications >= 1);
  assert.equal(fs.statSync(out).mode & 0o777, 0o600);
  ok(["delete-all", "--confirm-delete-all"], d);
  const fresh = db();
  const imported = ok(["import", out], fresh);
  assert.equal(imported.counts.orders, 2);
  assert.deepEqual(ok(["order", "list", "--status", "all"], fresh, "2026-11-03T12:00:00.000Z").orders, beforeOrders);
  assert.deepEqual(ok(["order", "reminder-list", "--status", "all"], fresh).reminders, beforeReminders);
  assert.deepEqual(ok(["order", "notifications", "--status", "all"], fresh).notifications, beforeNotifs);
  // Reminder destinations survive distinctly after restore.
  const dests = ok(["order", "reminder-list"], fresh).reminders.map((r) => r.destination).sort();
  assert.deepEqual(dests, ["chat-A", "chat-B"]);
});

test("malformed order documents refused with the store unchanged", () => {
  const d = db();
  buildStore(d);
  const doc = ok(["export"], d);
  const mutations = {
    "bad link kind": (x) => { x.data.orders[0].links.push({ id: x.data.orders[0].links[0].id.replace(/.$/, "Z"), kind: "tracking", url: "https://example.invalid/", source: "user", position: 9, created_at: T0, updated_at: T0 }); },
    "duplicate provider ref": (x) => { const c = structuredClone(x.data.orders[0]); c.id = "01ARZ3NDEKTSV4RRFFQ69G5FAV"; c.items = []; c.links = []; x.data.orders.push(c); },
    "two pending reminders": (x) => { const c = structuredClone(x.data.order_reminders[0]); c.id = "01ARZ3NDEKTSV4RRFFQ69G5FAV"; x.data.order_reminders.push(c); },
    "reminder without destination": (x) => { x.data.order_reminders[0].destination = ""; },
    "credentialed url": (x) => { x.data.orders[0].tracking_link = "https://u:p@example.invalid/"; },
    "pan in item text": (x) => { x.data.orders[0].items[0].text = "card 4111 1111 1111 1111"; },
    "credential in estimate source": (x) => { x.data.orders[0].estimate_source = "token: abc"; },
    "credential in last check source": (x) => { x.data.orders[0].last_check_source = "password: abc"; },
    "credential in notification destination": (x) => { x.data.orders[0].notification_destination = "secret: abc"; },
    "credential in reminder destination": (x) => { x.data.order_reminders[0].destination = "token: abc"; },
    "todero order mapping": (x) => { x.data.todero_mappings = [{ id: "01ARZ3NDEKTSV4RRFFQ69G5FAV", local_entity_type: "order", local_id: x.data.orders[0].id, todero_id: "t-1", created_at: T0 }]; },
    "dangling item": (x) => { x.data.orders[0].item_id = "01ARZ3NDEKTSV4RRFFQ69G5FAV"; },
  };
  for (const [label, mutate] of Object.entries(mutations)) {
    const copy = structuredClone(doc);
    mutate(copy);
    const target = db();
    const r = runCli(["import", "-"], { db: target, input: JSON.stringify(copy), env: { OPENCLAW_SHOPPING_NOW: T0 } });
    assert.equal(r.json?.ok, false, label);
    assert.equal(r.json.error.code, "invalid_input", label);
    assert.equal(ok(["order", "list", "--status", "all"], target).orders.length, 0, label);
  }
});

test("pre-v5 export materializes orders from confirmed references; removed order stays removed at v5", async () => {
  const { session, ready, approve, begin } = await import("./support/purchase-session.mjs");
  const s = session();
  let a = ready(s); a = approve(s, a);
  assert.equal(begin(s, a).status, 0);
  s.ok(["purchase", "confirm", a.id, "--checkout-id", a.checkout_id, "--provider-status", "completed", "--order-id", "ORD-LEGACY-1", "--source", "complete"]);
  const doc = s.ok(["export"]);
  // Simulate a pre-tracking (v4) document: drop order collections.
  const legacy = structuredClone(doc);
  legacy.schema_version = 4;
  delete legacy.data.orders; delete legacy.data.order_notifications; delete legacy.data.order_reminders;
  const target = db();
  const imported = runCli(["import", "-"], { db: target, input: JSON.stringify(legacy) });
  assert.equal(imported.json?.ok, true, JSON.stringify(imported.json));
  const orders = ok(["order", "list", "--status", "all"], target).orders;
  assert.equal(orders.length, 1);
  assert.equal(orders[0].order_ref, "ORD-LEGACY-1");
  assert.equal(orders[0].polling.enabled, false);
  // At current version an intentionally removed order stays removed.
  const current = structuredClone(doc);
  current.data.orders = [];
  const target2 = db();
  assert.equal(runCli(["import", "-"], { db: target2, input: JSON.stringify(current) }).json?.ok, true);
  assert.equal(ok(["order", "list", "--status", "all"], target2).orders.length, 0);
});

test("long item text and three-decimal paid amounts survive export/import", () => {
  const d = db();
  const longText = "x".repeat(1001);
  ok(["order", "add", "--retailer", "MegaStore", "--provider", "shop", "--order-ref", "L-1", "--item", longText, "--amount", "1.001", "--currency", "KWD"], d);
  const doc = ok(["export"], d);
  const target = db();
  const r = runCli(["import", "-"], { db: target, input: JSON.stringify(doc), env: { OPENCLAW_SHOPPING_NOW: T0 } });
  assert.equal(r.json?.ok, true, JSON.stringify(r.json));
  const [order] = ok(["order", "list", "--status", "all"], target).orders;
  assert.equal(order.items[0].text, longText);
  assert.deepEqual(order.amount_paid, { amount: "1.001", currency: "KWD" });
});

test("pre-v5 backfill preserves an exact three-decimal paid total", async () => {
  const { session, ready, approve, begin } = await import("./support/purchase-session.mjs");
  const s = session();
  let a = ready(s); a = approve(s, a);
  assert.equal(begin(s, a).status, 0);
  s.ok(["purchase", "confirm", a.id, "--checkout-id", a.checkout_id, "--provider-status", "completed", "--order-id", "ORD-KWD-1", "--source", "complete", "--paid-total-minor", "1001", "--currency", "KWD"]);
  assert.deepEqual(s.ok(["order", "list", "--status", "all"]).orders[0].amount_paid, { amount: "1.001", currency: "KWD" });
  const legacy = structuredClone(s.ok(["export"]));
  legacy.schema_version = 4;
  delete legacy.data.orders; delete legacy.data.order_notifications; delete legacy.data.order_reminders;
  const target = db();
  const imported = runCli(["import", "-"], { db: target, input: JSON.stringify(legacy) });
  assert.equal(imported.json?.ok, true, JSON.stringify(imported.json));
  assert.deepEqual(ok(["order", "list", "--status", "all"], target).orders[0].amount_paid, { amount: "1.001", currency: "KWD" });
});

test("recycled tracking number shared by history and open rows imports cleanly", () => {
  const d = db();
  const a = ok(["order", "add", "--retailer", "MegaStore", "--tracking-number", "RECYCLED1"], d).order;
  ok(["order", "edit", a.id, "--status", "cancelled"], d);
  ok(["order", "add", "--retailer", "MegaStore", "--tracking-number", "RECYCLED1"], d);
  const doc = ok(["export"], d);
  const target = db();
  const r = runCli(["import", "-"], { db: target, input: JSON.stringify(doc), env: { OPENCLAW_SHOPPING_NOW: T0 } });
  assert.equal(r.json?.ok, true, JSON.stringify(r.json));
  assert.equal(ok(["order", "list", "--status", "all"], target).orders.length, 2);
});

test("polling an imported undated delivery preserves history when its tracking number has been reused", () => {
  const d = db();
  const now = "2026-12-15T10:00:00.000Z";
  const add = ["order", "add", "--retailer", "MegaStore", "--tracking-number", "RECYCLED1"];
  const previous = ok([...add, "--status", "delivered", "--provider", "shop", "--order-ref", "OLD-1"], d).order;
  const current = ok(add, d, now).order;
  ok(["order", "start-polling", current.id], d, now);
  const doc = ok(["export"], d, now);
  const legacy = doc.data.orders.find((o) => o.id === previous.id);
  Object.assign(legacy, { delivered_at: null, poll_enabled: true, poll_enabled_at: T0, next_poll_at: T0 });

  const target = db();
  ok(["import", "-"], target, now, { input: JSON.stringify(doc) });
  const tick = ok(["order", "due"], target, now);
  assert.deepEqual(tick.stopped, [previous.id]);
  assert.deepEqual(tick.due.map((o) => o.id), [current.id]);
  ok(["order", "stop-polling", previous.id], target, now);
  ok(["order", "edit", previous.id, "--status", "delivered"], target, now);
  ok([...add, "--status", "delivered", "--provider", "shop", "--order-ref", "OLD-1"], target, now);
  const restored = db();
  ok(["import", "-"], restored, now, { input: JSON.stringify(ok(["export"], target, now)) });
  const [history] = ok(["order", "list", "--status", "history"], restored, now).orders;
  assert.equal(history.id, previous.id);
  assert.equal(history.delivered_at, null);
  const reopen = run(["order", "edit", previous.id, "--status", "shipped"], restored, now);
  assert.equal(reopen.json.error.code, "invalid_input");
});

test("order import rejects padded dates, empty/control-char refs, non-string money, huge offset_days, and inconsistent states", async () => {
  const d = db();
  buildStore(d);
  const doc = ok(["export"], d);
  const badCases = {
    "padded return_deadline": (x) => { x.data.orders[0].return_deadline = "  2026-12-01  "; },
    "padded delivery_estimate": (x) => { x.data.orders[0].delivery_estimate = "  2026-11-10  "; },
    "empty order_ref": (x) => { x.data.orders[0].order_ref = ""; },
    "control char order_ref": (x) => { x.data.orders[0].order_ref = "AUD-1\r\n"; },
    "padded tracking_number": (x) => { x.data.orders[1].tracking_number = "  CS-TRK  "; },
    "control char provider": (x) => { x.data.orders[0].provider = "shop\x00evil"; },
    "crlf carrier": (x) => { x.data.orders[0].carrier = "\r\n\t"; },
    "crlf tracking_link": (x) => { x.data.orders[0].tracking_link = "https://example.invalid/a\r\nb"; },
    "array amount_paid": (x) => { x.data.orders[0].amount_paid = { amount: ["99.50"], currency: ["GBP"] }; },
    "year-overflow ordered_at": (x) => { x.data.orders[0].ordered_at = "9999-12-31T23:59:59-05:00"; },
    "delivered_at while placed": (x) => { x.data.orders[0].status = "placed"; x.data.orders[0].delivered_at = T0; },
    "cancelled_at while placed": (x) => { x.data.orders[0].status = "placed"; x.data.orders[0].cancelled_at = T0; },
    "disposition_at without disposition": (x) => { x.data.orders[0].disposition = null; x.data.orders[0].disposition_at = T0; },
    "deadline_source without deadline": (x) => { x.data.orders[0].return_deadline = null; x.data.orders[0].return_deadline_source = "user"; },
    "check outcome without timestamp": (x) => { x.data.orders[0].last_check_outcome = "failed"; x.data.orders[0].last_checked_at = null; },
    "huge reminder offset_days": (x) => { x.data.order_reminders[0].offset_days = 999999999; },
    "sent reminder without sent_at": (x) => { x.data.order_reminders[0].status = "sent"; x.data.order_reminders[0].sent_at = null; },
    "claimed reminder without claimed_at": (x) => { x.data.order_reminders[0].status = "claimed"; x.data.order_reminders[0].claimed_at = null; },
    "pending reminder with sent_at": (x) => { x.data.order_reminders[0].status = "pending"; x.data.order_reminders[0].sent_at = T0; },
    "delivered notification without delivered_at": (x) => { x.data.order_notifications[0].status = "delivered"; x.data.order_notifications[0].delivered_at = null; },
    "pending notification with delivered_at": (x) => { x.data.order_notifications[0].status = "pending"; x.data.order_notifications[0].delivered_at = T0; },
  };
  for (const [label, mutate] of Object.entries(badCases)) {
    const copy = structuredClone(doc);
    mutate(copy);
    const target = db();
    const r = runCli(["import", "-"], { db: target, input: JSON.stringify(copy), env: { OPENCLAW_SHOPPING_NOW: T0 } });
    assert.equal(r.json?.ok, false, label);
    assert.equal(r.json.error.code, "invalid_input", label);
    assert.equal(ok(["order", "list", "--status", "all"], target).orders.length, 0, label);
  }
  // Pre-v5 backfill orders offset created_at instants chronologically and normalizes whitespace provider/ref.
  const { backfillOrdersFromReferences } = await import("../src/order-transfer.mjs");
  const { createIdGenerator } = await import("../src/ids.mjs");
  const backfilled = backfillOrdersFromReferences([
    { id: "01ARZ3NDEKTSV4RRFFQ69G5FB2", item_id: null, provider: "shop", order_ref: "OFF-1", status: "confirmed", placed_at: "2026-01-01T10:00:00+05:00", created_at: "2026-01-01T10:00:00+05:00", shop: "early.example" },
    { id: "01ARZ3NDEKTSV4RRFFQ69G5FB1", item_id: null, provider: "shop", order_ref: "OFF-1", status: "confirmed", placed_at: "2026-01-01T08:00:00.000Z", created_at: "2026-01-01T08:00:00.000Z", shop: "late.example" },
    { id: "01ARZ3NDEKTSV4RRFFQ69G5FB3", item_id: null, provider: "   ", order_ref: "   ", status: null, placed_at: null, created_at: T0 },
  ], new Set(), createIdGenerator());
  assert.equal(backfilled.length, 2);
  assert.equal(backfilled[0].order_reference_id, "01ARZ3NDEKTSV4RRFFQ69G5FB2");
  assert.equal(backfilled[0].retailer, "early.example");
  assert.equal(backfilled[1].provider, "unknown");
  assert.equal(backfilled[1].order_ref, null);
});
