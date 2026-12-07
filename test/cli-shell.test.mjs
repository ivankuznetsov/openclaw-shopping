import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { CliError, exitFor } from "../src/errors.mjs";
import { CURRENT_SCHEMA_VERSION } from "../src/schema.mjs";
import { createIdGenerator, isUlid } from "../src/ids.mjs";
import { ensureSqliteOrReexec } from "../src/sqlite.mjs";
import { makeTempDir, runCli, runSqliteChild } from "./helpers.mjs";

test("version returns JSON with current schema", () => {
  const r = runCli(["--version"]);
  assert.equal(r.status, 0);
  assert.equal(r.stderr, "");
  assert.equal(r.json.ok, true);
  assert.equal(r.json.data.schema_version, CURRENT_SCHEMA_VERSION);
  assert.ok(r.json.data.version);
});

test("help lists every command once and topics work", () => {
  const r = runCli(["help"]);
  assert.equal(r.status, 0);
  const names = r.json.data.commands.map((c) => c.name);
  assert.equal(new Set(names).size, names.length);
  for (const expected of ["item add", "item list", "export", "import", "delete-all", "info", "help", "--version"]) {
    assert.ok(names.includes(expected), `help missing ${expected}`);
  }
  // todero remains reserved with no commands; orders are first-class (v5).
  for (const n of names) {
    assert.ok(!/todero/.test(n), `help must not expose reserved command ${n}`);
  }
  for (const expected of ["order add", "order list", "order show", "order record-check", "order reminder-add"]) {
    assert.ok(names.includes(expected), `help missing ${expected}`);
  }
  for (const expected of ["candidate add", "candidate list", "candidate show", "candidate edit", "candidate archive", "candidate unarchive", "decision add", "decision list", "candidate compare", "item resume"]) {
    assert.ok(names.includes(expected), `help missing ${expected}`);
  }
  const topic = runCli(["help", "item-add"]);
  assert.equal(topic.status, 0);
  assert.equal(topic.json.data.command.name, "item add");
  const topic2 = runCli(["help", "item add"]);
  assert.equal(topic2.status, 0);
  const bad = runCli(["help", "nope"]);
  assert.equal(bad.status, 2);
});

test("unknown command and flag exit 2 with empty stderr", () => {
  const dir = makeTempDir();
  const db = path.join(dir, "s.sqlite3");
  const a = runCli(["frobnicate"], { db });
  assert.equal(a.status, 2);
  assert.equal(a.json.ok, false);
  assert.equal(a.stderr, "");
  const b = runCli(["item", "list", "--bogus"], { db });
  assert.equal(b.status, 2);
  assert.equal(b.json.error.code, "invalid_input");
  assert.equal(b.stderr, "");
});

test("sqlite child probe works via probe-selected mode", () => {
  const r = runSqliteChild("probe");
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.json.ok, true);
  assert.ok(r.json.sqlite_version);
});

test("forced re-exec still emits exactly one JSON object", () => {
  const dir = makeTempDir();
  const db = path.join(dir, "s.sqlite3");
  const r = runCli(["info"], { db, env: { OPENCLAW_SHOPPING_FORCE_SQLITE_REEXEC: "1" } });
  assert.equal(r.status, 0, r.stderr || r.stdout);
  assert.equal(r.stderr, "");
  const lines = r.stdout.trim().split("\n");
  assert.equal(lines.length, 1);
  assert.equal(JSON.parse(lines[0]).ok, true);
  // failing store command preserves non-zero exit through re-exec path
  const bad = runCli(["item", "show", "nope-nothing"], { db, env: { OPENCLAW_SHOPPING_FORCE_SQLITE_REEXEC: "1" } });
  assert.equal(bad.status, 3);
  assert.equal(bad.json.error.code, "not_found");
});

test("re-exec signal-killed child yields internal error, never 0", async () => {
  const result = await ensureSqliteOrReexec(["info"], {
    env: {},
    probeImpl: async () => { throw Object.assign(new Error("flagged"), { code: "ERR_UNKNOWN" }); },
    spawnSyncImpl: () => ({ status: null, signal: "SIGKILL" }),
  });
  assert.equal(result.exitCode, 1);
  assert.equal(result.error.code, "internal");
  assert.match(result.error.message, /SIGKILL/);
});

