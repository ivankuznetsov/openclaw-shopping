import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFile, execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { once } from "node:events";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { runCli } from "./helpers.mjs";
import {
  cleanupToderoStateForStore,
  hasLocalToderoAccount,
  localToderoState,
  readPendingDeviceFlow,
  writePendingDeviceFlow,
  writePluginOauthCredentials,
} from "../src/todero-state.mjs";

const run = promisify(execFile);
const cli = fileURLToPath(new URL("../scripts/todero-list.mjs", import.meta.url));
const stateModuleHref = pathToFileURL(fileURLToPath(new URL("../src/todero-state.mjs", import.meta.url))).href;

function makeSandbox(t, label = "todero-sec-") {
  const dir = mkdtempSync(join(tmpdir(), label));
  const home = join(dir, "home");
  const config = join(dir, "config");
  const state = join(dir, "state");
  const data = join(dir, "data");
  const db = join(dir, "shop.sqlite");
  mkdirSync(home, { recursive: true, mode: 0o700 });
  mkdirSync(config, { recursive: true, mode: 0o700 });
  mkdirSync(state, { recursive: true, mode: 0o700 });
  mkdirSync(data, { recursive: true, mode: 0o700 });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return { dir, home, config, state, data, db };
}

function cleanEnv(sb, extra = {}) {
  const env = {
    ...process.env,
    HOME: sb.home,
    XDG_CONFIG_HOME: sb.config,
    XDG_STATE_HOME: sb.state,
    XDG_DATA_HOME: sb.data,
    OPENCLAW_SHOPPING_DB: sb.db,
    ...extra,
  };
  if (!Object.hasOwn(extra, "OPENCLAW_SHOPPING_TODERO_ACCESS_TOKEN")) {
    delete env.OPENCLAW_SHOPPING_TODERO_ACCESS_TOKEN;
  }
  if (!Object.hasOwn(extra, "OPENCLAW_SHOPPING_TODERO_EMAIL")) {
    delete env.OPENCLAW_SHOPPING_TODERO_EMAIL;
  }
  if (!Object.hasOwn(extra, "TODERO_CLIENT_ID")) {
    delete env.TODERO_CLIENT_ID;
  }
  return env;
}

async function withEnv(overrides, fn) {
  const prev = new Map();
  for (const [k, v] of Object.entries(overrides)) {
    prev.set(k, Object.hasOwn(process.env, k) ? process.env[k] : undefined);
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return await fn();
  } finally {
    for (const [k, v] of prev.entries()) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

test("QA03-S08-01: cross-store concurrent CLI credentials.json refresh serializes under one shared lock without invalid_grant", async t => {
  const sb = makeSandbox(t, "todero-s08-01-");
  let refreshCount = 0;
  const activeAccess = new Set();
  const validRefresh = new Set(["shared-ref-1"]);

  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    if (req.method === "POST" && req.url === "/oauth/token") {
      const p = new URLSearchParams(body);
      const tok = p.get("refresh_token");
      // Simulate real single-use refresh rotation latency so unserialized waiters collide!
      await new Promise(r => setTimeout(r, 80));
      if (!validRefresh.has(tok)) {
        res.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ error: "invalid_grant" }));
        return;
      }
      validRefresh.delete(tok);
      refreshCount += 1;
      const nextAccess = `shared-access-${refreshCount}`;
      const nextRefresh = `shared-ref-${refreshCount + 1}`;
      activeAccess.add("Bearer " + nextAccess);
      validRefresh.add(nextRefresh);
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
        access_token: nextAccess,
        refresh_token: nextRefresh,
        token_type: "Bearer",
        scope: "read write share",
        expires_in: 3600,
      }));
      return;
    }
    if (req.method === "POST" && req.url === "/mcp") {
      const rpc = JSON.parse(body);
      if (rpc.method === "notifications/initialized") {
        res.writeHead(202).end();
        return;
      }
      if (!activeAccess.has(req.headers.authorization)) {
        res.writeHead(401, { "content-type": "application/json" }).end(JSON.stringify({ error: "unauthorized" }));
        return;
      }
      let result;
      if (rpc.method === "initialize") {
        result = { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "Todero", version: "1" } };
      } else if (rpc.method === "tools/list") {
        result = { tools: ["account_info", "list_lists", "get_list", "create_list", "upsert_list_item", "delete_list_item"].map(name => ({ name })) };
      } else if (rpc.params.name === "account_info") {
        result = { structuredContent: { account_id: 901 }, content: [], isError: false };
      } else if (rpc.params.name === "list_lists") {
        result = { structuredContent: { lists: [] }, content: [], isError: false };
      }
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result }));
      return;
    }
    res.writeHead(404).end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(r => server.close(r));
  });
  const endpoint = new URL(`http://127.0.0.1:${server.address().port}/mcp`);

  const credDir = join(sb.config, "todero");
  mkdirSync(credDir, { recursive: true, mode: 0o700 });
  const credFile = join(credDir, "credentials.json");
  writeFileSync(credFile, JSON.stringify({
    base_url: endpoint.origin,
    access_token: "expired-access",
    refresh_token: "shared-ref-1",
    client_id: "cli-client",
    expires_at: new Date(Date.now() - 5000).toISOString(),
  }, null, 2) + "\n", { mode: 0o600 });
  chmodSync(credFile, 0o600);

  // 8 DIFFERENT DB stores all sharing the same credentials.json & XDG_STATE_HOME!
  const runs = await Promise.all(
    Array.from({ length: 8 }, (_, i) =>
      run(process.execPath, [cli, "lists"], {
        env: cleanEnv(sb, {
          OPENCLAW_SHOPPING_DB: join(sb.dir, `store-${i}.sqlite`),
          OPENCLAW_SHOPPING_TODERO_MCP_URL: endpoint.href,
        }),
      })
    )
  );
  for (const r of runs) {
    const out = JSON.parse(r.stdout);
    assert.equal(out.ok, true);
  }
  assert.equal(refreshCount, 1, "All 8 stores must serialize on one shared refresh lock");

  // Store-scoped delete-all removes Store 0's sidecars without touching Store 1 or shared CLI credentials.json!
  const toderoDir = join(sb.state, "openclaw-shopping", "todero");
  const store0Db = join(sb.dir, "store-0.sqlite");
  const store1Db = join(sb.dir, "store-1.sqlite");
  const prefix0 = createHash("sha256").update(store0Db).digest("hex").slice(0, 24) + "-";
  const prefix1 = createHash("sha256").update(store1Db).digest("hex").slice(0, 24) + "-";
  writeFileSync(join(toderoDir, `${prefix0}abc.lock.reclaim`), "{}", { mode: 0o600 });
  writeFileSync(join(toderoDir, `${prefix1}keep.oauth.json`), "{}", { mode: 0o600 });
  const outsideTarget = join(sb.dir, "do-not-delete.txt");
  writeFileSync(outsideTarget, "keep", { mode: 0o600 });
  symlinkSync(outsideTarget, join(toderoDir, `${prefix0}link.oauth.json`));

  const del = runCli(["delete-all", "--confirm-delete-all"], {
    db: store0Db,
    env: { XDG_STATE_HOME: sb.state, XDG_CONFIG_HOME: sb.config, HOME: sb.home },
  });
  assert.equal(del.status, 0, del.stdout + del.stderr);
  assert.equal(existsSync(join(toderoDir, `${prefix0}abc.lock.reclaim`)), false);
  assert.equal(existsSync(join(toderoDir, `${prefix1}keep.oauth.json`)), true);
  assert.equal(existsSync(outsideTarget), true, "cleanup must never delete symlink targets");
  assert.equal(existsSync(credFile), true, "cleanup must never touch shared CLI credentials.json");
});

