import fs from "node:fs";
import path from "node:path";
import { itemAdd, itemArchive, itemEdit, itemMove, itemPurchase, itemRemove, itemReopen, listCreate, listDelete, listRename } from "../../src/commands.mjs";
import { createIdGenerator } from "../../src/ids.mjs";
import { acquireLifecycleLease } from "../../src/lifecycle-lock.mjs";
import { CURRENT_SCHEMA_VERSION, MIGRATIONS } from "../../src/schema.mjs";
import { openStore, runMigrationsWithBackup } from "../../src/store.mjs";
import { deleteAll, exportStore, importStore } from "../../src/transfer.mjs";
import { watchAdd } from "../../src/watches.mjs";

const scenario = process.argv[2];
// Loaded with no scenario (e.g. collected by bare `node --test` glob): exit cleanly.
if (!scenario) process.exit(0);
const args = JSON.parse(process.argv[3] || "{}");
const mod = await import("node:sqlite");

function syncBarrier(dir, name) {
  fs.writeFileSync(path.join(dir, `${name}-ready`), "1");
  const release = path.join(dir, `${name}-release`);
  const deadline = Date.now() + 30000;
  const buf = new Int32Array(new SharedArrayBuffer(4));
  while (!fs.existsSync(release)) {
    if (Date.now() > deadline) throw new Error("barrier timeout");
    Atomics.wait(buf, 0, 0, 10);
  }
}

async function asyncHold(readyFile, releaseFile) {
  if (readyFile) fs.writeFileSync(readyFile, "1");
  process.stdout.write(`${JSON.stringify({ ready: true })}\n`);
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    if (releaseFile && fs.existsSync(releaseFile)) return;
    await new Promise((r) => setTimeout(r, 10));
  }
}