test("re-exec post-guard probe failure has prescribed message, no spawn", async () => {
  let spawned = false;
  await assert.rejects(
    ensureSqliteOrReexec(["info"], {
      env: { OPENCLAW_SHOPPING_SQLITE_REEXEC: "1" },
      probeImpl: async () => { throw Object.assign(new Error("missing"), { code: "ERR_MODULE_NOT_FOUND" }); },
      spawnSyncImpl: () => { spawned = true; return { status: 0 }; },
    }),
    new RegExp("node:" + "sqlite is unavailable; Node >=22\\.5 is required"),
  );
  assert.equal(spawned, false);
});

test("ULID shape, ordering, determinism and uniqueness", () => {
  let t = 1700000000000;
  const gen = createIdGenerator({ now: () => (t += 1000) });
  const ids = [gen(), gen(), gen()];
  for (const id of ids) {
    assert.equal(id.length, 26);
    assert.ok(isUlid(id), id);
  }
  assert.deepEqual([...ids].sort(), ids);
  const seededA = createIdGenerator({ now: () => 1700000000000, seed: "same" });
  const seededB = createIdGenerator({ now: () => 1700000000000, seed: "same" });
  assert.equal(seededA(), seededB());
  const gen2 = createIdGenerator();
  const many = new Set();
  for (let i = 0; i < 10000; i++) many.add(gen2());
  assert.equal(many.size, 10000);
});

test("no-store commands create no DB file or parent directory", () => {
  const dir = makeTempDir();
  const nested = path.join(dir, "sub", "s.sqlite3");
  for (const r of [
    runCli(["--db", nested, "help"]),
    runCli(["--db", nested, "--version"]),
    runCli(["help"], { db: nested }),
  ]) {
    assert.equal(r.status, 0, r.stdout);
    assert.equal(r.stderr, "");
    assert.equal(r.json.ok, true);
    assert.equal(fs.existsSync(nested), false);
    assert.equal(fs.existsSync(path.join(dir, "sub")), false);
  }
  const forced = runCli(["--db", nested, "--version"], { env: { OPENCLAW_SHOPPING_FORCE_SQLITE_REEXEC: "1" } });
  assert.equal(forced.status, 0, forced.stdout);
  assert.equal(forced.stderr, "");
  assert.equal(fs.existsSync(nested), false);
  assert.equal(fs.existsSync(path.join(dir, "sub")), false);
});

test("help JSON entries expose only catalogue keys with sorted flags", () => {
  const r = runCli(["help"]);
  assert.equal(r.status, 0);
  for (const entry of r.json.data.commands) {
    assert.deepEqual(Object.keys(entry).sort(), ["flags", "name", "positionals", "summary"]);
    assert.deepEqual(entry.flags, [...entry.flags].sort());
  }
  const topic = runCli(["help", "item-add"]);
  assert.equal(topic.status, 0);
  assert.deepEqual(Object.keys(topic.json.data.command).sort(), ["flags", "name", "positionals", "summary"]);
});

test("help raw-topic and empty-args message contracts", () => {
  const bogus = runCli(["help", "--bogus"]);
  assert.equal(bogus.status, 2);
  assert.equal(bogus.json.error.code, "invalid_input");
  assert.equal(bogus.json.error.message, "unknown help topic: --bogus");
  assert.equal(bogus.stderr, "");
  const abc = runCli(["help", "a", "b", "c"]);
  assert.equal(abc.status, 2);
  assert.equal(abc.json.error.code, "invalid_input");
  assert.equal(abc.json.error.message, "unknown help topic: a b c");
  assert.equal(abc.stderr, "");
  const empty = runCli([]);
  assert.equal(empty.status, 2);
  assert.equal(empty.json.error.code, "unknown_command");
  assert.equal(empty.json.error.message, "no command given; run wants help");
  assert.equal(empty.stderr, "");
});

test("--version contract: exact keys, arity error, --db stripped", () => {
  const r = runCli(["--version"]);
  assert.equal(r.status, 0);
  assert.deepEqual(Object.keys(r.json.data).sort(), ["schema_version", "version"]);
  assert.equal(r.json.data.schema_version, CURRENT_SCHEMA_VERSION);
  const extra = runCli(["--version", "extra"]);
  assert.equal(extra.status, 2);
  assert.equal(extra.json.error.code, "invalid_input");
  assert.equal(extra.json.error.message, "--version takes no arguments");
  assert.equal(extra.stderr, "");
  const dir = makeTempDir();
  const nested = path.join(dir, "sub", "s.sqlite3");
  const withDb = runCli(["--version", "--db", nested]);
  assert.equal(withDb.status, 0, withDb.stdout);
  assert.equal(fs.existsSync(nested), false);
  assert.equal(fs.existsSync(path.join(dir, "sub")), false);
});

