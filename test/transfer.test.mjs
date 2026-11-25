import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import {
  BIN, makeTempDir, runCli, runSqliteChild, spawnSqliteChild, waitForFile,
} from "./helpers.mjs";

function freshDb() {
  return path.join(makeTempDir(), "s.sqlite3");
}

function seedRich(db) {
  runCli(["list", "create", "Gifts"], { db });
  runCli(["list", "create", "Home"], { db });
  runCli(["item", "add", "headphones", "--kind", "specific", "--model", "XM5", "--priority", "high", "--shortlisted"], { db });
  runCli(["item", "add", "present for Alex", "--list", "Gifts", "--recipient", "Alex", "--budget-amount", "70", "--budget-currency", "GBP", "--budget-kind", "firm_max"], { db });
  runCli(["item", "add", "espresso machine", "--list", "Home", "--must", "compact", "--prefer", "steel", "--avoid", "pods"], { db });
  runCli(["item", "add", "bought thing", "--list", "Home"], { db });
  runCli(["item", "purchase", "bought thing", "--date", "2026-11-01", "--price", "12.50", "--currency", "EUR", "--where", "market"], { db });
  runCli(["item", "add", "old thing"], { db });
  runCli(["item", "archive", "old thing"], { db });
  runCli(["item", "add", "sixth item", "--quantity", "3", "--notes", "n"], { db });
}

test("round-trip: export --out, delete-all, import, exports deep-equal ignoring exported_at", () => {
  const dir = makeTempDir();
  const db = path.join(dir, "s.sqlite3");
  seedRich(db);
  const outFile = path.join(dir, "e.json");
  assert.equal(runCli(["export", "--out", outFile], { db }).status, 0);
  const doc1 = JSON.parse(fs.readFileSync(outFile, "utf8"));
  assert.equal(runCli(["--db", db, "delete-all", "--confirm-delete-all"]).status, 0);
  assert.equal(runCli(["import", outFile], { db }).status, 0);
  const doc2 = runCli(["export"], { db }).json.data;
  delete doc1.exported_at;
  delete doc2.exported_at;
  assert.deepEqual(doc2, doc1);
});

test("round-trip via stdout envelope and stdin import", () => {
  const db = freshDb();
  seedRich(db);
  const envelope = runCli(["export"], { db }).stdout;
  runCli(["--db", db, "delete-all", "--confirm-delete-all"]);
  const imp = runCli(["import", "-"], { db, input: envelope });
  assert.equal(imp.status, 0, imp.stdout);
  const titles = runCli(["item", "list", "--status", "all"], { db }).json.data.items.map((i) => i.title);
  assert.ok(titles.includes("headphones"));
  assert.ok(titles.includes("bought thing"));
});

test("--out refuses overwrite with output_exists and leaves file unchanged", () => {
  const dir = makeTempDir();
  const db = path.join(dir, "s.sqlite3");
  runCli(["item", "add", "x"], { db });
  const outFile = path.join(dir, "e.json");
  fs.writeFileSync(outFile, "ORIGINAL");
  const r = runCli(["export", "--out", outFile], { db });
  assert.equal(r.status, 5);
  assert.equal(r.json.error.code, "output_exists");
  assert.equal(fs.readFileSync(outFile, "utf8"), "ORIGINAL");
});

test("import refusals: non-empty, newer schema, malformed, dangling list ref", () => {
  const dir = makeTempDir();
  const db = path.join(dir, "s.sqlite3");
  seedRich(db);
  const outFile = path.join(dir, "e.json");
  runCli(["export", "--out", outFile], { db });
  // non-empty target
  const before = runCli(["info"], { db }).json.data.counts;
  const r = runCli(["import", outFile], { db });
  assert.equal(r.status, 5, r.stdout);
  assert.equal(r.json.error.code, "store_not_empty");
  assert.deepEqual(runCli(["info"], { db }).json.data.counts, before);
  // newer schema document into empty store
  const empty = path.join(dir, "empty.sqlite3");
  runCli(["info"], { db: empty });
  const doc = JSON.parse(fs.readFileSync(outFile, "utf8"));
  doc.schema_version = 99;
  const newerFile = path.join(dir, "newer.json");
  fs.writeFileSync(newerFile, JSON.stringify(doc));
  const rn = runCli(["import", newerFile], { db: empty });
  assert.equal(rn.status, 5);
  assert.equal(rn.json.error.code, "newer_schema");
  // malformed + wrong format
  const badFile = path.join(dir, "bad.json");
  fs.writeFileSync(badFile, "{not json");
  assert.equal(runCli(["import", badFile], { db: empty }).status, 2);
  fs.writeFileSync(badFile, JSON.stringify({ format: "something-else" }));
  assert.equal(runCli(["import", badFile], { db: empty }).status, 2);
  // dangling list reference
  const doc2 = JSON.parse(fs.readFileSync(outFile, "utf8"));
  doc2.data.items[0].list_id = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
  const dangleFile = path.join(dir, "dangle.json");
  fs.writeFileSync(dangleFile, JSON.stringify(doc2));
  const rd = runCli(["import", dangleFile], { db: empty });
  assert.equal(rd.status, 2, rd.stdout);
  assert.deepEqual(runCli(["info"], { db: empty }).json.data.counts, { lists: 1, items: 0, active_items: 0, candidates: 0, decisions: 0, purchase_attempts: 0, purchase_approvals: 0, purchase_attempt_events: 0, order_references: 0, orders: 0, open_orders: 0 });
});

