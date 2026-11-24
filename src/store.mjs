import fs from "node:fs";
import path from "node:path";
import { CliError } from "./errors.mjs";
import { createIdGenerator } from "./ids.mjs";
import { CURRENT_SCHEMA_VERSION, MIGRATIONS } from "./schema.mjs";
import { loadSqlite } from "./sqlite.mjs";
import { nameCi } from "./validate.mjs";

export function mapSqliteError(e, dbPath) {
  if (e instanceof CliError) return e;
  const msg = (e && e.message) || String(e);
  const code = (e && (e.code || e.errcode)) || "";
  const text = `${code} ${msg}`;
  if (/SQLITE_BUSY|SQLITE_LOCKED|database is locked|database table is locked/i.test(text)) {
    return new CliError("busy", "store is busy; try again shortly");
  }
  if (/SQLITE_NOTADB|SQLITE_CORRUPT|not a database|malformed|file is encrypted/i.test(text)) {
    return new CliError(
      "corrupt_db",
      `database at ${dbPath} is corrupt or not a database; restore from export or backup`,
    );
  }
  if (/SQLITE_CANTOPEN|unable to open/i.test(text)) {
    return new CliError("io_error", `cannot open database at ${dbPath}: ${msg}`);
  }
  return null;
}

function getUserVersion(db) {
  const row = db.prepare("PRAGMA user_version").get();
  return row.user_version;
}

function compactIso(iso) {
  return iso.replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z").replace(/Z$/, "Z");
}

