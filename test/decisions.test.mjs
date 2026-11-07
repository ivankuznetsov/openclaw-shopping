import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { makeTempDir, runCli } from "./helpers.mjs";

function freshDb() {
  return path.join(makeTempDir(), "s.sqlite3");
}
const CHECKED = "2026-11-05T10:00:00Z";

function seed(db) {
  const item = runCli(["item", "add", "headphones"], { db }).json.data.item;
  const mk = (seller, link, extra = []) => runCli(["candidate", "add", item.id, "--seller", seller, "--link", link,
    "--checked-at", CHECKED, "--evidence", link, "--model", "XM5", ...extra], { db }).json.data.candidate;
  const a = mk("Shop A", "https://example.invalid/a");
  const b = mk("Shop B", "https://example.invalid/b");
  return { item, a, b };
}
function showItem(db, id) {
  return runCli(["item", "show", id], { db }).json.data.item;
}
function decide(db, itemId, args) {
  return runCli(["decision", "add", itemId, ...args], { db });
}
function decisions(db, itemId, extra = []) {
  return runCli(["decision", "list", itemId, ...extra], { db }).json.data.decisions;
}

test("offer rejection scopes to one candidate; reason rules enforced", () => {
  const db = freshDb();
  const { item, a, b } = seed(db);
  const r = decide(db, item.id, ["--decision", "rejected", "--candidate", a.id, "--reason", "wrong colour"]);
  assert.equal(r.status, 0, r.stdout);
  assert.equal(r.json.data.decision.current, true);
  assert.equal(r.json.data.decision.scope, "offer");
  assert.equal(r.json.data.decision.model, "XM5", "offer decision snapshots candidate model");
  assert.deepEqual(decisions(db, item.id, ["--candidate", b.id]), []);
  assert.equal(decisions(db, item.id, ["--candidate", a.id]).length, 1);
  const reasonless = decide(db, item.id, ["--decision", "rejected", "--candidate", b.id]);
  assert.equal(reasonless.status, 2);
  assert.deepEqual(decisions(db, item.id, ["--candidate", b.id]), []);
  assert.equal(decide(db, item.id, ["--decision", "accepted", "--candidate", b.id]).status, 0);
});

test("accept shortlists and chooses without purchasing; latest acceptance wins", () => {
  const db = freshDb();
  const { item, a, b } = seed(db);
  assert.equal(decide(db, item.id, ["--decision", "accepted", "--candidate", a.id]).status, 0);
  let shown = showItem(db, item.id);
  assert.equal(shown.shortlisted, true);
  assert.equal(shown.chosen_candidate_id, a.id);
  assert.equal(shown.status, "active");
  assert.equal(shown.purchase, null);
  assert.equal(decide(db, item.id, ["--decision", "accepted", "--candidate", b.id]).status, 0);
  shown = showItem(db, item.id);
  assert.equal(shown.chosen_candidate_id, b.id);
  assert.equal(decisions(db, item.id).length, 2);
  assert.equal(decide(db, item.id, ["--decision", "rejected", "--candidate", b.id, "--reason", "changed mind"]).status, 0);
  shown = showItem(db, item.id);
  assert.equal(shown.chosen_candidate_id, a.id, "earlier still-current acceptance becomes chosen again");
  assert.equal(shown.shortlisted, true, "rejecting chosen does not unshortlist");
  const hist = decisions(db, item.id, ["--candidate", b.id]);
  assert.equal(hist.length, 2);
  assert.equal(hist[0].decision, "rejected");
  assert.equal(hist[0].current, true);
  assert.equal(hist[1].current, false);
});

test("product scope validation and cross-item refusal", () => {
  const db = freshDb();
  const { item, a } = seed(db);
  const other = runCli(["item", "add", "other item"], { db }).json.data.item;
  assert.equal(decide(db, item.id, ["--decision", "rejected", "--scope", "product", "--reason", "x"]).status, 2);
  assert.equal(decide(db, item.id, ["--decision", "rejected", "--scope", "product", "--candidate", a.id, "--model", "XM5", "--reason", "x"]).status, 2);
  assert.equal(decide(db, item.id, ["--decision", "rejected", "--model", "XM5", "--reason", "x"]).status, 2);
  assert.equal(decide(db, item.id, ["--decision", "rejected", "--candidate", a.id, "--model", "XM5", "--reason", "x"]).status, 2);
  const cross = decide(db, other.id, ["--decision", "rejected", "--candidate", a.id, "--reason", "x"]);
  assert.equal(cross.status, 2, cross.stdout);
  assert.equal(decide(db, item.id, ["--decision", "rejected", "--candidate", "01ARZ3NDEKTSV4RRFFQ69G5FAV", "--reason", "x"]).status, 3);
  const ok = decide(db, item.id, ["--decision", "rejected", "--scope", "product", "--model", "XM5", "--reason", "not that model"]);
  assert.equal(ok.status, 0, ok.stdout);
  assert.equal(ok.json.data.decision.scope, "product");
  assert.equal(ok.json.data.decision.candidate_id, null);
});