test("import validation: bad reserved enum, absent reserved ref, two defaults, sqlite-only constraint", () => {
  const dir = makeTempDir();
  const source = path.join(dir, "src.sqlite3");
  seedRich(source);
  const base = runCli(["export"], { db: source }).json.data;
  const itemId = base.data.items[0].id;
  function tryImport(mutated, label) {
    const target = path.join(dir, `${label}.sqlite3`);
    runCli(["info"], { db: target });
    const f = path.join(dir, `${label}.json`);
    fs.writeFileSync(f, JSON.stringify(mutated));
    const r = runCli(["import", f], { db: target });
    assert.equal(r.status, 2, `${label}: ${r.stdout}`);
    assert.equal(r.json.error.code, "invalid_input");
    assert.deepEqual(runCli(["info"], { db: target }).json.data.counts, { lists: 1, items: 0, active_items: 0, candidates: 0, decisions: 0, purchase_attempts: 0, purchase_approvals: 0, purchase_attempt_events: 0, order_references: 0, orders: 0, open_orders: 0 }, `${label} target untouched`);
  }
  const clone = () => JSON.parse(JSON.stringify(base));
  let d = clone();
  d.data.watches.push({ id: "01ARZ3NDEKTSV4RRFFQ69G5FB1", item_id: itemId, target_amount: null, target_currency: null, include_shipping: null, acceptable_condition: null, sources: null, frequency: null, expires_at: null, notification_destination: null, status: "bogus", created_at: "2026-01-01T00:00:00.000Z", updated_at: "2026-01-01T00:00:00.000Z" });
  tryImport(d, "badenum");
  d = clone();
  d.data.decisions.push({ id: "01ARZ3NDEKTSV4RRFFQ69G5FB2", item_id: "01ARZ3NDEKTSV4RRFFQ69G5FAV", candidate_id: null, scope: "product", model: "XM5", variant: null, decision: "accepted", reason: null, created_at: "2026-01-01T00:00:00.000Z" });
  tryImport(d, "absentref");
  d = clone();
  d.data.lists[1].is_default = true;
  tryImport(d, "twodefaults");
  d = clone();
  const mapping = { id: "01ARZ3NDEKTSV4RRFFQ69G5FB3", local_entity_type: "item", local_id: itemId, todero_id: "t1", created_at: "2026-01-01T00:00:00.000Z" };
  d.data.todero_mappings.push(mapping, { ...mapping, id: "01ARZ3NDEKTSV4RRFFQ69G5FB4", todero_id: "t2" });
  tryImport(d, "dupmapping");
  d = clone();
  d.data.candidate_offers = [null];
  tryImport(d, "nullcandidate");
  d = clone();
  d.data.candidate_offers = ["not-an-object"];
  tryImport(d, "stringcandidate");
});

test("reserved row survives export/delete/import round-trip", () => {
  const dir = makeTempDir();
  const db = path.join(dir, "s.sqlite3");
  const item = runCli(["item", "add", "watched thing"], { db }).json.data.item;
  const ins = runSqliteChild("insert-reserved", {
    db,
    table: "watches",
    row: {
      id: "01ARZ3NDEKTSV4RRFFQ69G5FB5", item_id: item.id, target_amount: "50.00", target_currency: "GBP",
      include_shipping: 1, acceptable_condition: null, sources: null, frequency: null, expires_at: null,
      notification_destination: null, status: "active",
      created_at: "2026-01-01T00:00:00.000Z", updated_at: "2026-01-01T00:00:00.000Z",
    },
  });
  assert.equal(ins.json.ok, true);
  const outFile = path.join(dir, "e.json");
  runCli(["export", "--out", outFile], { db });
  runCli(["--db", db, "delete-all", "--confirm-delete-all"]);
  assert.equal(runCli(["import", outFile], { db }).status, 0);
  const doc = runCli(["export"], { db }).json.data;
  assert.equal(doc.data.watches.length, 1);
  assert.equal(doc.data.watches[0].target_amount, "50.00");
});

test("import canonicalizes offset watch timestamps so string due/expiry comparisons order correctly", () => {
  const dir = makeTempDir();
  const source = path.join(dir, "src.sqlite3");
  const item = runCli(["item", "add", "watched thing"], { db: source }).json.data.item;
  const base = runCli(["export"], { db: source }).json.data;
  const watchId = "01ARZ3NDEKTSV4RRFFQ69G5FB6";
  base.data.watches.push({
    id: watchId, item_id: item.id, target_amount: "50.00", target_currency: "GBP",
    include_shipping: 0, acceptable_condition: "[\"new\"]",
    sources: "{\"include\":[],\"exclude_sources\":[],\"exclude_sellers\":[]}",
    frequency: "daily", expires_at: "2026-11-09T12:30:00+02:00",
    notification_destination: null, status: "active",
    created_at: "2026-01-01T00:00:00.000Z", updated_at: "2026-01-01T00:00:00.000Z",
    model: "M1", variant: "black", next_due_at: "2026-11-09T11:00:00+02:00",
    last_checked_at: null, last_alert_at: null, stop_reason: null, alert_generation: 0,
  });
  const target = path.join(dir, "target.sqlite3");
  runCli(["info"], { db: target });
  const f = path.join(dir, "offset.json");
  fs.writeFileSync(f, JSON.stringify(base));
  const r = runCli(["import", f], { db: target });
  assert.equal(r.status, 0, r.stdout);
  const doc = runCli(["export"], { db: target }).json.data;
  assert.equal(doc.data.watches[0].expires_at, "2026-11-09T10:30:00.000Z");
  assert.equal(doc.data.watches[0].next_due_at, "2026-11-09T09:00:00.000Z");
  // 12:00Z is after the true 10:30Z expiry (verbatim offset text would compare later)
  const due = runCli(["watch", "due"], { db: target, env: { OPENCLAW_SHOPPING_NOW: "2026-11-09T12:00:00.000Z" } });
  assert.equal(due.status, 0, due.stdout);
  assert.deepEqual(due.json.data.expired, [watchId]);
});

test("export snapshot vs concurrent writer yields one consistent importable state", async () => {
  const dir = makeTempDir();
  const db = path.join(dir, "s.sqlite3");
  runCli(["list", "create", "Home"], { db });
  runCli(["item", "add", "mover", "--list", "Home"], { db });
  const child = spawnSqliteChild("export-paused", { db, dir });
  await waitForFile(path.join(dir, "export-ready"));
  assert.equal(runCli(["list", "create", "Gifts"], { db }).status, 0);
  assert.equal(runCli(["item", "move", "mover", "--to", "Gifts"], { db }).status, 0);
  child.release();
  const exit = await child.exitPromise;
  assert.equal(exit.status, 0, exit.stderr);
  const doc = JSON.parse(fs.readFileSync(path.join(dir, "export-doc.json"), "utf8"));
  const names = doc.data.lists.map((l) => l.name);
  assert.ok(!names.includes("Gifts"), "snapshot must not see post-snapshot list");
  const home = doc.data.lists.find((l) => l.name === "Home");
  assert.equal(doc.data.items.find((i) => i.title === "mover").list_id, home.id);
  // the exported snapshot imports cleanly into a fresh store
  const fresh = path.join(dir, "fresh.sqlite3");
  const docFile = path.join(dir, "export-doc.json");
  assert.equal(runCli(["--db", fresh, "import", docFile]).status, 0);
  // live store shows post-change state
  assert.equal(runCli(["item", "show", "mover"], { db }).json.data.item.list_name, "Gifts");
});