test("QA03-S08-02: withFileLock prevents concurrent stale-reap mutual exclusion breach, handles invalid PIDs, and rejects unsafe .lock immediately", async t => {
  const sb = makeSandbox(t, "todero-s08-02-");
  const stateDir = join(sb.state, "openclaw-shopping", "todero");
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const prefix = createHash("sha256").update(sb.db).digest("hex").slice(0, 24) + "-";
  const lockHash = createHash("sha256").update(JSON.stringify([sb.db, "wishlist"])).digest("hex");
  const lockPath = join(stateDir, `${prefix}${lockHash}.lock`);

  // 1. Barrier-synchronized 10-process stale-lock reap: ZERO lost updates and ZERO overlaps across 5 trials!
  const counterFile = join(sb.dir, "counter.txt");
  const activeFile = join(sb.dir, "active.txt");
  for (let trial = 0; trial < 5; trial++) {
    writeFileSync(counterFile, "0");
    if (existsSync(activeFile)) rmSync(activeFile);
    writeFileSync(lockPath, JSON.stringify({ pid: 999999, hostname: hostname(), token: `dead-${trial}` }), { mode: 0o600 });
    const goAt = Date.now() + 200;
    const workerCode = `
      import fs from "node:fs";
      const mod = await import(${JSON.stringify(stateModuleHref)});
      const st = await mod.localToderoState(new URL("https://todero.app/mcp"), true);
      while (Date.now() < ${goAt}) {}
      let overlaps = 0;
      await st.withSyncLock("wishlist", async () => {
        const before = Number(fs.readFileSync(${JSON.stringify(counterFile)}, "utf8"));
        if (fs.existsSync(${JSON.stringify(activeFile)})) overlaps++;
        fs.writeFileSync(${JSON.stringify(activeFile)}, String(process.pid));
        await new Promise(r => setTimeout(r, 8));
        fs.writeFileSync(${JSON.stringify(counterFile)}, String(before + 1));
        try { fs.unlinkSync(${JSON.stringify(activeFile)}); } catch {}
      });
      console.log(JSON.stringify({ overlaps }));
    `;
    const outs = await Promise.all(
      Array.from({ length: 10 }, () =>
        run(process.execPath, ["--input-type=module", "-e", workerCode], { env: cleanEnv(sb) })
      )
    );
    const totalOverlaps = outs.reduce((s, o) => s + JSON.parse(o.stdout).overlaps, 0);
    assert.equal(totalOverlaps, 0, `trial ${trial}: overlapping critical sections`);
    assert.equal(Number(readFileSync(counterFile, "utf8")), 10, `trial ${trial}: lost updates`);
  }

  // 2. Corrupt PIDs (0, -1, NaN, invalid JSON) are reaped cleanly without process.kill(0/-1) hanging!
  await withEnv(cleanEnv(sb), async () => {
    const st = await localToderoState(new URL("https://todero.app/mcp"), true);
    for (const payload of [
      JSON.stringify({ pid: 0, hostname: hostname(), token: "zero" }),
      JSON.stringify({ pid: -1, hostname: hostname(), token: "neg" }),
      JSON.stringify({ pid: "not-a-pid", hostname: hostname(), token: "str" }),
      "{corrupt json",
    ]) {
      writeFileSync(lockPath, payload, { mode: 0o600 });
      const res = await st.withSyncLock("wishlist", async () => "acquired", { timeoutMs: 500, staleMs: 60000 });
      assert.equal(res, "acquired");
    }

    // 3. Symlink, 0644 file, directory, and FIFO at .lock fail IMMEDIATELY with Unsafe state file (no 15s hang)!
    const unsafeCases = [
      () => symlinkSync("/etc/passwd", lockPath),
      () => { writeFileSync(lockPath, "{}", { mode: 0o644 }); chmodSync(lockPath, 0o644); },
      () => mkdirSync(lockPath, { mode: 0o700 }),
    ];
    if (process.platform === "linux") {
      unsafeCases.push(() => execFileSync("mkfifo", ["-m", "600", lockPath]));
    }
    for (const plant of unsafeCases) {
      rmSync(lockPath, { recursive: true, force: true });
      plant();
      const t0 = Date.now();
      await assert.rejects(
        st.withSyncLock("wishlist", async () => "nope", { timeoutMs: 5000, staleMs: 60000 }),
        err => /Unsafe state file/.test(err.message) && err.code !== "sync_busy",
      );
      assert.ok(Date.now() - t0 < 1000, "unsafe .lock must fail immediately, not wait until timeout");
    }
    rmSync(lockPath, { recursive: true, force: true });
  });
});

