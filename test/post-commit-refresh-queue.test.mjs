import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { REPO, makeTempDir } from "./helpers.mjs";

const SCRIPT = path.join(REPO, ".llm-wiki", "post-commit-refresh.sh");

function cleanEnv() {
  const env = { ...process.env, HIVE_SKIP_LLM_WIKI_SYSTEMCTL: "1" };
  for (const key of Object.keys(env)) {
    if (key.startsWith("GIT_")) delete env[key];
  }
  return env;
}

function run(cwd, cmd, args) {
  const r = spawnSync(cmd, args, { cwd, env: cleanEnv(), encoding: "utf8", timeout: 60000 });
  assert.equal(r.status, 0, `${cmd} ${args.join(" ")} failed: ${r.stdout} ${r.stderr}`);
  return (r.stdout || "").trim();
}

function git(cwd, ...args) {
  return run(cwd, "git", args);
}

function commitFile(repo, rel, content, message) {
  fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true });
  fs.writeFileSync(path.join(repo, rel), content);
  git(repo, "add", rel);
  git(repo, "commit", "-qm", message);
  return git(repo, "rev-parse", "HEAD");
}

function pendingDir(repo) {
  return path.join(repo, ".git", "llm-wiki", "pending");
}

function queuedPaths(repo, sha) {
  const file = path.join(pendingDir(repo), sha);
  if (!fs.existsSync(file)) return null;
  return fs.readFileSync(file, "utf8").split("\n").filter(Boolean).slice(1);
}

function pinned(repo, sha) {
  const r = spawnSync("git", ["rev-parse", "--verify", "--quiet", `refs/llm-wiki/sources/${sha}`], {
    cwd: repo, env: cleanEnv(), encoding: "utf8",
  });
  return r.status === 0;
}

// The refresh-disabled breaker makes the script exit immediately after it has
// queued and pinned a source, so these tests exercise queueing alone and
// never launch the wiki worker.
function makeRepo() {
  const repo = makeTempDir("wiki-queue-");
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "user.email", "test@example.test");
  git(repo, "config", "user.name", "Test");
  git(repo, "config", "commit.gpgsign", "false");
  fs.mkdirSync(path.join(repo, ".git", "llm-wiki"), { recursive: true });
  fs.writeFileSync(path.join(repo, ".git", "llm-wiki", "refresh-disabled"), "test\n");
  return repo;
}

function runHook(repo, ...extra) {
  const r = spawnSync("bash", [SCRIPT, "--project", repo, ...extra], {
    cwd: repo, env: cleanEnv(), encoding: "utf8", timeout: 60000,
  });
  assert.equal(r.status, 0, `hook failed: ${r.stdout} ${r.stderr}`);
}

test("root and merge commits with relevant paths are queued for wiki refresh", () => {
  const repo = makeRepo();

  const root = commitFile(repo, "src/app.ts", "root\n", "root");
  runHook(repo);
  assert.deepEqual(queuedPaths(repo, root), ["src/app.ts"], "root commit must be queued");
  assert.ok(pinned(repo, root), "root commit must be pinned");

  const normal = commitFile(repo, "src/app.ts", "normal\n", "normal");
  runHook(repo);
  assert.deepEqual(queuedPaths(repo, normal), ["src/app.ts"], "normal commit must be queued");

  git(repo, "checkout", "-q", "-b", "feature");
  commitFile(repo, "src/feature.ts", "feature\n", "feature");
  git(repo, "checkout", "-q", "main");
  commitFile(repo, "src/main-only.ts", "main\n", "main ahead");
  git(repo, "merge", "-q", "--no-ff", "feature", "-m", "merge");
  const merge = git(repo, "rev-parse", "HEAD");
  runHook(repo);
  assert.deepEqual(
    queuedPaths(repo, merge),
    ["src/feature.ts"],
    "merge must queue the paths it introduces relative to its first parent",
  );
  assert.ok(pinned(repo, merge), "merge commit must be pinned");

  git(repo, "commit", "-q", "--allow-empty", "-m", "empty");
  const empty = git(repo, "rev-parse", "HEAD");
  runHook(repo);
  assert.equal(queuedPaths(repo, empty), null, "empty commit must not be queued");
});

test("interrupted queue writes for root and merge commits recover their paths", () => {
  const repo = makeRepo();
  const root = commitFile(repo, "src/app.ts", "root\n", "root");
  commitFile(repo, "src/app.ts", "normal\n", "normal");
  git(repo, "checkout", "-q", "-b", "feature");
  commitFile(repo, "src/feature.ts", "feature\n", "feature");
  git(repo, "checkout", "-q", "main");
  commitFile(repo, "src/main-only.ts", "main\n", "main ahead");
  git(repo, "merge", "-q", "--no-ff", "feature", "-m", "merge");
  const merge = git(repo, "rev-parse", "HEAD");

  for (const [sha, expected] of [[root, ["src/app.ts"]], [merge, ["src/feature.ts"]]]) {
    fs.mkdirSync(pendingDir(repo), { recursive: true });
    fs.writeFileSync(path.join(pendingDir(repo), `.${sha}.12345`), "interrupted\n");
    runHook(repo, "--drain");
    assert.deepEqual(queuedPaths(repo, sha), expected, `recovered queue entry for ${sha} must list its paths`);
    fs.rmSync(path.join(pendingDir(repo), sha), { force: true });
  }
});
