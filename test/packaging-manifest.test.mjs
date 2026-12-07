import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { VERSION } from "../src/cli.mjs";
import { REPO, makeTempDir } from "./helpers.mjs";

const ACTIVE_PLUGIN_CATEGORIES = new Set([
  "channels", "models", "agent-runtimes", "memory", "context", "voice", "web",
  "computer-use", "media", "security", "integrations", "developer-tools",
  "infrastructure", "documents-files", "inbox-collaboration", "productivity",
  "scheduling", "finance-payments", "sales-marketing", "data-analytics",
  "agent-orchestration", "research", "other",
]);

function readJson(rel) {
  return JSON.parse(fs.readFileSync(path.join(REPO, rel), "utf8"));
}

function parseSkillFrontmatter(text) {
  const m = /^---\n([\s\S]*?)\n---\n/.exec(text);
  assert.ok(m, "SKILL.md must begin with YAML frontmatter");
  const out = {};
  for (const line of m[1].split("\n")) {
    const idx = line.indexOf(":");
    if (idx === -1) continue;
    out[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
  }
  return out;
}

test("manifests: package.json, openclaw.plugin.json, .codex-plugin/plugin.json, and SKILL.md stay aligned", () => {
  const pkg = readJson("package.json");
  const oc = readJson("openclaw.plugin.json");
  const codex = readJson(".codex-plugin/plugin.json");
  const skillText = fs.readFileSync(path.join(REPO, "SKILL.md"), "utf8");
  const fm = parseSkillFrontmatter(skillText);

  assert.equal(pkg.name, "openclaw-shopping");
  assert.equal(pkg.version, VERSION);
  assert.equal(pkg.type, "module");
  assert.equal(pkg.engines?.node, ">=22.5");
  assert.deepEqual(pkg.bin, { wants: "bin/wants.mjs" });

  // openclaw.plugin.json schema contract
  assert.equal(oc.id, pkg.name);
  assert.equal(oc.name, "Shopping");
  assert.equal(oc.description, pkg.description);
  assert.ok(Array.isArray(oc.categories) && oc.categories.length === 1);
  assert.ok(ACTIVE_PLUGIN_CATEGORIES.has(oc.categories[0]), `invalid category ${oc.categories[0]}`);
  assert.deepEqual(oc.configSchema, { type: "object", additionalProperties: false, properties: {} });

  // .codex-plugin/plugin.json bundle contract
  assert.equal(codex.name, pkg.name);
  assert.equal(codex.description, pkg.description);
  assert.equal(codex.version, pkg.version);
  assert.equal(codex.skills, "./");
  assert.equal(codex.interface?.displayName, oc.name);
  const prompts = codex.interface?.defaultPrompt;
  assert.ok(Array.isArray(prompts) && prompts.length >= 1 && prompts.length <= 3);
  for (const p of prompts) {
    assert.equal(typeof p, "string");
    const normalized = p.trim().replace(/\s+/g, " ");
    assert.ok(normalized.length > 0 && [...normalized].length <= 128, `prompt violates 128 code-point limit: ${p}`);
  }

  // SKILL.md frontmatter & key command contracts
  assert.equal(fm.name, pkg.name);
  assert.ok(fm.description && fm.description.length > 20);
  const meta = JSON.parse(fm.metadata);
  assert.deepEqual(meta?.openclaw?.requires?.bins, ["node"]);
  assert.ok(
    skillText.includes('node "{baseDir}/bin/shopping-card.mjs" tap'),
    "SKILL.md must name bin/shopping-card.mjs for tap decoding (not recommendation-card.mjs)",
  );
  for (const token of ["check-email", "login --no-wait", "login --complete", "--email", "--anonymous", "places", "credentials.json"]) {
    assert.ok(skillText.includes(token), `SKILL.md missing Todero workflow detail: ${token}`);
  }

  const readmeText = fs.readFileSync(path.join(REPO, "README.md"), "utf8");
  for (const token of ["credentials.json", "check-email", "login", "--anonymous", "places"]) {
    assert.ok(readmeText.includes(token), `README.md missing Todero workflow detail: ${token}`);
  }
});

test("packaging: npm pack includes all runtime/doc/import files, executable bin bits, valid icon, and no leaks", () => {
  const raw = execFileSync("npm", ["pack", "--ignore-scripts", "--dry-run", "--json"], {
    cwd: REPO,
    encoding: "utf8",
    timeout: 30_000,
  });
  const [pack] = JSON.parse(raw);
  const packedByPath = new Map(pack.files.map((f) => [f.path, f]));

  // No private/dev/test/state files leak into the tarball.
  const forbidden = /(^|\/)(\.git|\.hive-state|\.llm-wiki|\.claude|wiki|raw|docs|test|node_modules)(\/|$)|\.(sqlite3?|db|tgz)(-|$)/;
  for (const entry of pack.files) {
    assert.ok(!forbidden.test(entry.path), `forbidden file leaked into npm pack: ${entry.path}`);
  }

  // Every file in shipped runtime/doc/asset directories must be included in package.json files.
  for (const dir of ["bin", "src", "scripts", "references", "examples", "assets", ".codex-plugin"]) {
    for (const name of fs.readdirSync(path.join(REPO, dir))) {
      const rel = `${dir}/${name}`;
      assert.ok(packedByPath.has(rel), `shipped directory file missing from npm pack: ${rel}`);
    }
  }

  // Every local file referenced in SKILL.md, README.md, and references/*.md (outside test/) must exist and be packed.
  const docs = [
    "SKILL.md",
    "README.md",
    ...fs.readdirSync(path.join(REPO, "references"))
      .filter((f) => f.endsWith(".md"))
      .map((f) => `references/${f}`),
  ];
  const refPattern = /\b((?:bin|src|scripts|references|examples|assets|\.codex-plugin)\/[A-Za-z0-9._-]+\.(?:mjs|js|json|md|png))\b/g;
  for (const doc of docs) {
    const text = fs.readFileSync(path.join(REPO, doc), "utf8");
    for (const m of text.matchAll(refPattern)) {
      const rel = m[1];
      if (rel === "references/transactions.md" && text.includes("https://shop.com/references/transactions.md")) continue;
      assert.ok(fs.existsSync(path.join(REPO, rel)), `${doc} references missing file ${rel}`);
      assert.ok(packedByPath.has(rel), `${doc} references file omitted from npm pack: ${rel}`);
    }
  }

  // Every relative static import and new URL(..., import.meta.url) inside packed .mjs files must be packed.
  for (const entry of pack.files) {
    if (!entry.path.endsWith(".mjs")) continue;
    const src = fs.readFileSync(path.join(REPO, entry.path), "utf8");
    const dir = path.dirname(entry.path);
    for (const m of src.matchAll(/(?:from|import)\s+["'](\.[^"']+)["']/g)) {
      const target = path.posix.normalize(path.posix.join(dir, m[1]));
      assert.ok(packedByPath.has(target), `${entry.path} imports unpacked file ${target}`);
    }
    for (const m of src.matchAll(/new URL\(\s*["'](\.[^"']+)["']\s*,\s*import\.meta\.url\s*\)/g)) {
      const target = path.posix.normalize(path.posix.join(dir, m[1]));
      if (!target.endsWith("/")) {
        assert.ok(packedByPath.has(target), `${entry.path} references unpacked URL ${target}`);
      }
    }
  }

  // Every bin/*.mjs entry must carry a node shebang and executable bit both on disk and in the tarball.
  for (const name of fs.readdirSync(path.join(REPO, "bin"))) {
    const rel = `bin/${name}`;
    const firstLine = fs.readFileSync(path.join(REPO, rel), "utf8").split("\n", 1)[0];
    assert.equal(firstLine, "#!/usr/bin/env node", `${rel} must start with #!/usr/bin/env node`);
    const stat = fs.statSync(path.join(REPO, rel));
    assert.ok((stat.mode & 0o111) !== 0, `${rel} must be executable on disk`);
    const packed = packedByPath.get(rel);
    assert.ok(packed && (packed.mode & 0o111) !== 0, `${rel} must be executable in npm pack tarball`);
  }

  // Catalogue icon PNG header and 512 KiB size limit.
  const icon = fs.readFileSync(path.join(REPO, "assets", "icon.png"));
  assert.ok(icon.length > 0 && icon.length <= 512 * 1024, "assets/icon.png exceeds 512 KiB limit");
  assert.equal(icon.subarray(0, 8).toString("hex"), "89504e470d0a1a0a", "assets/icon.png must be a valid PNG");
});

test("unpacked tarball: packed binaries and scripts execute cleanly outside the git checkout", () => {
  const scratch = makeTempDir("openclaw-shopping-pack-");
  const packOut = execFileSync("npm", ["pack", "--ignore-scripts", "--json", "--pack-destination", scratch], {
    cwd: REPO,
    encoding: "utf8",
    timeout: 30_000,
  });
  const [{ filename }] = JSON.parse(packOut);
  const unpacked = path.join(scratch, "unpacked");
  fs.mkdirSync(unpacked);
  execFileSync("tar", ["-xzf", path.join(scratch, filename), "-C", unpacked, "--strip-components=1"], {
    encoding: "utf8",
    timeout: 30_000,
  });

  const db = path.join(scratch, "packed-smoke.sqlite3");
  const env = {
    PATH: `${path.dirname(process.execPath)}:${process.env.PATH || ""}`,
    HOME: path.join(scratch, "home"),
    XDG_DATA_HOME: path.join(scratch, "data"),
    XDG_CONFIG_HOME: path.join(scratch, "config"),
    XDG_STATE_HOME: path.join(scratch, "state"),
    OPENCLAW_SHOPPING_DB: db,
  };
  fs.mkdirSync(env.HOME, { recursive: true });

  // 1. Direct execution of bin/wants.mjs and bin/shopping-card.mjs via shebang.
  const saved = spawnSync(path.join(unpacked, "bin/wants.mjs"), [
    "card", "save", "Packed Notebook", "--link", "https://example.invalid/notebook", "--list", "wishlist",
  ], { cwd: scratch, env, encoding: "utf8" });
  assert.equal(saved.status, 0, saved.stderr);
  assert.equal(saved.stderr, "");
  assert.equal(JSON.parse(saved.stdout).ok, true);

  const tap = spawnSync(path.join(unpacked, "bin/shopping-card.mjs"), ["tap", "shopping view wish"], {
    cwd: scratch, env, encoding: "utf8",
  });
  assert.equal(tap.status, 0, tap.stderr);
  assert.deepEqual(JSON.parse(tap.stdout), { action: "view", list: "Wishlist" });

  // 2. shopping-list.mjs view & share from unpacked tarball.
  const view = spawnSync(process.execPath, [path.join(unpacked, "scripts/shopping-list.mjs"), "view", "wishlist"], {
    cwd: scratch, env, encoding: "utf8",
  });
  assert.equal(view.status, 0, view.stderr);
  assert.ok(JSON.parse(view.stdout).messages[0].message.includes("Packed Notebook"));

  // 3. todero-list.mjs offline empty-shopping-list check from unpacked tarball.
  const todero = spawnSync(process.execPath, [path.join(unpacked, "scripts/todero-list.mjs"), "shopping"], {
    cwd: scratch, env, encoding: "utf8",
  });
  assert.equal(todero.status, 0, todero.stderr);
  assert.deepEqual(JSON.parse(todero.stdout), { ok: false, message: "Your shopping list is empty." });

  // 4. All packed verifiers exist and respond cleanly to --help / plan.
  for (const [rel, args] of [
    ["scripts/verify-local-gateway.mjs", ["--help"]],
    ["scripts/verify-product-cards.mjs", ["--help"]],
    ["scripts/verify-local-telegram.mjs", ["plan", "--run", "0123456789ab"]],
  ]) {
    const r = spawnSync(process.execPath, [path.join(unpacked, rel), ...args], {
      cwd: scratch, env, encoding: "utf8",
    });
    assert.equal(r.status, 0, `${rel} failed: ${r.stderr}`);
  }
  assert.ok(fs.existsSync(path.join(unpacked, "scripts/verify-local-todero.mjs")));
});