test("QA03-S08-03: symlinked parent dirs, FIFOs, 0644/0777 perms, umask 000, oversized files, and __proto__ JSON are handled safely", async t => {
  const ep = new URL("https://todero.app/mcp");

  // 1. Symlinked $XDG_STATE_HOME/openclaw-shopping pointing to attacker dir is refused everywhere!
  {
    const sb = makeSandbox(t, "todero-s08-03a-");
    const attackerDir = join(sb.dir, "attacker-dir");
    mkdirSync(attackerDir, { mode: 0o777 });
    chmodSync(attackerDir, 0o777);
    symlinkSync(attackerDir, join(sb.state, "openclaw-shopping"));

    await withEnv(cleanEnv(sb), async () => {
      assert.throws(() => writePluginOauthCredentials(ep, { access_token: "tok" }), /Unsafe state directory/);
      assert.throws(() => writePendingDeviceFlow(ep, { device_code: "dc", client_id: "cid" }), /Unsafe state directory/);
      assert.throws(() => readPendingDeviceFlow(ep), /Unsafe state directory/);
      assert.throws(() => hasLocalToderoAccount(ep, { strict: true }), /Unsafe state directory/);
      await assert.rejects(() => localToderoState(ep, true), /Unsafe state directory/);
      assert.equal(existsSync(join(attackerDir, "todero")), false);

      // Even if attacker pre-created todero/ inside target, cleanupToderoStateForStore must NEVER follow the symlink!
      mkdirSync(join(attackerDir, "todero"), { mode: 0o700 });
      const prefix = createHash("sha256").update(sb.db).digest("hex").slice(0, 24) + "-";
      const victim = join(attackerDir, "todero", `${prefix}victim.key`);
      writeFileSync(victim, "secret", { mode: 0o600 });
      assert.deepEqual(cleanupToderoStateForStore(sb.db, { env: cleanEnv(sb) }), []);
      assert.equal(existsSync(victim), true);
    });
  }

  // 2. Symlinked or 0777 $XDG_CONFIG_HOME/todero is refused/ignored on CLI credentials read!
  {
    const sb = makeSandbox(t, "todero-s08-03b-");
    const attackerCfg = join(sb.dir, "attacker-cfg");
    mkdirSync(attackerCfg, { mode: 0o700 });
    const credFile = join(attackerCfg, "credentials.json");
    writeFileSync(credFile, JSON.stringify({ base_url: ep.origin, access_token: "cli-tok" }), { mode: 0o600 });
    chmodSync(credFile, 0o600);
    symlinkSync(attackerCfg, join(sb.config, "todero"));

    await withEnv(cleanEnv(sb), async () => {
      assert.equal(hasLocalToderoAccount(ep, { strict: true }), false);
    });

    // Replace symlink with real 0777 dir -> also ignored!
    rmSync(join(sb.config, "todero"));
    mkdirSync(join(sb.config, "todero"), { mode: 0o777 });
    chmodSync(join(sb.config, "todero"), 0o777);
    writeFileSync(join(sb.config, "todero", "credentials.json"), JSON.stringify({ base_url: ep.origin, access_token: "cli-tok" }), { mode: 0o600 });
    chmodSync(join(sb.config, "todero", "credentials.json"), 0o600);
    await withEnv(cleanEnv(sb), async () => {
      assert.equal(hasLocalToderoAccount(ep, { strict: true }), false);
    });
  }

  // 3. Ambient umask 000 still produces strictly 0700 dirs and 0600 files!
  {
    const sb = makeSandbox(t, "todero-s08-03c-");
    const umaskScript = `
      process.umask(0o000);
      const mod = await import(${JSON.stringify(stateModuleHref)});
      const ep = new URL("https://todero.app/mcp");
      mod.writePendingDeviceFlow(ep, { device_code: "dc-1", client_id: "cid-1", verification_uri: "https://todero.app/oauth/device", user_code: "ABCD-1111" });
      mod.writePluginOauthCredentials(ep, { access_token: "tok-1", refresh_token: "ref-1", client_id: "cid-1" });
      const st = await mod.localToderoState(ep, false);
      st.writeSync("wishlist", 42, { list_id: 7, items: [] });
      // Also verify writeSync coerced array items to {} so readSync succeeds!
      const readBack = st.readSync("wishlist", 42);
      console.log(JSON.stringify({ list_id: readBack.list_id, items: readBack.items }));
    `;
    const out = await run(process.execPath, ["--input-type=module", "-e", umaskScript], { env: cleanEnv(sb) });
    assert.deepEqual(JSON.parse(out.stdout), { list_id: 7, items: {} });

    const appDir = join(sb.state, "openclaw-shopping");
    const toderoDir = join(appDir, "todero");
    assert.equal(lstatSync(appDir).mode & 0o077, 0);
    assert.equal(lstatSync(toderoDir).mode & 0o077, 0);
    for (const f of readdirSync(toderoDir)) {
      assert.equal(lstatSync(join(toderoDir, f)).mode & 0o077, 0, `${f} must be 0600 under umask 000`);
    }
  }

  // 4. Pre-existing symlink / 0644 / FIFO / oversized file / __proto__ JSON at plugin files!
  {
    const sb = makeSandbox(t, "todero-s08-03d-");
    await withEnv(cleanEnv(sb), async () => {
      const oauthFile = writePluginOauthCredentials(ep, { access_token: "valid-tok" });
      const target = join(sb.dir, "sym-target");
      writeFileSync(target, "keep", { mode: 0o600 });

      // Pre-existing symlink at .oauth.json -> writePluginOauthCredentials refuses!
      rmSync(oauthFile);
      symlinkSync(target, oauthFile);
      assert.throws(() => writePluginOauthCredentials(ep, { access_token: "new-tok" }), /Unsafe state file/);
      assert.equal(readFileSync(target, "utf8"), "keep");

      // Pre-existing FIFO at .oauth.json -> refused without hanging!
      if (process.platform === "linux") {
        rmSync(oauthFile);
        execFileSync("mkfifo", ["-m", "600", oauthFile]);
        assert.throws(() => hasLocalToderoAccount(ep, { strict: true }), /Unsafe state file/);
        assert.throws(() => writePluginOauthCredentials(ep, { access_token: "new-tok" }), /Unsafe state file/);
      }

      // Oversized >64 KiB .oauth.json -> refused!
      rmSync(oauthFile);
      writeFileSync(oauthFile, JSON.stringify({ base_url: ep.origin, access_token: "a".repeat(70_000) }), { mode: 0o600 });
      await assert.rejects(() => localToderoState(ep, false), /Unsafe state file/);

      // Array / null / __proto__ JSON -> no prototype pollution and non-objects rejected!
      writeFileSync(oauthFile, "[]", { mode: 0o600 });
      await assert.rejects(() => localToderoState(ep, false), /Invalid OAuth credential file/);
      writeFileSync(oauthFile, "null", { mode: 0o600 });
      await assert.rejects(() => localToderoState(ep, false), /Invalid OAuth credential file/);
      writeFileSync(oauthFile, '{"__proto__":{"polluted":true},"base_url":"https://todero.app","access_token":"safe-tok"}', { mode: 0o600 });
      const st = await localToderoState(ep, false);
      assert.equal(st.bearer, "safe-tok");
      assert.equal(({}).polluted, undefined);
    });
  }
});

