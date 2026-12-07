import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { makeTempDir, runCli } from "./helpers.mjs";

function freshDb() {
  return path.join(makeTempDir(), "s.sqlite3");
}

test("ambiguity: mutation changes nothing, candidates carry ULIDs, ULID succeeds", () => {
  const db = freshDb();
  runCli(["item", "add", "wireless headphones"], { db });
  runCli(["item", "add", "studio headphones"], { db });
  const r = runCli(["item", "archive", "headphones"], { db });
  assert.equal(r.status, 4, r.stdout);
  assert.equal(r.json.error.code, "ambiguous");
  assert.equal(r.json.error.details.candidates.length, 2);
  for (const c of r.json.error.details.candidates) assert.equal(c.id.length, 26);
  const all = runCli(["item", "list", "--status", "all"], { db }).json.data.items;
  assert.ok(all.every((i) => i.status === "active"));
  const byId = runCli(["item", "archive", r.json.error.details.candidates[0].id], { db });
  assert.equal(byId.status, 0);
});

test("exact title beats substring (Mug vs Travel mug)", () => {
  const db = freshDb();
  runCli(["item", "add", "Mug"], { db });
  runCli(["item", "add", "Travel mug"], { db });
  const r = runCli(["item", "show", "mug"], { db });
  assert.equal(r.status, 0, r.stdout);
  assert.equal(r.json.data.item.title, "Mug");
});

test("single combined substring tier: title and model matches are ambiguous together (F7)", () => {
  const db = freshDb();
  runCli(["item", "add", "ultrasonic cleaner"], { db });
  runCli(["item", "add", "toothbrush", "--model", "SonicPro 9000"], { db });
  const r = runCli(["item", "show", "sonic"], { db });
  assert.equal(r.status, 4, r.stdout);
  const candidates = r.json.error.details.candidates.map((c) => c.title).sort();
  assert.deepEqual(candidates, ["toothbrush", "ultrasonic cleaner"]);
});

test("ULID-shaped unknown ref is not_found not a text match; plain unknown too", () => {
  const db = freshDb();
  runCli(["item", "add", "01ARZ3NDEKTSV4RRFFQ69G5FAV poster"], { db });
  const r = runCli(["item", "show", "01ARZ3NDEKTSV4RRFFQ69G5FAV"], { db });
  assert.equal(r.status, 3, r.stdout);
  const r2 = runCli(["item", "show", "nonexistent-thing"], { db });
  assert.equal(r2.status, 3);
  assert.deepEqual(r2.json.error.details.candidates, []);
});

test("find: all matches with filters, % literal, empty is ok true", () => {
  const db = freshDb();
  runCli(["item", "add", "100% cotton shirt"], { db });
  runCli(["item", "add", "cotton socks"], { db });
  runCli(["item", "purchase", "cotton socks"], { db });
  const all = runCli(["item", "find", "cotton", "--status", "all"], { db });
  assert.equal(all.json.data.items.length, 2);
  const activeOnly = runCli(["item", "find", "cotton", "--status", "active"], { db });
  assert.equal(activeOnly.json.data.items.length, 1);
  const pct = runCli(["item", "find", "100%", "--status", "all"], { db });
  assert.equal(pct.json.data.items.length, 1);
  assert.equal(pct.json.data.items[0].title, "100% cotton shirt");
  const none = runCli(["item", "find", "zzz-no-match"], { db });
  assert.equal(none.status, 0);
  assert.deepEqual(none.json.data.items, []);
});

test("duplicates: same link warns, different model no warning, purchased no warning, title-only no warning", () => {
  const db = freshDb();
  runCli(["item", "add", "camera", "--link", "https://example.invalid/cam"], { db });
  const dupLink = runCli(["item", "add", "camera again", "--link", "https://example.invalid/cam"], { db });
  assert.equal(dupLink.status, 0);
  assert.equal(dupLink.json.warnings[0].code, "possible_duplicate");
  assert.ok(dupLink.json.warnings[0].candidates.length >= 1);

  runCli(["item", "add", "phone", "--model", "A1"], { db });
  const diffModel = runCli(["item", "add", "phone", "--model", "B2"], { db });
  assert.equal(diffModel.json.warnings, undefined);
  const sameModel = runCli(["item", "add", "phone", "--model", "a1"], { db });
  assert.equal(sameModel.json.warnings[0].code, "possible_duplicate");

  runCli(["item", "add", "socks", "--model", "S1", "--link", "https://example.invalid/socks"], { db });
  runCli(["item", "purchase", "socks"], { db });
  const rebuy = runCli(["item", "add", "socks", "--model", "S1", "--link", "https://example.invalid/socks"], { db });
  // The purchased original must not itself be a warning candidate; the new active socks may match nothing active.
  const candidateTitles = (rebuy.json.warnings || []).flatMap((w) => w.candidates.map((c) => c.id));
  const purchased = runCli(["item", "list", "--status", "purchased"], { db }).json.data.items.find((i) => i.title === "socks");
  assert.ok(!candidateTitles.includes(purchased.id));

  runCli(["item", "add", "generic title"], { db });
  const titleOnly = runCli(["item", "add", "generic title"], { db });
  assert.equal(titleOnly.json.warnings, undefined);
});

