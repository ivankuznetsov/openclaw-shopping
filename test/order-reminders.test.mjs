import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { BIN, makeTempDir, runCli, REPO } from "./helpers.mjs";

const T0 = "2026-11-01T10:00:00.000Z";
function db() { return path.join(makeTempDir(), "s.sqlite3"); }
function run(args, d, now = T0) { return runCli(args, { db: d, env: { OPENCLAW_SHOPPING_NOW: now } }); }
function ok(args, d, now) { const r = run(args, d, now); assert.equal(r.json?.ok, true, JSON.stringify(r.json)); return r.json.data; }
function addOrder(d, deadline = "2026-12-01") {
  return ok(["order", "add", "--retailer", "AudioStore", "--order-ref", "AUD-1", "--item", "Wireless headphones", "--return-deadline", deadline, "--link", "returns=https://example.invalid/returns"], d).order;
}

test("acceptance 3: exactly one requested reminder, none without a request", () => {
  const d = db();
  const o = addOrder(d);
  ok(["order", "edit", o.id, "--carrier", "CarrierCo"], d);
  ok(["order", "start-polling", o.id, "--destination", "chat-1"], d);
  ok(["order", "record-check", o.id, "--input-json", JSON.stringify({ format: "openclaw-shopping-order-check", format_version: 1, outcome: "ok", source: "shop", order: { order_ref: "AUD-1", status: "shipped" } })], d);
  assert.deepEqual(ok(["order", "reminder-list", "--status", "all"], d).reminders, []);
  const added = ok(["order", "reminder-add", o.id, "--destination", "chat-1"], d);
  assert.equal(added.reminder.fire_at, "2026-11-28T09:00:00.000Z");
  assert.equal(added.reminder.offset_days, 3);
  assert.equal(added.schedule.name, `openclaw-shopping return reminder ${added.reminder.id}`);
  assert.ok(added.reminder.text.includes("Wireless headphones"));
  assert.ok(added.reminder.text.includes("AUD-1"));
  assert.ok(added.reminder.text.includes("https://example.invalid/returns"));
  assert.equal(ok(["order", "reminder-list"], d).reminders.length, 1);
  const dup = run(["order", "reminder-add", o.id, "--destination", "chat-2"], d);
  assert.equal(dup.json.error.code, "invalid_input");
  assert.equal(dup.json.error.details.reminder_id, added.reminder.id);
});

test("reminder-add is the only INSERT INTO order_reminders in src", () => {
  const srcDir = path.join(REPO, "src");
  let count = 0;
  for (const name of fs.readdirSync(srcDir)) {
    if (!name.endsWith(".mjs")) continue;
    // order-transfer restores rows verbatim on import; command writes are what count.
    if (name === "order-transfer.mjs") continue;
    count += (fs.readFileSync(path.join(srcDir, name), "utf8").match(/INSERT INTO order_reminders/g) ?? []).length;
  }
  assert.equal(count, 1);
});

test("explicit reminders, clamping, reschedule and auto-cancel rules", () => {
  const d = db();
  const o = addOrder(d, "2026-11-02");
  const clamped = ok(["order", "reminder-add", o.id, "--destination", "chat-1"], d).reminder;
  assert.equal(clamped.due_immediately, true);
  assert.equal(clamped.fire_at, T0);
  // Provider deadline move reschedules the offset reminder.
  const res = ok(["order", "record-check", o.id, "--input-json", JSON.stringify({ format: "openclaw-shopping-order-check", format_version: 1, outcome: "ok", source: "shop", order: { order_ref: "AUD-1", return_deadline: "2026-12-10" } })], d, "2026-11-01T12:00:00.000Z");
  assert.equal(res.reminder_rescheduled, true);
  assert.equal(res.changes[0].origin, "provider");
  assert.equal(ok(["order", "reminder-show", clamped.id], d).reminder.fire_at, "2026-12-07T09:00:00.000Z");
  // Clearing the deadline cancels offset reminders only.
  const cleared = ok(["order", "edit", o.id, "--clear-return-deadline"], d);
  assert.equal(cleared.reminder_cancelled, true);
  const explicit = ok(["order", "reminder-add", o.id, "--at", "2026-11-20T09:00:00.000Z", "--destination", "chat-2"], d).reminder;
  assert.equal(explicit.mode, "explicit");
  ok(["order", "edit", o.id, "--return-deadline", "2026-12-25"], d);
  assert.equal(ok(["order", "reminder-show", explicit.id], d).reminder.fire_at, "2026-11-20T09:00:00.000Z");
  assert.equal(run(["order", "reminder-add", o.id, "--at", "2026-10-01T09:00:00.000Z", "--destination", "chat-2"], d).json.error.code, "invalid_input");
  // Disposition auto-cancels.
  assert.equal(ok(["order", "mark-returned", o.id], d).reminder_cancelled, true);
  assert.deepEqual(ok(["order", "reminder-list"], d).reminders, []);
});

