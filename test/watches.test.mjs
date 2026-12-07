import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { makeTempDir, runCli, runSqliteChild } from "./helpers.mjs";

function dbSetup() {
  const dir = makeTempDir();
  const db = path.join(dir, "s.sqlite3");
  const now = "2026-02-01T10:00:00.000Z";
  const at = (args, when = now, extra = {}) => runCli(args, { db, env: { OPENCLAW_SHOPPING_NOW: when, ...extra } });
  return { dir, db, at, now };
}
function addItem(at, title = "Sony headphones", extra = []) {
  const r = at(["item", "add", title, "--kind", "specific", "--model", "WH-1000XM5", "--variant", "black", "--budget-amount", "200", "--budget-currency", "GBP", ...extra]);
  assert.equal(r.status, 0, r.stdout);
  return r.json.data.item;
}
function addWatch(at, ref, extra = []) {
  const r = at(["watch", "add", ref, "--target-amount", "120", ...extra]);
  assert.equal(r.status, 0, r.stdout);
  return r.json.data.watch;
}

test("watch add: all flags round-trip; defaults; sources snapshot from candidate evidence", () => {
  const { at, now } = dbSetup();
  const item = addItem(at);
  const cand = at(["candidate", "add", item.id, "--seller", "ShopA", "--link", "https://example.invalid/a", "--checked-at", now, "--evidence", "shop|https://example.invalid/a"]);
  assert.equal(cand.status, 0, cand.stdout);
  const w = addWatch(at, item.id, ["--include-shipping", "--condition", "new", "--condition", "used", "--frequency", "12h", "--expires-at", "2026-03-01T00:00:00Z", "--destination", "#general", "--exclude-seller", "BadSeller"]);
  assert.equal(w.status, "active");
  assert.deepEqual(w.target, { amount: "120.00", currency: "GBP" }); // currency from item budget
  assert.equal(w.include_shipping, true);
  assert.deepEqual(w.conditions, ["new", "used"]);
  assert.deepEqual(w.sources.include, ["shop"]);
  assert.deepEqual(w.sources.exclude_sellers, ["BadSeller"]);
  assert.equal(w.frequency, "12h");
  assert.equal(w.expires_at, "2026-03-01T00:00:00.000Z");
  assert.equal(w.destination, "#general");
  assert.equal(w.next_due_at, now);
  assert.equal(w.model, "WH-1000XM5");
  assert.equal(w.variant, "black");
  const w2 = addWatch(at, item.id);
  assert.deepEqual(w2.conditions, ["new"]);
  assert.equal(w2.frequency, "daily");
  assert.equal(w2.include_shipping, false);
  assert.equal(w2.expires_at, null);
});

test("watch add blockers write nothing", () => {
  const { at } = dbSetup();
  const item = addItem(at);
  const noVariant = at(["item", "add", "no variant item", "--kind", "specific", "--model", "M1", "--budget-amount", "10", "--budget-currency", "GBP"]).json.data.item;
  const noModel = at(["item", "add", "no model item", "--kind", "specific", "--variant", "red", "--budget-amount", "10", "--budget-currency", "GBP"]).json.data.item;
  const need = at(["item", "add", "headphones", "--variant", "black"]).json.data.item; // kind need default
  const noBudget = at(["item", "add", "no budget", "--kind", "specific", "--model", "M2", "--variant", "x"]).json.data.item;
  const cases = [
    [["watch", "add", item.id], "missing target"],
    [["watch", "add", noVariant.id, "--target-amount", "5"], "missing variant"],
    [["watch", "add", noModel.id, "--target-amount", "5"], "missing model"],
    [["watch", "add", need.id, "--target-amount", "5", "--model", "X"], "need kind"],
    [["watch", "add", noBudget.id, "--target-amount", "5"], "missing currency"],
  ];
  for (const [args, label] of cases) {
    const r = at(args);
    assert.equal(r.status, 2, `${label}: ${r.stdout}`);
    assert.equal(r.json.error.code, "invalid_input", label);
  }
  assert.equal(at(["watch", "list", "--status", "all"]).json.data.watches.length, 0);
  // purchased / archived
  at(["item", "purchase", item.id]);
  assert.equal(at(["watch", "add", item.id, "--target-amount", "5"]).json.error.code, "invalid_input");
  const item2 = addItem(at, "Another product");
  at(["item", "archive", item2.id]);
  assert.equal(at(["watch", "add", item2.id, "--target-amount", "5"]).json.error.code, "invalid_input");
});

