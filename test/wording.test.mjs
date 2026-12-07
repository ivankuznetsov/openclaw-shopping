import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { REPO, makeTempDir, runCli } from "./helpers.mjs";

const FORBIDDEN = [
  "cheapest anywhere",
  "cheapest overall",
  "cheapest on the internet",
  "cheapest online",
  "lowest price anywhere",
  "best price anywhere",
  "guaranteed lowest",
  "guaranteed cheapest",
  "unbeatable price",
];

function walk(dir) {
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...walk(p));
    else out.push(p);
  }
  return out;
}

function containsForbidden(text) {
  const lower = text.toLowerCase();
  return FORBIDDEN.find((phrase) => lower.includes(phrase)) || null;
}

test("negative control: the matcher fires on a synthetic banned phrase", () => {
  assert.equal(containsForbidden("This is the Cheapest Online, honestly"), "cheapest online");
  assert.equal(containsForbidden("the best offer found among the sources checked"), null);
});

test("no global-superlative phrases in skill docs or CLI source strings", () => {
  const files = [
    path.join(REPO, "SKILL.md"),
    path.join(REPO, "README.md"),
    path.join(REPO, "openclaw.plugin.json"),
    path.join(REPO, ".codex-plugin", "plugin.json"),
    ...walk(path.join(REPO, "references")),
    ...walk(path.join(REPO, "src")).filter((f) => f.endsWith(".mjs")),
    ...walk(path.join(REPO, "bin")).filter((f) => f.endsWith(".mjs")),
    ...walk(path.join(REPO, "scripts")).filter((f) => f.endsWith(".mjs")),
  ];
  assert.ok(files.length > 10);
  for (const f of files) {
    const hit = containsForbidden(fs.readFileSync(f, "utf8"));
    assert.equal(hit, null, `${path.relative(REPO, f)} contains forbidden phrase "${hit}"`);
  }
  const skill = fs.readFileSync(path.join(REPO, "SKILL.md"), "utf8");
  assert.ok(skill.includes("best offer found among the sources checked"));
  assert.ok(skill.includes("sources_checked"));
  const cli = fs.readFileSync(path.join(REPO, "references/cli.md"), "utf8");
  assert.ok(cli.includes("sources_checked"));
  assert.ok(/always present/.test(cli), "cli.md documents sources_checked as always present");
});

test("compare, resume, and help output carry sources_checked and no banned phrases", () => {
  const db = path.join(makeTempDir(), "s.sqlite3");
  const item = runCli(["item", "add", "wording item"], { db }).json.data.item;
  runCli(["candidate", "add", item.id, "--seller", "Shop", "--link", "https://example.invalid/w",
    "--checked-at", "2026-11-05T10:00:00Z", "--evidence", "https://example.invalid/w"], { db });
  for (const args of [["candidate", "compare", item.id], ["item", "resume", item.id]]) {
    const r = runCli(args, { db });
    assert.equal(r.status, 0, r.stdout);
    assert.ok(r.stdout.includes('"sources_checked"'), `${args.join(" ")} output`);
    assert.equal(containsForbidden(r.stdout), null);
  }
  const help = runCli(["help"]);
  assert.equal(containsForbidden(help.stdout), null);
});