test("QA03-S08-04: tampered plugin .oauth.json never falls through to .key, and invalid env tokens or 0644 plugin state fail closed immediately", async t => {
  const sb = makeSandbox(t, "todero-s08-04-");
  const ep = new URL("http://127.0.0.1:1/mcp");

  // 1. Tampered base_url in .oauth.json MUST throw instead of creating an anonymous .key!
  await withEnv(cleanEnv(sb), async () => {
    const file = writePluginOauthCredentials(ep, { access_token: "good-tok" });
    const doc = JSON.parse(readFileSync(file, "utf8"));
    doc.base_url = "https://evil.example";
    writeFileSync(file, JSON.stringify(doc), { mode: 0o600 });
    await assert.rejects(() => localToderoState(ep, true), /Invalid OAuth credential file/);
    const dir = join(sb.state, "openclaw-shopping", "todero");
    assert.equal(readdirSync(dir).some(n => n.endsWith(".key")), false);

    // 0644 .oauth.json fails closed on lists, pull, and unlink (NOT masked as "not connected" or ok:true)!
    writeFileSync(file, JSON.stringify({ base_url: ep.origin, access_token: "good-tok" }), { mode: 0o644 });
    chmodSync(file, 0o644);
  });

  for (const args of [["lists"], ["pull", "wishlist"], ["unlink", "wishlist"]]) {
    await assert.rejects(
      run(process.execPath, [cli, ...args], { env: cleanEnv(sb, { OPENCLAW_SHOPPING_TODERO_MCP_URL: ep.href }) }),
      err => /Could not securely access your local Todero connection/.test(err.stderr),
    );
  }

  // 2. Invalid OPENCLAW_SHOPPING_TODERO_ACCESS_TOKEN (empty, whitespace, CRLF header injection) fails closed with zero secret echo!
  for (const badToken of ["", "   ", "tok\r\nX-Evil: 1", "tok en"]) {
    for (const args of [["lists"], ["unlink", "wishlist"], ["pull", "wishlist"]]) {
      await assert.rejects(
        run(process.execPath, [cli, ...args], {
          env: cleanEnv(sb, {
            OPENCLAW_SHOPPING_TODERO_MCP_URL: ep.href,
            OPENCLAW_SHOPPING_TODERO_ACCESS_TOKEN: badToken,
          }),
        }),
        err =>
          /configured Todero OAuth access token is invalid/i.test(err.stderr) &&
          !err.stderr.includes("X-Evil") &&
          !err.stdout.includes("X-Evil"),
      );
    }
  }
});

