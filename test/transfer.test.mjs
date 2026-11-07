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
  assert.deepEqual(runCli(["info"], { db: empty }).json.data.counts, { lists: 1, items: 0, active_items: 0 });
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
    assert.deepEqual(runCli(["info"], { db: target }).json.data.counts, { lists: 1, items: 0, active_items: 0 }, `${label} target untouched`);
  }
  const clone = () => JSON.parse(JSON.stringify(base));
  let d = clone();
  d.data.watches.push({ id: "01ARZ3NDEKTSV4RRFFQ69G5FB1", item_id: itemId, target_amount: null, target_currency: null, include_shipping: null, acceptable_condition: null, sources: null, frequency: null, expires_at: null, notification_destination: null, status: "bogus", created_at: "2026-01-01T00:00:00.000Z", updated_at: "2026-01-01T00:00:00.000Z" });
  tryImport(d, "badenum");
  d = clone();
  d.data.decisions.push({ id: "01ARZ3NDEKTSV4RRFFQ69G5FB2", item_id: "01ARZ3NDEKTSV4RRFFQ69G5FAV", candidate_id: null, decision: "accepted", reason: null, created_at: "2026-01-01T00:00:00.000Z" });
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