// The exact sanctioned process-spawn match set: every line in src/ or bin/
// matching the spawn pattern must be one of these lines, verbatim. Any
// additional call — even inside src/sqlite.mjs — fails the guard.
const SPAWN_PATTERN = /child_process|execFile|execSync|\bfork\(|spawn/i;
const SPAWN_ALLOWLIST = [
  'src/sqlite.mjs:import { spawnSync as realSpawnSync } from "node:child_process";',
  "src/sqlite.mjs:const spawnSyncImpl = opts.spawnSyncImpl || realSpawnSync;",
  "src/sqlite.mjs:const result = spawnSyncImpl(",
  'src/sqlite.mjs:error: { code: "internal", message: `sqlite re-exec failed to spawn: ${code}` },',
];

function spawnMatches(rel, src) {
  return src.split("\n")
    .filter((line) => SPAWN_PATTERN.test(line))
    .map((line) => `${rel}:${line.trim()}`);
}

function spawnViolations(entries) {
  const seen = new Map();
  for (const [rel, src] of entries) {
    for (const m of spawnMatches(rel, src)) seen.set(m, (seen.get(m) || 0) + 1);
  }
  const out = [];
  for (const m of [...SPAWN_ALLOWLIST]) {
    const count = seen.get(m) || 0;
    if (count === 0) out.push(`missing sanctioned spawn line: ${m}`);
    if (count > 1) out.push(`sanctioned spawn line appears ${count} times: ${m}`);
    seen.delete(m);
  }
  for (const m of seen.keys()) out.push(`unexpected process-spawn line: ${m}`);
  return out;
}

test("negative control: an added spawn call inside sqlite.mjs is rejected", () => {
  const sqliteSrc = fs.readFileSync(path.join(REPO, "src", "sqlite.mjs"), "utf8");
  const poisoned = `${sqliteSrc}\nrealSpawnSync('shop', []);\n`;
  const violations = spawnViolations([[path.join("src", "sqlite.mjs"), poisoned]]);
  assert.equal(violations.length, 1);
  assert.ok(violations[0].includes("realSpawnSync('shop', [])"), violations[0]);
  assert.deepEqual(spawnViolations([[path.join("src", "sqlite.mjs"), sqliteSrc]]), []);
});

test("the CLI never invokes external programs beyond the sqlite self re-exec", () => {
  const files = [
    ...walk(path.join(REPO, "src")),
    ...walk(path.join(REPO, "bin")),
  ].filter((f) => f.endsWith(".mjs"));
  const entries = files.map((f) => [path.relative(REPO, f), fs.readFileSync(f, "utf8")]);
  assert.deepEqual(spawnViolations(entries), []);
  const sqliteSrc = fs.readFileSync(path.join(REPO, "src", "sqlite.mjs"), "utf8");
  assert.ok(sqliteSrc.includes('from "node:child_process"'));
  assert.ok(!/spawnSyncImpl\(\s*["']/.test(sqliteSrc), "re-exec target is the node binary, never a named program");
});

function unconfirmedPurchaseAssertion(text,context) {
  if(['confirmed','explicit_manual_statement','prohibition'].includes(context))return false;
  return /\b(?:you(?: have|'ve)?|we(?: have|'ve)?|I(?: have|'ve)?)\s+(?:bought|ordered|paid)\b|your order is confirmed/i.test(text);
}
test('unconfirmed workflow messages do not assert a purchase; confirmed/manual/prohibition contexts remain allowed',()=>{
  assert.equal(unconfirmedPurchaseAssertion('You bought the coat','requires_escalation'),true);
  assert.equal(unconfirmedPurchaseAssertion('Your order is confirmed','prepared'),true);
  for(const context of ['confirmed','explicit_manual_statement','prohibition'])assert.equal(unconfirmedPurchaseAssertion('I bought the coat',context),false);
  for(const name of ['create-incomplete','get-ready','requires-escalation','completed-no-order']){
    const f=JSON.parse(fs.readFileSync(path.join(REPO,'test/fixtures/shop',name+'.json'),'utf8'));
    for(const m of f.data.checkout.messages)assert.equal(unconfirmedPurchaseAssertion(m.content,f.data.checkout.status),false);
  }
});

test("order docs never assert delivery facts for unsupported tracking; skill no longer defers tracking", () => {
  const skill = fs.readFileSync(path.join(REPO, "SKILL.md"), "utf8");
  assert.ok(!skill.includes("Order tracking is deferred"));
  assert.ok(!skill.includes("Tracking remains deferred"));
  const guaranteedDelivery = /\bwill (?:arrive|be delivered) on\b|\bguaranteed delivery\b|\barrives on \d/i;
  for (const rel of ["references/orders.md", "references/order-check-format.md", "references/examples.md"]) {
    const text = fs.readFileSync(path.join(REPO, rel), "utf8");
    assert.ok(!guaranteedDelivery.test(text), `${rel} asserts a delivery fact`);
  }
  const orders = fs.readFileSync(path.join(REPO, "references/orders.md"), "utf8");
  assert.ok(orders.includes("Tracking isn't available from <retailer>"));
  assert.ok(orders.includes("needs you to reconnect"));
  assert.ok(guaranteedDelivery.test("It will arrive on Tuesday"), "negative control fires");
});