export function backupBeforeMigration(db, dbPath, oldVersion, { now, idgen } = {}) {
  const nowIso = now ? now() : new Date().toISOString();
  const gen = idgen || createIdGenerator();
  const backupPath = `${dbPath}.backup-v${oldVersion}-${compactIso(nowIso)}-${gen()}`;
  const literal = backupPath.replace(/'/g, "''");
  const oldMask = process.umask(0o077);
  try { db.exec(`VACUUM INTO '${literal}'`);
    fs.chmodSync(backupPath, 0o600);
  } finally { process.umask(oldMask); }
  return backupPath;
}

export function ensureDefaultList(db, { now, idgen } = {}) {
  const nowIso = now ? now() : new Date().toISOString();
  const existing = db.prepare("SELECT id FROM lists WHERE is_default = 1").get();
  if (existing) return existing.id;
  const byName = db.prepare("SELECT id FROM lists WHERE name_ci = ?").get("wants");
  if (byName) {
    db.prepare("UPDATE lists SET is_default = 1, updated_at = ? WHERE id = ?").run(nowIso, byName.id);
    return byName.id;
  }
  const gen = idgen || createIdGenerator();
  const id = gen();
  db.prepare(
    "INSERT INTO lists(id, name, name_ci, is_default, created_at, updated_at) VALUES (?,?,?,?,?,?)",
  ).run(id, "Wants", nameCi("Wants"), 1, nowIso, nowIso);
  return id;
}

// Generic locked migration sequence (backup, then BEGIN IMMEDIATE, re-read
// version, apply pending steps). Used by openStore and by test scenarios.
export function runMigrationsWithBackup(db, dbPath, opts = {}) {
  const migrations = opts.migrations || MIGRATIONS;
  const target = opts.targetVersion ?? CURRENT_SCHEMA_VERSION;
  const now = opts.now;
  const idgen = opts.idgen;
  let version;
  try {
    version = getUserVersion(db);
  } catch (e) {
    throw mapSqliteError(e, dbPath) || e;
  }
  if (version > target) {
    throw new CliError("newer_schema", `database schema version ${version} is newer than supported ${target}`);
  }
  let backupPath = null;
  if (version > 0 && version < target) {
    backupPath = backupBeforeMigration(db, dbPath, version, { now, idgen });
  }
  try {
    db.exec("BEGIN IMMEDIATE");
  } catch (e) {
    throw mapSqliteError(e, dbPath) || e;
  }
  try {
    const inner = getUserVersion(db);
    if (inner > target) {
      throw new CliError("newer_schema", `database schema version ${inner} is newer than supported ${target}`);
    }
    if (inner === 0) {
      const tables = db
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")
        .all();
      if (tables.length > 0) {
        throw new CliError("corrupt_db", `database at ${dbPath} has tables but no schema version`);
      }
    }
    if (inner < target) {
      const pending = migrations.filter((m) => m.to > inner && m.to <= target).sort((a, b) => a.to - b.to);
      for (const m of pending) m.up(db);
      db.exec(`PRAGMA user_version = ${Number(target)}`);
    }
    if (opts.insideTransaction) opts.insideTransaction(db);
    db.exec("COMMIT");
  } catch (e) {
    try { db.exec("ROLLBACK"); } catch { /* already rolled back */ }
    throw e instanceof CliError ? e : (mapSqliteError(e, dbPath) || e);
  }
  return { backupPath, version: target };
}

function secureStoreFiles(dbPath) {
  const dir=path.dirname(dbPath),base=path.basename(dbPath);
  const files=['', '-wal', '-shm', '-journal'].map(s=>dbPath+s);
  try { for (const name of fs.readdirSync(dir)) if(name.startsWith(base+'.backup-v'))files.push(path.join(dir,name)); } catch { throw new CliError('io_error','cannot enumerate private store files'); }
  for (const file of files) {
    try {
      const st=fs.statSync(file);
      if (!st.isFile() || (process.getuid && st.uid!==process.getuid())) throw new Error('ownership');
      fs.chmodSync(file,0o600);
      if ((fs.statSync(file).mode & 0o777)!==0o600) throw new Error('mode');
    } catch (e) { if (e.code!=='ENOENT') throw new CliError('io_error','cannot secure private store files'); }
  }
}

export async function openStore(canonicalPath, { now, idgen, lifecycleLease } = {}) {
  if (!lifecycleLease) {
    throw new CliError("internal", "openStore requires a lifecycle lease");
  }
  const mod = await loadSqlite();
  const DatabaseSync = mod.DatabaseSync;
  let existedNonEmpty = false;
  try {
    const st = fs.statSync(canonicalPath);
    existedNonEmpty = st.isFile() && st.size > 0;
  } catch {
    existedNonEmpty = false;
  }
  secureStoreFiles(canonicalPath);
  const oldMask = process.umask(0o077);
  let db;
  try {
    db = new DatabaseSync(canonicalPath);
  } catch (e) {
    process.umask(oldMask);
    throw mapSqliteError(e, canonicalPath) || new CliError("io_error", `cannot open database at ${canonicalPath}: ${e.message}`);
  }
  const close = () => {
    try { db.close(); } catch { /* already closed */ }
    process.umask(oldMask);
  };
  try {
    db.exec("PRAGMA foreign_keys = ON");
    db.exec("PRAGMA busy_timeout = 2000");
    // (a0) acceptance gate: no persisting pragmas before this decision.
    let version;
    try {
      version = getUserVersion(db);
    } catch (e) {
      throw mapSqliteError(e, canonicalPath) || e;
    }
    if (version > CURRENT_SCHEMA_VERSION) {
      throw new CliError(
        "newer_schema",
        `database schema version ${version} is newer than supported ${CURRENT_SCHEMA_VERSION}`,
      );
    }
    if (existedNonEmpty) {
      let qc;
      try {
        qc = db.prepare("PRAGMA quick_check").get();
      } catch (e) {
        throw mapSqliteError(e, canonicalPath) || new CliError("corrupt_db", `database at ${canonicalPath} failed integrity check`);
      }
      const value = qc && (qc.quick_check ?? Object.values(qc)[0]);
      if (value !== "ok") {
        throw new CliError(
          "corrupt_db",
          `database at ${canonicalPath} failed integrity check; restore from export or backup`,
        );
      }
    }
    // (a) fast path
    if (version === CURRENT_SCHEMA_VERSION) {
      let defaultRow;
      try {
        defaultRow = db.prepare("SELECT id FROM lists WHERE is_default = 1").get();
      } catch (e) {
        throw mapSqliteError(e, canonicalPath) || new CliError("corrupt_db", `database at ${canonicalPath} is missing expected tables`);
      }
      if (defaultRow) {
        db.exec("PRAGMA journal_mode = WAL");
        db.exec("PRAGMA synchronous = NORMAL");
        secureStoreFiles(canonicalPath);
        return { db, path: canonicalPath, close, schemaVersion: version };
      }
    }
    // (b)-(c) locked migration plus default-list ensure, then (d) WAL.
    runMigrationsWithBackup(db, canonicalPath, {
      now,
      idgen,
      insideTransaction: (txDb) => ensureDefaultList(txDb, { now, idgen }),
    });
    db.exec("PRAGMA journal_mode = WAL");
    db.exec("PRAGMA synchronous = NORMAL");
    secureStoreFiles(canonicalPath);
    return { db, path: canonicalPath, close, schemaVersion: CURRENT_SCHEMA_VERSION };
  } catch (e) {
    close();
    if (e instanceof CliError) throw e;
    throw mapSqliteError(e, canonicalPath) || e;
  }
}