function out(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

function nowFn() {
  return () => new Date().toISOString();
}

try {
  if (scenario === "probe") {
    const db = new mod.DatabaseSync(":memory:");
    const row = db.prepare("SELECT sqlite_version() AS v").get();
    db.close();
    out({ ok: true, sqlite_version: row.v });
  } else if (scenario === "exec") {
    const db = new mod.DatabaseSync(args.db);
    if (args.params) db.prepare(args.sql).run(...args.params);
    else db.exec(args.sql);
    db.close();
    out({ ok: true });
  } else if (scenario === "query") {
    const db = new mod.DatabaseSync(args.db);
    const rows = db.prepare(args.sql).all(...(args.params || []));
    db.close();
    out({ ok: true, rows });
  } else if (scenario === "set-user-version") {
    const db = new mod.DatabaseSync(args.db);
    if (args.journalMode) db.exec(`PRAGMA journal_mode = ${args.journalMode}`);
    db.exec(`PRAGMA user_version = ${Number(args.version)}`);
    db.close();
    out({ ok: true });
  } else if (scenario === "make-v1-store") {
    const db = new mod.DatabaseSync(args.db);
    db.exec("PRAGMA foreign_keys = OFF");
    MIGRATIONS.find((m) => m.to === 1).up(db);
    db.exec("PRAGMA user_version = 1");
    for (const [table, rows] of Object.entries(args.rows || {})) {
      for (const row of rows) {
        const cols = Object.keys(row);
        db.prepare(`INSERT INTO ${table}(${cols.join(",")}) VALUES (${cols.map(() => "?").join(",")})`)
          .run(...cols.map((c) => row[c]));
      }
    }
    db.close();
    out({ ok: true });
  } else if (scenario === "create-previous-store") {
    const db = new mod.DatabaseSync(args.db);
    db.exec("PRAGMA foreign_keys = OFF");
    const target = CURRENT_SCHEMA_VERSION - 1;
    for (const m of MIGRATIONS.filter((x) => x.to <= target).sort((a, b) => a.to - b.to)) m.up(db);
    db.exec(`PRAGMA user_version = ${target}`);
    const idgen = createIdGenerator();
    const ts = "2026-01-01T00:00:00.000Z";
    const listId = (args.rows && args.rows.lists && args.rows.lists[0] && args.rows.lists[0].id) || idgen();
    if (!args.rows || !args.rows.lists) {
      db.prepare("INSERT INTO lists(id,name,name_ci,is_default,created_at,updated_at) VALUES (?,?,?,?,?,?)")
        .run(listId, "Wants", "wants", 1, ts, ts);
    }
    for (const [table, rows] of Object.entries(args.rows || {})) {
      for (const row of rows) {
        const cols = Object.keys(row);
        db.prepare(`INSERT INTO ${table}(${cols.join(",")}) VALUES (${cols.map(() => "?").join(",")})`)
          .run(...cols.map((c) => row[c]));
      }
    }
    db.close();
    out({ ok: true, default_list_id: listId, schema_version: target });
  } else if (scenario === "read-snapshot") {
    const one = new mod.DatabaseSync(args.db);
    one.exec("BEGIN");
    const first = one.prepare("SELECT budget_amount FROM items WHERE id = ?").get(args.itemId).budget_amount;
    const two = new mod.DatabaseSync(args.db);
    two.prepare("UPDATE items SET budget_amount = ? WHERE id = ?").run(args.newAmount, args.itemId);
    two.close();
    const second = one.prepare("SELECT budget_amount FROM items WHERE id = ?").get(args.itemId).budget_amount;
    one.exec("COMMIT");
    const third = one.prepare("SELECT budget_amount FROM items WHERE id = ?").get(args.itemId).budget_amount;
    one.close();
    out({ ok: true, first, second, third });
  } else if (scenario === "insert-reserved") {
    const db = new mod.DatabaseSync(args.db);
    const cols = Object.keys(args.row);
    db.prepare(`INSERT INTO ${args.table}(${cols.join(",")}) VALUES (${cols.map(() => "?").join(",")})`)
      .run(...cols.map((c) => args.row[c]));
    db.close();
    out({ ok: true });
  } else if (scenario === "hold-busy") {
    const db = new mod.DatabaseSync(args.db);
    db.exec("PRAGMA busy_timeout = 5000");
    db.exec("BEGIN IMMEDIATE");
    if (args.sql) db.prepare(args.sql).run(...(args.params || []));
    await asyncHold(args.readyFile, args.releaseFile);
    try { db.exec("COMMIT"); } catch { /* ignore */ }
    db.close();
    out({ ok: true, done: true });
  } else if (scenario === "hold-private-store") {
    process.umask(0);
    const lease=await acquireLifecycleLease(args.db,{mode:'shared',timeoutMs:5000});
    let store;
    try {
      const now=nowFn(),idgen=createIdGenerator();
      store=await openStore(args.db,{now,idgen,lifecycleLease:lease});
      itemAdd({db:store.db,dbPath:args.db,now,idgen},{positionals:['private live store'],flags:{}});
      await asyncHold(args.readyFile,args.releaseFile);
    } finally {if(store)store.close();lease.release();}
    out({ok:true});
  } else if (scenario === "hold-store") {
    const lease = await acquireLifecycleLease(args.db, { mode: "shared", timeoutMs: 5000 });
    let db = null;
    try {
      if (!args.leaseOnly) {
        db = new mod.DatabaseSync(args.db);
        db.exec("PRAGMA foreign_keys = ON");
        db.exec("PRAGMA busy_timeout = 5000");
        if (args.beginImmediate) {
          db.exec("BEGIN IMMEDIATE");
          if (args.sql) db.prepare(args.sql).run(...(args.params || []));
        }
      }
      await asyncHold(args.readyFile, args.releaseFile);
      if (db && args.beginImmediate) {
        try { db.exec("COMMIT"); } catch { /* ignore */ }
      }
    } finally {
      if (db) { try { db.close(); } catch { /* ignore */ } }
      lease.release();
    }
    out({ ok: true, done: true });
  } else if (scenario === "migration-runner") {
    const now = nowFn();
    const idgen = createIdGenerator();
    const lease = await acquireLifecycleLease(args.db, { mode: "shared", timeoutMs: 5000 });
    let store = null;
    try {
      store = await openStore(args.db, { now, idgen, lifecycleLease: lease });
      const target = CURRENT_SCHEMA_VERSION + 1;
      const migrations = [
        {
          to: target,
          up(db) {
            if (args.failing) {
              db.exec("CREATE TABLE throwaway_marker(id TEXT)");
              throw new Error("intentional migration failure");
            }
            db.exec("CREATE TABLE throwaway_marker(id TEXT)");
            db.prepare("INSERT INTO throwaway_marker(id) VALUES ('x')").run();
          },
        },
      ];
      try {
        const result = runMigrationsWithBackup(store.db, args.db, { migrations, targetVersion: target, now, idgen });
        out({ ok: true, backupPath: result.backupPath, user_version: store.db.prepare("PRAGMA user_version").get().user_version });
      } catch (e) {
        out({
          ok: false,
          error: e.message,
          user_version: store.db.prepare("PRAGMA user_version").get().user_version,
        });
      }
    } finally {
      if (store) store.close();
      lease.release();
    }
  } else if (scenario === "export-paused") {
    const now = nowFn();
    const idgen = createIdGenerator();
    const lease = await acquireLifecycleLease(args.db, { mode: "shared", timeoutMs: 5000 });
    let store = null;
    try {
      store = await openStore(args.db, { now, idgen, lifecycleLease: lease });
      const ctx = { db: store.db, dbPath: args.db, now, idgen };
      const doc = exportStore(ctx, {
        hooks: { afterExportSnapshotEstablished: () => syncBarrier(args.dir, "export") },
      });
      fs.writeFileSync(path.join(args.dir, "export-doc.json"), JSON.stringify(doc));
      out({ ok: true });
    } finally {
      if (store) store.close();
      lease.release();
    }
  } else if (scenario === "import-paused") {
    const now = nowFn();
    const idgen = createIdGenerator();
    const lease = await acquireLifecycleLease(args.db, { mode: "shared", timeoutMs: 5000 });
    let store = null;
    try {
      store = await openStore(args.db, { now, idgen, lifecycleLease: lease });
      const ctx = { db: store.db, dbPath: args.db, now, idgen };
      const doc = JSON.parse(fs.readFileSync(args.docPath, "utf8"));
      try {
        const result = importStore(ctx, doc, {
          hooks: { beforeImportLock: () => syncBarrier(args.dir, "import") },
        });
        out({ ok: true, counts: result.counts });
      } catch (e) {
        out({ ok: false, code: e.code || "internal", message: e.message });
      }
    } finally {
      if (store) store.close();
      lease.release();
    }
  } else if (scenario === "partial-merge-race") {
    // Inject a committed concurrent write in the window between the
    // command's initial read and its BEGIN IMMEDIATE, then check the
    // partial (merge/preserve) edit does not restore stale fields.
    const now = nowFn();
    const idgen = createIdGenerator();
    const lease = await acquireLifecycleLease(args.db, { mode: "shared", timeoutMs: 5000 });
    let store = null;
    try {
      store = await openStore(args.db, { now, idgen, lifecycleLease: lease });
      const real = store.db;
      const racingDb = (onBegin) => {
        let fired = false;
        return new Proxy(real, {
          get(t, prop) {
            if (prop === "exec") {
              return (sql) => {
                if (sql === "BEGIN IMMEDIATE" && !fired) { fired = true; onBegin(); }
                return t.exec(sql);
              };
            }
            const v = t[prop];
            return typeof v === "function" ? v.bind(t) : v;
          },
        });
      };
      const ctx = { db: real, dbPath: args.db, now, idgen };
      const added = itemAdd(ctx, {
        positionals: ["race item"],
        flags: { "budget-amount": "10", "budget-currency": "GBP", "budget-kind": "target" },
      });
      const id = added.data.item.id;
      const edited = itemEdit(
        { ...ctx, db: racingDb(() => real.prepare("UPDATE items SET budget_amount='20.00' WHERE id=?").run(id)) },
        { positionals: [id], flags: { "budget-kind": "firm_max" } },
      );
      const added2 = itemAdd(ctx, { positionals: ["race purchase"], flags: {} });
      const id2 = added2.data.item.id;
      itemPurchase(ctx, {
        positionals: [id2],
        flags: { date: "2026-11-01", price: "10", currency: "GBP", where: "shop-a" },
      });
      const repurchased = itemPurchase(
        { ...ctx, db: racingDb(() => real.prepare("UPDATE items SET purchase_amount='20.00', purchase_currency='EUR' WHERE id=?").run(id2)) },
        { positionals: [id2], flags: { where: "shop-b" } },
      );
      out({ ok: true, budget: edited.data.item.budget, purchase: repurchased.data.item.purchase });
    } finally {
      if (store) store.close();
      lease.release();
    }
  } else if (scenario === "watch-add-race") {
    // A purchase committed between watchAdd's initial item read and its
    // insert txn must block creation (re-read inside the txn).
    const now = nowFn();
    const idgen = createIdGenerator();
    const lease = await acquireLifecycleLease(args.db, { mode: "shared", timeoutMs: 5000 });
    let store = null;
    try {
      store = await openStore(args.db, { now, idgen, lifecycleLease: lease });
      const real = store.db;
      const ctx = { db: real, dbPath: args.db, now, idgen };
      const added = itemAdd(ctx, {
        positionals: ["race watch item"],
        flags: { kind: "specific", model: "M1", variant: "black", "budget-amount": "200", "budget-currency": "GBP" },
      });
      const id = added.data.item.id;
      let fired = false;
      const racingDb = new Proxy(real, {
        get(t, prop) {
          if (prop === "exec") {
            return (sql) => {
              if (sql === "BEGIN IMMEDIATE" && !fired) {
                fired = true;
                t.prepare("UPDATE items SET status='purchased' WHERE id=?").run(id);
              }
              return t.exec(sql);
            };
          }
          const v = t[prop];
          return typeof v === "function" ? v.bind(t) : v;
        },
      });
      try {
        watchAdd({ ...ctx, db: racingDb }, { positionals: [id], flags: { "target-amount": "120" } });
        out({ ok: true, created: true, watches: real.prepare("SELECT COUNT(*) AS c FROM watches").get().c });
      } catch (e) {
        out({ ok: true, created: false, code: e.code || "internal", watches: real.prepare("SELECT COUNT(*) AS c FROM watches").get().c });
      }
    } finally {
      if (store) store.close();
      lease.release();
    }
  } else if (scenario === "slice02-toctou-races") {
    const now = nowFn();
    const idgen = createIdGenerator();
    const lease = await acquireLifecycleLease(args.db, { mode: "shared", timeoutMs: 5000 });
    let store = null;
    try {
      store = await openStore(args.db, { now, idgen, lifecycleLease: lease });
      const real = store.db;
      const baseCtx = { db: real, dbPath: args.db, now, idgen };
      const racingCtx = (onBegin) => {
        let fired = false;
        const db = new Proxy(real, {
          get(t, prop) {
            if (prop === "exec") {
              return (sql) => {
                if (sql === "BEGIN IMMEDIATE" && !fired) { fired = true; onBegin(); }
                return t.exec(sql);
              };
            }
            const v = t[prop];
            return typeof v === "function" ? v.bind(t) : v;
          },
        });
        return { ...baseCtx, db };
      };
      const capture = (fn) => {
        try { return { ok: true, data: fn().data }; }
        catch (e) { return { ok: false, code: e.code || "internal", message: e.message }; }
      };
      const l1 = listCreate(baseCtx, { positionals: ["RaceEmpty1"], flags: {} }).data.list;
      const deleteNonEmpty = capture(() =>
        listDelete(racingCtx(() => itemAdd(baseCtx, { positionals: ["Sneaky1"], flags: { list: l1.id } })), { positionals: [l1.id], flags: {} }),
      );
      const l2 = listCreate(baseCtx, { positionals: ["RaceEmpty2"], flags: {} }).data.list;
      let sneaky2Id = null;
      const deleteArchive = capture(() =>
        listDelete(racingCtx(() => { sneaky2Id = itemAdd(baseCtx, { positionals: ["Sneaky2"], flags: { list: l2.id } }).data.item.id; }), { positionals: [l2.id], flags: { "archive-items": true } }),
      );
      const sneaky2Row = real.prepare("SELECT status, list_id FROM items WHERE id=?").get(sneaky2Id);
      const l3 = listCreate(baseCtx, { positionals: ["RaceRenameDel"], flags: {} }).data.list;
      const renameDeleted = capture(() =>
        listRename(racingCtx(() => real.prepare("DELETE FROM lists WHERE id=?").run(l3.id)), { positionals: [l3.id], flags: { name: "Renamed" } }),
      );
      const i1 = itemAdd(baseCtx, { positionals: ["RaceEditDel1"], flags: {} }).data.item;
      const editNotesDeleted = capture(() =>
        itemEdit(racingCtx(() => real.prepare("DELETE FROM items WHERE id=?").run(i1.id)), { positionals: [i1.id], flags: { notes: "hello" } }),
      );
      const i2 = itemAdd(baseCtx, { positionals: ["RaceEditDel2"], flags: {} }).data.item;
      const editMustDeleted = capture(() =>
        itemEdit(racingCtx(() => real.prepare("DELETE FROM items WHERE id=?").run(i2.id)), { positionals: [i2.id], flags: { must: ["fast"] } }),
      );
      const i3 = itemAdd(baseCtx, { positionals: ["RaceArchDel"], flags: {} }).data.item;
      const archiveDeleted = capture(() =>
        itemArchive(racingCtx(() => real.prepare("DELETE FROM items WHERE id=?").run(i3.id)), { positionals: [i3.id], flags: {} }),
      );
      const i4 = itemAdd(baseCtx, { positionals: ["RaceReopenDel"], flags: {} }).data.item;
      itemArchive(baseCtx, { positionals: [i4.id], flags: {} });
      const reopenDeleted = capture(() =>
        itemReopen(racingCtx(() => real.prepare("DELETE FROM items WHERE id=?").run(i4.id)), { positionals: [i4.id], flags: {} }),
      );
      const l4 = listCreate(baseCtx, { positionals: ["RaceMoveDest"], flags: {} }).data.list;
      const i5 = itemAdd(baseCtx, { positionals: ["RaceMoveItem"], flags: {} }).data.item;
      const moveDeletedDest = capture(() =>
        itemMove(racingCtx(() => real.prepare("DELETE FROM lists WHERE id=?").run(l4.id)), { positionals: [i5.id], flags: { to: l4.id } }),
      );
      const i6 = itemAdd(baseCtx, { positionals: ["RaceDoubleRemove"], flags: {} }).data.item;
      const removeDeleted = capture(() =>
        itemRemove(racingCtx(() => real.prepare("DELETE FROM items WHERE id=?").run(i6.id)), { positionals: [i6.id], flags: {} }),
      );
      out({
        ok: true,
        deleteNonEmpty,
        deleteArchive,
        sneaky2Status: sneaky2Row?.status,
        renameDeleted,
        editNotesDeleted,
        editMustDeleted,
        archiveDeleted,
        reopenDeleted,
        moveDeletedDest,
        removeDeleted,
      });
    } finally {
      if (store) store.close();
      lease.release();
    }
  } else if (scenario === "delete-paused") {
    try {
      const result = await deleteAll(
        { flag: args.db, confirm: true },
        { hooks: { afterDeleteExclusiveAcquired: () => syncBarrier(args.dir, "delete") } },
      );
      out({ ok: true, result });
    } catch (e) {
      out({ ok: false, code: e.code || "internal", message: e.message });
    }
  } else {
    out({ ok: false, error: `unknown scenario ${scenario}` });
    process.exitCode = 2;
  }
} catch (e) {
  out({ ok: false, code: e.code || "internal", error: e.message });
  process.exitCode = 1;
}
