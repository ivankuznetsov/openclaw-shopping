import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { makeTempDir, runCli } from "./helpers.mjs";

const T0 = "2026-11-01T10:00:00.000Z";
function db() { return path.join(makeTempDir(), "s.sqlite3"); }
function run(args, d, now = T0) { return runCli(args, { db: d, env: { OPENCLAW_SHOPPING_NOW: now } }); }
function ok(args, d, now) { const r = run(args, d, now); assert.equal(r.json?.ok, true, JSON.stringify(r.json)); return r.json.data; }
function check(order, extra = {}) {
  return JSON.stringify({ format: "openclaw-shopping-order-check", format_version: 1, outcome: "ok", source: "shop", order, ...extra });
}
function addOrder(d, extra = []) {
  return ok(["order", "add", "--retailer", "AudioStore", "--order-ref", "AUD-1", "--provider", "shop", ...extra], d).order;
}

test("acceptance 2: estimate updates in place; failed check preserves it", () => {
  const d = db();
  const o = addOrder(d);
  const r1 = ok(["order", "record-check", o.id, "--input-json", check({ order_ref: "AUD-1", status: "shipped", delivery_estimate: "2026-11-10" })], d, "2026-11-02T10:00:00.000Z");
  assert.equal(r1.order.id, o.id);
  assert.equal(r1.order.delivery_estimate, "2026-11-10");
  assert.equal(r1.order.estimate_source, "shop");
  const r2 = ok(["order", "record-check", o.id, "--input-json", check({ order_ref: "AUD-1", delivery_estimate: "2026-11-14" })], d, "2026-11-03T10:00:00.000Z");
  assert.equal(r2.order.id, o.id);
  assert.equal(r2.order.delivery_estimate, "2026-11-14");
  assert.deepEqual(r2.changes, [{ field: "delivery_estimate", from: "2026-11-10", to: "2026-11-14" }]);
  assert.equal(ok(["order", "list", "--status", "all"], d).orders.length, 1);
  const failed = JSON.stringify({ format: "openclaw-shopping-order-check", format_version: 1, outcome: "failed", source: "shop" });
  const r3 = ok(["order", "record-check", o.id, "--input-json", failed], d, "2026-11-04T10:00:00.000Z");
  assert.equal(r3.order.delivery_estimate, "2026-11-14");
  assert.equal(r3.order.estimate_checked_at, "2026-11-03T10:00:00.000Z");
  assert.equal(r3.order.status, "shipped");
  assert.equal(r3.order.last_check.outcome, "failed");
  assert.ok(r3.order.availability_notes.some((n) => n.startsWith("Couldn't reach AudioStore just now (last checked 2026-11-03")));
  assert.equal(r3.order.tracking_state, "unreachable");
});

test("check document strictness and identifier binding write nothing on refusal", () => {
  const d = db();
  const o = addOrder(d);
  const before = ok(["order", "show", o.id], d).order;
  const cases = [
    JSON.stringify({ format: "openclaw-shopping-order-check", format_version: 1, outcome: "ok", source: "shop", order: { order_ref: "AUD-1" }, bogus: 1 }),
    JSON.stringify({ format: "wrong", format_version: 1, outcome: "ok", source: "shop", order: { order_ref: "AUD-1" } }),
    JSON.stringify({ format: "openclaw-shopping-order-check", format_version: 1, outcome: "failed", source: "shop", order: { order_ref: "AUD-1" } }),
    check({ order_ref: "AUD-1", amount_amount: "10.00" }),
    check({ order_ref: "OTHER", status: "shipped" }),
    check({ status: "shipped" }),
    check({ order_ref: "AUD-1", tracking_link: "https://u:p@example.invalid/" }),
    check({ order_ref: "AUD-1", items: [{ text: "card 4111 1111 1111 1111" }] }),
  ];
  for (const doc of cases) {
    assert.equal(run(["order", "record-check", o.id, "--input-json", doc], d).json.error?.code, "invalid_input", doc);
  }
  assert.deepEqual(ok(["order", "show", o.id], d).order, before);
});

