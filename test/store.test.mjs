import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { acquireLifecycleLease } from "../src/lifecycle-lock.mjs";
import { canonicalizeDbPath, resolveDbPath } from "../src/paths.mjs";
import { mapSqliteError } from "../src/store.mjs";
import { BIN, makeTempDir, runCli, runSqliteChild, spawnSqliteChild } from "./helpers.mjs";
import { CURRENT_SCHEMA_VERSION } from "../src/schema.mjs";

function sha256(file) {
  return createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}
function dbIn(dir, name = "s.sqlite3") {
  return path.join(dir, name);
}

test("fresh path: info creates store, current schema, one default Wants; rerun is no-op", () => {
  const dir = makeTempDir();
  const db = dbIn(dir);
  const a = runCli(["info"], { db });
  assert.equal(a.status, 0, a.stdout);
  assert.equal(a.json.data.schema_version, CURRENT_SCHEMA_VERSION);
  assert.equal(a.json.data.db_path, db);
  assert.ok(fs.existsSync(db));
  const b = runCli(["info"], { db });
  assert.equal(b.json.data.default_list_id, a.json.data.default_list_id);
  const lists = runCli(["list", "list"], { db });
  assert.equal(lists.json.data.lists.length, 1);
  assert.equal(lists.json.data.lists[0].name, "Wants");
  assert.equal(lists.json.data.lists[0].is_default, true);
  runCli(["item", "add", "x"], { db });
  // After a write in WAL mode a -wal may exist while open; assert mode via child.
  const mode = runSqliteChild("query", { db, sql: "PRAGMA journal_mode" });
  assert.equal(mode.json.rows[0].journal_mode, "wal");
});

test("path precedence: flag beats env beats XDG beats home", () => {
  const dir = makeTempDir();
  const flagDb = dbIn(dir, "flag.sqlite3");
  const envDb = dbIn(dir, "env.sqlite3");
  const xdg = path.join(dir, "xdg");
  const home = path.join(dir, "home");
  // flag beats env
  const a = runCli(["--db", flagDb, "info"], { db: envDb });
  assert.equal(a.json.data.db_path, flagDb);
  // env
  const b = runCli(["info"], { db: envDb, env: { XDG_DATA_HOME: xdg } });
  assert.equal(b.json.data.db_path, envDb);
  // XDG (no db option -> no env db set by helper? helper deletes ambient; pass env db undefined)
  const c = runCli(["info"], { env: { XDG_DATA_HOME: xdg, HOME: home, OPENCLAW_SHOPPING_DB: undefined } });
  assert.equal(c.json.data.db_path, path.join(xdg, "openclaw-shopping", "shopping.sqlite3"));
  // home fallback
  const d = runCli(["info"], { env: { HOME: home, XDG_DATA_HOME: undefined, OPENCLAW_SHOPPING_DB: undefined } });
  assert.equal(d.json.data.db_path, path.join(home, ".local", "share", "openclaw-shopping", "shopping.sqlite3"));
});

test("migration runner: backup before up, rollback on failure, apostrophe path", () => {
  const dir = makeTempDir();
  const db = dbIn(dir, "o'shopping.sqlite3");
  runCli(["item", "add", "keepme"], { db });
  const ok = runSqliteChild("migration-runner", { db });
  assert.equal(ok.json.ok, true, JSON.stringify(ok.json));
  assert.equal(ok.json.user_version, CURRENT_SCHEMA_VERSION + 1);
  assert.ok(ok.json.backupPath && fs.existsSync(ok.json.backupPath), `backup ${ok.json.backupPath}`);
  // backup is a valid pre-migration DB (current user_version, item present; query it)
  const backupQ = runSqliteChild("query", { db: ok.json.backupPath, sql: "SELECT title FROM items" });
  assert.equal(backupQ.json.rows[0].title, "keepme");
  const backupV = runSqliteChild("query", { db: ok.json.backupPath, sql: "PRAGMA user_version" });
  assert.equal(backupV.json.rows[0].user_version, CURRENT_SCHEMA_VERSION);

  // failing migration leaves version and data unchanged, backup still present
  const dir2 = makeTempDir();
  const db2 = dbIn(dir2);
  runCli(["item", "add", "stillhere"], { db: db2 });
  const fail = runSqliteChild("migration-runner", { db: db2, failing: true });
  assert.equal(fail.json.ok, false);
  assert.equal(fail.json.user_version, CURRENT_SCHEMA_VERSION);
  const items = runCli(["item", "list", "--status", "all"], { db: db2 });
  assert.equal(items.json.data.items[0].title, "stillhere");
  const backups = fs.readdirSync(dir2).filter((n) => n.includes(".backup-v"));
  assert.ok(backups.length >= 1, "backup still present after failing migration");
  const tables = runSqliteChild("query", { db: db2, sql: "SELECT name FROM sqlite_master WHERE type='table' AND name='throwaway_marker'" });
  assert.equal(tables.json.rows.length, 0);
});

test("newer schema in rollback mode: store commands exit 5 and bytes unchanged; help/version ok", () => {
  const dir = makeTempDir();
  const db = dbIn(dir);
  runCli(["info"], { db });
  // Reset the fixture: fresh file at v99 in rollback mode, cleanly closed.
  fs.rmSync(db, { force: true });
  for (const suffix of ["-wal", "-shm", "-journal"]) fs.rmSync(db + suffix, { force: true });
  const fixture = runSqliteChild("set-user-version", { db, version: 99, journalMode: "DELETE" });
  assert.equal(fixture.json.ok, true);
  const before = sha256(db);
  const r = runCli(["--db", db, "info"]);
  assert.equal(r.status, 5, r.stdout);
  assert.equal(r.json.error.code, "newer_schema");
  assert.equal(sha256(db), before);
  assert.ok(!fs.existsSync(`${db}-wal`));
  assert.equal(runCli(["--db", db, "help"]).status, 0);
  assert.equal(runCli(["--db", db, "--version"]).status, 0);
});