test("import emptiness race: concurrent list create and placeholder rename refuse; clean run imports", async () => {
  const dir = makeTempDir();
  const source = path.join(dir, "src.sqlite3");
  seedRich(source);
  const docFile = path.join(dir, "doc.json");
  runCli(["export", "--out", docFile], { db: source });

  for (const mode of ["create", "rename", "clean"]) {
    const sub = path.join(dir, mode);
    fs.mkdirSync(sub);
    const target = path.join(sub, "t.sqlite3");
    runCli(["info"], { db: target });
    const child = spawnSqliteChild("import-paused", { db: target, docPath: docFile, dir: sub });
    await waitForFile(path.join(sub, "import-ready"));
    if (mode === "create") assert.equal(runCli(["list", "create", "Gifts"], { db: target }).status, 0);
    if (mode === "rename") assert.equal(runCli(["list", "rename", "Wants", "--name", "Renamed"], { db: target }).status, 0);
    child.release();
    const exit = await child.exitPromise;
    assert.equal(exit.status, 0, exit.stderr);
    const last = JSON.parse(exit.stdout.trim().split("\n").pop());
    if (mode === "clean") {
      assert.equal(last.ok, true, JSON.stringify(last));
      assert.ok(runCli(["item", "list", "--status", "all"], { db: target }).json.data.items.length >= 6);
    } else {
      assert.equal(last.ok, false, JSON.stringify(last));
      assert.equal(last.code, "store_not_empty");
      assert.equal(runCli(["item", "list", "--status", "all"], { db: target }).json.data.items.length, 0);
      const names = runCli(["list", "list"], { db: target }).json.data.lists.map((l) => l.name);
      if (mode === "create") assert.ok(names.includes("Gifts"));
      if (mode === "rename") assert.ok(names.includes("Renamed"));
    }
  }
});

test("delete-all: confirmation, sidecars, backups, unrelated files, idempotence, fresh start", () => {
  const dir = makeTempDir();
  const db = path.join(dir, "s.sqlite3");
  runCli(["item", "add", "doomed"], { db });
  fs.writeFileSync(`${db}-journal`, "fake journal");
  fs.writeFileSync(`${db}.backup-v1-20260101T000000Z-AAAAAAAAAAAAAAAAAAAAAAAAAA`, "backup");
  fs.writeFileSync(path.join(dir, "unrelated.txt"), "keep");
  const elsewhere = makeTempDir();
  const exportElsewhere = path.join(elsewhere, "keep.json");
  runCli(["export", "--out", exportElsewhere], { db });
  const noFlag = runCli(["--db", db, "delete-all"]);
  assert.equal(noFlag.status, 8);
  assert.ok(fs.existsSync(db));
  const done = runCli(["--db", db, "delete-all", "--confirm-delete-all"]);
  assert.equal(done.status, 0, done.stdout);
  assert.equal(done.json.data.existed, true);
  for (const f of [db, `${db}-wal`, `${db}-shm`, `${db}-journal`]) assert.ok(!fs.existsSync(f), `${f} gone`);
  assert.equal(fs.readdirSync(dir).filter((n) => n.includes(".backup-v")).length, 0);
  assert.equal(fs.readFileSync(path.join(dir, "unrelated.txt"), "utf8"), "keep");
  assert.ok(fs.existsSync(exportElsewhere));
  const again = runCli(["--db", db, "delete-all", "--confirm-delete-all"]);
  assert.equal(again.status, 0);
  assert.equal(again.json.data.existed, false);
  assert.deepEqual(runCli(["item", "list"], { db }).json.data.items, []);
});

test("delete-all vs paused writer: bounded busy, write survives, retry succeeds", async () => {
  const dir = makeTempDir();
  const db = path.join(dir, "s.sqlite3");
  const info = runCli(["info"], { db }).json.data;
  const readyFile = path.join(dir, "ready");
  const releaseFile = path.join(dir, "release");
  // Hold shared lease + open connection + BEGIN IMMEDIATE with uncommitted insert.
  const holder = spawnSqliteChild("hold-store", {
    db,
    readyFile,
    releaseFile,
    beginImmediate: true,
    sql: "INSERT INTO items(id,list_id,title,kind,status,quantity,priority,shortlisted,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)",
    params: ["01ARZ3NDEKTSV4RRFFQ69G5FB6", info.default_list_id, "paused-write", "need", "active", 1, "medium", 0, "2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z"],
  });
  await holder.waitReady();
  const start = Date.now();
  const del = runCli(["--db", db, "delete-all", "--confirm-delete-all"]);
  assert.equal(del.status, 6, del.stdout);
  assert.ok(Date.now() - start < 10000, "delete-all busy must be bounded");
  assert.ok(fs.existsSync(db), "store file still present");
  holder.release();
  assert.equal((await holder.exitPromise).status, 0);
  const shown = runCli(["item", "show", "paused-write"], { db });
  assert.equal(shown.status, 0, shown.stdout);
  assert.equal(runCli(["--db", db, "delete-all", "--confirm-delete-all"]).status, 0);
});

test("delete-all vs concurrent opener: bounded busy and no DB created; crash variant", async () => {
  const dir = makeTempDir();
  const db = path.join(dir, "s.sqlite3");
  runCli(["item", "add", "victim"], { db });
  const child = spawnSqliteChild("delete-paused", { db, dir });
  await waitForFile(path.join(dir, "delete-ready"));
  const blocked = runCli(["item", "list"], { db });
  assert.equal(blocked.status, 6, blocked.stdout);
  child.release();
  const exit = await child.exitPromise;
  assert.equal(exit.status, 0, exit.stderr);
  assert.ok(!fs.existsSync(db), "blocked opener must not have created a DB before deletion completed");
  assert.equal(runCli(["item", "list"], { db }).status, 0);
  // owner crash variant
  runCli(["item", "add", "again"], { db });
  const readyFile = path.join(dir, "ready2");
  const releaseFile = path.join(dir, "release2");
  const holder = spawnSqliteChild("hold-store", { db, readyFile, releaseFile });
  await holder.waitReady();
  holder.child.kill("SIGKILL");
  await holder.exitPromise;
  assert.equal(runCli(["--db", db, "delete-all", "--confirm-delete-all"]).status, 0);
});

