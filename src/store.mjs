import fs from "node:fs";
import path from "node:path";
import { CliError } from "./errors.mjs";
import { createIdGenerator, generateUlid } from "./ids.mjs";
import { CURRENT_SCHEMA_VERSION, MIGRATIONS, requiredTablesForVersion } from "./schema.mjs";
import { loadSqlite } from "./sqlite.mjs";
import { nameCi } from "./validate.mjs";

const SQLITE_HEADER = Buffer.from("SQLite format 3\0", "ascii");

let privateUmaskDepth = 0;
let savedOriginalUmask = null;

function acquirePrivateUmask() {
  if (privateUmaskDepth === 0) {
    savedOriginalUmask = process.umask(0o077);
  }
  privateUmaskDepth += 1;
}

function releasePrivateUmask() {
  if (privateUmaskDepth === 0) return;
  privateUmaskDepth -= 1;
  if (privateUmaskDepth === 0 && savedOriginalUmask !== null) {
    process.umask(savedOriginalUmask);
    savedOriginalUmask = null;
  }
}

export function mapSqliteError(e, dbPath) {
  if (e instanceof CliError) return e;
  const msg = (e && e.message) || String(e);
  const code = (e && (e.code || e.errcode)) || "";
  const errstr = (e && e.errstr) || "";
  const primary = typeof e?.errcode === "number" ? (e.errcode & 0xff) : null;
  const text = `${code} ${errstr} ${msg}`;
  if (primary === 5 || primary === 6 || /SQLITE_BUSY|SQLITE_LOCKED|database is locked|database table is locked/i.test(text)) {
    return new CliError("busy", "store is busy; try again shortly");
  }
  if (primary === 11 || primary === 26 || /SQLITE_NOTADB|SQLITE_CORRUPT|not a database|malformed|file is encrypted/i.test(text)) {
    return new CliError(
      "corrupt_db",
      `database at ${dbPath} is corrupt or not a database; restore from export or backup`,
    );
  }
  if (
    primary === 3 || primary === 8 || primary === 10 || primary === 13 || primary === 14 || primary === 15
    || /SQLITE_CANTOPEN|unable to open|SQLITE_READONLY|readonly database|SQLITE_IOERR|disk I\/O error|SQLITE_FULL|database or disk is full|SQLITE_PERM|access permission denied|SQLITE_PROTOCOL|locking protocol/i.test(text)
  ) {
    return new CliError("io_error", `cannot access database at ${dbPath}: ${msg}`);
  }
  return null;
}

function getUserVersion(db) {
  const row = db.prepare("PRAGMA user_version").get();
  return row.user_version;
}

function verifySqliteHeader(dbPath, size) {
  if (size < 100) {
    throw new CliError(
      "corrupt_db",
      `database at ${dbPath} is corrupt or not a database; restore from export or backup`,
    );
  }
  let fd;
  try {
    fd = fs.openSync(dbPath, "r");
    const buf = Buffer.alloc(16);
    const bytesRead = fs.readSync(fd, buf, 0, 16, 0);
    if (bytesRead < 16 || !buf.equals(SQLITE_HEADER)) {
      throw new CliError(
        "corrupt_db",
        `database at ${dbPath} is corrupt or not a database; restore from export or backup`,
      );
    }
  } catch (e) {
    if (e instanceof CliError) throw e;
    throw new CliError("io_error", `cannot read database at ${dbPath}: ${e.message}`);
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
  }
}

function verifyExpectedSchemaObjects(db, dbPath, version) {
  if (version === 0) {
    const objects = db
      .prepare("SELECT name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'")
      .all();
    if (objects.length > 0) {
      throw new CliError("corrupt_db", `database at ${dbPath} has schema objects but no schema version`);
    }
    return;
  }
  const required = requiredTablesForVersion(version);
  if (!required) return;
  const existing = new Set(
    db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name),
  );
  const missing = required.filter((t) => !existing.has(t));
  if (missing.length > 0) {
    throw new CliError(
      "corrupt_db",
      `database at ${dbPath} is missing expected tables for schema version ${version}; restore from export or backup`,
    );
  }
}

function compactIso(iso) {
  return iso.replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z").replace(/Z$/, "Z");
}