test("product rejection blocks offer acceptance; neutral reversal restores the path", () => {
  const db = freshDb();
  const { item, a } = seed(db);
  assert.equal(decide(db, item.id, ["--decision", "rejected", "--scope", "product", "--model", "XM5", "--reason", "too heavy"]).status, 0);
  const blocked = decide(db, item.id, ["--decision", "accepted", "--candidate", a.id]);
  assert.equal(blocked.status, 2, blocked.stdout);
  assert.ok(blocked.json.error.message.includes("too heavy"), blocked.json.error.message);
  assert.equal(decisions(db, item.id).length, 1, "blocked acceptance wrote nothing");
  assert.equal(showItem(db, item.id).shortlisted, false);
  const reversal = decide(db, item.id, ["--decision", "accepted", "--scope", "product", "--model", "XM5"]);
  assert.equal(reversal.status, 0, reversal.stdout);
  assert.equal(reversal.json.data.decision.current, true);
  let shown = showItem(db, item.id);
  assert.equal(shown.shortlisted, false, "product reversal never shortlists");
  assert.equal(shown.chosen_candidate_id, null, "product reversal never chooses");
  assert.equal(decide(db, item.id, ["--decision", "accepted", "--candidate", a.id]).status, 0);
  shown = showItem(db, item.id);
  assert.equal(shown.shortlisted, true);
  assert.equal(shown.chosen_candidate_id, a.id);
});

test("product-rejecting the chosen model clears chosen; reversal restores it", () => {
  const db = freshDb();
  const { item, a } = seed(db);
  assert.equal(decide(db, item.id, ["--decision", "accepted", "--candidate", a.id]).status, 0);
  assert.equal(showItem(db, item.id).chosen_candidate_id, a.id);
  assert.equal(decide(db, item.id, ["--decision", "rejected", "--scope", "product", "--model", "XM5", "--reason", "recall"]).status, 0);
  let shown = showItem(db, item.id);
  assert.equal(shown.chosen_candidate_id, null);
  assert.equal(shown.shortlisted, true);
  const offerHist = decisions(db, item.id, ["--candidate", a.id]);
  assert.equal(offerHist[0].current, true, "offer acceptance itself is untouched");
  assert.equal(decide(db, item.id, ["--decision", "accepted", "--scope", "product", "--model", "XM5"]).status, 0);
  shown = showItem(db, item.id);
  assert.equal(shown.chosen_candidate_id, a.id, "reversal restores chosen with no new offer decision");
});

test("decision writes never bump items.updated_at; archive and re-record keep rejection", () => {
  const db = freshDb();
  const { item, a, b } = seed(db);
  const before = showItem(db, item.id).updated_at;
  assert.equal(decide(db, item.id, ["--decision", "rejected", "--candidate", a.id, "--reason", "no"]).status, 0);
  assert.equal(decide(db, item.id, ["--decision", "accepted", "--candidate", b.id]).status, 0);
  assert.equal(showItem(db, item.id).updated_at, before);
  assert.equal(runCli(["candidate", "archive", a.id], { db }).status, 0);
  assert.equal(decisions(db, item.id, ["--candidate", a.id]).length, 1, "decisions survive archive");
  const again = runCli(["candidate", "add", item.id, "--seller", "Shop A", "--link", "https://example.invalid/a",
    "--checked-at", CHECKED, "--evidence", "https://example.invalid/a", "--model", "XM5"], { db });
  assert.equal(again.json.data.candidate.id, a.id);
  assert.equal(runCli(["candidate", "unarchive", a.id], { db }).status, 0);
  const hist = decisions(db, item.id, ["--candidate", a.id]);
  assert.equal(hist[0].current, true);
  assert.equal(hist[0].decision, "rejected", "standing rejection still attached after archive/re-record/unarchive");
});