test("delete-all through file symlink and symlinked parent deletes target only; dangling and loop", () => {
  const dir = makeTempDir();
  const real = path.join(dir, "real.sqlite3");
  runCli(["item", "add", "via-link-item"], { db: real });
  fs.writeFileSync(`${real}.backup-v1-xyz`, "backup");
  fs.writeFileSync(path.join(dir, "sibling.txt"), "keep");
  const link = path.join(dir, "link.sqlite3");
  fs.symlinkSync(real, link);
  fs.writeFileSync(`${link}.backup-v1-decoy`, "decoy beside the link name lives in same dir but link-named");
  const del = runCli(["--db", link, "delete-all", "--confirm-delete-all"]);
  assert.equal(del.status, 0, del.stdout);
  assert.ok(!fs.existsSync(real));
  assert.ok(!fs.existsSync(`${real}.backup-v1-xyz`));
  // decoy is named after link basename, not canonical basename, in same dir:
  // canonical cleanup only matches real.sqlite3.backup-v* so decoy survives.
  assert.ok(fs.existsSync(`${link}.backup-v1-decoy`));
  assert.equal(fs.readFileSync(path.join(dir, "sibling.txt"), "utf8"), "keep");
  assert.ok(fs.lstatSync(link).isSymbolicLink(), "symlink itself remains");
  // fresh store via the same link recreates the target
  assert.equal(runCli(["--db", link, "item", "list"]).status, 0);
  assert.ok(fs.existsSync(real));
  // symlinked parent
  const parentLink = path.join(dir, "parent-link");
  fs.symlinkSync(dir, parentLink, "dir");
  assert.equal(runCli(["--db", path.join(parentLink, "real.sqlite3"), "delete-all", "--confirm-delete-all"]).status, 0);
  assert.ok(!fs.existsSync(real));
  // dangling link with only a planted target-named backup
  const target = path.join(dir, "dangling-real.sqlite3");
  fs.writeFileSync(`${target}.backup-v1-zzz`, "b");
  const dangling = path.join(dir, "dangling.sqlite3");
  fs.symlinkSync(target, dangling);
  const dd = runCli(["--db", dangling, "delete-all", "--confirm-delete-all"]);
  assert.equal(dd.status, 0, dd.stdout);
  assert.equal(dd.json.data.existed, false);
  assert.ok(!fs.existsSync(`${target}.backup-v1-zzz`));
  // loop
  const loopA = path.join(dir, "loop-a.sqlite3");
  const loopB = path.join(dir, "loop-b.sqlite3");
  fs.symlinkSync(loopB, loopA);
  fs.symlinkSync(loopA, loopB);
  const lr = runCli(["--db", loopA, "delete-all", "--confirm-delete-all"]);
  assert.equal(lr.status, 7);
});

test("delete-all recovery on corrupt and newer-schema stores; lease coordinates corrupt path", async () => {
  const dir = makeTempDir();
  // corrupt
  const garbage = path.join(dir, "garbage.sqlite3");
  fs.writeFileSync(garbage, "not a database garbage bytes 12345");
  assert.equal(runCli(["--db", garbage, "delete-all"]).status, 8);
  assert.equal(fs.readFileSync(garbage, "utf8"), "not a database garbage bytes 12345");
  assert.equal(runCli(["--db", garbage, "delete-all", "--confirm-delete-all"]).status, 0);
  assert.ok(!fs.existsSync(garbage));
  assert.equal(runCli(["--db", garbage, "info"]).status, 0);
  assert.equal(runCli(["--db", garbage, "help"]).status, 0);
  assert.equal(runCli(["--db", garbage, "--version"]).status, 0);
  // newer schema
  const newer = path.join(dir, "newer.sqlite3");
  runSqliteChild("set-user-version", { db: newer, version: 99, journalMode: "DELETE" });
  assert.equal(runCli(["--db", newer, "delete-all"]).status, 8);
  assert.ok(fs.existsSync(newer));
  assert.equal(runCli(["--db", newer, "delete-all", "--confirm-delete-all"]).status, 0);
  assert.ok(!fs.existsSync(newer));
  assert.equal(runCli(["--db", newer, "info"]).status, 0);
  // lease held (leaseOnly, no DB open) against a garbage store blocks delete-all
  const garbage2 = path.join(dir, "garbage2.sqlite3");
  fs.writeFileSync(garbage2, "more garbage bytes here");
  const readyFile = path.join(dir, "ready3");
  const releaseFile = path.join(dir, "release3");
  const holder = spawnSqliteChild("hold-store", { db: garbage2, leaseOnly: true, readyFile, releaseFile });
  await holder.waitReady();
  const blocked = runCli(["--db", garbage2, "delete-all", "--confirm-delete-all"]);
  assert.equal(blocked.status, 6, blocked.stdout);
  assert.equal(fs.readFileSync(garbage2, "utf8"), "more garbage bytes here");
  holder.release();
  assert.equal((await holder.exitPromise).status, 0);
  assert.equal(runCli(["--db", garbage2, "delete-all", "--confirm-delete-all"]).status, 0);
});

function runCliAsync(args, { db, seed }) {
  return new Promise((resolve, reject) => {
    const env = { ...process.env, OPENCLAW_SHOPPING_DB: db, OPENCLAW_SHOPPING_ID_SEED: seed };
    delete env.OPENCLAW_SHOPPING_FORCE_SQLITE_REEXEC;
    delete env.OPENCLAW_SHOPPING_SQLITE_REEXEC;
    const child = spawn(process.execPath, [BIN, ...args], { env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    child.stdout.on("data", (d) => { stdout += d; });
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, stdout }));
  });
}

test("concurrent writers loop: all rows present or clean busy, quick_check ok", async () => {
  const dir = makeTempDir();
  const db = path.join(dir, "s.sqlite3");
  runCli(["info"], { db });
  // Spawn all writers before awaiting any, so their lifetimes overlap.
  const writers = [];
  for (let i = 0; i < 12; i++) {
    writers.push(runCliAsync(["item", "add", `writer-${i}`], { db, seed: `conc-${i}` }));
  }
  const settled = await Promise.all(writers);
  const results = settled.map((r) => r.status);
  assert.ok(results.every((s) => s === 0 || s === 6));
  const items = runCli(["item", "list", "--status", "all"], { db }).json.data.items;
  assert.equal(items.length, results.filter((s) => s === 0).length);
  const qc = runSqliteChild("query", { db, sql: "PRAGMA quick_check" });
  assert.equal(qc.json.rows[0].quick_check, "ok");
});

test("fresh HOME end-to-end (XDG creation)", () => {
  const dir = makeTempDir();
  const home = path.join(dir, "home");
  const r = runCli(["item", "add", "homey"], { env: { HOME: home, XDG_DATA_HOME: undefined, OPENCLAW_SHOPPING_DB: undefined } });
  assert.equal(r.status, 0, r.stdout);
  const list = runCli(["item", "list"], { env: { HOME: home, XDG_DATA_HOME: undefined, OPENCLAW_SHOPPING_DB: undefined } });
  assert.equal(list.json.data.items[0].title, "homey");
});

const CHK = "2026-11-05T10:00:00Z";
function addCandidate(db, itemId, seller, extra = []) {
  const link = `https://example.invalid/${encodeURIComponent(seller)}`;
  const r = runCli(["candidate", "add", itemId, "--seller", seller, "--link", link, "--checked-at", CHK, "--evidence", link, ...extra], { db });
  assert.equal(r.status, 0, r.stdout);
  return r.json.data.candidate;
}