test("unsupported and auth_required degradation wordings are distinct (acceptance 4)", () => {
  const d = db();
  const o = addOrder(d);
  const un = ok(["order", "record-check", o.id, "--input-json", JSON.stringify({ format: "openclaw-shopping-order-check", format_version: 1, outcome: "unsupported", source: "shop" })], d);
  assert.equal(un.order.tracking_state, "unsupported");
  assert.ok(un.order.availability_notes.includes("Tracking isn't available from AudioStore"));
  assert.equal(un.order.delivery_estimate, null);
  const auth = ok(["order", "record-check", o.id, "--input-json", JSON.stringify({ format: "openclaw-shopping-order-check", format_version: 1, outcome: "auth_required", source: "shop" })], d, "2026-11-02T10:00:00.000Z");
  assert.equal(auth.order.tracking_state, "auth_required");
  assert.ok(auth.order.availability_notes.includes("AudioStore needs you to reconnect"));
  // Manual deadline entry still works on an unsupported order.
  assert.equal(ok(["order", "edit", o.id, "--return-deadline", "2026-12-20"], d).order.return_deadline, "2026-12-20");
});

test("item-level derivation and terminal stickiness", () => {
  const d = db();
  const o = addOrder(d);
  const mixed = ok(["order", "record-check", o.id, "--input-json", check({ order_ref: "AUD-1", items: [{ text: "A", status: "delivered" }, { text: "B", status: "shipped" }] })], d);
  assert.equal(mixed.order.status, "partially_delivered");
  const unknown = ok(["order", "record-check", o.id, "--input-json", check({ order_ref: "AUD-1", items: [{ text: "A" }] })], d, "2026-11-02T10:00:00.000Z");
  assert.equal(unknown.order.status, "partially_delivered");
  const done = ok(["order", "record-check", o.id, "--input-json", check({ order_ref: "AUD-1", status: "delivered" })], d, "2026-11-03T10:00:00.000Z");
  assert.equal(done.order.status, "delivered");
  const later = ok(["order", "record-check", o.id, "--input-json", check({ order_ref: "AUD-1", status: "shipped" })], d, "2026-11-04T10:00:00.000Z");
  assert.equal(later.order.status, "delivered");
  assert.equal(later.order.last_check.outcome, "ok");
});

test("polling is opt-in only; due cadence and stop rules", () => {
  const d = db();
  const o = addOrder(d);
  assert.equal(o.polling.enabled, false);
  assert.deepEqual(ok(["order", "due"], d).due, []);
  ok(["order", "start-polling", o.id, "--destination", "chat-1"], d);
  assert.equal(ok(["order", "due"], d).due.length, 1);
  const checked = ok(["order", "record-check", o.id, "--scheduled", "--input-json", check({ order_ref: "AUD-1", status: "placed" })], d, "2026-11-01T12:00:00.000Z");
  assert.equal(checked.order.polling.next_poll_at, "2026-11-01T18:00:00.000Z");
  assert.deepEqual(ok(["order", "due"], d, "2026-11-01T17:00:00.000Z").due, []);
  // 30 days without an estimate pauses polling; manual refresh still works.
  const dueLater = ok(["order", "due"], d, "2026-12-02T10:00:01.000Z");
  assert.deepEqual(dueLater.due, []);
  assert.deepEqual(dueLater.stopped, [o.id]);
  const shown = ok(["order", "show", o.id], d, "2026-12-02T10:00:01.000Z").order;
  assert.equal(shown.polling.stop_reason, "no_estimate");
  const manual = ok(["order", "record-check", o.id, "--input-json", check({ order_ref: "AUD-1", delivery_estimate: "2026-12-20" })], d, "2026-12-02T11:00:00.000Z");
  assert.equal(manual.order.delivery_estimate, "2026-12-20");
  // Estimate + 14 days boundary.
  ok(["order", "start-polling", o.id], d, "2026-12-02T12:00:00.000Z");
  assert.equal(ok(["order", "due"], d, "2027-01-03T12:00:00.000Z").stopped.length, 0);
  assert.deepEqual(ok(["order", "due"], d, "2027-01-04T00:00:00.000Z").stopped, [o.id]);
  assert.equal(ok(["order", "show", o.id], d).order.polling.stop_reason, "estimate_passed");
  assert.equal(run(["order", "start-polling", o.id], d).json.ok, true);
  const delivered = ok(["order", "add", "--retailer", "X", "--order-ref", "D-1", "--status", "delivered"], d).order;
  assert.equal(run(["order", "start-polling", delivered.id], d).json.error.code, "invalid_input");
});

