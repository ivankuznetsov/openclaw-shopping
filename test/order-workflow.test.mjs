import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { REPO, runCli } from "./helpers.mjs";
import { approve, begin, ready, session } from "./support/purchase-session.mjs";

// Fake-provider driver: projects synthetic fixtures through the documented
// mapping (references/orders.md) into order-check documents. This validates
// the recording contract and workflow model, not live provider behaviour.
function fixture(name) {
  return JSON.parse(fs.readFileSync(path.join(REPO, "test", "fixtures", "shop-orders", `${name}.json`), "utf8"));
}
function project(fx, stored) {
  if (fx.result === "error") return { format: "openclaw-shopping-order-check", format_version: 1, outcome: "failed", source: fx.provider };
  if (fx.result === "auth_required") return { format: "openclaw-shopping-order-check", format_version: 1, outcome: "auth_required", source: fx.provider };
  if (fx.result === "no_tracking_surface") return { format: "openclaw-shopping-order-check", format_version: 1, outcome: "unsupported", source: fx.provider };
  const order = { order_ref: stored.order_ref };
  if (fx.status) order.status = fx.status;
  if (fx.carrier) order.carrier = fx.carrier;
  if (fx.tracking_number) order.tracking_number = fx.tracking_number;
  if (fx.tracking_link) order.tracking_link = fx.tracking_link;
  if (fx.delivery_estimate_latest) order.delivery_estimate = fx.delivery_estimate_latest;
  if (fx.delivery_estimate_text) order.delivery_estimate_text = fx.delivery_estimate_text;
  if (fx.return_deadline) order.return_deadline = fx.return_deadline;
  if (fx.items) order.items = fx.items.map((i) => ({ text: i.title, status: i.status }));
  return { format: "openclaw-shopping-order-check", format_version: 1, outcome: "ok", source: fx.provider, order };
}
function confirmedOrder() {
  const s = session();
  let a = ready(s);
  a = approve(s, a);
  assert.equal(begin(s, a).status, 0);
  s.ok(["purchase", "confirm", a.id, "--checkout-id", a.checkout_id, "--provider-status", "completed", "--order-id", "123-1234567-1234567", "--source", "complete", "--paid-total-minor", "2000", "--currency", "GBP"]);
  return s;
}
const LATER = "2026-11-15T12:00:00.000Z";

test("manual tracking updates preserve the identity of a confirmed Shop order", () => {
  const s = confirmedOrder();
  const order = s.ok(["order", "show", "Coat"]).order;
  const byTracking = ["order", "add", "--retailer", order.retailer, "--tracking-number", "TRK-1"];
  const byReference = ["order", "add", "--retailer", order.retailer, "--provider", "shop", "--order-ref", order.order_ref];
  s.ok(["order", "edit", order.id, "--tracking-number", "TRK-1"]);

  for (const args of [
    [...byTracking, "--provider", "manual"], [...byTracking, "--provider", "other"],
    [...byTracking, "--order-ref", "OTHER-REF"],
    ["order", "edit", order.id, "--order-ref", "OTHER-REF"], ["order", "edit", order.id, "--order-ref", ""],
  ]) {
    const result = s.call([...args, "--carrier", "Wrong carrier"]);
    assert.equal(result.json?.error?.code, "invalid_input", JSON.stringify(args));
    assert.equal(s.ok(["order", "show", order.id]).order.carrier, null);
  }

  const merged = s.ok([...byTracking, "--carrier", "Courier"]);
  assert.equal(merged.created, false);
  assert.equal(merged.order.order_reference_id, order.order_reference_id);
  assert.equal(s.ok(byReference).order.id, order.id);
  assert.equal(s.ok(["order", "list", "--status", "all"]).orders.length, 1);

  // Confirmed order item binding cannot be cleared or reassigned to an unrelated item.
  const unrelated = s.ok(["item", "add", "Unrelated Hat"]).item;
  for (const args of [
    ["order", "edit", order.id, "--item-ref", unrelated.id],
    ["order", "edit", order.id, "--clear-item"],
    [...byReference, "--item-ref", unrelated.id],
    [...byTracking, "--item-ref", unrelated.id],
  ]) {
    const res = s.call(args);
    assert.equal(res.json?.error?.code, "invalid_input", JSON.stringify(args));
    assert.equal(s.ok(["order", "show", order.id]).order.item_id, order.item_id);
  }
  assert.equal(s.ok(["order", "show", "Coat"]).order.id, order.id);
});