test("candidates and decisions round-trip through export/delete/import", () => {
  const dir = makeTempDir();
  const db = path.join(dir, "s.sqlite3");
  const item = runCli(["item", "add", "main item"], { db }).json.data.item;
  const c1 = addCandidate(db, item.id, "Shop A", ["--model", "XM5", "--price-amount", "50", "--price-currency", "GBP"]);
  addCandidate(db, item.id, "Shop A", ["--model", "XM5", "--price-amount", "45", "--price-currency", "GBP"]); // re-record -> history
  const c2 = addCandidate(db, item.id, "Shop B", ["--model", "XM5"]);
  runCli(["candidate", "archive", c2.id], { db });
  runCli(["decision", "add", item.id, "--decision", "rejected", "--candidate", c2.id, "--reason", "poor seller"], { db });
  runCli(["decision", "add", item.id, "--decision", "accepted", "--candidate", c1.id], { db });
  const item2 = runCli(["item", "add", "second item"], { db }).json.data.item;
  runCli(["decision", "add", item2.id, "--decision", "rejected", "--scope", "product", "--model", "OtherModel", "--reason", "not now"], { db });
  runCli(["decision", "add", item2.id, "--decision", "accepted", "--scope", "product", "--model", "OtherModel"], { db });
  addCandidate(db, item2.id, "Shop C", ["--model", "OtherModel"]);

  const snap = () => ({
    candidates: runCli(["candidate", "list", item.id, "--include-archived"], { db }).json.data,
    decisions: runCli(["decision", "list", item.id], { db }).json.data,
    resume: runCli(["item", "resume", item.id], { db }).json.data,
    compare: runCli(["candidate", "compare", item.id], { db }).json.data,
    resume2: runCli(["item", "resume", item2.id], { db }).json.data,
  });
  const before = snap();
  assert.equal(before.candidates.candidates.find((c) => c.id === c1.id).history.length, 1);
  assert.equal(before.resume2.live_candidates.length, 1, "reversed product key: matching offer live");

  const outFile = path.join(dir, "e.json");
  assert.equal(runCli(["export", "--out", outFile], { db }).status, 0);
  assert.equal(runCli(["--db", db, "delete-all", "--confirm-delete-all"]).status, 0);
  const imp = runCli(["import", "-"], { db, input: JSON.stringify(JSON.parse(fs.readFileSync(outFile, "utf8"))) });
  assert.equal(imp.status, 0, imp.stdout);
  assert.deepEqual(snap(), before);
});

test("same-timestamp decisions keep insertion order, not ULID order, across round-trip", () => {
  const dir = makeTempDir();
  const db = path.join(dir, "s.sqlite3");
  const item = runCli(["item", "add", "tie item"], { db }).json.data.item;
  const cand = addCandidate(db, item.id, "Tie Shop", ["--model", "TieModel"]);
  const doc = runCli(["export"], { db }).json.data;
  const ts = "2026-11-06T10:00:00.000Z";
  doc.data.decisions = [
    { id: "01ARZ3NDEKTSV4RRFFQ69G5FZ9", item_id: item.id, candidate_id: cand.id, scope: "offer", model: "TieModel", variant: null, decision: "rejected", reason: "first no", created_at: ts },
    { id: "01ARZ3NDEKTSV4RRFFQ69G5FA0", item_id: item.id, candidate_id: cand.id, scope: "offer", model: "TieModel", variant: null, decision: "accepted", reason: null, created_at: ts },
  ];
  const docItem = doc.data.items.find((i) => i.id === item.id);
  docItem.chosen_candidate_id = cand.id;
  docItem.shortlisted = true;
  const file = path.join(dir, "tie.json");
  fs.writeFileSync(file, JSON.stringify(doc));
  const target = path.join(dir, "t.sqlite3");
  runCli(["info"], { db: target });
  const checkLive = (label) => {
    const list = runCli(["decision", "list", item.id], { db: target }).json.data.decisions;
    assert.equal(list[0].decision, "accepted", label);
    assert.equal(list[0].current, true, label);
    assert.equal(list[1].current, false, label);
    const res = runCli(["item", "resume", item.id], { db: target }).json.data;
    assert.equal(res.live_candidates.length, 1, label);
    assert.deepEqual(res.rejected, [], label);
    assert.equal(res.chosen_candidate.id, cand.id, label);
  };
  assert.equal(runCli(["import", file], { db: target }).status, 0);
  checkLive("after import");
  const exported = runCli(["export"], { db: target }).json.data;
  assert.deepEqual(exported.data.decisions.map((d) => d.decision), ["rejected", "accepted"], "export keeps insertion order");
  const file2 = path.join(dir, "tie2.json");
  fs.writeFileSync(file2, JSON.stringify(exported));
  runCli(["--db", target, "delete-all", "--confirm-delete-all"]);
  assert.equal(runCli(["import", file2], { db: target }).status, 0);
  checkLive("after round-trip");
});

test("legacy incomplete store: export refused until repaired, backup untouched", () => {
  const dir = makeTempDir();
  const db = path.join(dir, "s.sqlite3");
  const list = { id: "01ARZ3NDEKTSV4RRFFQ69G5FA1", name: "Wants", name_ci: "wants", is_default: 1, created_at: "2026-01-01T00:00:00.000Z", updated_at: "2026-01-01T00:00:00.000Z" };
  const itemId = "01ARZ3NDEKTSV4RRFFQ69G5FA2";
  const candId = "01ARZ3NDEKTSV4RRFFQ69G5FA3";
  const mk = runSqliteChild("make-v1-store", { db, rows: {
    lists: [list],
    items: [{ id: itemId, list_id: list.id, title: "legacy", kind: "need", status: "active", quantity: 1, priority: "medium", shortlisted: 0, created_at: "2026-01-01T00:00:00.000Z", updated_at: "2026-01-01T00:00:00.000Z" }],
    candidate_offers: [{ id: candId, item_id: itemId, title: null, model: null, variant: null, condition: null, seller: null, link: null, price_amount: null, price_currency: null, delivery_amount: null, source: null, checked_at: null, notes: null, created_at: "2026-01-01T00:00:00.000Z", updated_at: "2026-01-01T00:00:00.000Z" }],
  } });
  assert.equal(mk.json.ok, true);
  assert.equal(runCli(["info"], { db }).status, 0);
  const backups = () => fs.readdirSync(dir).filter((n) => n.includes(".backup-v1-"));
  assert.equal(backups().length, 1);
  const outFile = path.join(dir, "should-not-exist.json");
  const refused = runCli(["export", "--out", outFile], { db });
  assert.equal(refused.status, 2, refused.stdout);
  assert.equal(refused.json.error.code, "invalid_input");
  assert.ok(refused.json.error.message.includes("export refused"), refused.json.error.message);
  assert.ok(!fs.existsSync(outFile));
  const repair = runCli(["candidate", "edit", candId, "--seller", "Fixed Shop", "--link", "https://example.invalid/fixed",
    "--evidence", "https://example.invalid/fixed", "--checked-at", CHK], { db });
  assert.equal(repair.status, 0, repair.stdout);
  const okFile = path.join(dir, "ok.json");
  assert.equal(runCli(["export", "--out", okFile], { db }).status, 0);
  runCli(["--db", db, "delete-all", "--confirm-delete-all"]);
  // delete-all removes backups too; assert the export restores instead.
  assert.equal(runCli(["import", okFile], { db }).status, 0);
  assert.equal(runCli(["candidate", "show", candId], { db }).json.data.candidate.seller, "Fixed Shop");
});