test("scheduled notifications dedupe; on-demand never queues; A-B-A re-notifies", () => {
  const d = db();
  const o = addOrder(d);
  ok(["order", "start-polling", o.id, "--destination", "chat-1"], d);
  const ship = (now, est) => ok(["order", "record-check", o.id, "--scheduled", "--input-json", check({ order_ref: "AUD-1", status: "shipped", delivery_estimate: est })], d, now);
  const n1 = ship("2026-11-02T10:00:00.000Z", "2026-11-10");
  assert.ok(n1.notification);
  assert.equal(ok(["order", "notifications", "--status", "all"], d).notifications.filter((x) => x.status === "pending").length >= 1, true);
  const n2 = ship("2026-11-02T16:00:00.000Z", "2026-11-10");
  assert.equal(n2.notification, null);
  assert.ok(ship("2026-11-03T10:00:00.000Z", "2026-11-12").notification, "A -> B notifies");
  assert.ok(ship("2026-11-04T10:00:00.000Z", "2026-11-10").notification, "B -> A re-notifies");
  assert.equal(ship("2026-11-04T16:00:00.000Z", "2026-11-10").notification, null, "repeated A stays silent");
  // On-demand: changes returned, nothing queued.
  const before = ok(["order", "notifications", "--status", "all"], d).notifications.length;
  const onDemand = ok(["order", "record-check", o.id, "--input-json", check({ order_ref: "AUD-1", delivery_estimate: "2026-11-15" })], d, "2026-11-05T10:00:00.000Z");
  assert.equal(onDemand.notification, null);
  assert.equal(onDemand.changes.length, 1);
  assert.equal(ok(["order", "notifications", "--status", "all"], d).notifications.length, before);
});

test("terminal notification survives automatic poll stop for confirm; user stop makes it stale", () => {
  const d = db();
  const o = addOrder(d);
  ok(["order", "start-polling", o.id, "--destination", "chat-1"], d);
  const done = ok(["order", "record-check", o.id, "--scheduled", "--input-json", check({ order_ref: "AUD-1", status: "delivered" })], d, "2026-11-05T10:00:00.000Z");
  assert.equal(done.order.polling.enabled, false);
  assert.equal(done.order.polling.stop_reason, "delivered");
  const pending = ok(["order", "notifications"], d).notifications.find((n) => n.kind === "delivered");
  assert.ok(pending);
  assert.equal(ok(["order", "fail-delivery", pending.id], d).changed, true);
  assert.ok(ok(["order", "notifications"], d).notifications.some((n) => n.id === pending.id), "undelivered retried in default queue");
  assert.equal(ok(["order", "confirm-delivery", pending.id], d).changed, true);
  // User stop supersedes a pending non-terminal notice.
  const p = ok(["order", "add", "--retailer", "Y", "--order-ref", "Y-1", "--provider", "shop"], d).order;
  ok(["order", "start-polling", p.id, "--destination", "chat-9"], d);
  ok(["order", "record-check", p.id, "--scheduled", "--input-json", check({ order_ref: "Y-1", status: "shipped" })], d, "2026-11-06T10:00:00.000Z");
  const shipN = ok(["order", "notifications", "--order", p.id], d).notifications[0];
  ok(["order", "stop-polling", p.id], d);
  assert.equal(run(["order", "confirm-delivery", shipN.id], d).json.error.code, "invalid_input");
});

test("delivery and a newly reported return deadline can both be notified after the automatic stop", () => {
  const d = db();
  const o = addOrder(d);
  ok(["order", "start-polling", o.id, "--destination", "chat-1"], d);
  const observe = (order) => ok(["order", "record-check", o.id, "--scheduled", "--input-json", check({ order_ref: "AUD-1", ...order })], d);
  observe({ status: "shipped", return_deadline: "2026-12-01" });
  observe({ status: "delivered", return_deadline: "2026-12-05" });
  const queued = ok(["order", "notifications"], d).notifications;
  assert.deepEqual(queued.map((n) => n.kind).sort(), ["delivered", "return_deadline_changed"]);
  const deadline = queued.find((n) => n.kind === "return_deadline_changed");
  assert.match(deadline.payload.text, /2026-12-01 -> 2026-12-05/);
  assert.equal(deadline.payload.destination, "chat-1");
  ok(["order", "fail-delivery", deadline.id], d);
  assert.equal(ok(["order", "confirm-delivery", deadline.id], d).changed, true);
  ok(["order", "stop-polling", o.id], d);
  assert.deepEqual(ok(["order", "notifications"], d).notifications, []);
});