test("accepted rollback-mode v1 store ends up in WAL after one store command", () => {
  const dir = makeTempDir();
  const db = dbIn(dir);
  runCli(["item", "add", "thing"], { db });
  // Convert to rollback mode through the child, cleanly closed.
  runSqliteChild("exec", { db, sql: "PRAGMA journal_mode = DELETE" });
  let mode = runSqliteChild("query", { db, sql: "PRAGMA journal_mode" });
  assert.equal(mode.json.rows[0].journal_mode, "delete");
  assert.equal(runCli(["info"], { db }).status, 0);
  mode = runSqliteChild("query", { db, sql: "PRAGMA journal_mode" });
  assert.equal(mode.json.rows[0].journal_mode, "wal");
});

test("corrupt DB: exit 7, file preserved; empty file is fresh; help ok", () => {
  const dir = makeTempDir();
  const db = dbIn(dir);
  fs.writeFileSync(db, "this is not a database at all, just garbage bytes!!");
  const r = runCli(["info"], { db });
  assert.equal(r.status, 7, r.stdout);
  assert.equal(r.json.error.code, "corrupt_db");
  assert.ok(fs.existsSync(db));
  assert.equal(fs.readFileSync(db, "utf8"), "this is not a database at all, just garbage bytes!!");
  assert.equal(runCli(["--db", db, "help"]).status, 0);
  assert.equal(runCli(["--db", db, "--version"]).status, 0);
  const empty = dbIn(dir, "empty.sqlite3");
  fs.writeFileSync(empty, "");
  const e = runCli(["info"], { db: empty });
  assert.equal(e.status, 0, e.stdout);
  assert.equal(e.json.data.schema_version, CURRENT_SCHEMA_VERSION);
});

test("simultaneous first open: no exit 1/5, exactly one default list", async () => {
  const dir = makeTempDir();
  const db = dbIn(dir);
  const spawnInfo = () => new Promise((resolve) => {
    const env = { ...process.env, OPENCLAW_SHOPPING_DB: db };
    delete env.OPENCLAW_SHOPPING_NOW;
    delete env.OPENCLAW_SHOPPING_ID_SEED;
    const child = spawn(process.execPath, [BIN, "info"], { env });
    let out = "";
    child.stdout.on("data", (d) => { out += d; });
    child.on("close", (code) => resolve({ code, out }));
  });
  const [a, b] = await Promise.all([spawnInfo(), spawnInfo()]);
  for (const r of [a, b]) assert.ok(r.code === 0 || r.code === 6, `unexpected exit ${r.code}: ${r.out}`);
  const infos = [a, b].filter((r) => r.code === 0).map((r) => JSON.parse(r.out));
  assert.ok(infos.length >= 1);
  // A busy loser retrying succeeds.
  const retry = runCli(["info"], { db });
  assert.equal(retry.status, 0);
  for (const info of infos) assert.equal(info.data.default_list_id, retry.json.data.default_list_id);
  const lists = runCli(["list", "list"], { db });
  assert.equal(lists.json.data.lists.filter((l) => l.is_default).length, 1);
  const qc = runSqliteChild("query", { db, sql: "PRAGMA quick_check" });
  assert.equal(qc.json.rows[0].quick_check, "ok");
});

test("busy: write while another connection holds BEGIN IMMEDIATE returns exit 6, DB valid", async () => {
  const dir = makeTempDir();
  const db = dbIn(dir);
  runCli(["info"], { db });
  const readyFile = path.join(dir, "ready");
  const releaseFile = path.join(dir, "release");
  const holder = spawnSqliteChild("hold-busy", { db, readyFile, releaseFile });
  await holder.waitReady();
  const r = runCli(["item", "add", "blocked"], { db });
  assert.equal(r.status, 6, r.stdout);
  assert.equal(r.json.error.code, "busy");
  holder.release();
  const exit = await holder.exitPromise;
  assert.equal(exit.status, 0, exit.stderr);
  const qc = runSqliteChild("query", { db, sql: "PRAGMA quick_check" });
  assert.equal(qc.json.rows[0].quick_check, "ok");
  assert.equal(runCli(["item", "add", "after"], { db }).status, 0);
});

test("canonical paths: file symlink and symlinked parent are one store; dangling and loop", () => {
  const dir = makeTempDir();
  const real = dbIn(dir, "real.sqlite3");
  const added = runCli(["item", "add", "canon-item"], { db: real });
  assert.equal(added.status, 0, added.stdout);
  const link = path.join(dir, "link.sqlite3");
  fs.symlinkSync(real, link);
  const viaLink = runCli(["--db", link, "info"]);
  assert.equal(viaLink.json.data.db_path, real);
  const items = runCli(["--db", link, "item", "list"]);
  assert.equal(items.json.data.items[0].title, "canon-item");
  // symlinked parent
  const parentLink = path.join(dir, "parent-link");
  fs.symlinkSync(dir, parentLink, "dir");
  const viaParent = runCli(["--db", path.join(parentLink, "real.sqlite3"), "info"]);
  assert.equal(viaParent.json.data.db_path, real);
  // dangling symlink creates its verified target
  const danglingTarget = dbIn(dir, "dangling-target.sqlite3");
  const dangling = path.join(dir, "dangling.sqlite3");
  fs.symlinkSync(danglingTarget, dangling);
  const d = runCli(["--db", dangling, "info"]);
  assert.equal(d.status, 0, d.stdout);
  assert.equal(d.json.data.db_path, danglingTarget);
  assert.ok(fs.existsSync(danglingTarget));
  // symlink loop
  const loopA = path.join(dir, "loop-a.sqlite3");
  const loopB = path.join(dir, "loop-b.sqlite3");
  fs.symlinkSync(loopB, loopA);
  fs.symlinkSync(loopA, loopB);
  const loop = runCli(["--db", loopA, "info"]);
  assert.equal(loop.status, 7, loop.stdout);
  assert.equal(loop.json.error.code, "io_error");
});

test("lifecycle lease: shared holders coexist; SIGKILL crash is reaped", async () => {
  const dir = makeTempDir();
  const db = dbIn(dir);
  runCli(["info"], { db });
  const ready1 = path.join(dir, "ready1");
  const release1 = path.join(dir, "release1");
  const holder = spawnSqliteChild("hold-store", { db, readyFile: ready1, releaseFile: release1 });
  await holder.waitReady();
  assert.equal(runCli(["item", "list"], { db }).status, 0);
  holder.release();
  assert.equal((await holder.exitPromise).status, 0);
  // crash
  const ready2 = path.join(dir, "ready2");
  const release2 = path.join(dir, "release2");
  const crashed = spawnSqliteChild("hold-store", { db, readyFile: ready2, releaseFile: release2 });
  await crashed.waitReady();
  crashed.child.kill("SIGKILL");
  await crashed.exitPromise;
  assert.equal(runCli(["item", "list"], { db }).status, 0);
  const del = runCli(["--db", db, "delete-all", "--confirm-delete-all"]);
  assert.equal(del.status, 0, del.stdout);
});