test("v1 export document imports cleanly into the v2 binary", () => {
  const dir = makeTempDir();
  const db = path.join(dir, "s.sqlite3");
  const doc = {
    format: "openclaw-shopping-export", format_version: 1, schema_version: 1,
    exported_at: "2026-01-01T00:00:00.000Z",
    data: {
      lists: [{ id: "01ARZ3NDEKTSV4RRFFQ69G5FA1", name: "Wants", is_default: true, created_at: "2026-01-01T00:00:00.000Z", updated_at: "2026-01-01T00:00:00.000Z" }],
      items: [{ id: "01ARZ3NDEKTSV4RRFFQ69G5FA2", list_id: "01ARZ3NDEKTSV4RRFFQ69G5FA1", title: "v1 item", kind: "need", status: "active", link: null, model: null, variant: null, condition: null, category: null, recipient: null, quantity: 1, notes: null, priority: "medium", shortlisted: false, budget: null, requirements: { must: [], prefer: [], avoid: [] }, purchase: null, created_at: "2026-01-01T00:00:00.000Z", updated_at: "2026-01-01T00:00:00.000Z" }],
      candidate_offers: [], decisions: [], watches: [], order_references: [], todero_mappings: [],
    },
  };
  const file = path.join(dir, "v1.json");
  fs.writeFileSync(file, JSON.stringify(doc));
  assert.equal(runCli(["import", file], { db }).status, 0);
  const item = runCli(["item", "show", "v1 item"], { db }).json.data.item;
  assert.equal(item.chosen_candidate_id, null);
});

test("import refusals for candidate and decision shapes write nothing", () => {
  const dir = makeTempDir();
  const source = path.join(dir, "src.sqlite3");
  const item = runCli(["item", "add", "base item"], { db: source }).json.data.item;
  const ca = addCandidate(source, item.id, "Shop A", ["--model", "M1"]);
  const cb = addCandidate(source, item.id, "Shop B", ["--model", "M1"]);
  runCli(["decision", "add", item.id, "--decision", "accepted", "--candidate", ca.id], { db: source });
  runCli(["decision", "add", item.id, "--decision", "rejected", "--candidate", cb.id, "--reason", "no"], { db: source });
  const base = runCli(["export"], { db: source }).json.data;
  const clone = () => JSON.parse(JSON.stringify(base));
  let n = 0;
  function refuse(mutated, label, status = 2) {
    n += 1;
    const target = path.join(dir, `t${n}.sqlite3`);
    runCli(["info"], { db: target });
    const f = path.join(dir, `t${n}.json`);
    fs.writeFileSync(f, JSON.stringify(mutated));
    const r = runCli(["import", f], { db: target });
    assert.equal(r.status, status, `${label}: ${r.stdout}`);
    assert.equal(runCli(["info"], { db: target }).json.data.counts.items, 0, `${label} untouched`);
  }
  let d = clone(); d.data.candidate_offers[0].evidence = []; refuse(d, "no evidence");
  d = clone(); delete d.data.candidate_offers[0].checked_at; refuse(d, "no checked_at");
  for (const bad of ["2026-11-05", "2026-11-05T10:00:00", "Nov 5 2026", "2026-02-30T10:00:00Z"]) {
    d = clone(); d.data.candidate_offers[0].checked_at = bad; refuse(d, `checked_at ${bad}`);
  }
  d = clone(); d.data.candidate_offers[0].price = { amount: "10.00" }; refuse(d, "price no currency");
  d = clone(); d.data.decisions.find((x) => x.decision === "rejected").reason = null; refuse(d, "rejected no reason");
  d = clone(); d.data.decisions[0].candidate_id = "01ARZ3NDEKTSV4RRFFQ69G5FAV"; refuse(d, "decision missing candidate");
  d = clone(); d.data.candidate_offers.push({ ...d.data.candidate_offers[0] }); refuse(d, "duplicate candidate id");
  d = clone(); d.data.candidate_offers[0].item_id = "01ARZ3NDEKTSV4RRFFQ69G5FAV"; refuse(d, "candidate missing item");
  d = clone(); d.data.items[0].chosen_candidate_id = cb.id; refuse(d, "chosen is rejected candidate");
  d = clone(); d.data.candidate_offers[0].surprise = "x"; refuse(d, "unknown candidate key");
  d = clone(); d.schema_version = 101; refuse(d, "schema newer", 5);
  const newer = clone(); newer.schema_version = 101;
  const nf = path.join(dir, "newer.json");
  fs.writeFileSync(nf, JSON.stringify(newer));
  const r5 = runCli(["import", nf], { db: path.join(dir, "t99.sqlite3") });
  assert.equal(r5.json.error.code, "newer_schema");
});

function v1Doc(dataExtra = {}) {
  return {
    format: "openclaw-shopping-export", format_version: 1, schema_version: 1,
    exported_at: "2026-01-01T00:00:00.000Z",
    data: {
      lists: [{ id: "01ARZ3NDEKTSV4RRFFQ69G5FA1", name: "Wants", is_default: true, created_at: "2026-01-01T00:00:00.000Z", updated_at: "2026-01-01T00:00:00.000Z" }],
      items: [{ id: "01ARZ3NDEKTSV4RRFFQ69G5FA2", list_id: "01ARZ3NDEKTSV4RRFFQ69G5FA1", title: "v1 item", kind: "need", status: "active", link: null, model: null, variant: null, condition: null, category: null, recipient: null, quantity: 1, notes: null, priority: "medium", shortlisted: false, budget: null, requirements: { must: [], prefer: [], avoid: [] }, purchase: null, created_at: "2026-01-01T00:00:00.000Z", updated_at: "2026-01-01T00:00:00.000Z" }],
      candidate_offers: [], decisions: [], watches: [], order_references: [], todero_mappings: [],
      ...dataExtra,
    },
  };
}

