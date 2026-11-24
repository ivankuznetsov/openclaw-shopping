import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { REPO } from "./helpers.mjs";

const SQLITE_MOD = "node:" + "sqlite";

function walk(dir) {
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...walk(p));
    else out.push(p);
  }
  return out;
}

test("offline: no network or third-party imports in src and bin", () => {
  const files = [...walk(path.join(REPO, "src")), ...walk(path.join(REPO, "bin"))].filter((f) => f.endsWith(".mjs"));
  assert.ok(files.length > 5);
  for (const f of files) {
    const src = fs.readFileSync(f, "utf8");
    for (const mod of ["fetch(", "node:http", "node:https", "node:net", "node:dns", "node:tls", "node:dgram", "node:http2", "WebSocket("]) {
      assert.ok(!src.includes(mod), `${path.relative(REPO, f)} must not use ${mod}`);
    }
    if (path.relative(REPO,f)!==path.join('src','sqlite.mjs')) assert.ok(!src.includes('node:child_process'),'only the SQLite loader may invoke a process');
    for (const m of src.matchAll(/from\s+["']([^"']+)["']/g)) {
      const spec = m[1];
      assert.ok(spec.startsWith("node:") || spec.startsWith("."), `${path.relative(REPO, f)} imports third-party ${spec}`);
    }
    for (const m of src.matchAll(/import\(\s*["']([^"']+)["']\s*\)/g)) {
      const spec = m[1];
      assert.ok(spec.startsWith("node:") || spec.startsWith("."), `${path.relative(REPO, f)} dynamically imports ${spec}`);
    }
  }
});

test("offline: only the dynamic loader touches the sqlite module in src", () => {
  const files = walk(path.join(REPO, "src")).filter((f) => f.endsWith(".mjs"));
  for (const f of files) {
    const rel = path.relative(REPO, f);
    const src = fs.readFileSync(f, "utf8");
    if (rel === path.join("src", "sqlite.mjs")) {
      assert.ok(!new RegExp(`from\\s+["']${SQLITE_MOD}["']`).test(src), "loader must not statically import sqlite");
    } else {
      assert.ok(!src.includes(SQLITE_MOD), `${rel} must not mention the sqlite module`);
    }
  }
});

test("offline: only test/support child touches sqlite on the test side", () => {
  const files = walk(path.join(REPO, "test")).filter((f) => f.endsWith(".mjs"));
  for (const f of files) {
    const rel = path.relative(REPO, f);
    if (rel === path.join("test", "support", "sqlite-child.mjs")) continue;
    const src = fs.readFileSync(f, "utf8");
    assert.ok(!src.includes(SQLITE_MOD), `${rel} must not mention the sqlite module`);
  }
});