test("a corrected deadline invalidates the queued terminal check's deadline alert", () => {
  const d = db();
  const o = addOrder(d);
  ok(["order", "start-polling", o.id, "--destination", "chat-1"], d);
  const recorded = ok(["order", "record-check", o.id, "--scheduled", "--input-json",
    check({ order_ref: "AUD-1", status: "delivered", return_deadline: "2026-12-05" })], d);
  const deadline = recorded.notification;
  assert.equal(deadline.kind, "return_deadline_changed");
  ok(["order", "edit", o.id, "--return-deadline", "2026-12-09"], d);
  ok(["order", "edit", o.id, "--return-deadline", "2026-12-05"], d);
  assert.deepEqual(ok(["order", "notifications"], d).notifications.map((n) => n.kind), ["delivered"]);
  assert.equal(run(["order", "confirm-delivery", deadline.id], d).json.error.code, "invalid_input");
  assert.equal(ok(["order", "notifications", "--status", "all"], d).notifications.find((n) => n.id === deadline.id).status, "superseded");
});

test("correcting delivery or cancellation retires terminal notices even across a polling restart", () => {
  for (const status of ["delivered", "cancelled"]) {
    const d = db();
    const o = addOrder(d);
    ok(["order", "start-polling", o.id, "--destination", "chat-1"], d);
    const event = check({ order_ref: "AUD-1", status });
    const first = ok(["order", "record-check", o.id, "--scheduled", "--input-json", event], d).notification;
    if (status === "delivered") {
      ok(["order", "fail-delivery", first.id], d);
      ok(["order", "edit", o.id, "--status", "shipped"], d);
    } else {
      assert.equal(addOrder(d, ["--status", "shipped"]).id, o.id);
    }
    assert.deepEqual(ok(["order", "notifications"], d).notifications, []);
    ok(["order", "start-polling", o.id], d);
    assert.deepEqual(ok(["order", "notifications"], d).notifications, []);
    const second = ok(["order", "record-check", o.id, "--scheduled", "--input-json", event], d, "2026-11-02T10:00:00.000Z").notification;
    assert.deepEqual(ok(["order", "notifications"], d).notifications.map((n) => n.id), [second.id]);
    assert.notEqual(second.id, first.id);
    assert.equal(run(["order", "confirm-delivery", first.id], d).json.error.code, "invalid_input");
    assert.equal(ok(["order", "confirm-delivery", second.id], d).changed, true);
  }
});

test("old queued terminal notices are ineligible when an earlier version already corrected the status", () => {
  const d = db();
  const o = addOrder(d);
  ok(["order", "start-polling", o.id], d);
  ok(["order", "record-check", o.id, "--scheduled", "--input-json",
    check({ order_ref: "AUD-1", status: "delivered", return_deadline: "2026-12-05" })], d);
  const doc = ok(["export"], d);
  // Older edits cleared delivered_at but kept the stop reason and pending notices.
  doc.data.orders[0].status = "shipped";
  doc.data.orders[0].delivered_at = null;
  const restored = db();
  assert.equal(runCli(["import", "-"], { db: restored, input: JSON.stringify(doc) }).json.ok, true);
  assert.deepEqual(ok(["order", "notifications"], restored).notifications, []);
  for (const n of doc.data.order_notifications) {
    assert.equal(run(["order", "confirm-delivery", n.id], restored).json.error.code, "invalid_input");
  }
});

test("default notification queue hides notices for a superseded destination", () => {
  const d = db();
  const o = addOrder(d);
  ok(["order", "start-polling", o.id, "--destination", "chat-1"], d);
  ok(["order", "record-check", o.id, "--scheduled", "--input-json", check({ order_ref: "AUD-1", status: "shipped" })], d, "2026-11-02T10:00:00.000Z");
  assert.ok(ok(["order", "notifications"], d).notifications.length >= 1);
  ok(["order", "start-polling", o.id, "--destination", "chat-2"], d, "2026-11-02T11:00:00.000Z");
  assert.deepEqual(ok(["order", "notifications"], d).notifications, []);
  assert.ok(ok(["order", "notifications", "--status", "all"], d).notifications.length >= 1);
});