test("offset reminder without deadline refused; two reminders keep distinct destinations", () => {
  const d = db();
  const a = ok(["order", "add", "--retailer", "S", "--order-ref", "N-1"], d).order;
  assert.equal(run(["order", "reminder-add", a.id, "--destination", "chat-1"], d).json.error.code, "invalid_input");
  const b = addOrder(d);
  const r1 = ok(["order", "reminder-add", b.id, "--destination", "chat-A"], d).reminder;
  const c = ok(["order", "add", "--retailer", "S2", "--order-ref", "N-2", "--return-deadline", "2026-12-05"], d).order;
  const r2 = ok(["order", "reminder-add", c.id, "--destination", "chat-B"], d).reminder;
  assert.equal(ok(["order", "reminder-show", r1.id], d).reminder.destination, "chat-A");
  assert.equal(ok(["order", "reminder-show", r2.id], d).reminder.destination, "chat-B");
});

test("atomic claim: single winner, ack rules, stale reclaim, due sweep", () => {
  const d = db();
  const o = addOrder(d, "2026-11-05");
  const r = ok(["order", "reminder-add", o.id, "--destination", "chat-1"], d).reminder;
  assert.equal(ok(["order", "reminder-claim", r.id], d).claimed, false);
  const dueAt = "2026-11-02T09:00:00.000Z";
  assert.equal(ok(["order", "due"], d, dueAt).reminders_due.length, 1);
  const c1 = ok(["order", "reminder-claim", r.id], d, dueAt);
  assert.equal(c1.claimed, true);
  assert.equal(c1.idempotency_key, r.id);
  assert.equal(c1.destination, "chat-1");
  assert.equal(ok(["order", "reminder-claim", r.id], d, dueAt).claimed, false);
  assert.equal(ok(["order", "due"], d, dueAt).reminders_due.length, 0);
  assert.equal(run(["order", "reminder-reclaim", r.id], d, dueAt).json.error.code, "invalid_input");
  assert.equal(ok(["order", "reminder-sent", r.id], d, dueAt).changed, true);
  assert.equal(ok(["order", "reminder-sent", r.id], d, dueAt).changed, false);
  // Crash-after-send scenario on a second order: stale claim reclaims once.
  const o2 = ok(["order", "add", "--retailer", "S", "--order-ref", "C-1", "--return-deadline", "2026-11-05"], d).order;
  const r2 = ok(["order", "reminder-add", o2.id, "--destination", "chat-1"], d).reminder;
  ok(["order", "reminder-claim", r2.id], d, dueAt);
  const reclaimed = ok(["order", "reminder-reclaim", r2.id], d, "2026-11-02T15:00:01.000Z");
  assert.equal(reclaimed.reminder.status, "pending");
  assert.equal(ok(["order", "reminder-claim", r2.id], d, "2026-11-02T15:00:01.000Z").claimed, true);
  // Cancel then stale schedule fire sends nothing.
  const o3 = ok(["order", "add", "--retailer", "S", "--order-ref", "C-2", "--return-deadline", "2026-11-05"], d).order;
  const r3 = ok(["order", "reminder-add", o3.id, "--destination", "chat-1"], d).reminder;
  assert.equal(ok(["order", "reminder-cancel", r3.id], d).changed, true);
  assert.equal(ok(["order", "reminder-cancel", r3.id], d).changed, false);
  assert.equal(ok(["order", "reminder-claim", r3.id], d, dueAt).claimed, false);
  assert.equal(run(["order", "reminder-sent", r3.id], d, dueAt).json.error.code, "invalid_input");
});