test("purchase confirm rebinds a pre-existing manual order linked to a different item", () => {
  const s = session();
  const wrongItem = s.ok(["item", "add", "Wrong Item"]).item;
  let a = ready(s);
  a = approve(s, a);
  assert.equal(begin(s, a).status, 0);
  const manual = s.ok(["order", "add", "--retailer", "fixture.example", "--provider", "shop", "--order-ref", "REBIND-1", "--item-ref", wrongItem.id]).order;
  assert.equal(manual.item_id, wrongItem.id);
  s.ok(["purchase", "confirm", a.id, "--checkout-id", a.checkout_id, "--provider-status", "completed", "--order-id", "REBIND-1", "--source", "complete", "--paid-total-minor", "2000", "--currency", "GBP"]);
  const shown = s.ok(["order", "show", "Coat"]).order;
  assert.equal(shown.id, manual.id);
  assert.equal(shown.source, "provider");
  assert.notEqual(shown.item_id, wrongItem.id);
});

test("acceptance 1: confirmed Shop purchase auto-records an order, recallable after restart", () => {
  const s = confirmedOrder();
  const orders = s.ok(["order", "list", "--status", "all"]).orders;
  assert.equal(orders.length, 1);
  assert.equal(orders[0].source, "provider");
  assert.equal(orders[0].provider, "shop");
  assert.equal(orders[0].order_ref, "123-1234567-1234567");
  assert.equal(orders[0].polling.enabled, false);
  assert.deepEqual(orders[0].amount_paid, { amount: "20.00", currency: "GBP" });
  // Fresh process against the same store (restart).
  const r = runCli(["order", "show", "Coat"], { db: s.db });
  assert.equal(r.json.data.order.order_ref, "123-1234567-1234567");
});

test("acceptance 2+3+4 via fake provider: estimate flow, requested reminder, unsupported degradation", () => {
  const s = confirmedOrder();
  const stored = s.ok(["order", "show", "Coat"]).order;
  const record = (fx, now, extra = []) => s.ok(["order", "record-check", stored.id, "--input-json", JSON.stringify(project(fx, stored)), ...extra], now);
  const shipped = record(fixture("shipped"), LATER);
  assert.equal(shipped.order.status, "shipped");
  assert.equal(shipped.order.delivery_estimate, "2026-11-20");
  assert.equal(shipped.order.return_deadline, "2026-12-20");
  const moved = record(fixture("estimate-moved"), "2026-11-16T12:00:00.000Z");
  assert.equal(moved.order.delivery_estimate, "2026-11-24");
  const failed = record(fixture("provider-error"), "2026-11-17T12:00:00.000Z");
  assert.equal(failed.order.delivery_estimate, "2026-11-24");
  const auth = record(fixture("auth-required"), "2026-11-18T12:00:00.000Z");
  assert.ok(auth.order.availability_notes.some((n) => n.endsWith("needs you to reconnect")));
  // Reminder only on request, then claim/send/ack with no duplicate send.
  assert.deepEqual(s.ok(["order", "reminder-list", "--status", "all"]).reminders, []);
  const reminder = s.ok(["order", "reminder-add", stored.id, "--destination", "chat-1"], "2026-11-18T12:00:00.000Z").reminder;
  assert.equal(reminder.fire_at, "2026-12-17T09:00:00.000Z");
  const sent = [];
  const claim = s.ok(["order", "reminder-claim", reminder.id], "2026-12-17T09:30:00.000Z");
  if (claim.claimed) sent.push(claim.text);
  assert.equal(s.ok(["order", "reminder-claim", reminder.id], "2026-12-17T09:31:00.000Z").claimed, false);
  s.ok(["order", "reminder-sent", reminder.id], "2026-12-17T09:32:00.000Z");
  assert.equal(sent.length, 1);
  // Unsupported provider on a second order: no invented status or estimate.
  const manual = s.ok(["order", "add", "--retailer", "fixture.example", "--order-ref", "FX-2", "--provider", "shop"]).order;
  const un = s.ok(["order", "record-check", manual.id, "--input-json", JSON.stringify(project(fixture("no-tracking"), manual))], LATER);
  assert.equal(un.order.tracking_state, "unsupported");
  assert.ok(un.order.availability_notes.includes("Tracking isn't available from fixture.example"));
  assert.equal(un.order.delivery_estimate, null);
});

test("scheduled tick simulation: due -> check -> one notification -> confirm -> silent repeat", () => {
  const s = confirmedOrder();
  const stored = s.ok(["order", "show", "Coat"]).order;
  s.ok(["order", "start-polling", stored.id, "--destination", "chat-1"]);
  const deliveredTexts = [];
  const tick = (now) => {
    const { due } = s.ok(["order", "due"], now);
    for (const o of due) s.ok(["order", "record-check", o.id, "--scheduled", "--input-json", JSON.stringify(project(fixture("shipped"), o))], now);
    for (const n of s.ok(["order", "notifications"], now).notifications) {
      deliveredTexts.push(n.payload.text);
      s.ok(["order", "confirm-delivery", n.id], now);
    }
  };
  tick("2026-11-15T12:00:00.000Z");
  assert.ok(deliveredTexts.length >= 1);
  const count = deliveredTexts.length;
  tick("2026-11-15T18:00:00.000Z");
  assert.equal(deliveredTexts.length, count, "identical second tick is silent");
});