test("v1 documents with non-array collections refuse as invalid_input, never TypeError", () => {
  const dir = makeTempDir();
  for (const key of ["items", "candidate_offers", "decisions"]) {
    const db = path.join(dir, `${key}.sqlite3`);
    runCli(["info"], { db });
    const file = path.join(dir, `${key}.json`);
    fs.writeFileSync(file, JSON.stringify(v1Doc({ [key]: {} })));
    const r = runCli(["import", file], { db });
    assert.equal(r.status, 2, `${key}: ${r.stdout}`);
    assert.equal(r.json.error.code, "invalid_input", key);
    assert.ok(!/TypeError|not iterable/.test(r.json.error.message), `${key}: ${r.json.error.message}`);
    assert.equal(runCli(["info"], { db }).json.data.counts.items, 0, `${key} untouched`);
  }
});

test("v1 document import derives the chosen candidate from its accepted decision", () => {
  const dir = makeTempDir();
  const db = path.join(dir, "s.sqlite3");
  const candId = "01ARZ3NDEKTSV4RRFFQ69G5FA3";
  const doc = v1Doc({
    candidate_offers: [{
      id: candId, item_id: "01ARZ3NDEKTSV4RRFFQ69G5FA2", title: "legacy offer", model: null, variant: null,
      condition: null, seller: "Seller", link: "https://example.invalid/offer", price_amount: "10", price_currency: "GBP",
      delivery_amount: null, source: "Seller site", checked_at: "2026-01-01T00:00:00.000Z", notes: null,
      created_at: "2026-01-01T00:00:00.000Z", updated_at: "2026-01-01T00:00:00.000Z",
    }],
    decisions: [{ id: "01ARZ3NDEKTSV4RRFFQ69G5FA4", item_id: "01ARZ3NDEKTSV4RRFFQ69G5FA2", candidate_id: candId, decision: "accepted", reason: null, created_at: "2026-01-01T00:01:00.000Z" }],
  });
  const file = path.join(dir, "v1.json");
  fs.writeFileSync(file, JSON.stringify(doc));
  assert.equal(runCli(["import", file], { db }).status, 0);
  assert.equal(runCli(["item", "show", "v1 item"], { db }).json.data.item.chosen_candidate_id, candId);
});

test("import canonicalizes offset decision timestamps before latest-wins ordering", () => {
  const dir = makeTempDir();
  const source = path.join(dir, "src.sqlite3");
  const item = runCli(["item", "add", "offset item"], { db: source }).json.data.item;
  const cand = addCandidate(source, item.id, "Shop A", ["--model", "M1"]);
  runCli(["decision", "add", item.id, "--decision", "accepted", "--candidate", cand.id], { db: source });
  runCli(["decision", "add", item.id, "--decision", "rejected", "--candidate", cand.id, "--reason", "no"], { db: source });
  const doc = runCli(["export"], { db: source }).json.data;
  // 11:00+02:00 is 09:00Z: the acceptance is the earlier instant even though
  // its text sorts after the 10:00Z rejection.
  doc.data.decisions.find((d) => d.decision === "accepted").created_at = "2026-01-01T11:00:00+02:00";
  doc.data.decisions.find((d) => d.decision === "rejected").created_at = "2026-01-01T10:00:00Z";
  doc.data.items[0].chosen_candidate_id = null;
  const file = path.join(dir, "offset.json");
  fs.writeFileSync(file, JSON.stringify(doc));
  const target = path.join(dir, "t.sqlite3");
  runCli(["info"], { db: target });
  const r = runCli(["import", file], { db: target });
  assert.equal(r.status, 0, r.stdout);
  assert.equal(runCli(["item", "show", item.id], { db: target }).json.data.item.chosen_candidate_id, null);
  const exported = runCli(["export"], { db: target }).json.data;
  assert.equal(exported.data.decisions.find((d) => d.decision === "accepted").created_at, "2026-01-01T09:00:00.000Z");
  const listed = runCli(["decision", "list", item.id], { db: target }).json.data.decisions;
  assert.equal(listed.find((d) => d.decision === "rejected").current, true);
});

test("import refuses loose (non-ISO) timestamps instead of storing them verbatim", () => {
  const dir = makeTempDir();
  const source = path.join(dir, "src.sqlite3");
  const item = runCli(["item", "add", "loose ts item"], { db: source }).json.data.item;
  const cand = addCandidate(source, item.id, "Shop A", ["--model", "M1"]);
  runCli(["decision", "add", item.id, "--decision", "rejected", "--candidate", cand.id, "--reason", "no"], { db: source });
  runCli(["decision", "add", item.id, "--decision", "accepted", "--candidate", cand.id], { db: source });
  const base = runCli(["export"], { db: source }).json.data;
  // Loose text Date.parse accepts but that has no canonical Z form: storing
  // it verbatim would make text ordering disagree with instant ordering and
  // resurrect the superseded rejection.
  const cases = [
    ["decisions", "created_at", (doc) => { doc.data.decisions[0].created_at = "Jan 2, 2026 10:00:00 GMT"; }],
    ["items", "created_at", (doc) => { doc.data.items[0].created_at = "Jan 2, 2026 10:00:00 GMT"; }],
    ["lists", "updated_at", (doc) => { doc.data.lists[0].updated_at = "2026-01-02"; }],
    ["candidate_offers", "created_at", (doc) => { doc.data.candidate_offers[0].created_at = "01/02/2026"; }],
  ];
  for (const [table, field, mutate] of cases) {
    const doc = JSON.parse(JSON.stringify(base));
    mutate(doc);
    const file = path.join(dir, `loose-${table}.json`);
    fs.writeFileSync(file, JSON.stringify(doc));
    const target = path.join(dir, `t-${table}.sqlite3`);
    runCli(["info"], { db: target });
    const r = runCli(["import", file], { db: target });
    assert.equal(r.status, 2, `${table}.${field}: ${r.stdout}`);
    assert.equal(r.json.error.code, "invalid_input", `${table}.${field}`);
    assert.equal(r.json.error.details.table, table, `${table}.${field}`);
    assert.equal(r.json.error.details.field, field, `${table}.${field}`);
  }
});