test("QA03-S08-05 & QA03-S08-06: device flow origin checks, metadata issuer validation, secret-echo blocking, and bare ?/# URL smuggling rejection", async t => {
  const sb = makeSandbox(t, "todero-s08-0506-");

  // 1. writePendingDeviceFlow / readPendingDeviceFlow reject cross-origin / javascript: verification URIs and device_code leakage!
  const epHttps = new URL("https://todero.app:443/mcp");
  await withEnv(cleanEnv(sb), async () => {
    assert.throws(() => writePendingDeviceFlow(epHttps, {
      device_code: "dc-secret",
      client_id: "cid",
      verification_uri: "https://phishing.evil/device",
    }), /Unexpected device flow origin/);
    assert.throws(() => writePendingDeviceFlow(epHttps, {
      device_code: "dc-secret",
      client_id: "cid",
      verification_uri: "https://todero.app/oauth/device",
      verification_uri_complete: "javascript:alert(1)",
    }), /Unexpected device flow origin/);
    assert.throws(() => writePendingDeviceFlow(epHttps, {
      device_code: "dc-secret",
      client_id: "cid",
      verification_uri: "https://todero.app/oauth/device",
      user_code: "dc-secret",
    }), /Invalid device flow state/);

    // Write valid flow (default port :443 matches https://todero.app origin!), then tamper .device.json on disk!
    const devFile = writePendingDeviceFlow(epHttps, {
      device_code: "dc-secret",
      client_id: "cid",
      verification_uri: "https://todero.app/oauth/device",
      user_code: "ABCD-1234",
    });
    const doc = JSON.parse(readFileSync(devFile, "utf8"));
    doc.verification_uri = "https://phishing.evil/steal";
    writeFileSync(devFile, JSON.stringify(doc), { mode: 0o600 });
    assert.throws(() => readPendingDeviceFlow(epHttps), /Unexpected device flow origin/);

    // Bare trailing ? and # in token_endpoint or base_url rejected!
    assert.throws(() => writePluginOauthCredentials(epHttps, {
      access_token: "tok",
      token_endpoint: "https://todero.app/oauth/token?",
    }), /Unexpected OAuth token endpoint origin/);
    assert.throws(() => writePluginOauthCredentials(epHttps, {
      access_token: "tok",
      token_endpoint: "https://todero.app/oauth/token#",
    }), /Unexpected OAuth token endpoint origin/);
  });

  // 2. Endpoint URL validation: bare ?/#, credentials, non-loopback http:// all rejected!
  for (const badUrl of [
    "https://todero.app/mcp?",
    "https://todero.app/mcp#",
    "https://todero.app/mcp?foo=1",
    "https://user:pass@todero.app/mcp",
    "http://todero.app/mcp",
    "http://localhost:3301/mcp",
    "http://127.0.0.2:3301/mcp",
    "",
  ]) {
    await assert.rejects(
      run(process.execPath, [cli, "lists"], {
        env: cleanEnv(sb, { OPENCLAW_SHOPPING_TODERO_MCP_URL: badUrl }),
      }),
      err => /HTTPS or local loopback HTTP/.test(err.stderr),
    );
  }

  // 3. Discovery rejects mismatched issuer, bare ? in token_endpoint, and device_code leaked in user_code or URL-encoded verification_uri_complete!
  let metaMode = "bad_issuer";
  let devMode = "user_code_leak";
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const c of req) body += c;
    const origin = `http://127.0.0.1:${server.address().port}`;
    if (req.url === "/.well-known/oauth-authorization-server") {
      if (metaMode === "bad_issuer") {
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
          issuer: "https://evil-issuer.example",
          device_authorization_endpoint: `${origin}/oauth/authorize_device`,
          token_endpoint: `${origin}/oauth/token`,
          todero_cli_client_id: "cid-1",
        }));
      } else if (metaMode === "bare_query_token") {
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
          issuer: origin,
          device_authorization_endpoint: `${origin}/oauth/authorize_device`,
          token_endpoint: `${origin}/oauth/token?`,
          todero_cli_client_id: "cid-1",
        }));
      } else {
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
          issuer: origin,
          device_authorization_endpoint: `${origin}/oauth/authorize_device`,
          token_endpoint: `${origin}/oauth/token`,
          todero_cli_client_id: "cid-1",
        }));
      }
      return;
    }
    if (req.url === "/oauth/authorize_device") {
      const secret = "dev+secret/code";
      const reply = devMode === "user_code_leak"
        ? { device_code: secret, user_code: secret, verification_uri: `${origin}/oauth/device`, expires_in: 300, interval: 1 }
        : { device_code: secret, user_code: "OK-1234", verification_uri: `${origin}/oauth/device`, verification_uri_complete: `${origin}/oauth/device?x=${encodeURIComponent(secret)}`, expires_in: 300, interval: 1 };
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(reply));
      return;
    }
    res.writeHead(404).end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(r => server.close(r));
  });
  const mcpUrl = `http://127.0.0.1:${server.address().port}/mcp`;

  metaMode = "bad_issuer";
  await assert.rejects(run(process.execPath, [cli, "login", "--no-wait"], { env: cleanEnv(sb, { OPENCLAW_SHOPPING_TODERO_MCP_URL: mcpUrl }) }));
  metaMode = "bare_query_token";
  await assert.rejects(run(process.execPath, [cli, "login", "--no-wait"], { env: cleanEnv(sb, { OPENCLAW_SHOPPING_TODERO_MCP_URL: mcpUrl }) }));
  metaMode = "ok";
  devMode = "user_code_leak";
  await assert.rejects(run(process.execPath, [cli, "login", "--no-wait"], { env: cleanEnv(sb, { OPENCLAW_SHOPPING_TODERO_MCP_URL: mcpUrl }) }));
  devMode = "encoded_uri_leak";
  await assert.rejects(run(process.execPath, [cli, "login", "--no-wait"], { env: cleanEnv(sb, { OPENCLAW_SHOPPING_TODERO_MCP_URL: mcpUrl }) }));
});