test("multiple watches coexist; title resolution ambiguous; item add creates no watch", () => {
  const { at } = dbSetup();
  const item = addItem(at);
  assert.equal(at(["watch", "list", "--status", "all"]).json.data.watches.length, 0);
  const w1 = addWatch(at, item.id);
  const byTitle = at(["watch", "show", "Sony headphones"]);
  assert.equal(byTitle.status, 0, byTitle.stdout);
  assert.equal(byTitle.json.data.watch.id, w1.id);
  addWatch(at, item.id, ["--target-amount", "100"]);
  const amb = at(["watch", "show", "Sony headphones"]);
  assert.equal(amb.status, 4, amb.stdout);
  assert.equal(amb.json.error.code, "ambiguous");
  assert.equal(amb.json.error.details.candidates.length, 2);
  assert.equal(at(["watch", "list"]).json.data.watches.length, 2);
  assert.equal(at(["watch", "list", "--item", item.id]).json.data.watches.length, 2);
});

test("watch list defaults hide stopped; edit merges and bumps generation selectively", () => {
  const { at } = dbSetup();
  const item = addItem(at);
  const w = addWatch(at, item.id, ["--expires-at", "2026-03-01T00:00:00Z", "--destination", "#a"]);
  let r = at(["watch", "edit", w.id, "--destination", "#b"]);
  assert.equal(r.json.data.watch.alert_generation, 0);
  assert.equal(r.json.data.watch.destination, "#b");
  r = at(["watch", "edit", w.id, "--target-amount", "110"]);
  assert.deepEqual(r.json.data.watch.target, { amount: "110.00", currency: "GBP" });
  assert.equal(r.json.data.watch.alert_generation, 1);
  r = at(["watch", "edit", w.id, "--clear-expires-at"]);
  assert.equal(r.json.data.watch.expires_at, null);
  assert.equal(r.json.data.watch.alert_generation, 1);
  assert.equal(at(["watch", "edit", w.id, "--include-shipping", "--exclude-shipping"]).status, 2);
  at(["watch", "stop", w.id]);
  assert.equal(at(["watch", "list"]).json.data.watches.length, 0);
  assert.equal(at(["watch", "list", "--status", "all"]).json.data.watches.length, 1);
  const e = at(["watch", "edit", w.id, "--target-amount", "90"]);
  assert.equal(e.status, 5, e.stdout);
  assert.equal(e.json.error.code, "watch_not_active");
});

test("pause/resume/stop transitions, changed flags, stop terminal", () => {
  const { at, now } = dbSetup();
  const item = addItem(at);
  const w = addWatch(at, item.id);
  let r = at(["watch", "pause", w.id]);
  assert.equal(r.json.data.changed, true);
  assert.equal(r.json.data.watch.status, "paused");
  r = at(["watch", "pause", w.id]);
  assert.equal(r.json.data.changed, false);
  const later = "2026-02-02T10:00:00.000Z";
  r = at(["watch", "resume", w.id], later);
  assert.equal(r.json.data.changed, true);
  assert.equal(r.json.data.watch.next_due_at, later);
  r = at(["watch", "stop", w.id]);
  assert.equal(r.json.data.watch.stop_reason, "user");
  const bad = at(["watch", "resume", w.id]);
  assert.equal(bad.status, 5);
  assert.equal(bad.json.error.code, "watch_not_active");
  assert.ok(now);
});

