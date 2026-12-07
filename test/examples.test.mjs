import { seedPurchaseExamples, purchaseExampleEnv } from './support/purchase-examples.mjs';
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { REPO, makeTempDir, runCli } from "./helpers.mjs";

export function tokenize(line, where) {
  const tokens = [];
  let cur = "";
  let started = false;
  let i = 0;
  while (i < line.length) {
    const ch = line[i];
    if (ch === " " || ch === "\t") {
      if (started) { tokens.push(cur); cur = ""; started = false; }
      i += 1;
    } else if (ch === "'") {
      const end = line.indexOf("'", i + 1);
      assert.ok(end !== -1, `unterminated single quote at ${where}`);
      cur += line.slice(i + 1, end);
      started = true;
      i = end + 1;
    } else if (ch === '"') {
      let j = i + 1;
      let closed = false;
      while (j < line.length) {
        if (line[j] === "\\" && (line[j + 1] === '"' || line[j + 1] === "\\")) {
          cur += line[j + 1];
          j += 2;
        } else if (line[j] === '"') {
          closed = true;
          j += 1;
          break;
        } else {
          cur += line[j];
          j += 1;
        }
      }
      assert.ok(closed, `unterminated double quote at ${where}`);
      started = true;
      i = j;
    } else if (ch === "\\") {
      assert.ok(i + 1 < line.length, `trailing backslash at ${where}`);
      cur += line[i + 1];
      started = true;
      i += 2;
    } else {
      cur += ch;
      started = true;
      i += 1;
    }
  }
  if (started) tokens.push(cur);
  return tokens;
}

function collectExamples(relFile) {
  const abs = path.join(REPO, relFile);
  const lines = fs.readFileSync(abs, "utf8").split("\n");
  const found = [];
  let inFence = false;
  lines.forEach((raw, idx) => {
    const trimmed = raw.trim();
    if (trimmed === "```sh") { inFence = true; return; }
    if (trimmed === "```") { inFence = false; return; }
    if (!inFence || !trimmed.startsWith("wants ")) return;
    const m = trimmed.match(/\s+#\s*exits:\s*(\d+)\s*$/);
    const expected = m ? Number(m[1]) : 0;
    const command = m ? trimmed.slice(0, m.index) : trimmed;
    assert.ok(!command.includes("<"), `placeholder in example at ${relFile}:${idx + 1}`);
    const tokens = tokenize(command, `${relFile}:${idx + 1}`);
    assert.equal(tokens[0], "wants", `first token must be wants at ${relFile}:${idx + 1}`);
    found.push({ args: tokens.slice(1), expected, where: `${relFile}:${idx + 1}` });
  });
  return found;
}

test("tokenizer: quoted titles, escapes, concatenation, annotations", () => {
  assert.deepEqual(
    tokenize('wants item add "noise-cancelling headphones"', "t"),
    ["wants", "item", "add", "noise-cancelling headphones"],
  );
  assert.deepEqual(tokenize("wants item add 'travel mug'x", "t"), ["wants", "item", "add", "travel mugx"]);
  assert.deepEqual(tokenize('wants item add "a \\"b\\""', "t"), ["wants", "item", "add", 'a "b"']);
  assert.deepEqual(tokenize("wants item\\ list", "t"), ["wants", "item list"]);
  assert.throws(() => tokenize('wants item add "open', "t:1"));
});

test("every documented wants invocation runs verbatim with its expected exit", () => {
  function markdownFiles(dir) {return fs.readdirSync(path.join(REPO,dir),{withFileTypes:true}).flatMap(e=>e.isDirectory()?markdownFiles(path.join(dir,e.name)):e.name.endsWith('.md')?[path.join(dir,e.name)]:[]);}
  const files = ['SKILL.md',...markdownFiles('references')];
  let total = 0;
  for (const rel of files) {
    const examples = collectExamples(rel);
    total += examples.length;
    if (examples.length === 0) continue;
    const dir = makeTempDir("wants-examples-");
    const db = path.join(dir, "session.sqlite3");
    const purchaseFixture=fs.readFileSync(path.join(REPO,rel),'utf8').includes('<!-- fixture: purchase-docs -->');
    if(purchaseFixture) seedPurchaseExamples(db);
    for (const ex of examples) {
      const r = runCli(ex.args, { db, cwd: dir, ...(purchaseFixture?{env:purchaseExampleEnv(ex.args)}:{}) });
      assert.equal(r.status, ex.expected, `${ex.where}: ${ex.args.join(" ")} -> ${r.stdout} ${r.stderr}`);
      assert.ok(r.json && typeof r.json.ok === "boolean", `${ex.where}: stdout is one JSON object`);
      assert.equal(r.stderr, "", `${ex.where}: stderr empty`);
    }
    if (rel === "references/examples.md") {
      // Example 7: explicit relative --db targets the second store.
      const fresh = path.join(dir, "fresh-store.sqlite3");
      assert.ok(fs.existsSync(fresh), "fresh-store.sqlite3 created in example cwd");
      const freshList = runCli(["--db", "fresh-store.sqlite3", "item", "list", "--status", "all"], { db, cwd: dir });
      assert.equal(freshList.status, 0);
      const sessionList = runCli(["item", "list", "--status", "all"], { db, cwd: dir });
      assert.equal(freshList.json.data.items.length, sessionList.json.data.items.length);
      assert.ok(freshList.json.data.items.length >= 5, "imported items visible in second store");
    }
  }
  assert.ok(total >= 31, `expected >=31 documented invocations, exercised ${total}`);
});

test("cli.md documents every help command, every command flag, info counts, and every error code", () => {
  const help = runCli(["help"]);
  assert.equal(help.status, 0);
  const doc = fs.readFileSync(path.join(REPO, "references/cli.md"), "utf8");
  for (const cmd of help.json.data.commands) {
    assert.ok(doc.includes(cmd.name), `references/cli.md missing command ${cmd.name}`);
    for (const flag of cmd.flags) {
      assert.ok(doc.includes(`--${flag}`), `references/cli.md missing flag --${flag} (from ${cmd.name})`);
    }
  }
  const dir = makeTempDir("wants-info-doc-");
  const info = runCli(["info"], { db: path.join(dir, "info.sqlite3") });
  assert.equal(info.status, 0);
  for (const key of Object.keys(info.json.data.counts)) {
    assert.ok(doc.includes(key), `references/cli.md missing info count key ${key}`);
  }
  assert.ok(!/account\/Todero sync remain\s+deferred/i.test(doc), "references/cli.md must not claim Todero sync is deferred");
  const errorsSrc = fs.readFileSync(path.join(REPO, "src/errors.mjs"), "utf8");
  const codes = [...errorsSrc.matchAll(/^\s{2}(\w+): \d+,/gm)].map((m) => m[1]);
  assert.ok(codes.length >= 15);
  for (const code of codes) {
    assert.ok(doc.includes(code), `references/cli.md missing error code ${code}`);
  }
});
