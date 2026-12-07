import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const runner = fileURLToPath(new URL("../scripts/verify-local-gateway.mjs", import.meta.url));
const wants = fileURLToPath(new URL("../bin/wants.mjs", import.meta.url));

// Capture the public CLI contract. The test double runs the real shopping CLI
// into the same private fixture database as the verifier.
const fakeGateway = `
const { execFileSync } = require("node:child_process");
const path = require("node:path");
const arg = name => process.argv[process.argv.indexOf(name) + 1];
if (!process.argv.includes("--json") || process.argv.includes("--local") || process.argv.includes("--deliver")) process.exit(10);
const message = arg("--message");
const key = arg("--session-key");
const isSave = key.includes("-save-");
const db = JSON.parse(message.match(/dedicated wishlist at ("[^"]+")/)[1]);
const workspace = path.dirname(path.dirname(db));
const cli = args => JSON.parse(execFileSync(process.execPath, [process.env.FIXTURE_WANTS, "--db", db, ...args], {encoding:"utf8"})).data;
let reply;
if (isSave) {
  const [,title,note] = message.match(/Save "([^"]+)".*exact note "([^"]+)"/);
  cli(["item", "add", title, "--budget-amount", "12.00", "--budget-currency", "GBP", "--notes", note]);
  reply = title;
} else {
  const { items:[{notes}] } = cli(["item","list"]);
  if (message.includes(notes)) process.exit(11);
  reply = process.env.FIXTURE_REPLY ?? (process.env.FIXTURE_BREAK === "recall" ? "I saw a note." : notes+" — £12");
}
const sessionId = process.env.FIXTURE_BREAK === "sessions" ? "previous-session" : key;
const sessionKey = process.env.FIXTURE_BREAK === "tenant" ? "agent:another:wrong" : key;
const workspaceDir = process.env.FIXTURE_BREAK === "missing-ws" ? path.join(workspace, "does-not-exist") : workspace;
if (process.env.FIXTURE_BREAK === "null-json" && !isSave) {
  console.log("null");
  process.exit(0);
}
console.log(JSON.stringify({runId:key,status:"ok",result:{payloads:[{text:reply}],meta:{
  agentMeta:{sessionId},systemPromptReport:{sessionId,sessionKey,workspaceDir,skills:{entries:[{name:"openclaw-shopping"}]}}
}}}));
`;

test("gateway evidence requires a private store, separate sessions and an exact fresh recall", t => {
  const workspace = mkdtempSync(path.join(os.tmpdir(), "shopping-qa-workspace-"));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  const gateway = path.join(workspace, "gateway.cjs");
  writeFileSync(gateway, fakeGateway);
  const args = [runner, "--workspace", workspace, "--node", process.execPath, "--openclaw", gateway];
  for (const [broken, expected] of [
    ["", null],
    ["recall", /fresh session/],
    ["sessions", /reused a session/],
    ["tenant", /different session or workspace/],
    ["missing-ws", /different session or workspace/],
    ["null-json", /invalid JSON/],
  ]) {
    const result = spawnSync(process.execPath, args, {
      env: { ...process.env, FIXTURE_WANTS: wants, FIXTURE_BREAK: broken },
      encoding: "utf8", timeout: 20000,
    });
    if (expected) {
      assert.equal(result.status, 1, result.stdout);
      assert.match(result.stderr, expected);
    } else {
      assert.equal(result.status, 0, result.stderr);
      assert.equal(JSON.parse(result.stdout).status, "passed");
    }
    assert.deepEqual(readdirSync(workspace), ["gateway.cjs"]);
  }
});

test("gateway recall budget check rejects mismatched decimals/multiples and accepts exact GBP formats", t => {
  const workspace = mkdtempSync(path.join(os.tmpdir(), "shopping-qa-budget-"));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  const gateway = path.join(workspace, "gateway.cjs");
  writeFileSync(gateway, fakeGateway.replace(
    'reply = process.env.FIXTURE_REPLY ?? (process.env.FIXTURE_BREAK === "recall" ? "I saw a note." : notes+" — £12");',
    'reply = notes + " — " + process.env.FIXTURE_PRICE;',
  ));
  const args = [runner, "--workspace", workspace, "--node", process.execPath, "--openclaw", gateway];
  for (const badPrice of ["£12.50", "£12.99", "GBP 12.50", "£12,000", "99.12 GBP", "100.12 pounds", "1,12 pounds"]) {
    const result = spawnSync(process.execPath, args, {
      env: { ...process.env, FIXTURE_WANTS: wants, FIXTURE_PRICE: badPrice },
      encoding: "utf8", timeout: 20000,
    });
    assert.equal(result.status, 1, `Expected rejection for ${badPrice}`);
    assert.match(result.stderr, /fresh session/);
    assert.deepEqual(readdirSync(workspace), ["gateway.cjs"]);
  }
  for (const goodPrice of ["£12", "£12.00", "12.00 (GBP)", "GBP 12.00", "12 pounds sterling"]) {
    const result = spawnSync(process.execPath, args, {
      env: { ...process.env, FIXTURE_WANTS: wants, FIXTURE_PRICE: goodPrice },
      encoding: "utf8", timeout: 20000,
    });
    assert.equal(result.status, 0, `Expected pass for ${goodPrice}: ${result.stderr}`);
    assert.deepEqual(readdirSync(workspace), ["gateway.cjs"]);
  }
});

test("gateway verifier validates CLI arguments cleanly without raw fs/spawn errors", t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "shopping-qa-args-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "not-a-dir.txt");
  writeFileSync(file, "x");
  for (const [args, expected] of [
    [["--workspace", file], /existing directory/],
    [["--workspace", path.join(dir, "missing")], /existing directory/],
    [["--workspace", dir, "--timeout", "0x10"], /--timeout/],
    [["--workspace", dir, "--timeout", "1e2"], /--timeout/],
    [["--workspace", dir, "--timeout", " 10 "], /--timeout/],
    [["--workspace", dir, "--timeout", "0"], /--timeout/],
    [["--workspace", dir, "--node", process.execPath], /explicit --openclaw/],
    [["--workspace", dir, "--openclaw", ""], /Invalid --openclaw/],
    [["--workspace", dir, "--model=--deliver"], /Invalid --model/],
    [["--workspace", dir, "--model", ""], /Invalid --model/],
  ]) {
    const result = spawnSync(process.execPath, [runner, ...args], { encoding: "utf8", timeout: 5000 });
    assert.equal(result.status, 1, `Expected failure for ${args.join(" ")}`);
    assert.match(result.stderr, expected);
  }
});