test("watch due: only active overdue; expiry sweep once; legacy incomplete skipped everywhere", () => {
  const { at, db, now } = dbSetup();
  const item = addItem(at);
  const w = addWatch(at, item.id, ["--expires-at", "2026-02-01T12:00:00Z"]);
  const w2 = addWatch(at, item.id, ["--target-amount", "90"]);
  at(["watch", "pause", w2.id]);
  let due = at(["watch", "due"]);
  assert.deepEqual(due.json.data.due.map((x) => x.id), [w.id]);
  assert.deepEqual(due.json.data.expired, []);
  // legacy incomplete row, past expiry, off-enum frequency
  runSqliteChild("insert-reserved", {
    db, table: "watches",
    row: {
      id: "01ARZ3NDEKTSV4RRFFQ69G5FC1", item_id: item.id, target_amount: null, target_currency: null,
      include_shipping: null, acceptable_condition: "not json!!", sources: "{oops", frequency: "hourly",
      expires_at: "2026-01-01T00:00:00.000Z", notification_destination: null, status: "active",
      created_at: now, updated_at: now,
    },
  });
  due = at(["watch", "due"], "2026-02-01T13:00:00.000Z");
  assert.deepEqual(due.json.data.expired, [w.id]);
  assert.equal(at(["watch", "show", w.id]).json.data.watch.status, "expired");
  const notes = at(["watch", "notifications", "--status", "all"]).json.data.notifications;
  assert.equal(notes.filter((n) => n.kind === "expired").length, 1);
  due = at(["watch", "due"], "2026-02-01T14:00:00.000Z");
  assert.deepEqual(due.json.data.expired, []);
  assert.equal(at(["watch", "notifications", "--status", "all"]).json.data.notifications.filter((n) => n.kind === "expired").length, 1);
  const legacy = at(["watch", "show", "01ARZ3NDEKTSV4RRFFQ69G5FC1"]);
  assert.equal(legacy.json.data.watch.status, "active"); // untouched by sweep
});

test("purchase and archive auto-stop with reason; stopped untouched; list delete archive-items scoped", () => {
  const { at } = dbSetup();
  const item = addItem(at);
  const wA = addWatch(at, item.id);
  const wB = addWatch(at, item.id, ["--target-amount", "90"]);
  at(["watch", "stop", wB.id]);
  at(["item", "purchase", item.id]);
  let s = at(["watch", "show", wA.id]).json.data.watch;
  assert.equal(s.status, "stopped");
  assert.equal(s.stop_reason, "purchased");
  assert.equal(at(["watch", "show", wB.id]).json.data.watch.stop_reason, "user");
  const item2 = addItem(at, "Second product");
  const wC = addWatch(at, item2.id);
  at(["item", "archive", item2.id]);
  s = at(["watch", "show", wC.id]).json.data.watch;
  assert.equal(s.stop_reason, "archived");
  // list delete --archive-items: purchased item's (hand-revived) watch untouched
  const list = at(["list", "create", "Temp"]).json.data.list;
  const item3 = addItem(at, "Third product", ["--list", "Temp"]);
  const wD = addWatch(at, item3.id);
  const item4 = addItem(at, "Fourth product", ["--list", "Temp"]);
  const wE = addWatch(at, item4.id);
  at(["item", "purchase", item4.id]); // stops wE as purchased
  at(["list", "delete", list.id, "--archive-items"]);
  assert.equal(at(["watch", "show", wD.id]).json.data.watch.stop_reason, "archived");
  assert.equal(at(["watch", "show", wE.id]).json.data.watch.stop_reason, "purchased");
});

test("management by title ignores terminal history when one eligible watch remains", () => {
  const { at } = dbSetup();
  const item = addItem(at);
  const old = addWatch(at, item.id);
  at(["watch", "stop", old.id]);
  const current = addWatch(at, item.id, ["--target-amount", "100"]);
  // show keeps all statuses: still ambiguous by title
  assert.equal(at(["watch", "show", "Sony headphones"]).json.error.code, "ambiguous");
  let r = at(["watch", "edit", "Sony headphones", "--destination", "#x"]);
  assert.equal(r.status, 0, r.stdout);
  assert.equal(r.json.data.watch.id, current.id);
  r = at(["watch", "pause", "Sony headphones"]);
  assert.equal(r.json.data.watch.id, current.id);
  assert.equal(r.json.data.watch.status, "paused");
  r = at(["watch", "resume", "Sony headphones"]);
  assert.equal(r.json.data.watch.id, current.id);
  r = at(["watch", "stop", "Sony headphones"]);
  assert.equal(r.json.data.watch.id, current.id);
  assert.equal(r.json.data.watch.status, "stopped");
  // Only terminal watches left: title falls back so the error is
  // watch_not_active/ambiguous, never a spurious success on history.
  const e = at(["watch", "edit", current.id, "--destination", "#y"]);
  assert.equal(e.json.error.code, "watch_not_active");
});