test("watch history round-trips through export, delete-all, import", () => {
  const dir = makeTempDir();
  const db = path.join(dir, "s.sqlite3");
  const at = (args, when = "2026-02-01T10:00:00.000Z") => runCli(args, { db, env: { OPENCLAW_SHOPPING_NOW: when } });
  const item = at(["item", "add", "Sony headphones", "--kind", "specific", "--model", "WH-1000XM5", "--variant", "black", "--budget-amount", "200", "--budget-currency", "GBP"]).json.data.item;
  const w = at(["watch", "add", item.id, "--target-amount", "120", "--include-shipping"]).json.data.watch;
  const doc = JSON.stringify({ format: "openclaw-shopping-check", format_version: 1, sources: [{ source: "shop", outcome: "ok", offers: [{ seller: "ShopA", link: "https://example.invalid/a", model: "WH-1000XM5", variant: "black", condition: "new", availability: "in_stock", price_amount: "115.00", price_currency: "GBP", delivery_amount: "5.00", total_amount: null }] }] });
  const rec = at(["watch", "record-check", w.id, "--input-json", doc]);
  at(["watch", "confirm-delivery", rec.json.data.notification.id]);
  const rec2 = at(["watch", "record-check", w.id, "--input-json", doc], "2026-02-02T10:00:00.000Z");
  assert.equal(rec2.json.data.notification, null); // dedup silent
  // a second pending via new seller
  const doc2 = JSON.stringify({ format: "openclaw-shopping-check", format_version: 1, sources: [{ source: "shop", outcome: "ok", offers: [{ seller: "ShopB", link: "https://example.invalid/b", model: "WH-1000XM5", variant: "black", condition: "new", availability: "in_stock", price_amount: "119.00", price_currency: "GBP", delivery_amount: "0.00", total_amount: null }] }] });
  at(["watch", "record-check", w.id, "--input-json", doc2], "2026-02-03T10:00:00.000Z");
  const beforeShow = at(["watch", "show", w.id]).json.data.watch;
  const beforeNotes = at(["watch", "notifications", "--status", "all"]).json.data.notifications;
  const exported = at(["export"]).json.data;
  assert.ok(exported.data.watch_check_runs.length >= 3);
  assert.ok(exported.data.watch_observations.length >= 3);
  const file = path.join(dir, "export.json");
  fs.writeFileSync(file, JSON.stringify(exported));
  assert.equal(at(["delete-all", "--confirm-delete-all"]).status, 0);
  assert.equal(at(["import", file]).status, 0);
  assert.deepEqual(at(["watch", "show", w.id]).json.data.watch, beforeShow);
  assert.deepEqual(at(["watch", "notifications", "--status", "all"]).json.data.notifications, beforeNotes);
});

test("watch import refusals and legacy lenient forms", () => {
  const dir = makeTempDir();
  const db = path.join(dir, "src.sqlite3");
  const at = (args, extra = {}) => runCli(args, { db, ...extra });
  const item = at(["item", "add", "Sony headphones", "--kind", "specific", "--model", "WH-1000XM5", "--variant", "black", "--budget-amount", "200", "--budget-currency", "GBP"]).json.data.item;
  const w = at(["watch", "add", item.id, "--target-amount", "120"]).json.data.watch;
  const doc = JSON.stringify({ format: "openclaw-shopping-check", format_version: 1, sources: [{ source: "shop", outcome: "ok", offers: [{ seller: "ShopA", link: "https://example.invalid/a", model: "WH-1000XM5", variant: "black", condition: "new", availability: "in_stock", price_amount: "115.00", price_currency: "GBP", delivery_amount: null, total_amount: null }] }] });
  at(["watch", "record-check", w.id, "--input-json", doc]);
  const base = at(["export"]).json.data;
  let n = 0;
  function refuse(mutated, label, status = 2) {
    n += 1;
    const target = path.join(dir, `wt${n}.sqlite3`);
    runCli(["info"], { db: target });
    const f = path.join(dir, `wt${n}.json`);
    fs.writeFileSync(f, JSON.stringify(mutated));
    const r = runCli(["import", f], { db: target });
    assert.equal(r.status, status, `${label}: ${r.stdout}`);
    assert.equal(runCli(["info"], { db: target }).json.data.counts.items, 0, `${label} untouched`);
  }
  const clone = () => JSON.parse(JSON.stringify(base));
  let d = clone(); d.data.watch_observations[0].check_run_id = "01ARZ3NDEKTSV4RRFFQ69G5FAV"; refuse(d, "dangling run ref");
  d = clone(); d.data.watch_notifications[0].status = "sent"; refuse(d, "bad notification status");
  d = clone(); d.data.watch_check_runs[0].sources_checked = "not json"; refuse(d, "bad sources_checked json");
  d = clone(); d.data.watch_observations[0].price_amount = "abc"; refuse(d, "bad observation amount");
  d = clone(); d.data.watches[0].acceptable_condition = "like-new"; refuse(d, "non-enum bare condition");
  d = clone(); d.data.watches[0].acceptable_condition = "{bad"; refuse(d, "malformed condition json");
  d = clone(); d.data.watches[0].sources = JSON.stringify(["shop"]); refuse(d, "wrong-shape sources");
  d = clone(); d.schema_version = 101; refuse(d, "newer schema", 5);
  // legacy lenient forms import as-is
  for (const [label, mutate] of [
    ["null condition/sources", (x) => { x.data.watches[0].acceptable_condition = null; x.data.watches[0].sources = null; }],
    ["bare condition", (x) => { x.data.watches[0].acceptable_condition = "new"; }],
    ["pre-watch doc", (x) => { for (const t of ["watch_check_runs", "watch_observations", "watch_notifications", "watch_notification_offers"]) delete x.data[t]; x.data.watches = []; }],
  ]) {
    n += 1;
    const target = path.join(dir, `wok${n}.sqlite3`);
    runCli(["info"], { db: target });
    const x = clone(); mutate(x);
    const f = path.join(dir, `wok${n}.json`);
    fs.writeFileSync(f, JSON.stringify(x));
    const r = runCli(["import", f], { db: target });
    assert.equal(r.status, 0, `${label}: ${r.stdout}`);
  }
  // non-empty target with only watch history refuses
  const target2 = path.join(dir, "onlywatch.sqlite3");
  const at2 = (args) => runCli(args, { db: target2 });
  const it2 = at2(["item", "add", "Thing", "--kind", "specific", "--model", "M", "--variant", "v", "--budget-amount", "10", "--budget-currency", "GBP"]).json.data.item;
  at2(["watch", "add", it2.id, "--target-amount", "5"]);
  at2(["item", "remove", it2.id]); // cascades watch away; instead verify store_not_empty via existing item below
  const f2 = path.join(dir, "onlywatch.json");
  fs.writeFileSync(f2, JSON.stringify(base));
  const itemOnly = at2(["item", "add", "Blocker"]);
  assert.ok(itemOnly.json.data.item);
  assert.equal(at2(["import", f2]).json.error.code, "store_not_empty");
});