test("QA03-S08-07: expires_in edge cases (1e20, 0, -5, string, omitted refresh_token, invalid_client) and invalid_grant device cleanup", async t => {
  const sb = makeSandbox(t, "todero-s08-07-");
  const ep = new URL("https://todero.app/mcp");

  await withEnv(cleanEnv(sb), async () => {
    const oauthFile = writePluginOauthCredentials(ep, {
      access_token: "old-tok",
      refresh_token: "ref-keep",
      client_id: "cid-1",
      expires_at: new Date(Date.now() - 5000).toISOString(),
    });

    // 1. Huge expires_in (1e20) clamps cleanly without RangeError & rotates refresh_token!
    const st1 = await localToderoState(ep, false, {
      refreshToken: async () => ({ access_token: "tok-huge", refresh_token: "ref-2", expires_in: 1e20 }),
    });
    assert.equal(st1.bearer, "tok-huge");
    const doc1 = JSON.parse(readFileSync(oauthFile, "utf8"));
    assert.equal(doc1.refresh_token, "ref-2");
    assert.ok(Date.parse(doc1.expires_at) > Date.now());

    // 2. expires_in: 0 persists an immediately expired timestamp (NEVER deletes expires_at to infinite!) and retains refresh_token when omitted!
    const fixedNow = Date.now() + 10_000;
    doc1.expires_at = new Date(fixedNow - 5000).toISOString();
    writeFileSync(oauthFile, JSON.stringify(doc1), { mode: 0o600 });
    const st2 = await localToderoState(ep, false, {
      now: () => fixedNow,
      refreshToken: async () => ({ access_token: "tok-zero", expires_in: 0 }),
    });
    assert.equal(st2.bearer, "tok-zero");
    const doc2 = JSON.parse(readFileSync(oauthFile, "utf8"));
    assert.equal(doc2.expires_at, new Date(fixedNow).toISOString());
    assert.equal(doc2.refresh_token, "ref-2", "omitted refresh_token preserves previous refresh_token");

    // 3. Stringified expires_in: "7200" works cleanly!
    const st3 = await localToderoState(ep, false, {
      now: () => fixedNow,
      refreshToken: async () => ({ access_token: "tok-str", refresh_token: "ref-3", expires_in: "7200" }),
    });
    assert.equal(st3.bearer, "tok-str");
    const doc3 = JSON.parse(readFileSync(oauthFile, "utf8"));
    assert.equal(doc3.expires_at, new Date(fixedNow + 7200_000).toISOString());

    // 4. Invalid non-null refresh_token in refresh reply is rejected!
    doc3.expires_at = new Date(Date.now() - 5000).toISOString();
    writeFileSync(oauthFile, JSON.stringify(doc3), { mode: 0o600 });
    await assert.rejects(
      () => localToderoState(ep, false, {
        refreshToken: async () => ({ access_token: "tok-bad-ref", refresh_token: "bad\r\ntok", expires_in: 3600 }),
      }),
      /Invalid OAuth token refresh response/,
    );
  });

  // 5. Device flow invalid_grant clears .device.json & huge interval/expires_in clamp safely; refresh invalid_client returns login_required!
  let tokenReply = { status: 400, body: { error: "invalid_grant" } };
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const c of req) body += c;
    const origin = `http://127.0.0.1:${server.address().port}`;
    if (req.url === "/.well-known/oauth-authorization-server") {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
        issuer: origin,
        device_authorization_endpoint: `${origin}/oauth/authorize_device`,
        token_endpoint: `${origin}/oauth/token`,
        todero_cli_client_id: "cid-1",
      }));
      return;
    }
    if (req.url === "/oauth/authorize_device") {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
        device_code: "dc-clamp",
        user_code: "CLMP-1234",
        verification_uri: `${origin}/oauth/device`,
        expires_in: 1e20,
        interval: 1e12,
      }));
      return;
    }
    if (req.url === "/oauth/token") {
      res.writeHead(tokenReply.status, { "content-type": "application/json" }).end(JSON.stringify(tokenReply.body));
      return;
    }
    res.writeHead(404).end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(r => server.close(r));
  });
  const mcpUrl = `http://127.0.0.1:${server.address().port}/mcp`;

  const started = JSON.parse((await run(process.execPath, [cli, "login", "--no-wait"], {
    env: cleanEnv(sb, { OPENCLAW_SHOPPING_TODERO_MCP_URL: mcpUrl }),
  })).stdout);
  assert.equal(started.ok, true);
  assert.ok(started.interval <= 60, "huge interval must be clamped");
  assert.ok(started.expires_in <= 10 * 365 * 86400, "huge expires_in must be clamped");

  const stateDir = join(sb.state, "openclaw-shopping", "todero");
  assert.equal(readdirSync(stateDir).some(n => n.endsWith(".device.json")), true);

  let errInv;
  try {
    await run(process.execPath, [cli, "login", "--complete", "--no-wait"], {
      env: cleanEnv(sb, { OPENCLAW_SHOPPING_TODERO_MCP_URL: mcpUrl }),
    });
    assert.fail("expected invalid_grant failure");
  } catch (e) { errInv = e; }
  const invJson = JSON.parse(errInv.stdout);
  assert.equal(invJson.ok, false);
  assert.equal(invJson.error.code, "invalid_grant");
  assert.equal(readdirSync(stateDir).some(n => n.endsWith(".device.json")), false, "dead .device.json must be removed on invalid_grant");

  // Refresh returning 400 invalid_client -> structured login_required (never creates .key)!
  tokenReply = { status: 400, body: { error: "invalid_client" } };
  const credDir = join(sb.config, "todero");
  mkdirSync(credDir, { recursive: true, mode: 0o700 });
  writeFileSync(join(credDir, "credentials.json"), JSON.stringify({
    base_url: `http://127.0.0.1:${server.address().port}`,
    access_token: "expired-tok",
    refresh_token: "ref-1",
    client_id: "deleted-client",
    expires_at: new Date(Date.now() - 5000).toISOString(),
  }), { mode: 0o600 });
  chmodSync(join(credDir, "credentials.json"), 0o600);
  let errClient;
  try {
    await run(process.execPath, [cli, "lists"], {
      env: cleanEnv(sb, { OPENCLAW_SHOPPING_TODERO_MCP_URL: mcpUrl }),
    });
    assert.fail("expected login_required");
  } catch (e) { errClient = e; }
  assert.equal(JSON.parse(errClient.stdout).error.code, "login_required");
  assert.equal(readdirSync(stateDir).some(n => n.endsWith(".key")), false);
});