test("watch add revalidates item inside insert txn (purchase racing creation)", () => {
  const { db } = dbSetup();
  const r = runSqliteChild("watch-add-race", { db });
  assert.equal(r.json?.ok, true, `${r.stdout} ${r.stderr}`);
  assert.equal(r.json.created, false);
  assert.equal(r.json.code, "invalid_input");
  assert.equal(r.json.watches, 0);
});

test("watch edit: reordered conditions keep generation; unchecked frequency edit keeps immediate due; legacy incomplete refused", () => {
  const { at, db, now } = dbSetup();
  const item = addItem(at);
  const w = addWatch(at, item.id, ["--condition", "new", "--condition", "used"]);
  // Reordering identical condition set must neither bump alert_generation nor supersede pending
  const checkDoc = JSON.stringify({
    format: "openclaw-shopping-check", format_version: 1,
    sources: [{ source: "shop", outcome: "ok", offers: [{
      seller: "ShopA", link: "https://example.invalid/a", model: "WH-1000XM5", variant: "black",
      condition: "new", availability: "in_stock", price_amount: "110.00", price_currency: "GBP",
      delivery_amount: null, total_amount: null,
    }] }],
  });
  const rec = at(["watch", "record-check", w.id, "--input-json", checkDoc], now);
  assert.equal(rec.status, 0, rec.stdout);
  assert.ok(rec.json.data.notification);
  const reordered = at(["watch", "edit", w.id, "--condition", "used", "--condition", "new"], "2026-02-01T10:05:00.000Z");
  assert.equal(reordered.status, 0, reordered.stdout);
  assert.equal(reordered.json.data.watch.alert_generation, 0);
  assert.equal(at(["watch", "notifications"]).json.data.notifications.length, 1);
  // Changing frequency on an unchecked watch must keep it immediately due
  const w2 = addWatch(at, item.id, ["--target-amount", "95"]);
  const freqEdit = at(["watch", "edit", w2.id, "--frequency", "weekly"], "2026-02-01T10:05:00.000Z");
  assert.equal(freqEdit.status, 0, freqEdit.stdout);
  assert.equal(freqEdit.json.data.watch.next_due_at, now);
  const dueIds = at(["watch", "due"], "2026-02-01T10:06:00.000Z").json.data.due.map((x) => x.id);
  assert.ok(dueIds.includes(w2.id));
  // Legacy incomplete watch row must be refused with watch_not_active (never mutated or crashed)
  runSqliteChild("insert-reserved", {
    db, table: "watches",
    row: {
      id: "01ARZ3NDEKTSV4RRFFQ69G5FC9", item_id: item.id, target_amount: null, target_currency: null,
      include_shipping: null, acceptable_condition: "not json!!", sources: "{oops", frequency: "hourly",
      expires_at: null, notification_destination: null, status: "active",
      created_at: "not-a-date", updated_at: "not-a-date",
    },
  });
  const legDest = at(["watch", "edit", "01ARZ3NDEKTSV4RRFFQ69G5FC9", "--destination", "#x"]);
  assert.equal(legDest.status, 5, legDest.stdout);
  assert.equal(legDest.json.error.code, "watch_not_active");
  const legFreq = at(["watch", "edit", "01ARZ3NDEKTSV4RRFFQ69G5FC9", "--frequency", "daily"]);
  assert.equal(legFreq.status, 5, legFreq.stdout);
  assert.equal(legFreq.json.error.code, "watch_not_active");
});

