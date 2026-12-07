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

const FORBIDDEN_NETWORK_AND_RUNTIME_PATTERNS = [
  [/\bfetch\b/, "fetch"],
  [/\bWebSocket\b/, "WebSocket"],
  [/["'](?:node:)?http["']/, "http module"],
  [/["'](?:node:)?https["']/, "https module"],
  [/["'](?:node:)?http2["']/, "http2 module"],
  [/["'](?:node:)?net["']/, "net module"],
  [/["'](?:node:)?dns["']/, "dns module"],
  [/["'](?:node:)?tls["']/, "tls module"],
  [/["'](?:node:)?dgram["']/, "dgram module"],
  [/["'](?:node:)?worker_threads["']/, "worker_threads module"],
  [/["'](?:node:)?inspector["']/, "inspector module"],
  [/\bcreateRequire\b/, "createRequire"],
  [/\bgetBuiltinModule\b/, "getBuiltinModule"],
];

function scanSourceForBoundaryViolations(rel, src, { allowNetwork = false, allowChildProcess = false, allowDynamicSqlite = false, allowDynamicOpenClawArg = false } = {}) {
  const violations = [];
  if (!allowNetwork) {
    for (const [pattern, label] of FORBIDDEN_NETWORK_AND_RUNTIME_PATTERNS) {
      if (pattern.test(src)) violations.push(`${rel} must not use ${label}`);
    }
  }
  if (!allowChildProcess && /["'](?:node:)?child_process["']/.test(src)) {
    violations.push(`${rel} must not import child_process`);
  }
  // Static import / side-effect import / export-from specifiers
  for (const m of src.matchAll(/(?:^|[;\n])\s*(?:import|export)\s+(?:[^"';\n]*?\s+from\s+)?["']([^"']+)["']/gm)) {
    const spec = m[1];
    if (!spec.startsWith("node:") && !spec.startsWith(".")) {
      violations.push(`${rel} imports third-party or non-node specifier ${spec}`);
    }
    if (/(?:^|\/)openclaw(?:\/|$)/i.test(spec)) {
      violations.push(`${rel} imports internal OpenClaw path ${spec}`);
    }
  }
  // Dynamic import() calls (handle one level of nested parens such as import(new URL(..., built)))
  for (const m of src.matchAll(/\bimport\s*\(((?:[^()]*|\([^()]*\))*)\)/g)) {
    const arg = m[1].trim();
    const lit = /^["']([^"']+)["']$/.exec(arg);
    if (lit) {
      const spec = lit[1];
      if (allowDynamicSqlite && spec === SQLITE_MOD) continue;
      if (!spec.startsWith("node:") && !spec.startsWith(".")) {
        violations.push(`${rel} dynamically imports third-party ${spec}`);
      }
      if (/(?:^|\/)openclaw(?:\/|$)/i.test(spec)) {
        violations.push(`${rel} dynamically imports internal OpenClaw path ${spec}`);
      }
    } else if (allowDynamicOpenClawArg && /^new URL\([^,]+,\s*built\)$/.test(arg)) {
      continue;
    } else {
      violations.push(`${rel} uses non-literal dynamic import(${arg})`);
    }
  }
  return violations;
}

test("offline negative control: boundary scanner catches fetch alias, side-effect import, bare http, and OpenClaw internal import", () => {
  assert.ok(scanSourceForBoundaryViolations("src/fake.mjs", "const f = globalThis.fetch;").length > 0);
  assert.ok(scanSourceForBoundaryViolations("src/fake.mjs", 'import "lodash";').length > 0);
  assert.ok(scanSourceForBoundaryViolations("src/fake.mjs", 'import http from "http";').length > 0);
  assert.ok(scanSourceForBoundaryViolations("src/fake.mjs", 'import { x } from "child_process";').length > 0);
  assert.ok(scanSourceForBoundaryViolations("src/fake.mjs", 'const m = await import(expr);').length > 0);
  assert.ok(scanSourceForBoundaryViolations("scripts/fake.mjs", 'import x from "openclaw/dist/internal.js";', { allowNetwork: true, allowChildProcess: true }).length > 0);
});

test("offline: no network, child_process, dynamic bypass, or third-party imports in src and bin", () => {
  const files = [...walk(path.join(REPO, "src")), ...walk(path.join(REPO, "bin"))].filter((f) => f.endsWith(".mjs"));
  assert.ok(files.length > 5);
  for (const f of files) {
    const rel = path.relative(REPO, f);
    const src = fs.readFileSync(f, "utf8");
    const isSqliteLoader = rel === path.join("src", "sqlite.mjs");
    const violations = scanSourceForBoundaryViolations(rel, src, {
      allowNetwork: false,
      allowChildProcess: isSqliteLoader,
      allowDynamicSqlite: isSqliteLoader,
    });
    assert.deepEqual(violations, [], violations.join("\n"));
  }
});

test("SDK boundary: zero third-party deps in package.json and stdlib-only scripts/references", () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO, "package.json"), "utf8"));
  for (const field of ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"]) {
    const deps = pkg[field];
    assert.ok(!deps || Object.keys(deps).length === 0, `package.json must have zero ${field}`);
  }
  const files = [
    ...walk(path.join(REPO, "scripts")),
    ...walk(path.join(REPO, "references")),
  ].filter((f) => f.endsWith(".mjs"));
  assert.ok(files.length >= 5);
  for (const f of files) {
    const rel = path.relative(REPO, f);
    const src = fs.readFileSync(f, "utf8");
    const isCardVerifier = rel === path.join("scripts", "verify-product-cards.mjs");
    const violations = scanSourceForBoundaryViolations(rel, src, {
      allowNetwork: rel.startsWith("scripts" + path.sep),
      allowChildProcess: rel.startsWith("scripts" + path.sep),
      allowDynamicOpenClawArg: isCardVerifier,
    });
    assert.deepEqual(violations, [], violations.join("\n"));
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
