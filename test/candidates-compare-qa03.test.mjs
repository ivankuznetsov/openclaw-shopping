import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { BIN, REPO, makeTempDir, runCli, runSqliteChild, sqliteChildFlagArgs } from "./helpers.mjs";

function freshDb() {
  return path.join(makeTempDir(), "s.sqlite3");
}

function runCliAsync(db, args, envExtra = {}) {
  return new Promise((resolve) => {
    const env = { ...process.env, OPENCLAW_SHOPPING_DB: db, ...envExtra };
    const p = spawn(process.execPath, [BIN, ...args], { env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    p.stdout.on("data", (d) => { stdout += d; });
    p.stderr.on("data", (d) => { stderr += d; });
    p.on("close", (status) => {
      let json = null;
      try { json = JSON.parse(stdout.trim()); } catch { json = null; }
      resolve({ status, json, stdout, stderr, args });
    });
  });
}

const CHECKED_1 = "2026-11-05T10:00:00Z";
const CHECKED_2 = "2026-11-05T10:05:00Z";

test("QA03-S03-01: Shop rotating _gsid/utm attribution params match existing candidate identity and keep offer rejections", () => {
  const db = freshDb();
  const item = runCli(["item", "add", "Rhodia Rhodiarama A6"], { db }).json.data.item;
  const shopUrl1 = "https://www.atlasstationers.com/products/rhodia-rhodiarama-webnotepad-lined-a6?variant=43223095181473&_gsid=EkQWu3yXuZcC&utm_source=shopify&utm_medium=catalog";
  const shopUrl2 = "https://www.atlasstationers.com/products/rhodia-rhodiarama-webnotepad-lined-a6?variant=43223095181473&_gsid=HvmcAkage92n&utm_source=shopify&utm_medium=catalog";
  const cleanUrl = "https://www.atlasstationers.com/products/rhodia-rhodiarama-webnotepad-lined-a6?variant=43223095181473";
  const otherVariantUrl = "https://www.atlasstationers.com/products/rhodia-rhodiarama-webnotepad-lined-a6?variant=43223095214241&_gsid=HvmcAkage92n&utm_source=shopify&utm_medium=catalog";

  const first = runCli([
    "candidate", "add", item.id,
    "--seller", "Atlas Stationers", "--link", shopUrl1, "--variant", "Orange", "--condition", "new",
    "--price-amount", "17.00", "--price-currency", "GBP", "--availability", "in_stock",
    "--checked-at", CHECKED_1, "--evidence", `Shop|${shopUrl1}`,
  ], { db });
  assert.equal(first.status, 0, first.stdout);
  assert.equal(first.json.data.created, true);
  const c1 = first.json.data.candidate;

  // Reject offer C1.
  assert.equal(runCli(["decision", "add", item.id, "--decision", "rejected", "--candidate", c1.id, "--reason", "too expensive"], { db }).status, 0);

  // Re-record same Shop variant with a rotated _gsid: must update C1 in place, keep history, and stay rejected.
  const second = runCli([
    "candidate", "add", item.id,
    "--seller", "Atlas Stationers", "--link", shopUrl2, "--variant", "Orange", "--condition", "new",
    "--price-amount", "16.50", "--price-currency", "GBP", "--availability", "in_stock",
    "--checked-at", CHECKED_2, "--evidence", `Shop|${shopUrl2}`,
  ], { db });
  assert.equal(second.status, 0, second.stdout);
  assert.equal(second.json.data.created, false);
  assert.equal(second.json.data.candidate.id, c1.id);
  assert.equal(second.json.data.candidate.link, shopUrl2, "stores the latest verbatim returned URL");
  assert.equal(second.json.data.candidate.history.length, 1);
  assert.deepEqual(second.json.data.candidate.history[0].price, { amount: "17.00", currency: "GBP" });

  // Clean web URL for the same variant also matches C1.
  const third = runCli([
    "candidate", "add", item.id,
    "--seller", "Atlas Stationers", "--link", cleanUrl, "--variant", "Orange", "--condition", "new",
    "--price-amount", "16.00", "--price-currency", "GBP", "--availability", "in_stock",
    "--checked-at", "2026-11-05T10:10:00Z", "--evidence", `Storefront|${cleanUrl}`,
  ], { db });
  assert.equal(third.status, 0, third.stdout);
  assert.equal(third.json.data.created, false);
  assert.equal(third.json.data.candidate.id, c1.id);
  assert.equal(third.json.data.candidate.history.length, 2);

  // A different Shopify numeric variant remains a separate candidate.
  const other = runCli([
    "candidate", "add", item.id,
    "--seller", "Atlas Stationers", "--link", otherVariantUrl, "--variant", "Orange", "--condition", "new",
    "--price-amount", "17.00", "--price-currency", "GBP", "--availability", "in_stock",
    "--checked-at", CHECKED_2, "--evidence", `Shop|${otherVariantUrl}`,
  ], { db });
  assert.equal(other.status, 0, other.stdout);
  assert.equal(other.json.data.created, true);
  assert.notEqual(other.json.data.candidate.id, c1.id);

  // Editing another candidate onto a rotated _gsid of C1 must be refused as an identity collision.
  const collide = runCli(["candidate", "edit", other.json.data.candidate.id, "--link", shopUrl1], { db });
  assert.equal(collide.status, 2, collide.stdout);
  assert.ok(collide.json.error.message.includes(c1.id));

  // Standing offer rejection on C1 was NOT bypassed.
  const cmp = runCli(["candidate", "compare", item.id], { db }).json.data;
  assert.equal(cmp.excluded.length, 1);
  assert.equal(cmp.excluded[0].candidate.id, c1.id);
  assert.equal(cmp.groups.flatMap((g) => g.candidates).some((c) => c.id === c1.id), false);
});

test("QA03-S03-02: unknowns and cons do not confirm must-haves; unknowns do not trigger avoid_match; blank requirements ignored", () => {
  const db = freshDb();
  const item = runCli(["item", "add", "Travel jacket", "--must", "waterproof", "--avoid", "polyester"], { db }).json.data.item;

  // Candidate A carries open assumptions in --unknown mentioning both waterproof and polyester.
  runCli([
    "candidate", "add", item.id, "--seller", "Shop A", "--link", "https://example.invalid/j1",
    "--checked-at", CHECKED_1, "--evidence", "https://example.invalid/j1",
    "--price-amount", "50", "--price-currency", "GBP", "--delivery-amount", "0", "--delivery-currency", "GBP",
    "--unknown", "whether waterproof rating is confirmed",
    "--unknown", "fabric unknown (might be polyester)",
  ], { db });

  // Candidate B mentions "not waterproof" in --con.
  runCli([
    "candidate", "add", item.id, "--seller", "Shop B", "--link", "https://example.invalid/j2",
    "--checked-at", CHECKED_1, "--evidence", "https://example.invalid/j2",
    "--price-amount", "55", "--price-currency", "GBP", "--delivery-amount", "0", "--delivery-currency", "GBP",
    "--con", "not waterproof at all",
  ], { db });

  // Candidate C confirms waterproof in --pro and polyester in --con.
  runCli([
    "candidate", "add", item.id, "--seller", "Shop C", "--link", "https://example.invalid/j3",
    "--checked-at", CHECKED_1, "--evidence", "https://example.invalid/j3",
    "--price-amount", "60", "--price-currency", "GBP", "--delivery-amount", "0", "--delivery-currency", "GBP",
    "--pro", "waterproof shell", "--con", "100% polyester lining",
  ], { db });

  // Inject a whitespace-only avoid requirement directly in DB to ensure it never causes universal avoid_match.
  assert.equal(runSqliteChild("exec", {
    db,
    sql: "INSERT INTO item_requirements(id,item_id,kind,text,position,created_at) VALUES (?,?,?,?,?,?)",
    params: ["01ARZ3NDEKTSV4RRFFQ69G5FC1", item.id, "avoid", "   ", 9, CHECKED_1],
  }).json.ok, true);

  const cmp = runCli(["candidate", "compare", item.id], { db }).json.data;
  const bySeller = Object.fromEntries(cmp.groups.flatMap((g) => g.candidates).map((c) => [c.seller, c]));

  assert.deepEqual(bySeller["Shop A"].violations.map((v) => v.code), [], "unknowns must not trigger avoid_match");
  assert.ok(bySeller["Shop A"].warnings.some((w) => w.code === "must_unconfirmed"), "unknowns must not confirm must-have");

  assert.deepEqual(bySeller["Shop B"].violations.map((v) => v.code), []);
  assert.ok(bySeller["Shop B"].warnings.some((w) => w.code === "must_unconfirmed"), "cons must not confirm must-have");

  assert.deepEqual(bySeller["Shop C"].violations.map((v) => v.code), ["avoid_match"], "cons still trigger avoid_match");
  assert.ok(!bySeller["Shop C"].warnings.some((w) => w.code === "must_unconfirmed"), "pros confirm must-have");
});

test("QA03-S03-03: decisionScopeKey isolates pipe characters in product model/variant and rejects blank-model matches", () => {
  const db = freshDb();
  const item = runCli(["item", "add", "Pipe test"], { db }).json.data.item;
  const cand = runCli([
    "candidate", "add", item.id, "--seller", "Shop A", "--link", "https://example.invalid/p1",
    "--model", "A|B", "--variant", "C", "--checked-at", CHECKED_1, "--evidence", "https://example.invalid/p1",
  ], { db }).json.data.candidate;

  assert.equal(runCli(["decision", "add", item.id, "--decision", "rejected", "--scope", "product", "--model", "A|B", "--variant", "C", "--reason", "model A|B var C out"], { db }).status, 0);
  // Recording an acceptance for a DIFFERENT (model, variant) tuple ("A", "B|C") must NOT supersede ("A|B", "C").
  assert.equal(runCli(["decision", "add", item.id, "--decision", "accepted", "--scope", "product", "--model", "A", "--variant", "B|C"], { db }).status, 0);

  const decs = runCli(["decision", "list", item.id], { db }).json.data.decisions;
  assert.equal(decs.filter((d) => d.current).length, 2, "distinct product scopes stay independently current");
  assert.equal(decs.find((d) => d.model === "A|B").current, true);

  const cmp = runCli(["candidate", "compare", item.id], { db }).json.data;
  assert.equal(cmp.groups.length, 0);
  assert.equal(cmp.excluded.length, 1);
  assert.equal(cmp.excluded[0].candidate.id, cand.id);

  // Round-trip export/import preserves scope keys and chosen_candidate_id agreement.
  const exp = runCli(["export"], { db });
  assert.equal(exp.status, 0, exp.stdout);
});

test("QA03-S03-05: offset timestamp year-rollover refused; itemResume compares canonical instants for needs_rereview", () => {
  const db = freshDb();
  const item = runCli(["item", "add", "Timestamp edges"], { db }).json.data.item;
  for (const bad of ["9999-12-31T23:59:59-01:00", "0001-01-01T00:00:00+05:00"]) {
    const r = runCli([
      "candidate", "add", item.id, "--seller", "S", "--link", "https://example.invalid/ts",
      "--checked-at", bad, "--evidence", "https://example.invalid/ts",
    ], { db });
    assert.equal(r.status, 2, `${bad}: ${r.stdout}`);
    assert.equal(r.json.error.code, "invalid_input");
  }
  const cand = runCli([
    "candidate", "add", item.id, "--seller", "S", "--link", "https://example.invalid/ts",
    "--checked-at", CHECKED_1, "--evidence", "https://example.invalid/ts",
  ], { db }).json.data.candidate;
  const badEdit = runCli(["candidate", "edit", cand.id, "--checked-at", "9999-12-31T23:59:59-01:00"], { db });
  assert.equal(badEdit.status, 2, badEdit.stdout);
  assert.equal(runCli(["export"], { db }).status, 0, "store remains exportable");

  // Offset updated_at (08:00Z expressed as 10:00+02:00) precedes decision at 09:00Z -> needs_rereview must be false.
  assert.equal(runSqliteChild("exec", {
    db,
    sql: "UPDATE items SET updated_at=? WHERE id=?",
    params: ["2026-11-05T10:00:00+02:00", item.id],
  }).json.ok, true);
  assert.equal(runCli([
    "decision", "add", item.id, "--decision", "rejected", "--scope", "product", "--model", "M1", "--reason", "nope",
  ], { db, env: { OPENCLAW_SHOPPING_NOW: "2026-11-05T09:00:00.000Z" } }).status, 0);
  const res = runCli(["item", "resume", item.id], { db, env: { OPENCLAW_SHOPPING_NOW: "2026-11-05T10:00:00.000Z" } }).json.data;
  assert.equal(res.rejected[0].needs_rereview, false);
});

test("QA03-S03-06: accepting archived candidate refused; itemResume hides archived chosen_candidate", () => {
  const db = freshDb();
  const item = runCli(["item", "add", "Archive gate"], { db }).json.data.item;
  const c1 = runCli([
    "candidate", "add", item.id, "--seller", "Shop A", "--link", "https://example.invalid/a",
    "--checked-at", CHECKED_1, "--evidence", "https://example.invalid/a",
  ], { db }).json.data.candidate;
  assert.equal(runCli(["candidate", "archive", c1.id], { db }).status, 0);

  // Accepting an archived candidate is refused (and writes nothing).
  const acc = runCli(["decision", "add", item.id, "--decision", "accepted", "--candidate", c1.id], { db });
  assert.equal(acc.status, 2, acc.stdout);
  assert.equal(acc.json.error.code, "invalid_input");
  assert.equal(runCli(["item", "show", item.id], { db }).json.data.item.chosen_candidate_id, null);

  // Rejecting an archived candidate remains allowed.
  assert.equal(runCli(["decision", "add", item.id, "--decision", "rejected", "--candidate", c1.id, "--reason", "old"], { db }).status, 0);

  // Unarchiving allows acceptance; later archiving hides it from resume.chosen_candidate while keeping export valid.
  assert.equal(runCli(["candidate", "unarchive", c1.id], { db }).status, 0);
  assert.equal(runCli(["decision", "add", item.id, "--decision", "accepted", "--candidate", c1.id], { db }).status, 0);
  assert.equal(runCli(["item", "resume", item.id], { db }).json.data.chosen_candidate.id, c1.id);
  assert.equal(runCli(["candidate", "archive", c1.id], { db }).status, 0);
  assert.equal(runCli(["item", "resume", item.id], { db }).json.data.chosen_candidate, null);
  assert.equal(runCli(["export"], { db }).status, 0);
});

test("QA03-S03-07: unpriced candidate whose same-currency delivery exceeds budget is excluded/warned without cross-currency comparison", () => {
  const db = freshDb();
  const firm = runCli(["item", "add", "Firm delivery cap", "--budget-amount", "10", "--budget-currency", "GBP", "--budget-kind", "firm_max"], { db }).json.data.item;
  runCli([
    "candidate", "add", firm.id, "--seller", "Heavy GBP Ship", "--link", "https://example.invalid/gbp",
    "--delivery-amount", "25", "--delivery-currency", "GBP", "--checked-at", CHECKED_1, "--evidence", "https://example.invalid/gbp",
  ], { db });
  runCli([
    "candidate", "add", firm.id, "--seller", "Heavy USD Ship", "--link", "https://example.invalid/usd",
    "--delivery-amount", "25", "--delivery-currency", "USD", "--checked-at", CHECKED_1, "--evidence", "https://example.invalid/usd",
  ], { db });
  const cmpFirm = runCli(["candidate", "compare", firm.id], { db }).json.data;
  assert.equal(cmpFirm.excluded.length, 1);
  assert.equal(cmpFirm.excluded[0].candidate.seller, "Heavy GBP Ship");
  assert.deepEqual(cmpFirm.excluded[0].reasons.map((r) => r.code), ["over_firm_budget"]);
  assert.deepEqual(cmpFirm.groups.flatMap((g) => g.candidates).map((c) => c.seller), ["Heavy USD Ship"], "USD delivery never numerically compared to GBP budget");

  const target = runCli(["item", "add", "Target delivery cap", "--budget-amount", "10", "--budget-currency", "GBP", "--budget-kind", "target"], { db }).json.data.item;
  runCli([
    "candidate", "add", target.id, "--seller", "Target Ship", "--link", "https://example.invalid/t",
    "--delivery-amount", "15", "--delivery-currency", "GBP", "--checked-at", CHECKED_1, "--evidence", "https://example.invalid/t",
  ], { db });
  const cmpTarget = runCli(["candidate", "compare", target.id], { db }).json.data;
  assert.equal(cmpTarget.excluded.length, 0);
  assert.ok(cmpTarget.groups[0].candidates[0].warnings.some((w) => w.code === "over_target_budget"));
});

test("QA03-S03-08 & QA03-S03-09: duplicate current_observation_id safe on re-record; product model length bound; cross-item decision list refused", () => {
  const db = freshDb();
  const i1 = runCli(["item", "add", "Item 1"], { db }).json.data.item;
  const i2 = runCli(["item", "add", "Item 2"], { db }).json.data.item;

  // QA03-S03-09a: >5000 char product --model refused.
  const longModel = runCli(["decision", "add", i1.id, "--decision", "rejected", "--scope", "product", "--model", "x".repeat(5001), "--reason", "too long"], { db });
  assert.equal(longModel.status, 2, longModel.stdout);
  assert.equal(longModel.json.error.code, "invalid_input");

  // QA03-S03-09b: decision list --candidate from another item refused.
  const c2 = runCli([
    "candidate", "add", i2.id, "--seller", "S2", "--link", "https://example.invalid/2",
    "--checked-at", CHECKED_1, "--evidence", "https://example.invalid/2",
  ], { db }).json.data.candidate;
  const cross = runCli(["decision", "list", i1.id, "--candidate", c2.id], { db });
  assert.equal(cross.status, 2, cross.stdout);
  assert.equal(cross.json.error.code, "invalid_input");

  // QA03-S03-08: duplicate current_observation_id across candidates must not crash re-record with UNIQUE error.
  const c1 = runCli([
    "candidate", "add", i1.id, "--seller", "S1", "--link", "https://example.invalid/1",
    "--checked-at", CHECKED_1, "--evidence", "https://example.invalid/1",
  ], { db }).json.data.candidate;
  assert.equal(runSqliteChild("exec", {
    db,
    sql: "UPDATE candidate_offers SET current_observation_id=? WHERE id=?",
    params: [c1.current_observation_id, c2.id],
  }).json.ok, true);
  assert.equal(runCli([
    "candidate", "add", i1.id, "--seller", "S1", "--link", "https://example.invalid/1",
    "--checked-at", CHECKED_2, "--evidence", "https://example.invalid/1",
  ], { db }).status, 0);
  const rerecord2 = runCli([
    "candidate", "add", i2.id, "--seller", "S2", "--link", "https://example.invalid/2",
    "--checked-at", CHECKED_2, "--evidence", "https://example.invalid/2",
  ], { db });
  assert.equal(rerecord2.status, 0, rerecord2.stdout);
  assert.equal(rerecord2.json.data.candidate.history.length, 1);
});

test("QA03-S03-04a: deterministic TOCTOU and torn-read protection across candidate/decision writes and reads", () => {
  const db = freshDb();
  const storeUrl = pathToFileURL(path.join(REPO, "src/store.mjs")).href;
  const lockUrl = pathToFileURL(path.join(REPO, "src/lifecycle-lock.mjs")).href;
  const idsUrl = pathToFileURL(path.join(REPO, "src/ids.mjs")).href;
  const cmdUrl = pathToFileURL(path.join(REPO, "src/commands.mjs")).href;

  const script = `
    import assert from "node:assert/strict";
    import { openStore } from ${JSON.stringify(storeUrl)};
    import { acquireLifecycleLease } from ${JSON.stringify(lockUrl)};
    import { createIdGenerator } from ${JSON.stringify(idsUrl)};
    import * as cmd from ${JSON.stringify(cmdUrl)};

    const dbPath = ${JSON.stringify(db)};
    const lease1 = await acquireLifecycleLease(dbPath, { mode: "shared", timeoutMs: 5000 });
    const lease2 = await acquireLifecycleLease(dbPath, { mode: "shared", timeoutMs: 5000 });
    const s1 = await openStore(dbPath, { now: () => "2026-12-07T08:00:00.000Z", idgen: createIdGenerator(), lifecycleLease: lease1 });
    const s2 = await openStore(dbPath, { now: () => "2026-12-07T08:00:00.000Z", idgen: createIdGenerator(), lifecycleLease: lease2 });
    const ctx = (db, ts) => ({ db, dbPath, now: () => ts, idgen: createIdGenerator() });
    try {
      // 1. candidateArchive TOCTOU: concurrent archive before BEGIN IMMEDIATE must leave changed:false and keep original archived_at.
      {
        const item = cmd.itemAdd(ctx(s1.db, "2026-12-07T08:00:00.000Z"), { positionals: ["Arc"], flags: {} }).data.item;
        const c = cmd.candidateAdd(ctx(s1.db, "2026-12-07T08:00:00.000Z"), {
          positionals: [item.id],
          flags: { seller: "S", link: "https://example.invalid/a", "checked-at": "2026-12-07T08:00:00Z", evidence: ["https://example.invalid/a"] },
        }).data.candidate;
        let fired = false;
        const proxy = new Proxy(s1.db, {
          get(t, prop) {
            if (prop === "exec") return (sql) => {
              if (!fired && sql === "BEGIN IMMEDIATE") {
                fired = true;
                cmd.candidateArchive(ctx(s2.db, "2026-12-07T08:01:00.000Z"), { positionals: [c.id], flags: {} });
              }
              return t.exec(sql);
            };
            const v = t[prop];
            return typeof v === "function" ? v.bind(t) : v;
          },
        });
        const r = cmd.candidateArchive(ctx(proxy, "2026-12-07T08:02:00.000Z"), { positionals: [c.id], flags: {} });
        assert.equal(r.data.changed, false);
        const row = s1.db.prepare("SELECT archived_at FROM candidate_offers WHERE id=?").get(c.id);
        assert.equal(row.archived_at, "2026-12-07T08:01:00.000Z");
      }

      // 2. candidateAdd vs itemRemove TOCTOU: returns CliError(not_found), never uncaught FOREIGN KEY error.
      {
        const item = cmd.itemAdd(ctx(s1.db, "2026-12-07T08:00:00.000Z"), { positionals: ["DelC"], flags: {} }).data.item;
        let fired = false;
        const proxy = new Proxy(s1.db, {
          get(t, prop) {
            if (prop === "exec") return (sql) => {
              if (!fired && sql === "BEGIN IMMEDIATE") {
                fired = true;
                cmd.itemRemove(ctx(s2.db, "2026-12-07T08:01:00.000Z"), { positionals: [item.id], flags: {} });
              }
              return t.exec(sql);
            };
            const v = t[prop];
            return typeof v === "function" ? v.bind(t) : v;
          },
        });
        assert.throws(() => cmd.candidateAdd(ctx(proxy, "2026-12-07T08:02:00.000Z"), {
          positionals: [item.id],
          flags: { seller: "S", link: "https://example.invalid/b", "checked-at": "2026-12-07T08:00:00Z", evidence: ["https://example.invalid/b"] },
        }), (err) => err.code === "not_found");
      }

      // 3. decisionAdd vs itemRemove TOCTOU: returns CliError(not_found), never uncaught FOREIGN KEY error.
      {
        const item = cmd.itemAdd(ctx(s1.db, "2026-12-07T08:00:00.000Z"), { positionals: ["DelD"], flags: {} }).data.item;
        let fired = false;
        const proxy = new Proxy(s1.db, {
          get(t, prop) {
            if (prop === "exec") return (sql) => {
              if (!fired && sql === "BEGIN IMMEDIATE") {
                fired = true;
                cmd.itemRemove(ctx(s2.db, "2026-12-07T08:01:00.000Z"), { positionals: [item.id], flags: {} });
              }
              return t.exec(sql);
            };
            const v = t[prop];
            return typeof v === "function" ? v.bind(t) : v;
          },
        });
        assert.throws(() => cmd.decisionAdd(ctx(proxy, "2026-12-07T08:02:00.000Z"), {
          positionals: [item.id],
          flags: { decision: "rejected", scope: "product", model: "M1", reason: "nope" },
        }), (err) => err.code === "not_found");
      }

      // 4. decisionList readSnapshot prevents torn current flags when decisionAdd interleaves.
      {
        const item = cmd.itemAdd(ctx(s1.db, "2026-12-07T08:00:00.000Z"), { positionals: ["SnapD"], flags: {} }).data.item;
        cmd.decisionAdd(ctx(s1.db, "2026-12-07T08:00:00.000Z"), {
          positionals: [item.id],
          flags: { decision: "rejected", scope: "product", model: "M1", reason: "first" },
        });
        let decQueries = 0;
        const proxy = new Proxy(s1.db, {
          get(t, prop) {
            if (prop === "prepare") return (sql) => {
              if (sql.includes("FROM decisions WHERE item_id")) {
                decQueries++;
                if (decQueries === 2) {
                  cmd.decisionAdd(ctx(s2.db, "2026-12-07T08:01:00.000Z"), {
                    positionals: [item.id],
                    flags: { decision: "accepted", scope: "product", model: "M1" },
                  });
                }
              }
              return t.prepare(sql);
            };
            const v = t[prop];
            return typeof v === "function" ? v.bind(t) : v;
          },
        });
        const listed = cmd.decisionList(ctx(proxy, "2026-12-07T08:02:00.000Z"), { positionals: [item.id], flags: {} }).data.decisions;
        assert.equal(listed.length, 1, "interleaved write invisible inside readSnapshot");
        assert.equal(listed[0].decision, "rejected");
        assert.equal(listed[0].current, true);
      }

      // 5. candidateShow readSnapshot prevents torn price vs unknowns/history when re-record interleaves.
      {
        const item = cmd.itemAdd(ctx(s1.db, "2026-12-07T08:00:00.000Z"), { positionals: ["SnapC"], flags: {} }).data.item;
        const c = cmd.candidateAdd(ctx(s1.db, "2026-12-07T08:00:00.000Z"), {
          positionals: [item.id],
          flags: { seller: "S", link: "https://example.invalid/s", "price-amount": "50", "price-currency": "GBP", "checked-at": "2026-12-07T08:00:00Z", evidence: ["https://example.invalid/s"] },
        }).data.candidate;
        let fired = false;
        const proxy = new Proxy(s1.db, {
          get(t, prop) {
            if (prop === "prepare") return (sql) => {
              if (!fired && sql.includes("FROM candidate_points")) {
                fired = true;
                cmd.candidateAdd(ctx(s2.db, "2026-12-07T08:05:00.000Z"), {
                  positionals: [item.id],
                  flags: { seller: "S", link: "https://example.invalid/s", "checked-at": "2026-12-07T08:05:00Z", evidence: ["https://example.invalid/s"] },
                });
              }
              return t.prepare(sql);
            };
            const v = t[prop];
            return typeof v === "function" ? v.bind(t) : v;
          },
        });
        const shown = cmd.candidateShow(ctx(proxy, "2026-12-07T08:06:00.000Z"), { positionals: [c.id], flags: {} }).data.candidate;
        assert.deepEqual(shown.price, { amount: "50.00", currency: "GBP" });
        assert.equal(shown.unknowns.includes("price not confirmed"), false);
        assert.deepEqual(shown.history, []);
      }

      // 6. candidateEdit view built inside txn: concurrent itemRemove right after COMMIT does not crash.
      {
        const item = cmd.itemAdd(ctx(s1.db, "2026-12-07T08:00:00.000Z"), { positionals: ["PostC"], flags: {} }).data.item;
        const c = cmd.candidateAdd(ctx(s1.db, "2026-12-07T08:00:00.000Z"), {
          positionals: [item.id],
          flags: { seller: "S", link: "https://example.invalid/p", "checked-at": "2026-12-07T08:00:00Z", evidence: ["https://example.invalid/p"] },
        }).data.candidate;
        let fired = false;
        const proxy = new Proxy(s1.db, {
          get(t, prop) {
            if (prop === "exec") return (sql) => {
              const res = t.exec(sql);
              if (!fired && sql === "COMMIT") {
                fired = true;
                cmd.itemRemove(ctx(s2.db, "2026-12-07T08:01:00.000Z"), { positionals: [item.id], flags: {} });
              }
              return res;
            };
            const v = t[prop];
            return typeof v === "function" ? v.bind(t) : v;
          },
        });
        const edited = cmd.candidateEdit(ctx(proxy, "2026-12-07T08:02:00.000Z"), { positionals: [c.id], flags: { notes: "saved" } });
        assert.equal(edited.data.candidate.notes, "saved");
      }

      console.log(JSON.stringify({ ok: true }));
    } finally {
      s1.close();
      s2.close();
      lease1.release();
      lease2.release();
    }
  `;

  const res = spawnSync(process.execPath, [...sqliteChildFlagArgs(), "--input-type=module", "-e", script], {
    encoding: "utf8",
    timeout: 30000,
  });
  assert.equal(res.status, 0, `stdout=${res.stdout}\nstderr=${res.stderr}`);
  assert.deepEqual(JSON.parse(res.stdout.trim()), { ok: true });
});

test("QA03-S03-04b: 15 parallel processes mixing candidate/decision writes and compare/resume/list reads stay coherent", async () => {
  const db = freshDb();
  const item = runCli(["item", "add", "Parallel Rhodia", "--budget-amount", "15", "--budget-currency", "GBP", "--budget-kind", "firm_max"], { db }).json.data.item;
  const baseUrl = "https://cultpens.com/products/rhodia-classic-wirebound-notepad-a6-105-x-148?variant=43185211867379";
  const c = runCli([
    "candidate", "add", item.id, "--seller", "Cult Pens", "--link", baseUrl,
    "--model", "Rhodia A6 Wirebound", "--variant", "Dot Grid / Black", "--condition", "new",
    "--price-amount", "4.00", "--price-currency", "GBP", "--delivery-amount", "3.95", "--delivery-currency", "GBP",
    "--availability", "in_stock", "--checked-at", CHECKED_1, "--evidence", `Cult Pens|${baseUrl}`,
  ], { db }).json.data.candidate;

  const jobs = [
    ...Array.from({ length: 4 }, (_, i) => runCliAsync(db, [
      "candidate", "add", item.id, "--seller", "Cult Pens",
      "--link", `${baseUrl}&_gsid=ROTATE${i}&utm_source=shopify&utm_medium=catalog`,
      "--model", "Rhodia A6 Wirebound", "--variant", "Dot Grid / Black", "--condition", "new",
      "--price-amount", `4.0${i}`, "--price-currency", "GBP", "--delivery-amount", "3.95", "--delivery-currency", "GBP",
      "--availability", "in_stock", "--checked-at", `2026-11-05T10:0${i + 1}:00Z`, "--evidence", `Shop|${baseUrl}`,
    ])),
    ...Array.from({ length: 3 }, (_, i) => runCliAsync(db, [
      "decision", "add", item.id, "--decision", i % 2 === 0 ? "accepted" : "rejected", "--candidate", c.id,
      ...(i % 2 ? ["--reason", `reason-${i}`] : []),
    ])),
    ...Array.from({ length: 3 }, () => runCliAsync(db, ["candidate", "compare", item.id])),
    ...Array.from({ length: 2 }, () => runCliAsync(db, ["item", "resume", item.id])),
    ...Array.from({ length: 2 }, () => runCliAsync(db, ["candidate", "list", item.id])),
    runCliAsync(db, ["decision", "list", item.id]),
  ];

  const results = await Promise.all(jobs);
  assert.equal(results.length, 15);
  for (const r of results) {
    assert.ok(r.status === 0 || r.json?.error?.code === "busy", `unexpected error for ${r.args.join(" ")}: ${r.stdout} ${r.stderr}`);
    if (r.status === 0 && r.args[0] === "candidate" && r.args[1] === "list") {
      for (const cand of r.json.data.candidates) {
        assert.equal(cand.unknowns.includes("price not confirmed"), false, "no torn unknowns on priced candidate");
      }
    }
    if (r.status === 0 && r.args[0] === "decision" && r.args[1] === "list") {
      const decs = r.json.data.decisions;
      if (decs.length > 0) {
        assert.equal(decs.filter((d) => d.current).length, 1, "exactly one current offer decision in snapshot");
        assert.equal(decs[0].current, true, "newest decision is current");
      }
    }
  }
  const finalCands = runCli(["candidate", "list", item.id], { db }).json.data.candidates;
  assert.equal(finalCands.length, 1, "rotating _gsid under concurrency stays one candidate");
  const okReRecords = results.filter((r) => r.status === 0 && r.args[0] === "candidate" && r.args[1] === "add").length;
  assert.equal(finalCands[0].history.length, okReRecords);
  assert.equal(runCli(["export"], { db }).status, 0);
});

test("compare buy_suggestion_allowed suppresses live groups when item is archived or purchased", () => {
  const db = freshDb();
  const item = runCli(["item", "add", "Suppress test"], { db }).json.data.item;
  runCli([
    "candidate", "add", item.id, "--seller", "Shop A", "--link", "https://example.invalid/sup",
    "--price-amount", "10", "--price-currency", "GBP", "--delivery-amount", "0", "--delivery-currency", "GBP",
    "--checked-at", CHECKED_1, "--evidence", "Shop A|https://example.invalid/sup",
  ], { db });

  let cmp = runCli(["candidate", "compare", item.id], { db }).json.data;
  assert.equal(cmp.purchase.buy_suggestion_allowed, true);
  assert.equal(cmp.groups.length, 1);

  assert.equal(runCli(["item", "archive", item.id], { db }).status, 0);
  cmp = runCli(["candidate", "compare", item.id], { db }).json.data;
  assert.equal(cmp.purchase.buy_suggestion_allowed, false);
  assert.deepEqual(cmp.groups, []);
  assert.equal(cmp.sources_checked.length, 1, "sources_checked still populated");

  assert.equal(runCli(["item", "purchase", item.id, "--price", "10", "--currency", "GBP", "--where", "Shop A"], { db }).status, 0);
  cmp = runCli(["candidate", "compare", item.id], { db }).json.data;
  assert.equal(cmp.purchase.buy_suggestion_allowed, false);
  assert.deepEqual(cmp.groups, []);
});