test("watch add/edit: past & expanded-year expires-at refused; archived candidates excluded; duplicate sources deduplicated", () => {
  const { at, now } = dbSetup();
  const item = addItem(at);
  const cLive = at(["candidate", "add", item.id, "--seller", "LiveShop", "--link", "https://example.invalid/live", "--checked-at", now, "--evidence", "live-src|https://example.invalid/live"]).json.data.candidate;
  const cArch = at(["candidate", "add", item.id, "--seller", "ArchShop", "--link", "https://example.invalid/arch", "--checked-at", now, "--evidence", "arch-src|https://example.invalid/arch"]).json.data.candidate;
  assert.ok(cLive);
  at(["candidate", "archive", cArch.id]);
  // Past / equal expires-at refused on add
  assert.equal(at(["watch", "add", item.id, "--target-amount", "120", "--expires-at", "2020-01-01T00:00:00Z"]).json.error.code, "invalid_input");
  assert.equal(at(["watch", "add", item.id, "--target-amount", "120", "--expires-at", now]).json.error.code, "invalid_input");
  // Year-9999 negative offset expanding to +010000-... refused on add
  assert.equal(at(["watch", "add", item.id, "--target-amount", "120", "--expires-at", "9999-12-31T23:59:59-05:00"]).json.error.code, "invalid_input");
  // Default sources snapshot excludes archived candidates
  const w = addWatch(at, item.id);
  assert.deepEqual(w.sources.include, ["live-src"]);
  // Past & expanded-year expires-at refused on edit
  assert.equal(at(["watch", "edit", w.id, "--expires-at", "2020-01-01T00:00:00Z"]).json.error.code, "invalid_input");
  assert.equal(at(["watch", "edit", w.id, "--expires-at", "9999-12-31T23:59:59-05:00"]).json.error.code, "invalid_input");
  // Duplicate case-folded source/seller flags deduplicated preserving first casing
  const wDup = addWatch(at, item.id, ["--source", "Shop", "--source", "shop", "--exclude-seller", "Bad", "--exclude-seller", "BAD"]);
  assert.deepEqual(wDup.sources.include, ["Shop"]);
  assert.deepEqual(wDup.sources.exclude_sellers, ["Bad"]);
});

test("watch due compares non-UTC offset expires_at and next_due_at by UTC instant", () => {
  const { at, db } = dbSetup();
  const item = addItem(at);
  const w = addWatch(at, item.id, ["--expires-at", "2026-02-01T12:00:00Z"]);
  // Simulate legacy migrated row storing +02:00 offset: 12:00:00+02:00 === 10:00:00Z
  runSqliteChild("exec", {
    db,
    sql: "UPDATE watches SET expires_at=?, next_due_at=? WHERE id=?",
    params: ["2026-02-01T12:00:00+02:00", "2026-02-01T12:00:00+02:00", w.id],
  });
  // At 11:00:00Z the watch is already 1 hour past expiry
  const due = at(["watch", "due"], "2026-02-01T11:00:00.000Z");
  assert.deepEqual(due.json.data.expired, [w.id]);
});

test("watch and notification ref resolution handles untrimmed refs, item ULIDs, and ULID-shaped exact titles", () => {
  const { at, now } = dbSetup();
  const item = addItem(at);
  const w = addWatch(at, item.id);
  // Untrimmed watch ULID, untrimmed item title, and item ULID all resolve
  assert.equal(at(["watch", "show", `  ${w.id}  `]).json.data.watch.id, w.id);
  assert.equal(at(["watch", "show", "  Sony headphones  "]).json.data.watch.id, w.id);
  assert.equal(at(["watch", "show", item.id]).json.data.watch.id, w.id);
  assert.equal(at(["watch", "pause", item.id]).json.data.watch.status, "paused");
  assert.equal(at(["watch", "resume", ` ${item.id} `]).json.data.watch.status, "active");
  // Untrimmed notification ULID resolves
  const rec = at(["watch", "record-check", ` ${w.id} `, "--input-json", JSON.stringify({
    format: "openclaw-shopping-check", format_version: 1,
    sources: [{ source: "shop", outcome: "ok", offers: [{
      seller: "ShopA", link: "https://example.invalid/a", model: "WH-1000XM5", variant: "black",
      condition: "new", availability: "in_stock", price_amount: "110.00", price_currency: "GBP",
      delivery_amount: null, total_amount: null,
    }] }],
  })], now);
  const nid = rec.json.data.notification.id;
  assert.equal(at(["watch", "confirm-delivery", `  ${nid}  `]).status, 0);
  // ULID-shaped exact item title resolves without enabling substring match for unknown ULIDs
  const ulidTitle = "S0NYWH1000XM5HEADPH0NES123";
  const ulidItem = addItem(at, ulidTitle);
  const wUlid = addWatch(at, ulidItem.id);
  assert.equal(at(["watch", "show", ulidTitle]).json.data.watch.id, wUlid.id);
  const posterItem = addItem(at, "01ARZ3NDEKTSV4RRFFQ69G5FAV poster");
  addWatch(at, posterItem.id);
  assert.equal(at(["watch", "show", "01ARZ3NDEKTSV4RRFFQ69G5FAV"]).status, 3);
});
