import fs from "node:fs";
import path from "node:path";
import { itemStorageForm } from "./commands.mjs";
import { CliError } from "./errors.mjs";
import { acquireLifecycleLease } from "./lifecycle-lock.mjs";
import { canonicalizeDbPath, resolveDbPath } from "./paths.mjs";
import { RESERVED_TABLES } from "./schema.mjs";
import { mapSqliteError } from "./store.mjs";
import {
  invalid, isValidDate, isValidMoney, nameCi, validateCurrency, validateDate, validateEnum, validateMoney, validateName, validateQuantity,
} from "./validate.mjs";

function sortByCreatedId(a, b) {
  const ca = a.created_at || "";
  const cb = b.created_at || "";
  if (ca !== cb) return ca < cb ? -1 : 1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

export function exportStore(ctx, { hooks = {} } = {}) {
  const db = ctx.db;
  db.exec("BEGIN");
  try {
    const versionRow = db.prepare("PRAGMA user_version").get();
    // First read establishes the snapshot.
    const listsRaw = db.prepare("SELECT * FROM lists").all();
    if (hooks.afterExportSnapshotEstablished) hooks.afterExportSnapshotEstablished();
    const lists = listsRaw.map((r) => ({
      id: r.id, name: r.name, is_default: Boolean(r.is_default), created_at: r.created_at, updated_at: r.updated_at,
    })).sort(sortByCreatedId);
    const itemsRaw = db.prepare("SELECT * FROM items").all();
    const items = itemsRaw.map((r) => itemStorageForm(db, r)).sort(sortByCreatedId);
    const data = { lists, items };
    for (const t of RESERVED_TABLES) {
      const rows = db.prepare(`SELECT * FROM ${t}`).all().map((r) => ({ ...r }));
      rows.sort(sortByCreatedId);
      data[t] = rows;
    }
    const doc = {
      format: "openclaw-shopping-export",
      format_version: 1,
      schema_version: versionRow.user_version,
      exported_at: ctx.now(),
      data,
    };
    db.exec("COMMIT");
    return doc;
  } catch (e) {
    try { db.exec("ROLLBACK"); } catch { /* ignore */ }
    throw e;
  }
}

export const EXPORT_MIGRATION_STEPS = [];

export function migrateExportDocument(doc, steps = EXPORT_MIGRATION_STEPS) {
  let current = doc;
  for (const step of steps) current = step(current);
  return current;
}

function unwrapDocument(raw) {
  if (raw && typeof raw === "object" && raw.ok === true && raw.data && raw.data.format === "openclaw-shopping-export") {
    return raw.data;
  }
  return raw;
}

function badImport(message, details) {
  throw new CliError("invalid_input", message, details ? { details } : {});
}

function validateDocument(doc) {
  if (!doc || typeof doc !== "object") badImport("import document must be a JSON object", { field: "format" });
  if (doc.format !== "openclaw-shopping-export") badImport("import document format is not openclaw-shopping-export", { field: "format" });
  if ((doc.format_version ?? 0) > 1 || (doc.schema_version ?? 0) > 1) {
    throw new CliError("newer_schema", `import document version is newer than supported (format_version ${doc.format_version}, schema_version ${doc.schema_version})`);
  }
  const data = doc.data;
  if (!data || typeof data !== "object") badImport("import document is missing data", { field: "data" });
  for (const key of ["lists", "items", ...RESERVED_TABLES]) {
    if (data[key] !== undefined && !Array.isArray(data[key])) badImport(`import field data.${key} must be an array`, { field: `data.${key}` });
  }
  const lists = data.lists || [];
  const items = data.items || [];
  // Lists
  const listIds = new Set();
  const names = new Set();
  let defaults = 0;
  for (const l of lists) {
    if (!l.id || typeof l.id !== "string") badImport("list is missing id", { table: "lists", field: "id" });
    if (listIds.has(l.id)) badImport(`duplicate list id ${l.id}`, { table: "lists", field: "id" });
    listIds.add(l.id);
    const name = validateName(l.name, "list name");
    const ci = nameCi(name);
    if (names.has(ci)) badImport(`duplicate list name ${name}`, { table: "lists", field: "name" });
    names.add(ci);
    if (l.is_default) defaults++;
    if (!l.created_at || !l.updated_at) badImport("list is missing timestamps", { table: "lists", field: "created_at" });
  }
  if (defaults > 1) badImport("import document has more than one default list", { table: "lists", field: "is_default" });
  // Items
  const itemIds = new Set();
  for (const it of items) {
    if (!it.id || typeof it.id !== "string") badImport("item is missing id", { table: "items", field: "id" });
    if (itemIds.has(it.id)) badImport(`duplicate item id ${it.id}`, { table: "items", field: "id" });
    itemIds.add(it.id);
    validateName(it.title, "title");
    if (!listIds.has(it.list_id)) badImport(`item ${it.id} references a list absent from the document`, { table: "items", field: "list_id" });
    if (it.kind !== undefined) validateEnum(it.kind, ["specific", "need"], "kind");
    if (it.status !== undefined) validateEnum(it.status, ["active", "purchased", "archived"], "status");
    if (it.priority !== undefined) validateEnum(it.priority, ["low", "medium", "high"], "priority");
    if (it.quantity !== undefined) validateQuantity(it.quantity);
    if (it.budget !== null && it.budget !== undefined) {
      if (!it.budget.amount || !it.budget.currency) badImport("item budget needs amount and currency", { table: "items", field: "budget" });
      validateMoney(it.budget.amount, "budget amount");
      validateCurrency(it.budget.currency, "budget currency");
      if (it.budget.kind) validateEnum(it.budget.kind, ["firm_max", "target"], "budget kind");
    }
    if (it.purchase !== null && it.purchase !== undefined) {
      if (it.purchase.date) validateDate(it.purchase.date, "purchase date");
      if (it.purchase.amount) validateMoney(it.purchase.amount, "purchase amount");
      if (it.purchase.currency) validateCurrency(it.purchase.currency, "purchase currency");
      if (Boolean(it.purchase.amount) !== Boolean(it.purchase.currency) && (it.purchase.amount || it.purchase.currency)) {
        badImport("purchase amount and currency must be together", { table: "items", field: "purchase" });
      }
    }
    if (it.requirements) {
      for (const k of ["must", "prefer", "avoid"]) {
        if (it.requirements[k] !== undefined && !Array.isArray(it.requirements[k])) badImport(`requirements.${k} must be an array`, { table: "items", field: "requirements" });
      }
    }
  }
  // Reserved
  const candidateIds = new Set((data.candidate_offers || []).map((r) => r.id));
  for (const t of RESERVED_TABLES) {
    const rows = data[t] || [];
    const seen = new Set();
    for (const r of rows) {
      if (!r.id) badImport(`${t} row is missing id`, { table: t, field: "id" });
      if (seen.has(r.id)) badImport(`duplicate ${t} id ${r.id}`, { table: t, field: "id" });
      seen.add(r.id);
      if (r.item_id !== null && r.item_id !== undefined && t !== "todero_mappings" && !itemIds.has(r.item_id)) {
        badImport(`${t} row references an item absent from the document`, { table: t, field: "item_id" });
      }
      if (t === "decisions") {
        if (r.decision !== null && r.decision !== undefined && !["accepted", "rejected"].includes(r.decision)) {
          badImport("decisions.decision is not a valid value", { table: t, field: "decision" });
        }
        if (r.candidate_id !== null && r.candidate_id !== undefined && !candidateIds.has(r.candidate_id)) {
          badImport("decisions row references a candidate absent from the document", { table: t, field: "candidate_id" });
        }
      }
      if (t === "watches" && r.status !== null && r.status !== undefined && !["active", "paused", "stopped", "expired"].includes(r.status)) {
        badImport("watches.status is not a valid value", { table: t, field: "status" });
      }
      if (t === "todero_mappings") {
        if (r.local_entity_type !== null && r.local_entity_type !== undefined && !["list", "item"].includes(r.local_entity_type)) {
          badImport("todero_mappings.local_entity_type is not a valid value", { table: t, field: "local_entity_type" });
        }
        if (!r.local_id || !r.todero_id) badImport("todero_mappings row is missing local_id or todero_id", { table: t, field: "local_id" });
      }
      for (const amountField of ["price_amount", "delivery_amount", "target_amount"]) {
        if (r[amountField] !== null && r[amountField] !== undefined && !isValidMoney(r[amountField])) {
          badImport(`${t}.${amountField} is not a valid amount`, { table: t, field: amountField });
        }
      }
    }
  }
  return doc;
}

function countRows(db, table) {
  return db.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get().c;
}

export function importStore(ctx, rawDoc, { hooks = {} } = {}) {
  const db = ctx.db;
  let doc = unwrapDocument(rawDoc);
  validateDocument(doc);
  doc = migrateExportDocument(doc);
  validateDocument(doc);
  const data = doc.data;
  // Capture placeholder identity (optimistic; authority is the locked re-read).
  let placeholder = null;
  const preLists = db.prepare("SELECT * FROM lists").all();
  if (preLists.length === 1 && preLists[0].is_default && countRows(db, "items") === 0 && RESERVED_TABLES.every((t) => countRows(db, t) === 0)) {
    placeholder = { id: preLists[0].id, updated_at: preLists[0].updated_at };
  }
  if (hooks.beforeImportLock) hooks.beforeImportLock();
  try {
    db.exec("BEGIN IMMEDIATE");
  } catch (e) {
    throw mapSqliteError(e, ctx.dbPath) || e;
  }
  try {
    const nowLists = db.prepare("SELECT * FROM lists").all();
    const counts = {
      lists: nowLists.length,
      items: countRows(db, "items"),
    };
    for (const t of RESERVED_TABLES) counts[t] = countRows(db, t);
    const reservedEmpty = RESERVED_TABLES.every((t) => counts[t] === 0);
    const shapeEmpty = nowLists.length === 1 && counts.items === 0 && reservedEmpty && Boolean(nowLists[0].is_default);
    const identityOk = placeholder && nowLists.length === 1 && nowLists[0].id === placeholder.id && nowLists[0].updated_at === placeholder.updated_at;
    if (!shapeEmpty || !identityOk) {
      throw new CliError("store_not_empty", "import requires an empty store", { details: counts });
    }
    const warnings = [];
    const lists = data.lists || [];
    const items = data.items || [];
    const hasDefault = lists.some((l) => l.is_default);
    if (lists.length === 0) {
      warnings.push({ code: "kept_default_list", message: "export contained no lists; kept the existing default list" });
    } else {
      db.prepare("DELETE FROM lists WHERE id = ?").run(placeholder.id);
      lists.forEach((l, idx) => {
        const isDefault = l.is_default ? 1 : (!hasDefault && idx === 0 ? 1 : 0);
        db.prepare("INSERT INTO lists(id,name,name_ci,is_default,created_at,updated_at) VALUES (?,?,?,?,?,?)")
          .run(l.id, validateName(l.name, "list name"), nameCi(l.name), isDefault, l.created_at, l.updated_at);
      });
      if (!hasDefault) warnings.push({ code: "promoted_default_list", message: "export had no default list; the first list was promoted to default" });
    }
    for (const it of items) {
      const budget = it.budget || null;
      const purchase = it.status === "active" ? null : (it.purchase || null);
      db.prepare(`INSERT INTO items(id,list_id,title,kind,status,link,model,variant,condition,category,recipient,quantity,notes,priority,shortlisted,budget_amount,budget_currency,budget_kind,purchase_date,purchase_amount,purchase_currency,purchase_where,created_at,updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run(it.id, it.list_id, validateName(it.title, "title"), it.kind || "need", it.status || "active",
          it.link ?? null, it.model ?? null, it.variant ?? null, it.condition ?? null, it.category ?? null, it.recipient ?? null,
          it.quantity ?? 1, it.notes ?? null, it.priority || "medium", it.shortlisted ? 1 : 0,
          budget ? validateMoney(budget.amount) : null, budget ? validateCurrency(budget.currency) : null, budget ? (budget.kind || "target") : null,
          purchase ? (purchase.date ?? null) : null, purchase && purchase.amount ? validateMoney(purchase.amount) : null,
          purchase && purchase.currency ? validateCurrency(purchase.currency) : null, purchase ? (purchase.where ?? null) : null,
          it.created_at, it.updated_at);
      const req = it.requirements || {};
      for (const k of ["must", "prefer", "avoid"]) {
        (req[k] || []).forEach((text, i) => {
          db.prepare("INSERT INTO item_requirements(id,item_id,kind,text,position,created_at) VALUES (?,?,?,?,?,?)")
            .run(ctx.idgen(), it.id, k, text, i, it.created_at);
        });
      }
    }
    for (const t of RESERVED_TABLES) {
      for (const r of data[t] || []) {
        const cols = Object.keys(r);
        const sql = `INSERT INTO ${t}(${cols.join(",")}) VALUES (${cols.map(() => "?").join(",")})`;
        db.prepare(sql).run(...cols.map((c) => (typeof r[c] === "boolean" ? (r[c] ? 1 : 0) : r[c])));
      }
    }
    const fk = db.prepare("PRAGMA foreign_key_check").all();
    if (fk.length) {
      throw new CliError("invalid_input", `import failed foreign key check on ${fk[0].table}`, { details: { table: fk[0].table } });
    }
    db.exec("COMMIT");
    const out = { counts: { lists: (data.lists || []).length, items: items.length } };
    for (const t of RESERVED_TABLES) out.counts[t] = (data[t] || []).length;
    if (warnings.length) out.warnings = warnings;
    return out;
  } catch (e) {
    try { db.exec("ROLLBACK"); } catch { /* ignore */ }
    if (e instanceof CliError) throw e;
    const text = `${e.code || ""} ${e.message || ""}`;
    if (/SQLITE_CONSTRAINT|CONSTRAINT/i.test(text)) {
      const m = /(?:failed:\s*)([a-z_]+\.[a-z_]+)?/i.exec(e.message || "");
      throw new CliError("invalid_input", `import failed a constraint: ${e.message}`, { details: { constraint: e.message, table: m && m[1] ? m[1].split(".")[0] : undefined } });
    }
    throw mapSqliteError(e, ctx.dbPath) || e;
  }
}

export async function deleteAll(input, { hooks = {} } = {}) {
  const { flag, env = process.env, home, cwd, confirm } = input || {};
  if (!confirm) {
    throw new CliError("confirmation_required", "delete-all requires --confirm-delete-all");
  }
  const resolved = resolveDbPath({ flag, env, home, cwd });
  const canonical = canonicalizeDbPath(resolved, { createParent: true, cwd });
  const lease = await acquireLifecycleLease(canonical, { mode: "exclusive", timeoutMs: 2000 });
  const removed = [];
  let existed = false;
  try {
    if (hooks.afterDeleteExclusiveAcquired) hooks.afterDeleteExclusiveAcquired();
    existed = fs.existsSync(canonical);
    const targets = [canonical, `${canonical}-wal`, `${canonical}-shm`, `${canonical}-journal`];
    const dir = path.dirname(canonical);
    const base = path.basename(canonical);
    let entries = [];
    try { entries = fs.readdirSync(dir); } catch { entries = []; }
    for (const name of entries) {
      if (name.startsWith(`${base}.backup-v`)) targets.push(path.join(dir, name));
    }
    for (const t of targets) {
      try {
        fs.unlinkSync(t);
        removed.push(t);
      } catch (e) {
        if (e.code === "ENOENT") continue;
        throw new CliError("io_error", `cannot delete ${t}: ${e.message}`, { details: { removed } });
      }
    }
    return {
      db_path: canonical,
      existed,
      removed,
      note: "Exports written elsewhere were not deleted.",
    };
  } finally {
    lease.release();
  }
}