test("newer estimate supersedes an undelivered estimate notice", () => {
  const d = db();
  const o = addOrder(d);
  ok(["order", "start-polling", o.id, "--destination", "chat-1"], d);
  ok(["order", "record-check", o.id, "--scheduled", "--input-json", check({ order_ref: "AUD-1", delivery_estimate: "2026-11-10" })], d, "2026-11-02T10:00:00.000Z");
  const first = ok(["order", "notifications", "--status", "all"], d).notifications.find((n) => n.kind === "estimate_moved");
  assert.ok(first);
  ok(["order", "fail-delivery", first.id], d);
  ok(["order", "record-check", o.id, "--scheduled", "--input-json", check({ order_ref: "AUD-1", delivery_estimate: "2026-11-12" })], d, "2026-11-03T10:00:00.000Z");
  const all = ok(["order", "notifications", "--status", "all"], d).notifications;
  assert.equal(all.find((n) => n.id === first.id).status, "superseded");
  assert.ok(all.some((n) => n.kind === "estimate_moved" && n.status === "pending" && n.id !== first.id));
});

test("check validates the effective retailer/tracking pair after a retailer change", () => {
  const d = db();
  const a = addOrder(d);
  ok(["order", "add", "--retailer", "OtherShop", "--tracking-number", "TRK9"], d);
  const r = run(["order", "record-check", a.id, "--input-json", check({ order_ref: "AUD-1", retailer: "OtherShop", tracking_number: "TRK9" })], d, "2026-11-02T10:00:00.000Z");
  assert.equal(r.json.error.code, "invalid_input");
  const shown = ok(["order", "show", a.id], d).order;
  assert.equal(shown.retailer, "AudioStore");
  assert.equal(shown.tracking_number, null);
});

test("deadline extension reopening a history order onto recycled tracking is refused, writes nothing", () => {
  const d = db();
  const now = "2026-11-25T10:00:00.000Z";
  const a = ok(["order", "add", "--retailer", "Shop", "--tracking-number", "T", "--status", "delivered", "--return-deadline", "2026-11-01"], d, now).order;
  assert.equal(a.in_history, true);
  const b = ok(["order", "add", "--retailer", "Shop", "--tracking-number", "T"], d, now).order;
  assert.notEqual(b.id, a.id);
  assert.equal(b.in_history, false);
  // Retailer/tracking do not change, but the effective post-update row would
  // be open again and collide with the recycled open order.
  const r = run(["order", "record-check", a.id, "--input-json", check({ tracking_number: "T", return_deadline: "2026-12-01" })], d, now);
  assert.equal(r.json.error.code, "invalid_input");
  assert.equal(r.json.error.details.conflicting_order_id, b.id);
  const shown = ok(["order", "show", a.id], d, now).order;
  assert.equal(shown.return_deadline, "2026-11-01");
  assert.equal(shown.in_history, true);
  assert.equal(shown.last_check, null);
  assert.equal(run(["export"], d, now).json.ok, true);
  // A deadline change that keeps the order in history stays allowed.
  const stillHistory = ok(["order", "record-check", a.id, "--input-json", check({ tracking_number: "T", return_deadline: "2026-11-02" })], d, now);
  assert.equal(stillHistory.order.return_deadline, "2026-11-02");
  assert.equal(stillHistory.order.in_history, true);
});