test("QA03-S08-08: bounded HTTP responses, HTML 502/429 handling, strict CLI flags, empty --email/--list-id, and email validation", async t => {
  const sb = makeSandbox(t, "todero-s08-08-");
  let requestCount = 0;
  let mode = "huge_oauth";

  const server = createServer(async (req, res) => {
    requestCount += 1;
    let body = "";
    for await (const c of req) body += c;
    if (mode === "huge_oauth" && req.url === "/.well-known/oauth-authorization-server") {
      // >64 KiB OAuth metadata JSON response (no Content-Length -> tests streaming byte cap!)
      res.writeHead(200, { "content-type": "application/json" });
      res.write('{"issuer":"http://127.0.0.1","pad":"');
      res.write("x".repeat(80 * 1024));
      res.end('"}');
      return;
    }
    if (mode === "html_502") {
      res.writeHead(502, { "content-type": "text/html" }).end("<html><body>502 Bad Gateway INTERNAL_SECRET_TRACE</body></html>");
      return;
    }
    if (mode === "http_429") {
      res.writeHead(429, { "content-type": "text/plain" }).end("Rate limit exceeded");
      return;
    }
    if (mode === "huge_mcp" && req.url === "/mcp") {
      res.writeHead(200, { "content-type": "application/json" });
      res.write('{"jsonrpc":"2.0","id":1,"result":{"pad":"');
      const chunk = "a".repeat(512 * 1024);
      for (let i = 0; i < 9; i++) res.write(chunk); // 4.5 MiB > 4 MiB cap
      res.end('"}}');
      return;
    }
    res.writeHead(404).end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(r => server.close(r));
  });
  const mcpUrl = `http://127.0.0.1:${server.address().port}/mcp`;

  // 1. All local CLI validation failures happen with ZERO network calls!
  const beforeLocal = requestCount;
  // Empty --email must NOT silently bypass OPENCLAW_SHOPPING_TODERO_EMAIL!
  await assert.rejects(
    run(process.execPath, [cli, "lists", "--email", ""], {
      env: cleanEnv(sb, { OPENCLAW_SHOPPING_TODERO_MCP_URL: mcpUrl, OPENCLAW_SHOPPING_TODERO_EMAIL: "alice@example.com" }),
    }),
    err => /valid email/i.test(err.stderr),
  );
  // Empty --list-id must NOT be silently ignored!
  await assert.rejects(
    run(process.execPath, [cli, "pull", "wishlist", "--list-id", ""], {
      env: cleanEnv(sb, { OPENCLAW_SHOPPING_TODERO_MCP_URL: mcpUrl }),
    }),
    err => /positive integer list ID/i.test(err.stderr),
  );
  // Invalid emails (overlong >254, malformed domain, whitespace, control char) rejected locally!
  for (const badEmail of ["a".repeat(250) + "@example.com", "a@b..c", "a@.com", "a b@example.com", "a@b\x07.com"]) {
    await assert.rejects(
      run(process.execPath, [cli, "check-email", badEmail], {
        env: cleanEnv(sb, { OPENCLAW_SHOPPING_TODERO_MCP_URL: mcpUrl }),
      }),
      err => /valid email/i.test(err.stderr),
    );
  }
  // Invalid --client-id and huge --timeout rejected BEFORE network calls!
  await assert.rejects(
    run(process.execPath, [cli, "login", "--no-wait", "--client-id", "bad id"], {
      env: cleanEnv(sb, { OPENCLAW_SHOPPING_TODERO_MCP_URL: mcpUrl }),
    }),
    err => /client ID/i.test(err.stderr),
  );
  await assert.rejects(
    run(process.execPath, [cli, "login", "--no-wait", "--timeout", "999999"], {
      env: cleanEnv(sb, { OPENCLAW_SHOPPING_TODERO_MCP_URL: mcpUrl }),
    }),
    err => /--timeout/i.test(err.stderr),
  );
  // Disallowed flags per subcommand & unknown flags rejected locally!
  for (const badArgs of [
    ["check-email", "alice@example.com", "--anonymous"],
    ["login", "--no-wait", "--share"],
    ["login", "--no-wait", "--email", "alice@example.com"],
    ["pull", "wishlist", "--share"],
    ["lists", "--delete"],
    ["unlink", "wishlist", "--email", "alice@example.com"],
    ["lists", "--unknown-flag"],
  ]) {
    await assert.rejects(
      run(process.execPath, [cli, ...badArgs], {
        env: cleanEnv(sb, { OPENCLAW_SHOPPING_TODERO_MCP_URL: mcpUrl }),
      }),
      err => /Usage:/i.test(err.stderr),
    );
  }
  assert.equal(requestCount, beforeLocal, "CLI validation failures must make zero network requests");

  // 2. Oversized OAuth response (>64 KiB) rejected cleanly!
  mode = "huge_oauth";
  await assert.rejects(
    run(process.execPath, [cli, "login", "--no-wait"], { env: cleanEnv(sb, { OPENCLAW_SHOPPING_TODERO_MCP_URL: mcpUrl }) }),
    err => !err.stdout && /Todero didn’t confirm/.test(err.stderr),
  );

  // 3. HTML 502 never echoes server body!
  mode = "html_502";
  await assert.rejects(
    run(process.execPath, [cli, "check-email", "alice@example.com"], { env: cleanEnv(sb, { OPENCLAW_SHOPPING_TODERO_MCP_URL: mcpUrl }) }),
    err => !err.stderr.includes("INTERNAL_SECRET_TRACE") && !err.stdout.includes("INTERNAL_SECRET_TRACE"),
  );

  // 4. HTTP 429 returns clean rate-limit message!
  mode = "http_429";
  await assert.rejects(
    run(process.execPath, [cli, "login", "--no-wait"], { env: cleanEnv(sb, { OPENCLAW_SHOPPING_TODERO_MCP_URL: mcpUrl }) }),
    err => /Todero is busy/i.test(err.stderr),
  );

  // 5. Oversized MCP response (>4 MiB) rejected cleanly!
  mode = "huge_mcp";
  await assert.rejects(
    run(process.execPath, [cli, "lists"], {
      env: cleanEnv(sb, {
        OPENCLAW_SHOPPING_TODERO_MCP_URL: mcpUrl,
        OPENCLAW_SHOPPING_TODERO_ACCESS_TOKEN: "valid-env-tok",
      }),
    }),
    err => !err.stdout && /Todero didn’t confirm/.test(err.stderr),
  );
});