export function backupBeforeMigration(db, dbPath, oldVersion, { now, idgen } = {}) {
  const nowIso = now ? now() : new Date().toISOString();
  const gen = idgen || createIdGenerator();
  const stamp = compactIso(nowIso);
  acquirePrivateUmask();
  try {
    for (let attempt = 0; attempt < 8; attempt++) {
      const suffix = attempt === 0 ? gen() : generateUlid();
      const backupPath = `${dbPath}.backup-v${oldVersion}-${stamp}-${suffix}`;
      if (fs.existsSync(backupPath)) continue;
      const literal = backupPath.replace(/'/g, "''");
      let created = false;
      try {
        db.exec(`VACUUM INTO '${literal}'`);
        created = true;
        fs.chmodSync(backupPath, 0o600);
        return backupPath;
      } catch (e) {
        if (!created && /output file already exists/i.test((e && e.message) || "")) {
          continue;
        }
        if (created) {
          try { fs.unlinkSync(backupPath); } catch { /* ignore */ }
        }
        throw mapSqliteError(e, dbPath) || new CliError("io_error", `cannot create migration backup for ${dbPath}: ${e.message}`);
      }
    }
    throw new CliError("io_error", `cannot allocate unique migration backup path for ${dbPath}`);
  } finally {
    releasePrivateUmask();
  }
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
  if (!Number.isInteger(version) || version < 0) {
    throw new CliError("corrupt_db", `database at ${dbPath} has invalid schema version ${version}; restore from export or backup`);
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
    if (!Number.isInteger(inner) || inner < 0) {
      throw new CliError("corrupt_db", `database at ${dbPath} has invalid schema version ${inner}; restore from export or backup`);
    }
    if (inner > target) {
      throw new CliError("newer_schema", `database schema version ${inner} is newer than supported ${target}`);
    }
    if (inner === 0) {
      verifyExpectedSchemaObjects(db, dbPath, 0);
    }
    if (inner < target) {
      const pending = migrations.filter((m) => m.to > inner && m.to <= target).sort((a, b) => a.to - b.to);
      for (const m of pending) m.up(db);
      db.exec(`PRAGMA user_version = ${Number(target)}`);
    } else if (backupPath) {
      // Another concurrent process already completed migration while we prepared the backup.
      try { fs.unlinkSync(backupPath); } catch { /* ignore */ }
      backupPath = null;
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
  const dir = path.dirname(dbPath);
  const base = path.basename(dbPath);
  const files = ["", "-wal", "-shm", "-journal"].map((s) => dbPath + s);
  try {
    for (const name of fs.readdirSync(dir)) {
      if (name.startsWith(`${base}.backup-v`)) files.push(path.join(dir, name));
    }
  } catch {
    throw new CliError("io_error", "cannot enumerate private store files");
  }
  for (const file of files) {
    try {
      const st = fs.lstatSync(file);
      if (!st.isFile() || (process.getuid && st.uid !== process.getuid())) throw new Error("ownership");
      fs.chmodSync(file, 0o600);
      const after = fs.lstatSync(file);
      if (!after.isFile() || (after.mode & 0o777) !== 0o600) throw new Error("mode");
    } catch (e) {
      if (e.code !== "ENOENT") throw new CliError("io_error", "cannot secure private store files");
    }
  }
}

export async function openStore(canonicalPath, { now, idgen, lifecycleLease } = {}) {
  if (!lifecycleLease) {
    throw new CliError("internal", "openStore requires a lifecycle lease");
  }
  const mod = await loadSqlite();
  const DatabaseSync = mod.DatabaseSync;
  let existedNonEmpty = false;
  let existingSize = 0;
  try {
    const lst = fs.lstatSync(canonicalPath);
    if (!lst.isFile() || (process.getuid && lst.uid !== process.getuid())) {
      throw new CliError("io_error", `cannot secure private store files`);
    }
    existedNonEmpty = lst.size > 0;
    existingSize = lst.size;
  } catch (e) {
    if (e instanceof CliError) throw e;
    if (e.code !== "ENOENT") {
      throw new CliError("io_error", `cannot access database at ${canonicalPath}: ${e.message}`);
    }
    existedNonEmpty = false;
  }
  if (existedNonEmpty) {
    verifySqliteHeader(canonicalPath, existingSize);
  }
  secureStoreFiles(canonicalPath);
  acquirePrivateUmask();
  let db;
  try {
    db = new DatabaseSync(canonicalPath);
  } catch (e) {
    releasePrivateUmask();
    throw mapSqliteError(e, canonicalPath) || new CliError("io_error", `cannot open database at ${canonicalPath}: ${e.message}`);
  }
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    try { db.close(); } catch { /* already closed */ }
    releasePrivateUmask();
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
    if (!Number.isInteger(version) || version < 0) {
      throw new CliError(
        "corrupt_db",
        `database at ${canonicalPath} has invalid schema version ${version}; restore from export or backup`,
      );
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
      verifyExpectedSchemaObjects(db, canonicalPath, version);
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