test("delete-all confirmation precedes filesystem work; usage errors win", () => {
  const dir = makeTempDir();
  const nested = path.join(dir, "sub", "s.sqlite3");
  const r = runCli(["--db", nested, "delete-all"]);
  assert.equal(r.status, 8, r.stdout);
  assert.equal(r.json.error.code, "confirmation_required");
  assert.equal(r.stderr, "");
  assert.equal(fs.existsSync(path.join(dir, "sub")), false);
  const bogus = runCli(["--db", nested, "delete-all", "--bogus"]);
  assert.equal(bogus.status, 2);
  assert.equal(bogus.json.error.code, "invalid_input");
  assert.equal(fs.existsSync(path.join(dir, "sub")), false);
});

test("prototype property names are rejected as unknown flags and never corrupt exit codes", () => {
  const dir = makeTempDir();
  const db = path.join(dir, "s.sqlite3");
  for (const protoFlag of ["--toString", "--constructor", "--valueOf", "--hasOwnProperty", "--__proto__"]) {
    const r = runCli(["info", protoFlag, "val"], { db });
    assert.equal(r.status, 2, `${protoFlag}: ${r.stdout}`);
    assert.equal(r.json.error.code, "invalid_input");
    assert.equal(r.stderr, "");
  }
  const eq = runCli(["item", "list", "--toString=abc"], { db });
  assert.equal(eq.status, 2);
  assert.equal(eq.json.error.code, "invalid_input");
  assert.equal(exitFor("toString"), 1);
  assert.equal(exitFor("constructor"), 1);
  assert.equal(new CliError("toString", "bad").exitCode, 1);
});

test("whitespace-only --db, OPENCLAW_SHOPPING_DB, --out, and import path exit 2 invalid_input", () => {
  const dir = makeTempDir();
  const db = path.join(dir, "s.sqlite3");
  assert.equal(runCli(["info"], { db }).status, 0);
  const a = runCli(["--db", "   ", "info"]);
  assert.equal(a.status, 2, a.stdout);
  assert.equal(a.json.error.code, "invalid_input");
  const b = runCli(["info"], { env: { OPENCLAW_SHOPPING_DB: "   " } });
  assert.equal(b.status, 2, b.stdout);
  assert.equal(b.json.error.code, "invalid_input");
  const c = runCli(["export", "--out", ""], { db });
  assert.equal(c.status, 2, c.stdout);
  assert.equal(c.json.error.code, "invalid_input");
  const d = runCli(["export", "--out", "   "], { db });
  assert.equal(d.status, 2, d.stdout);
  assert.equal(d.json.error.code, "invalid_input");
  const e = runCli(["import", "   "], { db });
  assert.equal(e.status, 2, e.stdout);
  assert.equal(e.json.error.code, "invalid_input");
});

test("createIdGenerator invokes now() once per ID and bounds 48-bit timestamps", () => {
  let calls = 0;
  const gen = createIdGenerator({ now: () => { calls += 1; return 1700000000000 + calls * 1000; } });
  const id1 = gen();
  assert.equal(calls, 1);
  assert.ok(isUlid(id1));
  // Out-of-range timestamp > 2^48-1 falls back to current clock rather than encoding 8000.../0000...
  const maxTime = 0xffffffffffff;
  const overGen = createIdGenerator({ now: () => maxTime + 1 });
  const overId = overGen();
  assert.ok(isUlid(overId));
  assert.ok(overId[0] >= "0" && overId[0] <= "7", `expected 48-bit ULID leading digit 0-7, got ${overId}`);
  // Random overflow at maxTime throws instead of wrapping backwards
  const maxRand = Buffer.alloc(10, 0xff);
  const maxGen = createIdGenerator({ now: () => maxTime, random: () => maxRand });
  const boundary = maxGen();
  assert.equal(boundary, "7ZZZZZZZZZZZZZZZZZZZZZZZZZ");
  assert.throws(() => maxGen(), /ULID timestamp overflow/);
});
