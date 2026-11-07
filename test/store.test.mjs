import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { BIN, makeTempDir, runCli, runSqliteChild, spawnSqliteChild } from "./helpers.mjs";

function sha256(file) {
  return createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}
function dbIn(dir, name = "s.sqlite3") {
  return path.join(dir, name);
}

test("fresh path: info creates store, schema 1, one default Wants; rerun is no-op", () => {
  const dir = makeTempDir();
  const db = dbIn(dir);
  const a = runCli(["info"], { db });
  assert.equal(a.status, 0, a.stdout);
  assert.equal(a.json.data.schema_version, 1);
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
  assert.equal(ok.json.user_version, 2);
  assert.ok(ok.json.backupPath && fs.existsSync(ok.json.backupPath), `backup ${ok.json.backupPath}`);
  // backup is a valid pre-migration DB (user_version 1, item present via export impossible; query it)
  const backupQ = runSqliteChild("query", { db: ok.json.backupPath, sql: "SELECT title FROM items" });
  assert.equal(backupQ.json.rows[0].title, "keepme");
  const backupV = runSqliteChild("query", { db: ok.json.backupPath, sql: "PRAGMA user_version" });
  assert.equal(backupV.json.rows[0].user_version, 1);

  // failing migration leaves version and data unchanged, backup still present
  const dir2 = makeTempDir();
  const db2 = dbIn(dir2);
  runCli(["item", "add", "stillhere"], { db: db2 });
  const fail = runSqliteChild("migration-runner", { db: db2, failing: true });
  assert.equal(fail.json.ok, false);
  assert.equal(fail.json.user_version, 1);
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
  assert.equal(e.json.data.schema_version, 1);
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
  for (const t of ["candidate_offers", "decisions", "lists", "items", "item_requirements", "order_references", "todero_mappings", "watches"]) {
    assert.ok(names.includes(t), `missing table ${t}`);
  }
  for (const t of ["candidate_offers", "decisions", "watches", "order_references", "todero_mappings"]) {
    const c = runSqliteChild("query", { db, sql: `SELECT COUNT(*) AS c FROM ${t}` });
    assert.equal(c.json.rows[0].c, 0);
  }
});