test("record-check rejects NUL/CRLF URLs, non-string money, year-overflow checked_at, and clears stale estimate text on move", () => {
  const d = db();
  const o = addOrder(d);
  const badDocs = [
    check({ order_ref: "AUD-1", tracking_link: "https://example.invalid/a\r\nb" }),
    check({ order_ref: "AUD-1", tracking_link: "https://example.invalid/a\x00b" }),
    check({ order_ref: "AUD-1", links: [{ kind: "returns", url: "https://example.invalid/r\r\nFake: 1" }] }),
    check({ order_ref: "AUD-1", amount_amount: [10], amount_currency: ["GBP"] }),
    check({ order_ref: "AUD-1", amount_amount: 10.5, amount_currency: "GBP" }),
    check({ order_ref: "AUD-1", status: "shipped" }, { checked_at: "9999-12-31T23:59:59-05:00" }),
    '{"format":"openclaw-shopping-order-check","format_version":1,"outcome":"ok","source":"shop","__proto__":{"x":1},"order":{"order_ref":"AUD-1"}}',
  ];
  for (const doc of badDocs) {
    const r = runCli(["order", "record-check", o.id, "--input", "-"], { db: d, input: doc, env: { OPENCLAW_SHOPPING_NOW: T0 } });
    assert.equal(r.json.error?.code, "invalid_input", doc);
  }
  ok(["order", "record-check", o.id, "--input-json", check({ order_ref: "AUD-1", delivery_estimate: "2026-11-10", delivery_estimate_text: "8-10 Nov", retailer: "  AudioStore  " })], d, "2026-11-02T10:00:00.000Z");
  const moved = ok(["order", "record-check", o.id, "--input-json", check({ order_ref: "AUD-1", delivery_estimate: "2026-11-20" })], d, "2026-11-03T10:00:00.000Z").order;
  assert.equal(moved.retailer, "AudioStore");
  assert.equal(moved.delivery_estimate, "2026-11-20");
  assert.equal(moved.delivery_estimate_text, null);
  assert.equal(run(["export"], d).json.ok, true);
});

test("edits supersede stale shipped/estimate_moved notices; fail-delivery refuses stale; terminal/stopped checks emit no dead notices", () => {
  const d = db();
  const o = addOrder(d);
  ok(["order", "start-polling", o.id, "--destination", "chat-1"], d);
  ok(["order", "record-check", o.id, "--scheduled", "--input-json", check({ order_ref: "AUD-1", status: "shipped", delivery_estimate: "2026-11-10" })], d, "2026-11-02T10:00:00.000Z");
  const queued = ok(["order", "notifications"], d, "2026-11-02T10:00:00.000Z").notifications;
  assert.deepEqual(queued.map((n) => n.kind).sort(), ["estimate_moved", "shipped"]);
  ok(["order", "edit", o.id, "--status", "placed", "--delivery-estimate", "2026-11-25"], d, "2026-11-02T11:00:00.000Z");
  assert.deepEqual(ok(["order", "notifications"], d, "2026-11-02T11:00:00.000Z").notifications, []);
  for (const n of queued) {
    assert.equal(run(["order", "confirm-delivery", n.id], d, "2026-11-02T11:00:00.000Z").json.error.code, "invalid_input");
    assert.equal(run(["order", "fail-delivery", n.id], d, "2026-11-02T11:00:00.000Z").json.error.code, "invalid_input");
  }
  // Delivery check with a changed delivery_estimate must not queue an orphaned estimate_moved notice.
  ok(["order", "record-check", o.id, "--scheduled", "--input-json", check({ order_ref: "AUD-1", status: "delivered", delivery_estimate: "2026-11-18" })], d, "2026-11-04T10:00:00.000Z");
  const allKinds = ok(["order", "notifications", "--status", "pending", "--order", o.id], d, "2026-11-04T10:00:00.000Z").notifications.map((n) => n.kind);
  assert.deepEqual(allKinds, ["delivered"]);
  // A scheduled check that immediately stops polling via estimate_passed must not return an unconfirmable notification.
  const o2 = ok(["order", "add", "--retailer", "AudioStore", "--provider", "shop", "--order-ref", "AUD-2"], d).order;
  ok(["order", "start-polling", o2.id, "--destination", "chat-1"], d);
  const stoppedRes = ok(["order", "record-check", o2.id, "--scheduled", "--input-json", check({ order_ref: "AUD-2", status: "shipped", delivery_estimate: "2026-11-01" })], d, "2026-11-20T10:00:00.000Z");
  assert.equal(stoppedRes.order.polling.stop_reason, "estimate_passed");
  assert.equal(stoppedRes.notification, null);
  assert.deepEqual(ok(["order", "notifications", "--order", o2.id], d, "2026-11-20T10:00:00.000Z").notifications, []);
});