test("orphaned gate: dead pid is reaped, live pid yields bounded busy", async () => {
  const dir = makeTempDir();
  const db = dbIn(dir);
  runCli(["info"], { db });
  const lockDir = `${db}.lifecycle`;
  const gate = path.join(lockDir, "gate");
  // dead pid: spawn a process that exits, reuse its pid
  const deadPid = await new Promise((resolve) => {
    const c = spawn(process.execPath, ["-e", ""]);
    c.on("close", () => resolve(c.pid));
  });
  fs.mkdirSync(gate, { recursive: true });
  fs.writeFileSync(path.join(gate, "owner"), JSON.stringify({ pid: deadPid }));
  assert.equal(runCli(["item", "list"], { db }).status, 0);
  // live pid (this test process)
  fs.mkdirSync(gate, { recursive: true });
  fs.writeFileSync(path.join(gate, "owner"), JSON.stringify({ pid: process.pid }));
  const busy = runCli(["item", "list"], { db });
  assert.equal(busy.status, 6, busy.stdout);
  assert.ok(fs.existsSync(path.join(gate, "owner")), "planted live gate left alone");
  fs.rmSync(gate, { recursive: true, force: true });
});

test("two reapers racing an orphaned gate never hold exclusive leases at once", async () => {
  const dir = makeTempDir();
  const db = dbIn(dir);
  runCli(["info"], { db });
  const lockDir = `${db}.lifecycle`;
  const gate = path.join(lockDir, "gate");
  const deadPid = await new Promise((resolve) => {
    const c = spawn(process.execPath, ["-e", ""]);
    c.on("close", () => resolve(c.pid));
  });
  fs.mkdirSync(gate, { recursive: true });
  fs.writeFileSync(path.join(gate, "owner"), JSON.stringify({ pid: deadPid }));
  const lockModule = path.join(path.dirname(BIN), "..", "src", "lifecycle-lock.mjs");
  const childCode = `
    import fs from "node:fs";
    import { acquireLifecycleLease } from ${JSON.stringify(`file://${lockModule}`)};
    const lease = await acquireLifecycleLease(process.env.REAPER_DB, { mode: "exclusive", timeoutMs: 10000 });
    const start = Date.now();
    await new Promise((r) => setTimeout(r, 600));
    const end = Date.now();
    lease.release();
    fs.writeFileSync(process.env.REAPER_OUT, JSON.stringify({ start, end }));
  `;
  const launch = (out) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", childCode], {
      env: { ...process.env, REAPER_DB: db, REAPER_OUT: out },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stderr = "";
    child.stderr.on("data", (d) => { stderr += d; });
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, stderr }));
  });
  const outA = path.join(dir, "reaper-a.json");
  const outB = path.join(dir, "reaper-b.json");
  const [ra, rb] = await Promise.all([launch(outA), launch(outB)]);
  assert.equal(ra.status, 0, ra.stderr);
  assert.equal(rb.status, 0, rb.stderr);
  const a = JSON.parse(fs.readFileSync(outA, "utf8"));
  const b = JSON.parse(fs.readFileSync(outB, "utf8"));
  assert.ok(a.end <= b.start || b.end <= a.start, `exclusive intervals overlapped: ${JSON.stringify({ a, b })}`);
});

test("reserved tables exist and are empty; help names no reserved command", () => {
  const dir = makeTempDir();
  const db = dbIn(dir);
  runCli(["info"], { db });
  const q = runSqliteChild("query", {
    db,
    sql: "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name",
  });
  const names = q.json.rows.map((r) => r.name);
  for (const t of ["candidate_offers", "candidate_points", "candidate_evidence", "candidate_observations", "decisions", "lists", "items", "item_requirements", "order_references", "todero_mappings", "watches", "watch_check_runs", "watch_observations", "watch_notifications", "watch_notification_offers"]) {
    assert.ok(names.includes(t), `missing table ${t}`);
  }
  for (const t of ["candidate_offers", "decisions", "watches", "order_references", "todero_mappings"]) {
    const c = runSqliteChild("query", { db, sql: `SELECT COUNT(*) AS c FROM ${t}` });
    assert.equal(c.json.rows[0].c, 0);
  }
});

const V1_LIST = { id: "01ARZ3NDEKTSV4RRFFQ69G5FA1", name: "Wants", name_ci: "wants", is_default: 1, created_at: "2026-01-01T00:00:00.000Z", updated_at: "2026-01-01T00:00:00.000Z" };
const V1_ITEM = { id: "01ARZ3NDEKTSV4RRFFQ69G5FA2", list_id: V1_LIST.id, title: "legacy item", kind: "need", status: "active", quantity: 1, priority: "medium", shortlisted: 0, created_at: "2026-01-01T00:00:00.000Z", updated_at: "2026-01-01T00:00:00.000Z" };
function v1Candidate(extra = {}) {
  return {
    id: "01ARZ3NDEKTSV4RRFFQ69G5FA3", item_id: V1_ITEM.id, title: "legacy offer", model: null, variant: null,
    condition: null, seller: "Seller", link: "https://example.invalid/offer", price_amount: null, price_currency: null,
    delivery_amount: null, source: null, checked_at: "2026-01-01T00:00:00.000Z", notes: null,
    created_at: "2026-01-01T00:00:00.000Z", updated_at: "2026-01-01T00:00:00.000Z", ...extra,
  };
}
function makeV1Store(rows) {
  const dir = makeTempDir();
  const db = dbIn(dir);
  const r = runSqliteChild("make-v1-store", { db, rows: { lists: [V1_LIST], items: [V1_ITEM], ...rows } });
  assert.equal(r.json.ok, true, `${r.stdout} ${r.stderr}`);
  return { dir, db };
}

test("v1 store migrates to current with backup; seeded candidate and decision survive", () => {
  const cand = v1Candidate({ source: "Seller site", price_amount: "10", price_currency: "gbp" });
  const decision = { id: "01ARZ3NDEKTSV4RRFFQ69G5FA4", item_id: V1_ITEM.id, candidate_id: cand.id, decision: "rejected", reason: "too big", created_at: "2026-01-01T00:01:00.000Z" };
  const { dir, db } = makeV1Store({ candidate_offers: [cand], decisions: [decision] });
  const info = runCli(["info"], { db });
  assert.equal(info.status, 0, info.stdout);
  assert.equal(info.json.data.schema_version, CURRENT_SCHEMA_VERSION);
  const backups = fs.readdirSync(dir).filter((n) => n.includes(".backup-v1-"));
  assert.equal(backups.length, 1, backups.join(","));
  const backupV = runSqliteChild("query", { db: path.join(dir, backups[0]), sql: "PRAGMA user_version" });
  assert.equal(backupV.json.rows[0].user_version, 1);
  const items = runCli(["item", "list", "--status", "all"], { db });
  assert.equal(items.json.data.items[0].title, "legacy item");
  const q = runSqliteChild("query", { db, sql: "SELECT id, condition, availability, price_amount, price_currency FROM candidate_offers" });
  assert.deepEqual(q.json.rows, [{ id: cand.id, condition: "unknown", availability: "unknown", price_amount: "10.00", price_currency: "GBP" }]);
  const ev = runSqliteChild("query", { db, sql: "SELECT label, url FROM candidate_evidence" });
  assert.deepEqual(ev.json.rows, [{ label: "Seller site", url: "https://example.invalid/offer" }]);
  const dec = runSqliteChild("query", { db, sql: "SELECT candidate_id, scope, decision FROM decisions" });
  assert.deepEqual(dec.json.rows, [{ candidate_id: cand.id, scope: "offer", decision: "rejected" }]);
  const fk = runSqliteChild("query", { db, sql: "PRAGMA foreign_key_check" });
  assert.equal(fk.json.rows.length, 0);
  // Second open is a no-op.
  assert.equal(runCli(["info"], { db }).json.data.schema_version, CURRENT_SCHEMA_VERSION);
});

test("v1 migration preflight aborts each unrestorable shape with typed error", () => {
  const shapes = [
    ["null candidate item", { candidate_offers: [v1Candidate({ item_id: null })] }, "candidate_offers", "item_id"],
    ["price without currency", { candidate_offers: [v1Candidate({ price_amount: "10" })] }, "candidate_offers", "price_amount"],
    ["currency without price", { candidate_offers: [v1Candidate({ price_currency: "GBP" })] }, "candidate_offers", "price_amount"],
    ["delivery amount", { candidate_offers: [v1Candidate({ delivery_amount: "5" })] }, "candidate_offers", "delivery_amount"],
    ["null decision value", { candidate_offers: [v1Candidate()], decisions: [{ id: "01ARZ3NDEKTSV4RRFFQ69G5FA5", item_id: V1_ITEM.id, candidate_id: "01ARZ3NDEKTSV4RRFFQ69G5FA3", decision: null, reason: null, created_at: "2026-01-01T00:01:00.000Z" }] }, "decisions", "decision"],
    ["null decision item", { decisions: [{ id: "01ARZ3NDEKTSV4RRFFQ69G5FA6", item_id: null, candidate_id: null, decision: "accepted", reason: null, created_at: "2026-01-01T00:01:00.000Z" }] }, "decisions", "item_id"],
    ["null decision candidate", { decisions: [{ id: "01ARZ3NDEKTSV4RRFFQ69G5FA7", item_id: V1_ITEM.id, candidate_id: null, decision: "accepted", reason: null, created_at: "2026-01-01T00:01:00.000Z" }] }, "decisions", "candidate_id"],
    ["reasonless rejection", { candidate_offers: [v1Candidate()], decisions: [{ id: "01ARZ3NDEKTSV4RRFFQ69G5FA8", item_id: V1_ITEM.id, candidate_id: "01ARZ3NDEKTSV4RRFFQ69G5FA3", decision: "rejected", reason: null, created_at: "2026-01-01T00:01:00.000Z" }] }, "decisions", "reason"],
    ["cross-item decision", { items: [V1_ITEM, { ...V1_ITEM, id: "01ARZ3NDEKTSV4RRFFQ69G5FBC", title: "other item" }], candidate_offers: [v1Candidate()], decisions: [{ id: "01ARZ3NDEKTSV4RRFFQ69G5FBD", item_id: "01ARZ3NDEKTSV4RRFFQ69G5FBC", candidate_id: "01ARZ3NDEKTSV4RRFFQ69G5FA3", decision: "rejected", reason: "no", created_at: "2026-01-01T00:01:00.000Z" }] }, "decisions", "candidate_id"],
    ["loose decision timestamp", { candidate_offers: [v1Candidate()], decisions: [{ id: "01ARZ3NDEKTSV4RRFFQ69G5FBE", item_id: V1_ITEM.id, candidate_id: "01ARZ3NDEKTSV4RRFFQ69G5FA3", decision: "rejected", reason: "no", created_at: "Jan 2, 2026 10:00:00 GMT" }] }, "decisions", "created_at"],
  ];
  for (const [label, rows, table, field] of shapes) {
    const { dir, db } = makeV1Store(rows);
    const r = runCli(["info"], { db });
    assert.equal(r.status, 2, `${label}: ${r.stdout}`);
    assert.equal(r.json.error.code, "invalid_input", label);
    assert.equal(r.json.error.details.table, table, label);
    assert.equal(r.json.error.details.field, field, label);
    assert.ok(Array.isArray(r.json.error.details.ids) && r.json.error.details.ids.length >= 1, label);
    assert.ok(!/SQLITE|constraint failed/i.test(r.json.error.message), label);
    const v = runSqliteChild("query", { db, sql: "PRAGMA user_version" });
    assert.equal(v.json.rows[0].user_version, 1, label);
    assert.ok(fs.readdirSync(dir).some((n) => n.includes(".backup-v1-")), `${label}: backup intact`);
  }
});

test("v1 migration maps free-text condition and keeps R5-incomplete candidates as data", () => {
  const cand = v1Candidate({ condition: "like new", seller: null, link: null, checked_at: null, source: null });
  const { db } = makeV1Store({ candidate_offers: [cand] });
  const info = runCli(["info"], { db });
  assert.equal(info.status, 0, info.stdout);
  const q = runSqliteChild("query", { db, sql: "SELECT condition, seller, link, checked_at FROM candidate_offers" });
  assert.deepEqual(q.json.rows, [{ condition: "unknown", seller: null, link: null, checked_at: null }]);
  const ev = runSqliteChild("query", { db, sql: "SELECT COUNT(*) AS c FROM candidate_evidence" });
  assert.equal(ev.json.rows[0].c, 0);
});

test("v1 migration initializes chosen from an accepted decision", () => {
  const cand = v1Candidate({ source: "Seller site" });
  const decision = { id: "01ARZ3NDEKTSV4RRFFQ69G5FA9", item_id: V1_ITEM.id, candidate_id: cand.id, decision: "accepted", reason: null, created_at: "2026-01-01T00:01:00.000Z" };
  const { db } = makeV1Store({ candidate_offers: [cand], decisions: [decision] });
  assert.equal(runCli(["info"], { db }).status, 0);
  const item = runCli(["item", "show", V1_ITEM.id], { db }).json.data.item;
  assert.equal(item.chosen_candidate_id, cand.id);
  assert.equal(runCli(["export"], { db }).status, 0, "migrated store exports consistently");
});

test("v1 migration orders offset decision timestamps by instant and stores canonical Z", () => {
  const cand = v1Candidate({ source: "Seller site" });
  // 11:00+02:00 is 09:00Z, earlier than the 10:00Z rejection despite text order.
  const accepted = { id: "01ARZ3NDEKTSV4RRFFQ69G5FBA", item_id: V1_ITEM.id, candidate_id: cand.id, decision: "accepted", reason: null, created_at: "2026-01-01T11:00:00+02:00" };
  const rejected = { id: "01ARZ3NDEKTSV4RRFFQ69G5FBB", item_id: V1_ITEM.id, candidate_id: cand.id, decision: "rejected", reason: "changed mind", created_at: "2026-01-01T10:00:00Z" };
  const { db } = makeV1Store({ candidate_offers: [cand], decisions: [accepted, rejected] });
  assert.equal(runCli(["info"], { db }).status, 0);
  assert.equal(runCli(["item", "show", V1_ITEM.id], { db }).json.data.item.chosen_candidate_id, null);
  const q = runSqliteChild("query", { db, sql: "SELECT created_at FROM decisions ORDER BY rowid" });
  assert.deepEqual(q.json.rows, [{ created_at: "2026-01-01T09:00:00.000Z" }, { created_at: "2026-01-01T10:00:00.000Z" }]);
});

test("previous-version store migrates forward with backup; legacy watch row survives", () => {
  const dir = makeTempDir();
  const db = dbIn(dir);
  const legacyWatch = {
    id: "01ARZ3NDEKTSV4RRFFQ69G5FBF", item_id: V1_ITEM.id, target_amount: null, target_currency: null,
    include_shipping: null, acceptable_condition: "new", sources: null, frequency: null,
    expires_at: null, notification_destination: null, status: "active",
    created_at: "2026-01-01T00:00:00.000Z", updated_at: "2026-01-01T00:00:00.000Z",
  };
  const made = runSqliteChild("create-previous-store", {
    db,
    rows: { lists: [V1_LIST], items: [V1_ITEM], watches: [legacyWatch] },
  });
  assert.equal(made.json.ok, true, `${made.stdout} ${made.stderr}`);
  assert.equal(made.json.default_list_id, V1_LIST.id);
  assert.equal(made.json.schema_version, CURRENT_SCHEMA_VERSION - 1);
  const info = runCli(["info"], { db });
  assert.equal(info.status, 0, info.stdout);
  assert.equal(info.json.data.schema_version, CURRENT_SCHEMA_VERSION);
  assert.ok(fs.readdirSync(dir).some((n) => n.includes(`.backup-v${CURRENT_SCHEMA_VERSION - 1}-`)), "backup created");
  const w = runSqliteChild("query", { db, sql: "SELECT id, acceptable_condition, alert_generation FROM watches" });
  assert.deepEqual(w.json.rows, [{ id: legacyWatch.id, acceptable_condition: "new", alert_generation: 0 }]);
  for (const t of ["watch_check_runs", "watch_observations", "watch_notifications", "watch_notification_offers"]) {
    const c = runSqliteChild("query", { db, sql: `SELECT COUNT(*) AS c FROM ${t}` });
    assert.equal(c.json.rows[0].c, 0, t);
  }
  assert.equal(runCli(["--version"]).json.data.schema_version, CURRENT_SCHEMA_VERSION);
  // second open no-op
  assert.equal(runCli(["info"], { db }).json.data.schema_version, CURRENT_SCHEMA_VERSION);
});

test('purchase store and migration backups are private under a permissive umask', () => {
  const dir = makeTempDir();
  const db = path.join(dir, 'private.sqlite3');
  const oldMask = process.umask(0);
  try {
    assert.equal(runSqliteChild('create-previous-store', { db }).json.ok, true);
    fs.chmodSync(db, 0o666);
    const result = runCli(['info'], { db });
    assert.equal(result.status, 0, result.stdout);
    assert.equal(fs.statSync(db).mode & 0o777, 0o600);
    const backups = fs.readdirSync(dir).filter(f => f.includes('.backup-v'));
    assert.equal(backups.length, 1);
    assert.equal(fs.statSync(path.join(dir, backups[0])).mode & 0o777, 0o600);
    for (const suffix of ['-wal','-shm','-journal']) if (fs.existsSync(db+suffix)) assert.equal(fs.statSync(db+suffix).mode & 0o777, 0o600);
  } finally { process.umask(oldMask); }
});

test('live SQLite sidecars are owner-only under umask 000 and existing sidecars/backups are secured', async () => {
  const dir=makeTempDir(),db=path.join(dir,'live.sqlite3');
  const child=spawnSqliteChild('hold-private-store',{db,readyFile:path.join(dir,'ready'),releaseFile:path.join(dir,'release')});
  try {
    await child.waitReady();
    for(const suffix of ['','-wal','-shm']){assert.ok(fs.existsSync(db+suffix));assert.equal(fs.statSync(db+suffix).mode&0o777,0o600);fs.chmodSync(db+suffix,0o666);}
    const backup=db+'.backup-v3-existing';fs.writeFileSync(backup,'private fixture',{mode:0o666});fs.chmodSync(backup,0o666);
    assert.equal(runCli(['info'],{db}).status,0);
    for(const file of [db,db+'-wal',db+'-shm',backup])assert.equal(fs.statSync(file).mode&0o777,0o600);
  } finally {child.release();await child.exitPromise;}
});

test('an unsecured sidecar prevents opening the store for purchase data',()=>{
  const dir=makeTempDir(),db=path.join(dir,'refuse.sqlite3');
  assert.equal(runCli(['info'],{db}).status,0);
  fs.mkdirSync(db+'-wal');
  const r=runCli(['info'],{db});assert.equal(r.status,7,r.stdout);assert.equal(r.json.error.code,'io_error');
});

test("1-byte and short non-SQLite files are rejected byte-unchanged without mutating mode", () => {
  const dir = makeTempDir();
  for (const content of ["X", "ab", "not-sqlite-15b!", "X".repeat(99), "X".repeat(120)]) {
    const db = dbIn(dir, `short-${content.length}.sqlite3`);
    fs.writeFileSync(db, content, { mode: 0o644 });
    fs.chmodSync(db, 0o644);
    const before = sha256(db);
    const r = runCli(["info"], { db });
    assert.equal(r.status, 7, `len=${content.length}: ${r.stdout}`);
    assert.equal(r.json.error.code, "corrupt_db");
    assert.equal(sha256(db), before);
    assert.equal(fs.statSync(db).mode & 0o777, 0o644);
    assert.ok(!fs.existsSync(`${db}-wal`));
    assert.ok(!fs.existsSync(`${db}-shm`));
  }
});

test("symlinked sidecars and backup files are refused without chmodding or writing targets", () => {
  const dir = makeTempDir();
  const db = dbIn(dir, "sym-sidecars.sqlite3");
  assert.equal(runCli(["info"], { db }).status, 0);
  for (const suffix of ["-wal", "-shm", "-journal", ".backup-v1-planted"]) {
    const victim = path.join(dir, `victim${suffix}.txt`);
    fs.writeFileSync(victim, "SENSITIVE", { mode: 0o644 });
    fs.chmodSync(victim, 0o644);
    fs.symlinkSync(victim, `${db}${suffix}`);
    const r = runCli(["info"], { db });
    assert.equal(r.status, 7, `${suffix}: ${r.stdout}`);
    assert.equal(r.json.error.code, "io_error");
    assert.equal(fs.statSync(victim).mode & 0o777, 0o644, `${suffix} must not chmod target`);
    assert.equal(fs.readFileSync(victim, "utf8"), "SENSITIVE");
    fs.rmSync(`${db}${suffix}`, { force: true });
  }
  const danglingTarget = path.join(dir, "dangling-wal-target.txt");
  fs.symlinkSync(danglingTarget, `${db}-wal`);
  const d = runCli(["item", "add", "blocked"], { db });
  assert.equal(d.status, 7, d.stdout);
  assert.equal(d.json.error.code, "io_error");
  assert.ok(!fs.existsSync(danglingTarget));
  fs.rmSync(`${db}-wal`, { force: true });
});

test("negative user_version, VIEW-only v0 DB, and partial v4/v5 DBs reject byte-unchanged as corrupt_db", () => {
  const dir = makeTempDir();
  const dbNeg = dbIn(dir, "neg.sqlite3");
  runSqliteChild("set-user-version", { db: dbNeg, version: -1, journalMode: "DELETE" });
  const beforeNeg = sha256(dbNeg);
  const rNeg = runCli(["info"], { db: dbNeg });
  assert.equal(rNeg.status, 7, rNeg.stdout);
  assert.equal(rNeg.json.error.code, "corrupt_db");
  assert.equal(sha256(dbNeg), beforeNeg);
  assert.ok(!fs.existsSync(`${dbNeg}-wal`));

  const dbNegForeign = dbIn(dir, "neg-foreign.sqlite3");
  runSqliteChild("exec", { db: dbNegForeign, sql: "PRAGMA journal_mode=DELETE; CREATE TABLE other(x INT); PRAGMA user_version = -5;" });
  const beforeNegF = sha256(dbNegForeign);
  const rNegF = runCli(["info"], { db: dbNegForeign });
  assert.equal(rNegF.status, 7, rNegF.stdout);
  assert.equal(rNegF.json.error.code, "corrupt_db");
  assert.equal(sha256(dbNegForeign), beforeNegF);

  const dbView = dbIn(dir, "view-v0.sqlite3");
  runSqliteChild("exec", { db: dbView, sql: "PRAGMA journal_mode=DELETE; CREATE VIEW foreign_view AS SELECT 1 AS v;" });
  const beforeView = sha256(dbView);
  const rView = runCli(["info"], { db: dbView });
  assert.equal(rView.status, 7, rView.stdout);
  assert.equal(rView.json.error.code, "corrupt_db");
  assert.equal(sha256(dbView), beforeView);
  assert.ok(!fs.existsSync(`${dbView}-wal`));

  const dbV4Missing = dbIn(dir, "v4-empty.sqlite3");
  runSqliteChild("set-user-version", { db: dbV4Missing, version: 4, journalMode: "DELETE" });
  const beforeV4 = sha256(dbV4Missing);
  const rV4 = runCli(["info"], { db: dbV4Missing });
  assert.equal(rV4.status, 7, rV4.stdout);
  assert.equal(rV4.json.error.code, "corrupt_db");
  assert.equal(sha256(dbV4Missing), beforeV4);

  const dbV5Partial = dbIn(dir, "v5-partial.sqlite3");
  runSqliteChild("exec", {
    db: dbV5Partial,
    sql: "PRAGMA journal_mode=DELETE; CREATE TABLE lists(id TEXT PRIMARY KEY, name TEXT, name_ci TEXT, is_default INT, created_at TEXT, updated_at TEXT); INSERT INTO lists VALUES ('01ARZ3NDEKTSV4RRFFQ69G5FA1','Wants','wants',1,'2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z'); PRAGMA user_version = 5;",
  });
  const beforeV5 = sha256(dbV5Partial);
  const rV5 = runCli(["info"], { db: dbV5Partial });
  assert.equal(rV5.status, 7, rV5.stdout);
  assert.equal(rV5.json.error.code, "corrupt_db");
  assert.equal(sha256(dbV5Partial), beforeV5);
  assert.ok(!fs.existsSync(`${dbV5Partial}-wal`));
});

test("read-only parent dir and SQLite I/O errors map to io_error exit 7 (not internal)", () => {
  const dir = makeTempDir();
  const db = dbIn(dir, "ro.sqlite3");
  assert.equal(runCli(["info"], { db }).status, 0);
  fs.chmodSync(dir, 0o500);
  try {
    const r = runCli(["info"], { db });
    assert.equal(r.status, 7, r.stdout);
    assert.equal(r.json.error.code, "io_error");
  } finally {
    fs.chmodSync(dir, 0o700);
  }
  for (const [errcode, message] of [
    [8, "attempt to write a readonly database"],
    [10, "disk I/O error"],
    [13, "database or disk is full"],
    [3, "access permission denied"],
  ]) {
    const mapped = mapSqliteError(Object.assign(new Error(message), { errcode }), db);
    assert.equal(mapped.code, "io_error", message);
    assert.equal(mapped.exitCode, 7, message);
  }
});

test("path security: relative/blank XDG_DATA_HOME ignored, trailing slash rejected, dangling parent symlink resolved, NUL rejected", () => {
  const dir = makeTempDir();
  const home = path.join(dir, "home");
  assert.equal(
    resolveDbPath({ env: { XDG_DATA_HOME: "relative/xdg", HOME: home } }),
    path.join(home, ".local", "share", "openclaw-shopping", "shopping.sqlite3"),
  );
  assert.equal(
    resolveDbPath({ env: { XDG_DATA_HOME: "   ", HOME: home } }),
    path.join(home, ".local", "share", "openclaw-shopping", "shopping.sqlite3"),
  );
  assert.throws(() => resolveDbPath({ flag: "/tmp/a\0b" }), (e) => e.code === "invalid_input");
  assert.throws(() => resolveDbPath({ env: { OPENCLAW_SHOPPING_DB: "/tmp/a\0b" } }), (e) => e.code === "invalid_input");
  assert.throws(() => canonicalizeDbPath("/tmp/a\0b"), (e) => e.code === "invalid_input");

  const dirLike = `${path.join(dir, "trailing-slash")}/`;
  const tr = runCli(["--db", dirLike, "info"]);
  assert.equal(tr.status, 7, tr.stdout);
  assert.equal(tr.json.error.code, "io_error");
  assert.ok(!fs.existsSync(path.join(dir, "trailing-slash")));

  const relSlash = runCli(["--db", "rel-slash/", "info"], { cwd: dir });
  assert.equal(relSlash.status, 7, relSlash.stdout);
  assert.equal(relSlash.json.error.code, "io_error");
  assert.ok(!fs.existsSync(path.join(dir, "rel-slash")));

  const targetDir = path.join(dir, "dangling-parent-target");
  const parentLink = path.join(dir, "dangling-parent-link");
  fs.symlinkSync(targetDir, parentLink);
  assert.equal(
    canonicalizeDbPath(path.join(parentLink, "sub", "s.sqlite3"), { createParent: false }),
    path.join(targetDir, "sub", "s.sqlite3"),
  );
});

test("migration backup retries on filename collision and concurrent v1 opens leave one valid v1 backup", async () => {
  const dir1 = makeTempDir();
  const db1 = dbIn(dir1);
  runSqliteChild("make-v1-store", {
    db: db1,
    rows: {
      lists: [V1_LIST],
      items: [V1_ITEM],
      candidate_offers: [v1Candidate({ item_id: null })],
    },
  });
  const fixedEnv = { OPENCLAW_SHOPPING_NOW: "2026-01-01T00:00:00.000Z", OPENCLAW_SHOPPING_ID_SEED: "same-seed" };
  const a1 = runCli(["info"], { db: db1, env: fixedEnv });
  const a2 = runCli(["info"], { db: db1, env: fixedEnv });
  assert.equal(a1.status, 2, a1.stdout);
  assert.equal(a2.status, 2, a2.stdout);
  assert.equal(a2.json.error.code, "invalid_input");

  const dir2 = makeTempDir();
  const db2 = dbIn(dir2);
  runSqliteChild("make-v1-store", { db: db2, rows: { lists: [V1_LIST], items: [V1_ITEM] } });
  const spawnInfo = () => new Promise((resolve) => {
    const env = { ...process.env, OPENCLAW_SHOPPING_DB: db2 };
    delete env.OPENCLAW_SHOPPING_NOW;
    delete env.OPENCLAW_SHOPPING_ID_SEED;
    const child = spawn(process.execPath, [BIN, "info"], { env });
    let stdout = "", stderr = "";
    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.on("data", (d) => { stderr += d; });
    child.on("close", (status) => resolve({ status, stdout, stderr }));
  });
  const results = await Promise.all(Array.from({ length: 10 }, () => spawnInfo()));
  for (const r of results) {
    assert.ok(r.status === 0 || r.status === 6, `unexpected exit ${r.status}: ${r.stdout} ${r.stderr}`);
    assert.equal(r.stderr, "");
    assert.equal(typeof JSON.parse(r.stdout.trim()).ok, "boolean");
  }
  const backups = fs.readdirSync(dir2).filter((n) => n.includes(".backup-v1-"));
  assert.equal(backups.length, 1, `expected 1 v1 backup, got ${backups.join(",")}`);
  const bv = runSqliteChild("query", { db: path.join(dir2, backups[0]), sql: "PRAGMA user_version" });
  assert.equal(bv.json.rows[0].user_version, 1);
});

test("overlapping openStore calls preserve 0077 umask until last store closes", () => {
  const dir = makeTempDir();
  const db1 = dbIn(dir, "u1.sqlite3");
  const db2 = dbIn(dir, "u2.sqlite3");
  const lockMod = path.join(path.dirname(BIN), "..", "src", "lifecycle-lock.mjs");
  const storeMod = path.join(path.dirname(BIN), "..", "src", "store.mjs");
  const code = `
    import { acquireLifecycleLease } from ${JSON.stringify(`file://${lockMod}`)};
    import { openStore } from ${JSON.stringify(`file://${storeMod}`)};
    process.umask(0o022);
    const l1 = await acquireLifecycleLease(${JSON.stringify(db1)});
    const l2 = await acquireLifecycleLease(${JSON.stringify(db2)});
    const s1 = await openStore(${JSON.stringify(db1)}, { lifecycleLease: l1 });
    const s2 = await openStore(${JSON.stringify(db2)}, { lifecycleLease: l2 });
    s1.close();
    s1.close();
    const duringS2 = process.umask(0o077); process.umask(duringS2);
    s2.close();
    const afterBoth = process.umask(0o022); process.umask(afterBoth);
    l1.release(); l2.release();
    console.log(JSON.stringify({ duringS2, afterBoth }));
  `;
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", code], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  const parsed = JSON.parse(r.stdout.trim());
  assert.equal(parsed.duringS2, 0o077);
  assert.equal(parsed.afterBoth, 0o022);
});

test("lifecycle lock hardening: symlink refusal, owner-only modes, invalid PID fail-closed, ownerless gate recovery, and contention race", async () => {
  const dir = makeTempDir();
  const db = dbIn(dir);
  assert.equal(runCli(["info"], { db }).status, 0);
  const lockDir = `${db}.lifecycle`;

  // 1. Symlinked .lifecycle dir is refused without touching target gate/
  const victimDir = path.join(dir, "victim");
  const victimGate = path.join(victimDir, "gate");
  fs.mkdirSync(victimGate, { recursive: true });
  fs.writeFileSync(path.join(victimGate, "owner"), JSON.stringify({ pid: 9999999 }));
  fs.writeFileSync(path.join(victimGate, "precious.txt"), "KEEP");
  const symDb = dbIn(dir, "sym.sqlite3");
  fs.symlinkSync(victimDir, `${symDb}.lifecycle`);
  await assert.rejects(
    acquireLifecycleLease(symDb, { mode: "shared", timeoutMs: 200 }),
    (e) => e.code === "io_error",
  );
  assert.equal(fs.readFileSync(path.join(victimGate, "precious.txt"), "utf8"), "KEEP");

  // 2. Owner-only permissions under umask 000
  const oldMask = process.umask(0);
  try {
    const pDb = dbIn(dir, "perms.sqlite3");
    const lease = await acquireLifecycleLease(pDb, { mode: "shared", timeoutMs: 500 });
    try {
      assert.equal(fs.statSync(`${pDb}.lifecycle`).mode & 0o777, 0o700);
      assert.equal(fs.statSync(path.join(`${pDb}.lifecycle`, "shared")).mode & 0o777, 0o700);
      assert.equal(fs.statSync(path.join(`${pDb}.lifecycle`, "shared", lease.token)).mode & 0o777, 0o600);
    } finally {
      lease.release();
    }
  } finally {
    process.umask(oldMask);
  }

  // 3. Malformed PIDs (0, -1, -999999, 1.5, 4294967296) fail closed and are never reaped
  for (const badPid of [0, -1, -999999, 1.5, 4294967296]) {
    fs.mkdirSync(path.join(lockDir, "shared"), { recursive: true });
    const exFile = path.join(lockDir, "exclusive");
    fs.writeFileSync(exFile, JSON.stringify({ pid: badPid, hostname: os.hostname(), token: "T1" }));
    await assert.rejects(
      acquireLifecycleLease(db, { mode: "shared", timeoutMs: 120 }),
      (e) => e.code === "busy",
    );
    assert.ok(fs.existsSync(exFile), `malformed pid=${badPid} lease must remain intact`);
    fs.rmSync(exFile, { force: true });
  }

  // 4. Stale empty gate/ (SIGKILL before writeOwner) recovers; corrupt gate/owner stays fail-closed
  const gateDir = path.join(lockDir, "gate");
  fs.mkdirSync(gateDir, { recursive: true });
  const past = new Date(Date.now() - 5000);
  fs.utimesSync(gateDir, past, past);
  const recovered = await acquireLifecycleLease(db, { mode: "shared", timeoutMs: 400 });
  recovered.release();
  fs.mkdirSync(gateDir, { recursive: true });
  fs.writeFileSync(path.join(gateDir, "owner"), "{corrupt-json");
  await assert.rejects(
    acquireLifecycleLease(db, { mode: "shared", timeoutMs: 150 }),
    (e) => e.code === "busy",
  );
  fs.rmSync(gateDir, { recursive: true, force: true });

  // 5. High-contention shared/exclusive hammer produces zero ENOENT/io_error failures
  const raceDb = dbIn(dir, "race.sqlite3");
  const lockMod = path.join(path.dirname(BIN), "..", "src", "lifecycle-lock.mjs");
  const worker = `
    import { acquireLifecycleLease } from ${JSON.stringify(`file://${lockMod}`)};
    let ok = 0, busy = 0, errs = [];
    for (let i = 0; i < 60; i++) {
      try {
        const l = await acquireLifecycleLease(process.env.DB, { mode: process.env.MODE, timeoutMs: 3000 });
        l.release();
        ok++;
      } catch (e) {
        if (e.code === "busy") busy++;
        else errs.push(e.code + ":" + e.message);
      }
    }
    console.log(JSON.stringify({ ok, busy, errs }));
  `;
  const procs = Array.from({ length: 16 }, (_, i) => new Promise((resolve) => {
    const c = spawn(process.execPath, ["--input-type=module", "-e", worker], {
      env: { ...process.env, DB: raceDb, MODE: i % 2 === 0 ? "exclusive" : "shared" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "", err = "";
    c.stdout.on("data", (d) => { out += d; });
    c.stderr.on("data", (d) => { err += d; });
    c.on("close", (status) => resolve({ status, out: out.trim(), err: err.trim() }));
  }));
  const hammer = await Promise.all(procs);
  for (const r of hammer) {
    assert.equal(r.status, 0, r.err);
    assert.equal(r.err, "");
    const j = JSON.parse(r.out);
    assert.deepEqual(j.errs, []);
    assert.ok(j.ok > 0);
  }
});