test("offset-days bounds, due_immediately after clamped reschedule, and active-claim invariants", () => {
  const d = db();
  const o = addOrder(d, "2026-12-10");
  // Huge offset-days and year-overflow --at return clean invalid_input, never internal RangeError.
  const huge = run(["order", "reminder-add", o.id, "--offset-days", "999999999", "--destination", "chat-1"], d);
  assert.equal(huge.status, 2);
  assert.equal(huge.json.error.code, "invalid_input");
  const overflowAt = run(["order", "reminder-add", o.id, "--at", "9999-12-31T23:59:59-05:00", "--destination", "chat-1"], d);
  assert.equal(overflowAt.json.error.code, "invalid_input");
  // Clamped reschedule sets due_immediately: true.
  const r = ok(["order", "reminder-add", o.id, "--destination", "chat-1"], d).reminder;
  assert.equal(r.due_immediately, false);
  ok(["order", "edit", o.id, "--return-deadline", "2026-11-16"], d, "2026-11-15T10:00:00.000Z");
  const afterClamp = ok(["order", "reminder-show", r.id], d, "2026-11-15T10:00:00.000Z").reminder;
  assert.equal(afterClamp.fire_at, "2026-11-15T10:00:00.000Z");
  assert.equal(afterClamp.due_immediately, true);
  // Claimed reminder blocks duplicate reminder-add and refuses reminder-cancel; moving deadline updates fire_at on reclaim.
  const dueAt = "2026-11-15T10:00:00.000Z";
  assert.equal(ok(["order", "reminder-claim", r.id], d, dueAt).claimed, true);
  const dupWhileClaimed = run(["order", "reminder-add", o.id, "--destination", "chat-1"], d, dueAt);
  assert.equal(dupWhileClaimed.json.error.code, "invalid_input");
  assert.equal(dupWhileClaimed.json.error.details.reminder_id, r.id);
  assert.equal(run(["order", "reminder-cancel", r.id], d, dueAt).json.error.code, "invalid_input");
  ok(["order", "edit", o.id, "--return-deadline", "2026-12-20"], d, "2026-11-15T12:00:00.000Z");
  const reclaimed = ok(["order", "reminder-reclaim", r.id], d, "2026-11-15T16:00:01.000Z").reminder;
  assert.equal(reclaimed.status, "pending");
  assert.equal(reclaimed.fire_at, "2026-12-17T09:00:00.000Z");
  // Reclaim refused when order is cancelled or return deadline was cleared; cancel refused once sent.
  const o2 = ok(["order", "add", "--retailer", "S", "--order-ref", "R-CANC", "--return-deadline", "2026-11-05"], d).order;
  const r2 = ok(["order", "reminder-add", o2.id, "--destination", "chat-1"], d).reminder;
  assert.equal(ok(["order", "reminder-claim", r2.id], d, "2026-11-02T09:00:00.000Z").claimed, true);
  ok(["order", "edit", o2.id, "--status", "cancelled"], d, "2026-11-02T10:00:00.000Z");
  assert.equal(run(["order", "reminder-reclaim", r2.id], d, "2026-11-02T16:00:00.000Z").json.error.code, "invalid_input");
  const o3 = ok(["order", "add", "--retailer", "S", "--order-ref", "R-CLR", "--return-deadline", "2026-11-05"], d).order;
  const r3 = ok(["order", "reminder-add", o3.id, "--destination", "chat-1"], d).reminder;
  assert.equal(ok(["order", "reminder-claim", r3.id], d, "2026-11-02T09:00:00.000Z").claimed, true);
  ok(["order", "edit", o3.id, "--clear-return-deadline"], d, "2026-11-02T10:00:00.000Z");
  assert.equal(run(["order", "reminder-reclaim", r3.id], d, "2026-11-02T16:00:00.000Z").json.error.code, "invalid_input");
  assert.equal(ok(["order", "reminder-sent", r3.id], d, "2026-11-02T16:00:00.000Z").changed, true);
  assert.equal(run(["order", "reminder-cancel", r3.id], d, "2026-11-02T16:00:00.000Z").json.error.code, "invalid_input");
});

test("20 parallel processes racing reminder-claim claim at most once", async () => {
  const d = db();
  const o = addOrder(d, "2026-11-05");
  const r = ok(["order", "reminder-add", o.id, "--destination", "chat-1"], d).reminder;
  const dueAt = "2026-11-02T09:00:00.000Z";
  const claimOnce = () => new Promise((resolve) => {
    const child = spawn(process.execPath, [BIN, "--db", d, "order", "reminder-claim", r.id], {
      env: { ...process.env, OPENCLAW_SHOPPING_NOW: dueAt },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.on("close", () => { resolve(JSON.parse(stdout)); });
  });
  const results = await Promise.all(Array.from({ length: 20 }, claimOnce));
  assert.equal(results.filter((x) => x.ok && x.data.claimed === true).length, 1);
  assert.equal(results.filter((x) => x.ok && x.data.claimed === false).length, 19);
});