function seedListItemCandidate(db) {
  let list;
  for (let i = 0; i < 5; i++) {
    const r = runCli(["list", "create", `SeedList${i}`], { db });
    assert.equal(r.status, 0, r.stdout);
    const created = r.json.data.list;
    if (created.id !== created.id.toLowerCase()) {
      list = created;
      break;
    }
  }
  if (!list) assert.fail("could not seed an id containing a letter");
  let item;
  for (let i = 0; i < 5; i++) {
    const r = runCli(["item", "add", `seed widget ${i}`, "--list", list.id], { db });
    assert.equal(r.status, 0, r.stdout);
    const created = r.json.data.item;
    if (created.id !== created.id.toLowerCase()) {
      item = created;
      break;
    }
  }
  if (!item) assert.fail("could not seed an id containing a letter");
  let candidate;
  for (let i = 0; i < 5; i++) {
    const r = runCli([
      "candidate", "add", item.id,
      "--seller", `Shop ${i}`, "--link", `https://example.invalid/a${i}`,
      "--checked-at", "2026-11-05T10:00:00Z", "--evidence", "https://example.invalid/a",
    ], { db });
    assert.equal(r.status, 0, r.stdout);
    const created = r.json.data.candidate;
    if (created.id !== created.id.toLowerCase()) {
      candidate = created;
      break;
    }
  }
  if (!candidate) assert.fail("could not seed an id containing a letter");
  return { list, item, candidate };
}

test("lowercase ULID resolves list, item, and candidate offer", () => {
  const db = freshDb();
  const { list, item, candidate } = seedListItemCandidate(db);
  const renamed = runCli(["list", "rename", list.id.toLowerCase(), "--name", "RenamedList"], { db });
  assert.equal(renamed.status, 0, renamed.stdout);
  assert.equal(renamed.json.data.list.id, list.id);
  const shownItem = runCli(["item", "show", item.id.toLowerCase()], { db });
  assert.equal(shownItem.status, 0, shownItem.stdout);
  assert.equal(shownItem.json.data.item.id, item.id);
  const shownCandidate = runCli(["candidate", "show", candidate.id.toLowerCase()], { db });
  assert.equal(shownCandidate.status, 0, shownCandidate.stdout);
  assert.equal(shownCandidate.json.data.candidate.id, candidate.id);
});

test("imported lowercase-stored ULIDs resolve by exact lowercase ref", () => {
  const dir = makeTempDir();
  const db = path.join(dir, "s.sqlite3");
  const { list, item, candidate } = seedListItemCandidate(db);
  const outFile = path.join(dir, "export.json");
  const exp = runCli(["export", "--out", outFile], { db });
  assert.equal(exp.status, 0, exp.stdout);
  let text = fs.readFileSync(outFile, "utf8");
  for (const id of [list.id, item.id, candidate.id]) {
    text = text.split(id).join(id.toLowerCase());
  }
  const lowerFile = path.join(dir, "lower.json");
  fs.writeFileSync(lowerFile, text);
  const target = path.join(dir, "target.sqlite3");
  const imp = runCli(["import", lowerFile], { db: target });
  assert.equal(imp.status, 0, imp.stdout);
  const renamed = runCli(["list", "rename", list.id.toLowerCase(), "--name", "LowerList"], { db: target });
  assert.equal(renamed.status, 0, renamed.stdout);
  assert.equal(renamed.json.data.list.id, list.id.toLowerCase());
  const shownItem = runCli(["item", "show", item.id.toLowerCase()], { db: target });
  assert.equal(shownItem.status, 0, shownItem.stdout);
  assert.equal(shownItem.json.data.item.id, item.id.toLowerCase());
  const shownCandidate = runCli(["candidate", "show", candidate.id.toLowerCase()], { db: target });
  assert.equal(shownCandidate.status, 0, shownCandidate.stdout);
  assert.equal(shownCandidate.json.data.candidate.id, candidate.id.toLowerCase());
});

test("ULID misses keep caller-specific errors", () => {
  const db = freshDb();
  runCli(["item", "add", "something"], { db });
  for (const ref of ["01ARZ3NDEKTSV4RRFFQ69G5FAV", "01arz3ndektsv4rrffq69g5fav"]) {
    const itemR = runCli(["item", "show", ref], { db });
    assert.equal(itemR.status, 3, itemR.stdout);
    assert.equal(itemR.json.error.code, "not_found");
    assert.deepEqual(itemR.json.error.details.candidates, []);
    const candR = runCli(["candidate", "show", ref], { db });
    assert.equal(candR.status, 3, candR.stdout);
    assert.equal(candR.json.error.message, `candidate not found: ${ref}`);
    assert.equal(candR.json.error.details, undefined);
    const listR = runCli(["list", "rename", ref, "--name", "X"], { db });
    assert.equal(listR.status, 3, listR.stdout);
    assert.equal(listR.json.error.message, `list not found: ${ref}`);
    assert.equal(listR.json.error.details, undefined);
  }
});

test("non-ULID candidate ref is not_found without details", () => {
  const db = freshDb();
  const r = runCli(["candidate", "show", "nonsense-ref"], { db });
  assert.equal(r.status, 3, r.stdout);
  assert.equal(r.json.error.message, "candidate not found: nonsense-ref");
  assert.equal(r.json.error.details, undefined);
});
