import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { MAX_IMPORT_BYTES, readImportText, writeExportFile } from "../src/transfer.mjs";
import { BIN, makeTempDir, runCli, runSqliteChild } from "./helpers.mjs";

const T0 = "2026-11-10T10:00:00.000Z";
const T1 = "2026-11-10T10:01:00.000Z";
const T2 = "2026-11-10T10:02:00.000Z";

function runCliAsync(args, { db, input, env = {}, seed } = {}) {
  return new Promise((resolve, reject) => {
    const fullEnv = { ...process.env, ...env };
    if (db) fullEnv.OPENCLAW_SHOPPING_DB = db;
    if (seed) fullEnv.OPENCLAW_SHOPPING_ID_SEED = seed;
    delete fullEnv.OPENCLAW_SHOPPING_FORCE_SQLITE_REEXEC;
    delete fullEnv.OPENCLAW_SHOPPING_SQLITE_REEXEC;
    const child = spawn(process.execPath, [BIN, ...args], { env: fullEnv, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.on("data", (d) => { stderr += d; });
    child.on("error", reject);
    child.on("close", (status) => {
      let json = null;
      try { json = JSON.parse(stdout.trim()); } catch { /* ignore */ }
      resolve({ status, stdout, stderr, json });
    });
    if (input !== undefined) child.stdin.write(input);
    child.stdin.end();
  });
}

function makeRichBaseDoc(dir) {
  const db = path.join(dir, "base.sqlite3");
  const at = (args, now = T0) => {
    const r = runCli(args, { db, env: { OPENCLAW_SHOPPING_NOW: now } });
    assert.equal(r.status, 0, `${args.join(" ")}: ${r.stdout} ${r.stderr}`);
    return r.json.data;
  };
  const item1 = at(["item", "add", "Headphones", "--kind", "specific", "--model", "XM5", "--variant", "black", "--budget-amount", "200", "--budget-currency", "GBP"]).item;
  const item2 = at(["item", "add", "Grinder", "--kind", "specific", "--model", "Niche", "--variant", "white", "--budget-amount", "500", "--budget-currency", "GBP"]).item;
  const c1 = at(["candidate", "add", item1.id, "--seller", "ShopA", "--link", "https://shopa.example/xm5", "--checked-at", T0, "--evidence", "https://shopa.example/xm5", "--model", "XM5", "--variant", "black", "--price-amount", "180", "--price-currency", "GBP"]).candidate;
  const c2 = at(["candidate", "add", item2.id, "--seller", "ShopB", "--link", "https://shopb.example/niche", "--checked-at", T0, "--evidence", "https://shopb.example/niche", "--model", "Niche", "--variant", "white", "--price-amount", "450", "--price-currency", "GBP"]).candidate;
  const w1 = at(["watch", "add", item1.id, "--target-amount", "150"]).watch;
  const w2 = at(["watch", "add", item2.id, "--target-amount", "400"]).watch;
  const chk1 = JSON.stringify({ format: "openclaw-shopping-check", format_version: 1, sources: [{ source: "https://shopa.example/xm5", outcome: "ok", offers: [{ seller: "ShopA", link: "https://shopa.example/xm5", model: "XM5", variant: "black", condition: "new", availability: "in_stock", price_amount: "140.00", price_currency: "GBP", delivery_amount: null, total_amount: null }] }] });
  const chk2 = JSON.stringify({ format: "openclaw-shopping-check", format_version: 1, sources: [{ source: "https://shopb.example/niche", outcome: "ok", offers: [{ seller: "ShopB", link: "https://shopb.example/niche", model: "Niche", variant: "white", condition: "new", availability: "in_stock", price_amount: "390.00", price_currency: "GBP", delivery_amount: null, total_amount: null }] }] });
  at(["watch", "record-check", w1.id, "--input-json", chk1], T1);
  at(["watch", "record-check", w2.id, "--input-json", chk2], T1);
  const o1 = at(["order", "add", "--retailer", "ShopA", "--provider", "shop", "--order-ref", "ORD-1", "--item-ref", item1.id, "--item", "Headphones", "--return-deadline", "2026-12-10", "--amount", "180.00", "--currency", "GBP"]).order;
  const doc = at(["export"], T1);
  return { doc, item1, item2, c1, c2, w1, w2, o1 };
}

test("full schema v5 all-table round-trip (export -> delete-all -> import -> export) is byte-identical", () => {
  const dir = makeTempDir();
  const db = path.join(dir, "all-v5.sqlite3");
  const at = (args, now = T0) => {
    const r = runCli(args, { db, env: { OPENCLAW_SHOPPING_NOW: now } });
    assert.equal(r.status, 0, `${args.join(" ")}: ${r.stdout} ${r.stderr}`);
    return r.json.data;
  };
  at(["list", "create", "Gifts"]);
  const it1 = at(["item", "add", "Headphones", "--kind", "specific", "--model", "XM5", "--variant", "black", "--budget-amount", "250", "--budget-currency", "GBP", "--budget-kind", "firm_max", "--must", "ANC", "--prefer", "USB-C", "--avoid", "micro-USB"]).item;
  const it2 = at(["item", "add", "Grinder", "--list", "Gifts", "--kind", "specific", "--model", "Niche", "--variant", "white", "--budget-amount", "600", "--budget-currency", "GBP"]).item;
  const it3 = at(["item", "add", "Archived Bought"]).item;
  at(["item", "purchase", it3.id, "--date", "2026-11-01", "--price", "20.00", "--currency", "GBP", "--where", "Local", "--order-ref", "MAN-1"]);
  at(["item", "archive", it3.id]);
  const c1 = at(["candidate", "add", it1.id, "--seller", "ShopA", "--link", "https://shopa.example/xm5", "--checked-at", T0, "--evidence", "https://shopa.example/xm5", "--model", "XM5", "--variant", "black", "--condition", "new", "--availability", "in_stock", "--price-amount", "200.00", "--price-currency", "GBP", "--delivery-amount", "5.00", "--delivery-currency", "GBP", "--pro", "fast", "--con", "bulky", "--unknown", "warranty"]).candidate;
  at(["candidate", "add", it1.id, "--seller", "ShopA", "--link", "https://shopa.example/xm5", "--checked-at", T1, "--evidence", "https://shopa.example/xm5", "--model", "XM5", "--variant", "black", "--condition", "new", "--availability", "in_stock", "--price-amount", "195.00", "--price-currency", "GBP", "--delivery-amount", "5.00", "--delivery-currency", "GBP"], T1);
  const c2 = at(["candidate", "add", it2.id, "--seller", "ShopB", "--link", "https://shopb.example/niche", "--checked-at", T0, "--evidence", "https://shopb.example/niche", "--model", "Niche", "--variant", "white", "--condition", "new", "--availability", "in_stock", "--price-amount", "500.00", "--price-currency", "GBP"]).candidate;
  at(["purchase", "preflight", it1.id, "--candidate", c1.id, "--status", "supported", "--checked-at", T1], T1);
  at(["decision", "add", it1.id, "--decision", "accepted", "--candidate", c1.id], T1);
  at(["decision", "add", it2.id, "--decision", "accepted", "--candidate", c2.id], T1);
  at(["decision", "add", it2.id, "--decision", "rejected", "--scope", "product", "--model", "BadBrand", "--reason", "noisy"], T1);

  const w1 = at(["watch", "add", it2.id, "--target-amount", "450", "--include-shipping"], T1).watch;
  const chk = JSON.stringify({ format: "openclaw-shopping-check", format_version: 1, sources: [{ source: "https://shopb.example/niche", outcome: "ok", offers: [{ seller: "ShopB", link: "https://shopb.example/niche", model: "Niche", variant: "white", condition: "new", availability: "in_stock", price_amount: "420.00", price_currency: "GBP", delivery_amount: "0.00", total_amount: null }] }] });
  at(["watch", "record-check", w1.id, "--input-json", chk], T2);

  const freshC1 = at(["candidate", "show", c1.id]).candidate;
  const att = at(["purchase", "prepare", it1.id, "--candidate", c1.id, "--shop", "shopa.example", "--product-id", "p1", "--variant-id", "v1", "--option", JSON.stringify({ name: "Color", label: "Black" }), "--price-minor", "19500", "--currency", "GBP", "--country", "GB", "--checked-at", T1, "--observation-id", freshC1.current_observation_id], T1).attempt;
  at(["purchase", "update", att.id, "--checkout-id", "chk-1", "--provider-status", "ready_for_complete", "--total-minor", "20000", "--delivery-minor", "500", "--address-id", "addr-1", "--address-label", "Home", "--private-terms-digest", "a".repeat(64), "--line-update", JSON.stringify({ id: att.lines[0].id, shop_line_id: "sl-1", checkout_unit_minor: 19500, checkout_line_minor: 19500 })], T1);
  const app = at(["purchase", "approve", att.id, "--utterance", "Yes buy it", "--instrument-brand", "Visa", "--instrument-last-digits", "4242"], T1).attempt;
  at(["purchase", "begin-completion", att.id, "--checkout-id", "chk-1", "--provider-status", "ready_for_complete", "--terms-digest", app.approval.terms_digest], T1);
  at(["purchase", "confirm", att.id, "--checkout-id", "chk-1", "--provider-status", "completed", "--order-id", "SHOP-ORD-1", "--source", "complete", "--paid-total-minor", "20000", "--currency", "GBP", "--permalink-url", "https://shopa.example/orders/1"], T2);

  const ord = at(["order", "add", "--retailer", "ManualCo", "--provider", "manual", "--tracking-number", "TRK-123", "--item", "Widget A", "--item", "Widget B", "--return-deadline", "2026-12-20", "--link", "returns=https://manualco.example/returns", "--amount", "42.50", "--currency", "GBP"], T1).order;
  at(["order", "start-polling", ord.id, "--destination", "tg-1"], T1);
  at(["order", "record-check", ord.id, "--scheduled", "--input-json", JSON.stringify({ format: "openclaw-shopping-order-check", format_version: 1, outcome: "ok", source: "manual", order: { tracking_number: "TRK-123", status: "shipped", delivery_estimate: "2026-11-18" } })], T2);
  at(["order", "reminder-add", ord.id, "--offset-days", "5", "--destination", "tg-1"], T2);

  // Also seed reserved todero_mappings so every single schema v5 table has >= 1 row.
  const ins = runSqliteChild("insert-reserved", {
    db,
    table: "todero_mappings",
    row: { id: "01ARZ3NDEKTSV4RRFFQ69G5FT1", local_entity_type: "item", local_id: it2.id, todero_id: "todero-99", created_at: T0 },
  });
  assert.equal(ins.json.ok, true);

  const out1 = path.join(dir, "rt1.json");
  at(["export", "--out", out1], T2);
  const raw1 = fs.readFileSync(out1, "utf8");
  const doc1 = JSON.parse(raw1);
  for (const k of [
    "lists", "items", "candidate_offers", "decisions", "watches", "todero_mappings",
    "watch_check_runs", "watch_observations", "watch_notifications", "watch_notification_offers",
    "purchase_attempts", "order_references", "orders", "order_notifications", "order_reminders",
  ]) {
    assert.ok(doc1.data[k].length >= 1, `expected ${k} to be populated`);
  }
  assert.ok(doc1.data.items.some((i) => i.requirements.must.length > 0));
  assert.ok(doc1.data.candidate_offers.some((c) => c.history.length > 0 && c.pros.length > 0 && c.evidence.length > 0));
  assert.ok(doc1.data.purchase_attempts[0].lines.length >= 1);
  assert.ok(doc1.data.purchase_attempts[0].approvals.length >= 1);
  assert.ok(doc1.data.purchase_attempts[0].events.length >= 4);
  assert.ok(doc1.data.orders.some((o) => o.items.length >= 2 && o.links.length >= 1));

  at(["delete-all", "--confirm-delete-all"], T2);
  at(["import", out1], T2);
  const out2 = path.join(dir, "rt2.json");
  at(["export", "--out", out2], T2);
  const raw2 = fs.readFileSync(out2, "utf8");
  assert.equal(raw2, raw1, "full v5 export -> delete-all -> import -> export must be byte-identical");
});

test("QA03-S07-02: export --out enforces 0600 under umask 000 and refuses symlinks, parent symlinks, FIFOs, dirs, empty path", () => {
  const dir = makeTempDir();
  const db = path.join(dir, "s.sqlite3");
  runCli(["item", "add", "secret"], { db });

  // Direct writeExportFile under umask 000 still enforces 0600 via fchmodSync.
  const directOut = path.join(dir, "direct.json");
  const prevMask = process.umask(0);
  try {
    writeExportFile(directOut, { ok: true });
  } finally {
    process.umask(prevMask);
  }
  assert.equal(fs.statSync(directOut).mode & 0o777, 0o600);

  // CLI export --out under umask 000 enforces 0600.
  const cliOut = path.join(dir, "cli.json");
  const prevMask2 = process.umask(0);
  try {
    assert.equal(runCli(["export", "--out", cliOut], { db }).status, 0);
  } finally {
    process.umask(prevMask2);
  }
  assert.equal(fs.statSync(cliOut).mode & 0o777, 0o600);

  // Live symlink target refused without mutating victim.
  const victim = path.join(dir, "victim.json");
  fs.writeFileSync(victim, "KEEP");
  const liveSym = path.join(dir, "live-sym.json");
  fs.symlinkSync(victim, liveSym);
  const rLive = runCli(["export", "--out", liveSym], { db });
  assert.equal(rLive.status, 7);
  assert.equal(rLive.json.error.code, "io_error");
  assert.equal(fs.readFileSync(victim, "utf8"), "KEEP");

  // Dangling symlink target refused without creating target.
  const dangTarget = path.join(dir, "never-created.json");
  const dangSym = path.join(dir, "dang-sym.json");
  fs.symlinkSync(dangTarget, dangSym);
  const rDang = runCli(["export", "--out", dangSym], { db });
  assert.equal(rDang.status, 7);
  assert.equal(rDang.json.error.code, "io_error");
  assert.equal(fs.existsSync(dangTarget), false);

  // FIFO refused immediately without blocking.
  const fifo = path.join(dir, "out.fifo");
  spawnSync("mkfifo", [fifo]);
  const rFifo = runCli(["export", "--out", fifo], { db });
  assert.equal(rFifo.status, 7);
  assert.equal(rFifo.json.error.code, "io_error");

  // Existing directory refused.
  const existingDir = path.join(dir, "existing-dir");
  fs.mkdirSync(existingDir);
  const rDir = runCli(["export", "--out", existingDir], { db });
  assert.equal(rDir.status, 7);
  assert.equal(rDir.json.error.code, "io_error");

  // Parent symlink (immediate & intermediate) refused without creating file in victim dir.
  const victimDir = path.join(dir, "victim-dir");
  fs.mkdirSync(path.join(victimDir, "nested"), { recursive: true });
  const parentLink = path.join(dir, "parent-link");
  fs.symlinkSync(victimDir, parentLink);
  const rParent1 = runCli(["export", "--out", path.join(parentLink, "a.json")], { db });
  assert.equal(rParent1.status, 7);
  assert.equal(rParent1.json.error.code, "io_error");
  assert.equal(fs.existsSync(path.join(victimDir, "a.json")), false);

  const rParent2 = runCli(["export", "--out", path.join(parentLink, "nested", "b.json")], { db });
  assert.equal(rParent2.status, 7);
  assert.equal(rParent2.json.error.code, "io_error");
  assert.equal(fs.existsSync(path.join(victimDir, "nested", "b.json")), false);

  // Empty --out path is invalid_input (exit 2).
  const rEmpty = runCli(["export", "--out", ""], { db });
  assert.equal(rEmpty.status, 2);
  assert.equal(rEmpty.json.error.code, "invalid_input");
});

test("QA03-S07-01: import refuses FIFOs, symlinks, dirs, /dev/zero, and oversized files/stdin without blocking or OOM", () => {
  const dir = makeTempDir();
  const db = path.join(dir, "t.sqlite3");

  // FIFO must fail immediately without hanging.
  const fifo = path.join(dir, "in.fifo");
  spawnSync("mkfifo", [fifo]);
  const rFifo = runCli(["import", fifo], { db });
  assert.equal(rFifo.status, 7);
  assert.equal(rFifo.json.error.code, "io_error");

  // Symlink refused.
  const real = path.join(dir, "real.json");
  fs.writeFileSync(real, "{}");
  const sym = path.join(dir, "sym.json");
  fs.symlinkSync(real, sym);
  const rSym = runCli(["import", sym], { db });
  assert.equal(rSym.status, 7);
  assert.equal(rSym.json.error.code, "io_error");

  // Directory refused.
  const sub = path.join(dir, "sub");
  fs.mkdirSync(sub);
  const rDir = runCli(["import", sub], { db });
  assert.equal(rDir.status, 7);
  assert.equal(rDir.json.error.code, "io_error");

  // /dev/zero refused immediately (non-regular file).
  if (fs.existsSync("/dev/zero")) {
    const rZero = runCli(["import", "/dev/zero"], { db });
    assert.equal(rZero.status, 7);
    assert.equal(rZero.json.error.code, "io_error");
  }

  // Oversized file (> MAX_IMPORT_BYTES) refused immediately as invalid_input.
  const huge = path.join(dir, "huge.json");
  const fd = fs.openSync(huge, "w");
  fs.ftruncateSync(fd, MAX_IMPORT_BYTES + 1024);
  fs.closeSync(fd);
  const rHuge = runCli(["import", huge], { db });
  assert.equal(rHuge.status, 2);
  assert.equal(rHuge.json.error.code, "invalid_input");

  // Bounded chunk reader rejects oversized payload cleanly.
  const small = path.join(dir, "small.json");
  fs.writeFileSync(small, "x".repeat(512));
  assert.throws(() => readImportText(small, { maxBytes: 128 }), (e) => e.code === "invalid_input");
  assert.throws(() => readImportText("", { maxBytes: 128 }), (e) => e.code === "invalid_input");
  assert.throws(() => readImportText("a\0b", { maxBytes: 128 }), (e) => e.code === "invalid_input");
});

test("QA03-S07-03: timestamp year overflow/underflow and year-9999 order history boundary", () => {
  const dir = makeTempDir();
  const { doc: base } = makeRichBaseDoc(dir);

  // Overflow beyond 9999 and underflow below 0000 must fail import as invalid_input.
  for (const [label, ts] of [
    ["overflow", "9999-12-31T23:59:59-01:00"],
    ["underflow", "0000-01-01T00:00:00+01:00"],
    ["bad-leap", "2025-02-29T10:00:00Z"],
  ]) {
    const copy = structuredClone(base);
    copy.data.items[0].created_at = ts;
    const tdb = path.join(dir, `${label}.sqlite3`);
    const r = runCli(["import", "-"], { db: tdb, input: JSON.stringify(copy) });
    assert.equal(r.status, 2, `${label}: ${r.stdout}`);
    assert.equal(r.json.error.code, "invalid_input", label);
  }

  // Year 0100 with +01:00 -> 0099-12-31T23:00:00.000Z must import AND re-export cleanly.
  const y99 = structuredClone(base);
  y99.data.items[0].created_at = "0100-01-01T00:00:00+01:00";
  const y99Db = path.join(dir, "y99.sqlite3");
  assert.equal(runCli(["import", "-"], { db: y99Db, input: JSON.stringify(y99) }).status, 0);
  const y99Exp = runCli(["export"], { db: y99Db });
  assert.equal(y99Exp.status, 0, y99Exp.stdout);
  assert.equal(y99Exp.json.data.data.items[0].created_at, "0099-12-31T23:00:00.000Z");

  // Year-9999 delivered_at must NOT wrap addMs into +010000 and bypass duplicate open tracking check.
  const dupTrk = structuredClone(base);
  dupTrk.data.orders[0].status = "delivered";
  dupTrk.data.orders[0].delivered_at = "9999-12-31T23:59:59.000Z";
  dupTrk.data.orders[0].return_deadline = null;
  dupTrk.data.orders[0].tracking_number = "TRK-9999";
  const dup2 = structuredClone(dupTrk.data.orders[0]);
  dup2.id = "01ARZ3NDEKTSV4RRFFQ69G5F99";
  dup2.order_ref = "ORD-2";
  dup2.status = "shipped";
  dup2.delivered_at = null;
  dup2.items = [];
  dup2.links = [];
  dupTrk.data.orders.push(dup2);
  const rDup = runCli(["import", "-"], { db: path.join(dir, "dup9999.sqlite3"), input: JSON.stringify(dupTrk) });
  assert.equal(rDup.status, 2, rDup.stdout);
  assert.equal(rDup.json.error.code, "invalid_input");
});

test("QA03-S07-04 & QA03-S07-05: version fuzzing, array data, {toString:1} coercion attacks, and product decision candidate_id", () => {
  const dir = makeTempDir();
  const { doc: base, item1, c2 } = makeRichBaseDoc(dir);
  let n = 0;
  function assertInvalid(payload, label, expectedStatus = 2, expectedCode = "invalid_input") {
    n++;
    const tdb = path.join(dir, `fuzz-${n}.sqlite3`);
    const input = typeof payload === "string" ? payload : JSON.stringify(payload);
    const r = runCli(["import", "-"], { db: tdb, input });
    assert.equal(r.status, expectedStatus, `${label}: ${r.stdout}`);
    assert.equal(r.json?.error?.code, expectedCode, `${label}: ${r.stdout}`);
  }

  // Invalid versions -> invalid_input (2), never newer_schema (5) or internal (1).
  for (const [label, mut] of [
    ["schema string '99'", (d) => { d.schema_version = "99"; }],
    ["schema float 5.5", (d) => { d.schema_version = 5.5; }],
    ["schema array [99]", (d) => { d.schema_version = [99]; }],
    ["schema obj {valueOf:1,toString:1}", (d) => { d.schema_version = { valueOf: 1, toString: 1 }; }],
    ["format_version string '2'", (d) => { d.format_version = "2"; }],
    ["format_version float 1.5", (d) => { d.format_version = 1.5; }],
    ["format_version obj {valueOf:1,toString:1}", (d) => { d.format_version = { valueOf: 1, toString: 1 }; }],
    ["wrong format + schema 99", (d) => { d.format = "other"; d.schema_version = 99; }],
    ["schema 0", (d) => { d.schema_version = 0; }],
    ["schema -1", (d) => { d.schema_version = -1; }],
  ]) {
    const c = structuredClone(base); mut(c); assertInvalid(c, label);
  }
  // Genuine newer integer versions -> newer_schema (5).
  {
    const c = structuredClone(base); c.format_version = 2; c.schema_version = 1;
    assertInvalid(c, "format_version 2 schema 1", 5, "newer_schema");
  }
  // Array data across every schema version v1..v5 -> invalid_input (2).
  for (const v of [1, 2, 3, 4, 5]) {
    assertInvalid({ format: "openclaw-shopping-export", format_version: 1, schema_version: v, data: [] }, `v${v} data=[]`);
  }

  // {toString:1} coercion attacks & product decision candidate_id -> invalid_input (2), never internal (1).
  for (const [label, mut] of [
    ["budget.amount obj", (d) => { d.data.items[0].budget.amount = { toString: 1 }; }],
    ["budget.currency obj", (d) => { d.data.items[0].budget.currency = { toString: 1 }; }],
    ["order amount_paid.amount obj", (d) => { d.data.orders[0].amount_paid.amount = { toString: 1 }; }],
    ["order amount_paid.currency obj", (d) => { d.data.orders[0].amount_paid.currency = { toString: 1 }; }],
    ["product decision candidate_id obj", (d) => {
      d.data.decisions.push({ id: "01ARZ3NDEKTSV4RRFFQ69G5FD1", item_id: item1.id, candidate_id: { toString: 1 }, scope: "product", model: "XM5", variant: null, decision: "accepted", reason: null, created_at: T0 });
    }],
    ["product decision cross-item candidate_id", (d) => {
      d.data.decisions.push({ id: "01ARZ3NDEKTSV4RRFFQ69G5FD2", item_id: item1.id, candidate_id: c2.id, scope: "product", model: "XM5", variant: null, decision: "accepted", reason: null, created_at: T0 });
    }],
    ["v1 candidate source obj", (d) => {
      d.schema_version = 1;
      delete d.data.items[0].chosen_candidate_id;
      d.data.candidate_offers = [{ id: "01ARZ3NDEKTSV4RRFFQ69G5FD3", item_id: item1.id, seller: "S", link: "https://x.test", source: { toString: 1 }, checked_at: T0, created_at: T0, updated_at: T0 }];
      d.data.decisions = [];
    }],
    ["v1 decision candidate_id obj with omitted chosen_candidate_id", (d) => {
      d.schema_version = 1;
      delete d.data.items[0].chosen_candidate_id;
      d.data.candidate_offers = [];
      d.data.decisions = [{ id: "01ARZ3NDEKTSV4RRFFQ69G5FD4", item_id: item1.id, candidate_id: { toString: 1 }, decision: "accepted", reason: null, created_at: T0 }];
    }],
    ["v4 order_reference provider/id obj", (d) => {
      d.schema_version = 4;
      delete d.data.orders; delete d.data.order_notifications; delete d.data.order_reminders;
      d.data.order_references = [{ id: { toString: 1 }, item_id: item1.id, provider: { toString: 1 }, order_ref: { toString: 1 }, created_at: T0, updated_at: T0 }];
    }],
  ]) {
    const c = structuredClone(base); mut(c); assertInvalid(c, label);
  }
});

test("QA03-S07-06 & QA03-S07-08: cross-watch FK mismatches, allowlists, normalization, safe ints, and NUL bytes", () => {
  const dir = makeTempDir();
  const { doc: base, w1, w2, o1 } = makeRichBaseDoc(dir);
  let n = 0;
  function assertInvalid(payload, label) {
    n++;
    const tdb = path.join(dir, `val-${n}.sqlite3`);
    const input = typeof payload === "string" ? payload : JSON.stringify(payload);
    const r = runCli(["import", "-"], { db: tdb, input });
    assert.equal(r.status, 2, `${label}: ${r.stdout}`);
    assert.equal(r.json?.error?.code, "invalid_input", `${label}: ${r.stdout}`);
  }

  // Cross-watch FK mismatches
  {
    const c = structuredClone(base);
    c.data.watch_observations.find((o) => o.watch_id === w1.id).check_run_id = c.data.watch_check_runs.find((r) => r.watch_id === w2.id).id;
    assertInvalid(c, "watch_observations cross-watch check_run_id");
  }
  {
    const c = structuredClone(base);
    c.data.watch_notifications.find((x) => x.watch_id === w1.id).check_run_id = c.data.watch_check_runs.find((r) => r.watch_id === w2.id).id;
    assertInvalid(c, "watch_notifications cross-watch check_run_id");
  }
  {
    const c = structuredClone(base);
    const notifW1 = c.data.watch_notifications.find((x) => x.watch_id === w1.id);
    const obsW2 = c.data.watch_observations.find((o) => o.watch_id === w2.id);
    c.data.watch_notification_offers.find((o) => o.notification_id === notifW1.id).observation_id = obsW2.id;
    assertInvalid(c, "watch_notification_offers cross-watch observation_id");
  }

  // Unknown keys (incl. __proto__), top-level order children, bad fields, unsafe ints, NUL bytes
  assertInvalid(JSON.stringify(base).replace('"is_default":true', '"is_default":true,"__proto__":{"polluted":true}'), "list __proto__");
  assertInvalid(JSON.stringify(base).replace('"lists":[', '"__proto__":{"polluted":true},"lists":['), "data __proto__");
  for (const [label, mut] of [
    ["top-level unknown key", (d) => { d.extra = 1; }],
    ["item unknown key", (d) => { d.data.items[0].evil = 1; }],
    ["budget unknown key", (d) => { d.data.items[0].budget.evil = 1; }],
    ["budget.kind empty string", (d) => { d.data.items[0].budget.kind = ""; }],
    ["requirements unknown key", (d) => { d.data.items[0].requirements.should = ["x"]; }],
    ["top-level order_items", (d) => { d.data.order_items = []; }],
    ["top-level order_links", (d) => { d.data.order_links = []; }],
    ["purchase date empty string", (d) => { d.data.items[0].status = "purchased"; d.data.items[0].purchase = { date: "", amount: null, currency: null, where: null }; }],
    ["watch include_shipping bogus", (d) => { d.data.watches[0].include_shipping = "bogus"; }],
    ["watch model number", (d) => { d.data.watches[0].model = 123; }],
    ["watch alert_generation 1e25", (d) => { d.data.watches[0].alert_generation = 1e25; }],
    ["item quantity 1e25", (d) => { d.data.items[0].quantity = 1e25; }],
    ["todero_mappings numeric local_id", (d) => { d.data.todero_mappings.push({ id: "01ARZ3NDEKTSV4RRFFQ69G5FE1", local_entity_type: "item", local_id: 123, todero_id: "t1", created_at: T0 }); }],
    ["todero_mappings blank local_id", (d) => { d.data.todero_mappings.push({ id: "01ARZ3NDEKTSV4RRFFQ69G5FE2", local_entity_type: "item", local_id: "   ", todero_id: "t1", created_at: T0 }); }],
    ["list name NUL byte", (d) => { d.data.lists[0].name = "Wants\u0000x"; }],
    ["item title NUL byte", (d) => { d.data.items[0].title = "Item\u0000x"; }],
    ["order provider NUL byte", (d) => { d.data.orders[0].provider = "shop\u0000x"; }],
    ["padded order return_deadline", (d) => { d.data.orders[0].return_deadline = " 2026-12-10 "; }],
  ]) {
    const c = structuredClone(base); mut(c); assertInvalid(c, label);
  }

  // Normalization: lowercase watch currencies normalize cleanly post-import and valid order return_deadline works.
  const norm = structuredClone(base);
  norm.data.orders[0].return_deadline = "2026-12-10";
  norm.data.watches[0].target_currency = "gbp";
  norm.data.watch_observations[0].price_currency = "gbp";
  const normDb = path.join(dir, "norm.sqlite3");
  assert.equal(runCli(["import", "-"], { db: normDb, input: JSON.stringify(norm) }).status, 0);
  const rem = runCli(["order", "reminder-add", o1.id, "--offset-days", "3", "--destination", "chat"], { db: normDb, env: { OPENCLAW_SHOPPING_NOW: T1 } });
  assert.equal(rem.status, 0, rem.stdout);
  const exp = runCli(["export"], { db: normDb }).json.data;
  assert.equal(exp.data.orders[0].return_deadline, "2026-12-10");
  assert.equal(exp.data.watches[0].target_currency, "GBP");
  assert.equal(exp.data.watch_observations[0].price_currency, "GBP");
});

test("QA03-S07-07: import refuses every non-empty store shape including renamed default list and standalone/orphan rows", () => {
  const dir = makeTempDir();
  const src = path.join(dir, "src.sqlite3");
  runCli(["item", "add", "Payload"], { db: src, env: { OPENCLAW_SHOPPING_NOW: T0 } });
  const payload = runCli(["export"], { db: src, env: { OPENCLAW_SHOPPING_NOW: T0 } }).stdout;

  const cases = [
    ["renamed default list", (db) => { runCli(["list", "rename", "Wants", "--name", "My Custom List"], { db }); }],
    ["extra custom list", (db) => { runCli(["list", "create", "Extra"], { db }); }],
    ["single item", (db) => { runCli(["item", "add", "Blocker"], { db }); }],
    ["single standalone order", (db) => { runCli(["order", "add", "--retailer", "Shop", "--tracking-number", "T1"], { db }); }],
    ["single todero_mapping", (db) => {
      assert.equal(runSqliteChild("exec", { db, sql: `INSERT INTO todero_mappings(id,local_entity_type,local_id,todero_id,created_at) VALUES ('01ARZ3NDEKTSV4RRFFQ69G5FA1','item','01ARZ3NDEKTSV4RRFFQ69G5FA2','t1','${T0}')` }).json.ok, true);
    }],
    ["single order_reference", (db) => {
      assert.equal(runSqliteChild("exec", { db, sql: `INSERT INTO order_references(id,item_id,provider,order_ref,created_at,updated_at) VALUES ('01ARZ3NDEKTSV4RRFFQ69G5FA1',NULL,'manual','R1','${T0}','${T0}')` }).json.ok, true);
    }],
    ["single watch", (db) => {
      assert.equal(runSqliteChild("exec", { db, sql: `INSERT INTO watches(id,item_id,status,created_at,updated_at) VALUES ('01ARZ3NDEKTSV4RRFFQ69G5FA1',NULL,'active','${T0}','${T0}')` }).json.ok, true);
    }],
    ["single purchase_attempt", (db) => {
      assert.equal(runSqliteChild("exec", { db, sql: `INSERT INTO purchase_attempts(id,state,shop,mode,address_country,currency,create_idempotency_key,was_unresolved,created_at,updated_at) VALUES ('01ARZ3NDEKTSV4RRFFQ69G5FA1','abandoned','s.example','agent','GB','GBP','11111111-1111-4111-8111-111111111111',0,'${T0}','${T0}')` }).json.ok, true);
    }],
    ["orphan item_requirements", (db) => {
      assert.equal(runSqliteChild("exec", { db, sql: `PRAGMA foreign_keys=OFF; INSERT INTO item_requirements(id,item_id,kind,text,position,created_at) VALUES ('01ARZ3NDEKTSV4RRFFQ69G5FA1','01ARZ3NDEKTSV4RRFFQ69G5FA2','must','x',0,'${T0}')` }).json.ok, true);
    }],
  ];

  let idx = 0;
  for (const [label, setup] of cases) {
    idx++;
    const tdb = path.join(dir, `ne-${idx}.sqlite3`);
    runCli(["info"], { db: tdb });
    setup(tdb);
    const r = runCli(["import", "-"], { db: tdb, input: payload });
    assert.equal(r.status, 5, `${label}: ${r.stdout}`);
    assert.equal(r.json.error.code, "store_not_empty", label);
    if (label === "renamed default list") {
      const lists = runCli(["list", "list"], { db: tdb }).json.data.lists;
      assert.equal(lists[0].name, "My Custom List", "renamed default list must remain intact");
    }
  }
});

test("QA03-S07-09: delete-all scopes Todero cleanup, refuses symlinked state parent, skips backup dirs, confirms before FS access", () => {
  const dir = makeTempDir();
  const stateHome = path.join(dir, "xdg-state");
  const toderoDir = path.join(stateHome, "openclaw-shopping", "todero");
  fs.mkdirSync(toderoDir, { recursive: true, mode: 0o700 });

  // Confirmation check must precede all FS access (even impossible path).
  const noConf = runCli(["--db", "/dev/null/impossible/s.sqlite3", "delete-all"], { env: { XDG_STATE_HOME: stateHome } });
  assert.equal(noConf.status, 8);
  assert.equal(noConf.json.error.code, "confirmation_required");

  // Two stores: A and B.
  const dbA = path.join(dir, "storeA.sqlite3");
  const dbB = path.join(dir, "storeB.sqlite3");
  runCli(["item", "add", "A"], { db: dbA });
  runCli(["item", "add", "B"], { db: dbB });
  const canonA = fs.realpathSync(dbA);
  const canonB = fs.realpathSync(dbB);
  const prefA = `${crypto.createHash("sha256").update(canonA).digest("hex").slice(0, 24)}-`;
  const prefB = `${crypto.createHash("sha256").update(canonB).digest("hex").slice(0, 24)}-`;

  const victim = path.join(dir, "victim.txt");
  fs.writeFileSync(victim, "KEEP");
  const aFiles = [`${prefA}ctx.key`, `${prefA}ctx.sync.json`, `${prefA}ctx.oauth.json`, `${prefA}ctx.device.json`, `${prefA}ctx.lock`];
  for (const f of aFiles) fs.writeFileSync(path.join(toderoDir, f), "a", { mode: 0o600 });
  const bFile = path.join(toderoDir, `${prefB}ctx.sync.json`);
  fs.writeFileSync(bFile, "b", { mode: 0o600 });
  fs.symlinkSync(victim, path.join(toderoDir, `${prefA}evil.key`));

  // Also plant a directory matching .backup-v* alongside a real backup file.
  fs.mkdirSync(`${dbA}.backup-v1-dir`);
  fs.writeFileSync(`${dbA}.backup-v1-real`, "bak");

  const delA = runCli(["--db", dbA, "delete-all", "--confirm-delete-all"], { env: { XDG_STATE_HOME: stateHome } });
  assert.equal(delA.status, 0, delA.stdout);
  assert.equal(fs.existsSync(dbA), false);
  assert.equal(fs.existsSync(`${dbA}.backup-v1-real`), false);
  assert.equal(fs.existsSync(`${dbA}.backup-v1-dir`), true, "backup-named directory skipped without aborting cleanup");
  for (const f of aFiles) assert.equal(fs.existsSync(path.join(toderoDir, f)), false, `${f} removed`);
  assert.equal(fs.existsSync(bFile), true, "other store Todero state preserved");
  assert.equal(fs.existsSync(victim), true, "symlink victim untouched");

  // Symlinked $XDG_STATE_HOME/openclaw-shopping parent must NOT be traversed.
  const victimState = path.join(dir, "victim-state");
  const victimTodero = path.join(victimState, "todero");
  fs.mkdirSync(victimTodero, { recursive: true, mode: 0o700 });
  const victimDecoy = path.join(victimTodero, `${prefB}ctx.key`);
  fs.writeFileSync(victimDecoy, "DO NOT DELETE", { mode: 0o600 });
  const evilXdg = path.join(dir, "evil-xdg");
  fs.mkdirSync(evilXdg, { mode: 0o700 });
  fs.symlinkSync(victimState, path.join(evilXdg, "openclaw-shopping"));

  const delB = runCli(["--db", dbB, "delete-all", "--confirm-delete-all"], { env: { XDG_STATE_HOME: evilXdg } });
  assert.equal(delB.status, 0, delB.stdout);
  assert.equal(fs.existsSync(victimDecoy), true, "symlinked state parent must never be traversed");
});

test("concurrency stress: 15 mutators vs parallel export yields importable coherent snapshots", async () => {
  const dir = makeTempDir();
  const db = path.join(dir, "conc-exp.sqlite3");
  const it = runCli(["item", "add", "Shared", "--kind", "specific", "--model", "M1", "--variant", "v1", "--budget-amount", "100", "--budget-currency", "GBP"], { db }).json.data.item;
  const w = runCli(["watch", "add", it.id, "--target-amount", "80"], { db }).json.data.watch;
  runCli(["list", "create", "Other"], { db });

  const mutators = [];
  for (let i = 0; i < 5; i++) {
    mutators.push(runCliAsync(["item", "add", `Item-${i}`, "--list", "Other"], { db, seed: `ia-${i}` }));
    mutators.push(runCliAsync(["item", "edit", it.id, "--notes", `note-${i}`], { db, seed: `ie-${i}` }));
    mutators.push(runCliAsync(["order", "add", "--retailer", `Shop-${i}`, "--tracking-number", `TRK-${i}`], { db, seed: `oa-${i}` }));
  }
  const chk = JSON.stringify({ format: "openclaw-shopping-check", format_version: 1, sources: [{ source: "shop", outcome: "ok", offers: [{ seller: "S", link: "https://s.example/1", model: "M1", variant: "v1", condition: "new", availability: "in_stock", price_amount: "70.00", price_currency: "GBP", delivery_amount: null, total_amount: null }] }] });
  mutators.push(runCliAsync(["watch", "record-check", w.id, "--input-json", chk], { db, seed: "wc-1" }));

  const exporters = Array.from({ length: 5 }, (_, i) => runCliAsync(["export"], { db, seed: `ex-${i}` }));
  const [mutRes, expRes] = await Promise.all([Promise.all(mutators), Promise.all(exporters)]);
  assert.ok(mutRes.every((r) => r.status === 0 || r.status === 6));
  for (let i = 0; i < expRes.length; i++) {
    const r = expRes[i];
    assert.ok(r.status === 0 || r.status === 6, `export ${i}: ${r.stdout} ${r.stderr}`);
    if (r.status === 0) {
      const fresh = path.join(dir, `snap-${i}.sqlite3`);
      const imp = runCli(["import", "-"], { db: fresh, input: r.stdout });
      assert.equal(imp.status, 0, `snapshot ${i} failed import: ${imp.stdout}`);
    }
  }
});

test("concurrency stress: 15 parallel imports yield at most one winner and zero partial imports", async () => {
  const dir = makeTempDir();
  const src = path.join(dir, "src.sqlite3");
  runCli(["item", "add", "WinnerItem"], { db: src });
  const exportText = runCli(["export"], { db: src }).stdout;

  const target = path.join(dir, "race.sqlite3");
  runCli(["info"], { db: target });
  const results = await Promise.all(Array.from({ length: 15 }, (_, i) =>
    runCliAsync(["import", "-"], { db: target, input: exportText, seed: `r-${i}` })));
  const winners = results.filter((r) => r.status === 0);
  assert.equal(winners.length, 1, `expected exactly 1 winner, got ${winners.length}`);
  assert.ok(results.every((r) => r.status === 0 || r.status === 5 || r.status === 6));
  const items = runCli(["item", "list", "--status", "all"], { db: target }).json.data.items;
  assert.equal(items.length, 1);
  assert.equal(items[0].title, "WinnerItem");
  const qc = runSqliteChild("query", { db: target, sql: "PRAGMA quick_check" });
  assert.equal(qc.json.rows[0].quick_check, "ok");
});
