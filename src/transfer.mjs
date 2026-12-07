import { ORDER_TABLES, backfillOrdersFromReferences, exportOrders, importOrders, orderCollectionCounts, validateOrderDocument } from "./order-transfer.mjs";
import { exportPurchases, importPurchases, purchaseCollectionCounts, validatePurchaseDocument } from "./purchase-transfer.mjs";
import { purchaseRef, purchaseText, purchaseTimestamp } from "./purchase-records.mjs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { candidateStorageForm, decisionScopeKey, effectiveRejection, itemStorageForm } from "./commands.mjs";
import { CliError } from "./errors.mjs";
import { createIdGenerator, isUlid } from "./ids.mjs";
import { acquireLifecycleLease } from "./lifecycle-lock.mjs";
import { canonicalizeDbPath, resolveDbPath } from "./paths.mjs";
import { cleanupToderoStateForStore } from "./todero-state.mjs";
import { CANDIDATE_AVAILABILITIES, CANDIDATE_CONDITIONS, CURRENT_SCHEMA_VERSION, RESERVED_TABLES } from "./schema.mjs";

export const FIRST_CLASS_TABLES = ["candidate_offers", "decisions", "order_references"];
export const WATCH_HISTORY_TABLES = ["watch_check_runs", "watch_observations", "watch_notifications", "watch_notification_offers"];
const PURCHASE_TABLES = ["purchase_attempts", "purchase_attempt_lines", "purchase_approvals", "purchase_attempt_events"];
const COUNT_TABLES = [...FIRST_CLASS_TABLES, ...RESERVED_TABLES, ...WATCH_HISTORY_TABLES, ...PURCHASE_TABLES, ...ORDER_TABLES];
const CHILD_ORPHAN_TABLES = ["item_requirements", "candidate_points", "candidate_evidence", "candidate_observations"];
export const MAX_IMPORT_BYTES = 32 * 1024 * 1024;
import { mapSqliteError } from "./store.mjs";
import {
  canonicalTimestamp, CONDITIONS, FREQUENCIES, invalid, isValidDate, isValidMoney, nameCi, validateCurrency, validateDate, validateEnum, validateMoney, validateName, validateQuantity,
} from "./validate.mjs";

function assertNoSymlinkParent(targetPath) {
  const resolved = path.resolve(targetPath);
  const parent = path.dirname(resolved);
  let parentStat;
  try {
    parentStat = fs.lstatSync(parent);
  } catch (e) {
    throw new CliError("io_error", `cannot write export to ${targetPath}: ${e.message}`);
  }
  if (parentStat.isSymbolicLink() || !parentStat.isDirectory()) {
    throw new CliError("io_error", `cannot write export to ${targetPath}: parent path must be a real directory, not a symlink`);
  }
  const stopRoots = new Set([path.resolve(process.cwd()), path.resolve(os.homedir()), path.resolve(os.tmpdir()), "/tmp", "/var"]);
  let cur = path.dirname(parent);
  while (cur && cur !== path.dirname(cur) && !stopRoots.has(cur)) {
    let st;
    try {
      st = fs.lstatSync(cur);
    } catch {
      break;
    }
    if (st.isSymbolicLink()) {
      throw new CliError("io_error", `cannot write export to ${targetPath}: parent path must not traverse a symlink`);
    }
    cur = path.dirname(cur);
  }
}

export function writeExportFile(outPath, doc) {
  if (typeof outPath !== "string" || outPath.trim() === "" || outPath.includes("\0")) {
    throw new CliError("invalid_input", "export output path must be a non-empty path without NUL bytes");
  }
  assertNoSymlinkParent(outPath);
  const openFlags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW || 0);
  let fd;
  try {
    fd = fs.openSync(outPath, openFlags, 0o600);
  } catch (e) {
    if (e.code === "EEXIST") {
      let st = null;
      try { st = fs.lstatSync(outPath); } catch { /* fall through */ }
      if (st && st.isSymbolicLink()) throw new CliError("io_error", `cannot write export to ${outPath}: refusing symlink target`);
      if (st && st.isDirectory()) throw new CliError("io_error", `cannot write export to ${outPath}: path is a directory`);
      if (st && !st.isFile()) throw new CliError("io_error", `cannot write export to ${outPath}: path is not a regular file`);
      throw new CliError("output_exists", `output file already exists: ${outPath}`);
    }
    if (e.code === "ELOOP") {
      throw new CliError("io_error", `cannot write export to ${outPath}: refusing symlink target`);
    }
    throw new CliError("io_error", `cannot write export to ${outPath}: ${e.message}`);
  }
  const payload = `${JSON.stringify(doc, null, 2)}\n`;
  let closed = false;
  try {
    fs.fchmodSync(fd, 0o600);
    fs.writeFileSync(fd, payload, "utf8");
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    closed = true;
  } catch (e) {
    if (!closed) try { fs.closeSync(fd); } catch { /* ignore */ }
    try { fs.unlinkSync(outPath); } catch { /* ignore */ }
    throw new CliError("io_error", `cannot write export to ${outPath}: ${e.message}`);
  }
}

function readBoundedFd(fd, label, maxBytes, source) {
  const chunks = [];
  const buf = Buffer.allocUnsafe(65536);
  let total = 0;
  let retries = 0;
  while (true) {
    let n;
    try {
      n = fs.readSync(fd, buf, 0, buf.length, null);
    } catch (e) {
      if (e.code === "EAGAIN" && retries < 200) {
        retries++;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
        continue;
      }
      throw new CliError("io_error", `cannot read import ${label} ${source}: ${e.message}`);
    }
    retries = 0;
    if (n === 0) break;
    total += n;
    if (total > maxBytes) {
      throw new CliError("invalid_input", `import ${label} exceeds maximum supported size of ${maxBytes} bytes`);
    }
    chunks.push(Buffer.from(buf.subarray(0, n)));
  }
  return Buffer.concat(chunks, total).toString("utf8");
}

export function readImportText(source, { maxBytes = MAX_IMPORT_BYTES } = {}) {
  if (typeof source !== "string" || source === "" || source.includes("\0")) {
    throw new CliError("invalid_input", "import path must be a non-empty path without NUL bytes");
  }
  if (source === "-") {
    return readBoundedFd(0, "input", maxBytes, "-");
  }
  const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0);
  let fd;
  try {
    fd = fs.openSync(source, openFlags);
  } catch (e) {
    if (e.code === "ENOENT") throw new CliError("not_found", `import file not found: ${source}`);
    if (e.code === "ELOOP") throw new CliError("io_error", `cannot read import file ${source}: refusing symlink`);
    throw new CliError("io_error", `cannot read import file ${source}: ${e.message}`);
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) {
      throw new CliError("io_error", `cannot read import file ${source}: not a regular file`);
    }
    if (st.size > maxBytes) {
      throw new CliError("invalid_input", `import file exceeds maximum supported size of ${maxBytes} bytes`);
    }
    return readBoundedFd(fd, "file", maxBytes, source);
  } finally {
    try { fs.closeSync(fd); } catch { /* ignore */ }
  }
}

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
    data.candidate_offers = db.prepare("SELECT * FROM candidate_offers").all()
      .map((r) => candidateStorageForm(db, r)).sort(sortByCreatedId);
    // Insertion order, never id order: it carries the latest-wins tie-break.
    data.decisions = db.prepare("SELECT * FROM decisions ORDER BY created_at ASC, rowid ASC").all()
      .map((r) => ({
        id: r.id, item_id: r.item_id, candidate_id: r.candidate_id ?? null, scope: r.scope,
        model: r.model ?? null, variant: r.variant ?? null, decision: r.decision,
        reason: r.reason ?? null, created_at: r.created_at,
      }));
    for (const t of RESERVED_TABLES) {
      const rows = db.prepare(`SELECT * FROM ${t}`).all().map((r) => ({ ...r }));
      rows.sort(sortByCreatedId);
      data[t] = rows;
    }
    for (const t of WATCH_HISTORY_TABLES) {
      const rows = db.prepare(`SELECT * FROM ${t}`).all().map((r) => ({ ...r }));
      rows.sort(sortByCreatedId);
      data[t] = rows;
    }
    exportPurchases(db,data);
    exportOrders(db,data);
    const doc = {
      format: "openclaw-shopping-export",
      format_version: 1,
      schema_version: versionRow.user_version,
      exported_at: ctx.now(),
      data,
    };
    // An export the importer would refuse must never look like a backup.
    try {
      validateDocument(doc);
    } catch (e) {
      if (e instanceof CliError && e.code === "invalid_input") {
        throw new CliError(
          "invalid_input",
          `export refused: the store is not importably restorable (${e.message}); repair the named rows (candidate edit can supply missing candidate fields) and re-export before any delete-all`,
          e.details !== undefined ? { details: e.details } : {},
        );
      }
      throw e;
    }
    for (const a of doc.data.purchase_attempts) for (const l of a.lines) delete l.open;
    db.exec("COMMIT");
    return doc;
  } catch (e) {
    try { db.exec("ROLLBACK"); } catch { /* ignore */ }
    throw e;
  }
}

const DOC_KEYS = ["format", "format_version", "schema_version", "exported_at", "data"];
const DATA_KEYS = ["lists", "items", ...COUNT_TABLES];
const LIST_KEYS = ["id", "name", "is_default", "created_at", "updated_at"];
const ITEM_KEYS = ["id", "list_id", "title", "kind", "status", "link", "model", "variant", "condition", "category", "recipient", "quantity", "notes", "priority", "shortlisted", "chosen_candidate_id", "budget", "requirements", "purchase", "created_at", "updated_at"];
const BUDGET_KEYS = ["amount", "currency", "kind"];
const REQUIREMENTS_KEYS = ["must", "prefer", "avoid"];
const CANDIDATE_KEYS = ["id", "item_id", "title", "model", "variant", "condition", "seller", "link", "price", "delivery", "availability", "pros", "cons", "unknowns", "evidence", "notes", "checked_at", "archived", "history", "created_at", "updated_at", "current_observation_id", "purchase_flow_status", "purchase_flow_reason", "purchase_flow_checked_at"];
const DECISION_KEYS = ["id", "item_id", "candidate_id", "scope", "model", "variant", "decision", "reason", "created_at"];

function assertNoNul(value, table, field, rowId) {
  if (typeof value === "string" && value.includes("\0")) {
    badImport(`${table}.${field} must not contain NUL bytes`, { table, field, ...(rowId ? { ids: [rowId] } : {}) });
  }
}

function validateMoneyPairField(value, table, field, rowId) {
  if (value === undefined) return null;
  if (value === null) return undefined;
  if (!isPlainObject(value)) badImport(`${table}.${field} must be an object or null`, { table, field, ids: rowId ? [rowId] : [] });
  for (const key of Object.keys(value)) {
    if (!["amount", "currency"].includes(key)) badImport(`${table}.${field} has unknown field ${key}`, { table, field, ids: rowId ? [rowId] : [] });
  }
  if (value.amount === undefined || value.amount === null || value.amount === "" || value.currency === undefined || value.currency === null || value.currency === "") {
    badImport(`${table}.${field} needs amount and currency`, { table, field, ids: rowId ? [rowId] : [] });
  }
  try {
    return { amount: validateMoney(value.amount, `${field} amount`), currency: validateCurrency(value.currency, `${field} currency`) };
  } catch (e) {
    badImport(e.message, { table, field, ids: rowId ? [rowId] : [] });
    return undefined;
  }
}

function decisionTimeKey(row) {
  // Canonical Z form so text ordering equals instant ordering even when the
  // document carries offset timestamps that have not been normalized yet.
  return canonicalTimestamp(row.created_at) ?? (typeof row.created_at === "string" ? row.created_at : "");
}

function blankTextToNull(value) {
  if (value === null || value === undefined) return null;
  return typeof value === "string" && value.trim() === "" ? null : value;
}

function expectedChosenFor(itemId, candidatesById, docDecisions) {
  const ordered = docDecisions
    .map((r, index) => ({ ...r, _rowid: index }))
    .filter((r) => r.item_id === itemId)
    .sort((a, b) => {
      const ka = decisionTimeKey(a);
      const kb = decisionTimeKey(b);
      return ka === kb ? a._rowid - b._rowid : (ka < kb ? -1 : 1);
    });
  const current = new Map();
  for (const r of ordered) {
    if (r.scope === "offer" && typeof r.candidate_id !== "string") continue;
    if (r.scope === "product" && typeof r.model !== "string") continue;
    current.set(decisionScopeKey(r), r);
  }
  const accepted = [...current.values()]
    .filter((r) => r.scope === "offer" && r.decision === "accepted")
    .sort((a, b) => {
      const ka = decisionTimeKey(a);
      const kb = decisionTimeKey(b);
      return ka === kb ? b._rowid - a._rowid : (ka < kb ? 1 : -1);
    });
  for (const r of accepted) {
    const candidate = candidatesById.get(r.candidate_id);
    if (!candidate || candidate.item_id !== itemId) continue;
    if (effectiveRejection(candidate, current).rejected) continue;
    return candidate.id;
  }
  return null;
}

function migrateV1Document(doc) {
  if (!isPlainObject(doc) || doc.schema_version !== 1) return doc;
  const data = doc.data;
  if (!isPlainObject(data)) return doc;
  // Collection shapes are validated before any iteration: a non-array
  // collection is an invalid_input refusal, never a TypeError.
  for (const key of ["items", "candidate_offers", "decisions"]) {
    if (data[key] !== undefined && !Array.isArray(data[key])) {
      badImport(`import field data.${key} must be an array`, { field: `data.${key}` });
    }
  }
  const legacyConditions = new Set(CANDIDATE_CONDITIONS);
  data.candidate_offers = (data.candidate_offers || []).map((r) => {
    if (!isPlainObject(r)) return r;
    let price = null;
    if (r.price_amount !== null && r.price_amount !== undefined && r.price_currency !== null && r.price_currency !== undefined) {
      price = { amount: r.price_amount, currency: r.price_currency };
    } else if ((r.price_amount === null || r.price_amount === undefined) !== (r.price_currency === null || r.price_currency === undefined)) {
      price = { amount: r.price_amount ?? null, currency: r.price_currency ?? null };
    }
    // A v1 delivery amount has no currency to pair with; surface it so
    // validation refuses the row rather than guessing a currency.
    const delivery = r.delivery_amount !== null && r.delivery_amount !== undefined
      ? { amount: r.delivery_amount, currency: null }
      : null;
    const condition = typeof r.condition === "string" && legacyConditions.has(r.condition.trim().toLowerCase())
      ? r.condition.trim().toLowerCase()
      : "unknown";
    const evidence = typeof r.source === "string" && r.source && typeof r.link === "string" && r.link
      ? [{ label: r.source, url: r.link }]
      : [];
    return {
      id: r.id, item_id: r.item_id, title: blankTextToNull(r.title), model: blankTextToNull(r.model), variant: blankTextToNull(r.variant),
      condition, seller: r.seller ?? null, link: r.link ?? null, price, delivery,
      availability: "unknown", pros: [], cons: [], unknowns: [], evidence,
      notes: r.notes ?? null, checked_at: r.checked_at ?? null, archived: false, history: [],
      created_at: r.created_at, updated_at: r.updated_at,
    };
  });
  data.decisions = (data.decisions || []).map((r) => (isPlainObject(r) ? {
    id: r.id, item_id: r.item_id, candidate_id: r.candidate_id ?? null, scope: "offer",
    model: null, variant: null, decision: r.decision, reason: r.reason ?? null, created_at: r.created_at,
  } : r));
  // v1 items have no chosen pointer; derive it from the migrated decisions
  // so it agrees with them instead of defaulting to null.
  const candidatesById = new Map();
  for (const c of data.candidate_offers) if (isPlainObject(c) && typeof c.id === "string") candidatesById.set(c.id, c);
  const plainDecisions = data.decisions.filter((r) => isPlainObject(r));
  for (const it of data.items || []) {
    if (isPlainObject(it) && it.chosen_candidate_id === undefined) {
      it.chosen_candidate_id = expectedChosenFor(it.id, candidatesById, plainDecisions);
    }
  }
  return { ...doc, schema_version: 2, data };
}

function migratePurchaseDocument(doc) {
  if (!isPlainObject(doc) || !Number.isSafeInteger(doc.schema_version) || doc.schema_version<1 || doc.schema_version>=4 || !isPlainObject(doc.data)) return doc;
  // Never replace any supplied history while migrating an older document.
  doc.data.purchase_attempts ??= [];
  doc.data.order_references ??= [];
  for (const c of Array.isArray(doc.data.candidate_offers)?doc.data.candidate_offers:[]) if (isPlainObject(c)) {
    c.current_observation_id ??= c.id;
    c.purchase_flow_status ??= null;c.purchase_flow_reason ??= null;c.purchase_flow_checked_at ??= null;
  }
  return {...doc,schema_version:4};
}
function migrateOrderDocument(doc) {
  if (!isPlainObject(doc) || !Number.isSafeInteger(doc.schema_version) || doc.schema_version<1 || doc.schema_version>=5 || !isPlainObject(doc.data)) return doc;
  doc.data.order_notifications ??= [];
  doc.data.order_reminders ??= [];
  if (doc.data.orders === undefined) {
    // Pre-tracking documents materialize orders from confirmed references
    // (grouped per provider/order_ref, polling and reminders off).
    const itemIds = new Set((Array.isArray(doc.data.items) ? doc.data.items : []).map((r) => isPlainObject(r) ? r.id : null));
    const refs = Array.isArray(doc.data.order_references) ? doc.data.order_references.filter((r) => isPlainObject(r)) : [];
    doc.data.orders = backfillOrdersFromReferences(refs, itemIds, createIdGenerator());
  }
  return {...doc,schema_version:5};
}
export const EXPORT_MIGRATION_STEPS = [migrateV1Document,migratePurchaseDocument,migrateOrderDocument];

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

const RESERVED_COLUMNS = {
  watches: ["id", "item_id", "target_amount", "target_currency", "include_shipping", "acceptable_condition", "sources", "frequency", "expires_at", "notification_destination", "status", "created_at", "updated_at", "model", "variant", "next_due_at", "last_checked_at", "last_alert_at", "stop_reason", "alert_generation"],
  todero_mappings: ["id", "local_entity_type", "local_id", "todero_id", "created_at"],
};

const WATCH_HISTORY_COLUMNS = {
  watch_check_runs: ["id", "watch_id", "checked_at", "sources_checked", "sources_failed", "all_sources_failed", "created_at"],
  watch_observations: ["id", "watch_id", "check_run_id", "source", "seller", "link", "model", "variant", "condition", "availability", "price_amount", "price_currency", "delivery_amount", "total_amount", "compared_amount", "matched", "non_match_reason", "checked_at", "created_at"],
  watch_notifications: ["id", "watch_id", "check_run_id", "kind", "alert_generation", "status", "payload", "created_at", "delivered_at"],
  watch_notification_offers: ["id", "notification_id", "observation_id", "seller", "link", "variant", "condition", "compared_amount", "created_at"],
};

function isPlainObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}
function requireRow(v, table) {
  if (!isPlainObject(v)) badImport(`${table} row must be an object`, { table });
}
function validateAndCanonicalizeTimestamp(row, table, field) {
  // Strict full ISO-8601 only: loose Date.parse-accepted text (e.g.
  // "Jan 2, 2026 10:00:00 GMT") has no canonical Z form, and storing it
  // verbatim would break text-equals-instant ordering.
  const canonical = canonicalTimestamp(row[field]);
  if (canonical === null) {
    badImport(`${table}.${field} must be an ISO timestamp string (full ISO-8601 instant with a Z or offset suffix)`, { table, field });
  }
  // Normalize offset instants to canonical Z before any ordering or insert,
  // so text order equals instant order (latest-decision selection sorts text).
  row[field] = canonical;
}
function validateUlidField(v, table, field) {
  if (!isUlid(v)) badImport(`${table}.${field} must be a ULID`, { table, field });
}
function validateOptTextField(v, table, field, rowId) {
  if (v !== undefined && v !== null && typeof v !== "string") {
    badImport(`${table}.${field} must be a string or null`, { table, field });
  }
  assertNoNul(v, table, field, rowId);
}

function validateDocumentEnvelope(doc) {
  if (!isPlainObject(doc)) badImport("import document must be a JSON object", { field: "format" });
  for (const key of Object.keys(doc)) {
    if (!DOC_KEYS.includes(key)) badImport(`import document has unknown field ${key}`, { field: key });
  }
  if (doc.format !== "openclaw-shopping-export") badImport("import document format is not openclaw-shopping-export", { field: "format" });
  for (const vf of ["format_version", "schema_version"]) {
    if (doc[vf] === undefined || doc[vf] === null) badImport(`import document is missing ${vf}`, { field: vf });
    if (!Number.isSafeInteger(doc[vf]) || doc[vf] < 1) badImport(`import document ${vf} must be a positive integer`, { field: vf });
  }
  if (doc.format_version > 1 || doc.schema_version > CURRENT_SCHEMA_VERSION) {
    throw new CliError("newer_schema", `import document version is newer than supported (format_version ${doc.format_version}, schema_version ${doc.schema_version})`);
  }
  if (doc.exported_at !== undefined && doc.exported_at !== null) {
    if (canonicalTimestamp(doc.exported_at) === null) {
      badImport("import document exported_at must be an ISO timestamp string", { field: "exported_at" });
    }
  }
  if (!isPlainObject(doc.data)) badImport("import document is missing data", { field: "data" });
}

function validateDocument(doc) {
  validateDocumentEnvelope(doc);
  const data = doc.data;
  for (const key of Object.keys(data)) {
    if (!DATA_KEYS.includes(key)) badImport(`import document data has unknown field ${key}`, { field: `data.${key}` });
  }
  for (const key of DATA_KEYS) {
    if (data[key] !== undefined && !Array.isArray(data[key])) badImport(`import field data.${key} must be an array`, { field: `data.${key}` });
  }
  const lists = data.lists || [];
  const items = data.items || [];
  // Lists
  const listIds = new Set();
  const names = new Set();
  let defaults = 0;
  for (const l of lists) {
    requireRow(l, "lists");
    for (const key of Object.keys(l)) {
      if (!LIST_KEYS.includes(key)) badImport(`lists row has unknown field ${key}`, { table: "lists", field: key });
    }
    validateUlidField(l.id, "lists", "id");
    if (listIds.has(l.id)) badImport(`duplicate list id ${l.id}`, { table: "lists", field: "id" });
    listIds.add(l.id);
    const name = validateName(l.name, "list name");
    assertNoNul(name, "lists", "name", l.id);
    const ci = nameCi(name);
    if (names.has(ci)) badImport(`duplicate list name ${name}`, { table: "lists", field: "name" });
    names.add(ci);
    if (l.is_default !== undefined && typeof l.is_default !== "boolean" && l.is_default !== 0 && l.is_default !== 1) {
      badImport("lists.is_default must be a boolean", { table: "lists", field: "is_default" });
    }
    if (l.is_default) defaults++;
    validateAndCanonicalizeTimestamp(l, "lists", "created_at");
    validateAndCanonicalizeTimestamp(l, "lists", "updated_at");
  }
  if (defaults > 1) badImport("import document has more than one default list", { table: "lists", field: "is_default" });
  // Items
  const itemIds = new Set();
  for (const it of items) {
    requireRow(it, "items");
    for (const key of Object.keys(it)) {
      if (!ITEM_KEYS.includes(key)) badImport(`items row has unknown field ${key}`, { table: "items", field: key });
    }
    validateUlidField(it.id, "items", "id");
    if (itemIds.has(it.id)) badImport(`duplicate item id ${it.id}`, { table: "items", field: "id" });
    itemIds.add(it.id);
    assertNoNul(validateName(it.title, "title"), "items", "title", it.id);
    validateUlidField(it.list_id, "items", "list_id");
    if (!listIds.has(it.list_id)) badImport(`item ${it.id} references a list absent from the document`, { table: "items", field: "list_id" });
    if (it.kind !== undefined) validateEnum(it.kind, ["specific", "need"], "kind");
    if (it.status !== undefined) validateEnum(it.status, ["active", "purchased", "archived"], "status");
    if (it.priority !== undefined) validateEnum(it.priority, ["low", "medium", "high"], "priority");
    if (it.quantity !== undefined) it.quantity = validateQuantity(it.quantity);
    for (const f of ["link", "model", "variant", "condition", "category", "recipient", "notes"]) {
      validateOptTextField(it[f], "items", f, it.id);
      it[f] = blankTextToNull(it[f]);
    }
    if (it.shortlisted !== undefined && typeof it.shortlisted !== "boolean" && it.shortlisted !== 0 && it.shortlisted !== 1) {
      badImport("items.shortlisted must be a boolean", { table: "items", field: "shortlisted" });
    }
    validateAndCanonicalizeTimestamp(it, "items", "created_at");
    validateAndCanonicalizeTimestamp(it, "items", "updated_at");
    if (it.budget !== null && it.budget !== undefined) {
      if (!isPlainObject(it.budget)) badImport("item budget must be an object or null", { table: "items", field: "budget" });
      for (const key of Object.keys(it.budget)) {
        if (!BUDGET_KEYS.includes(key)) badImport(`item budget has unknown field ${key}`, { table: "items", field: "budget" });
      }
      if (it.budget.amount === undefined || it.budget.amount === null || it.budget.amount === "" || it.budget.currency === undefined || it.budget.currency === null || it.budget.currency === "") {
        badImport("item budget needs amount and currency", { table: "items", field: "budget" });
      }
      validateMoney(it.budget.amount, "budget amount");
      validateCurrency(it.budget.currency, "budget currency");
      if (it.budget.kind !== undefined && it.budget.kind !== null) validateEnum(it.budget.kind, ["firm_max", "target"], "budget kind");
    }
    if (it.purchase !== null && it.purchase !== undefined) {
      if (!isPlainObject(it.purchase)) badImport("item purchase must be an object or null", { table: "items", field: "purchase" });
      if ((it.status ?? "active") === "active") {
        badImport("an active item must not carry a purchase record", { table: "items", field: "purchase" });
      }
      for (const key of Object.keys(it.purchase)) if (!['date','amount','currency','where','order_ref'].includes(key)) badImport('item purchase contains an unsupported field');
      if (it.purchase.order_ref!=null) purchaseRef(it.purchase.order_ref,'purchase.order_ref',500);
      for (const f of ["date", "amount", "currency", "where"]) validateOptTextField(it.purchase[f], "items", `purchase.${f}`, it.id);
      if (it.purchase.date !== undefined && it.purchase.date !== null) {
        it.purchase.date = validateDate(it.purchase.date, "purchase date");
      }
      const hasPurchaseAmount = it.purchase.amount !== undefined && it.purchase.amount !== null;
      const hasPurchaseCurrency = it.purchase.currency !== undefined && it.purchase.currency !== null;
      if (hasPurchaseAmount !== hasPurchaseCurrency) {
        badImport("purchase amount and currency must be together", { table: "items", field: "purchase" });
      }
      if (hasPurchaseAmount) it.purchase.amount = validateMoney(it.purchase.amount, "purchase amount");
      if (hasPurchaseCurrency) it.purchase.currency = validateCurrency(it.purchase.currency, "purchase currency");
      it.purchase.where = blankTextToNull(it.purchase.where);
    }
    if (it.requirements !== undefined && it.requirements !== null) {
      if (!isPlainObject(it.requirements)) badImport("item requirements must be an object", { table: "items", field: "requirements" });
      for (const key of Object.keys(it.requirements)) {
        if (!REQUIREMENTS_KEYS.includes(key)) badImport(`item requirements has unknown field ${key}`, { table: "items", field: "requirements" });
      }
      for (const k of ["must", "prefer", "avoid"]) {
        if (it.requirements[k] === undefined) continue;
        if (!Array.isArray(it.requirements[k])) badImport(`requirements.${k} must be an array`, { table: "items", field: "requirements" });
        for (const entry of it.requirements[k]) {
          if (typeof entry !== "string") badImport(`requirements.${k} entries must be strings`, { table: "items", field: "requirements" });
          assertNoNul(entry, "items", `requirements.${k}`, it.id);
        }
      }
    }
  }
  // Candidates (storage form) and decisions: first-class validation.
  const candidatesById = new Map();
  const docCandidates = data.candidate_offers || [];
  for (const r of docCandidates) {
    requireRow(r, "candidate_offers");
    const fail = (field, msg) => badImport(msg, { table: "candidate_offers", field, ids: r.id ? [r.id] : [] });
    for (const key of Object.keys(r)) {
      if (!CANDIDATE_KEYS.includes(key)) fail(key, `candidate_offers row has unknown field ${key}`);
    }
    validateUlidField(r.id, "candidate_offers", "id");
    if (candidatesById.has(r.id)) fail("id", `duplicate candidate_offers id ${r.id}`);
    candidatesById.set(r.id, r);
    validateUlidField(r.item_id, "candidate_offers", "item_id");
    if (!itemIds.has(r.item_id)) fail("item_id", "candidate_offers row references an item absent from the document");
    for (const f of ["title", "model", "variant", "notes"]) {
      validateOptTextField(r[f], "candidate_offers", f, r.id);
      r[f] = blankTextToNull(r[f]);
    }
    if (typeof r.seller !== "string" || !r.seller.trim()) fail("seller", "candidate_offers.seller must be a non-empty string");
    assertNoNul(r.seller, "candidate_offers", "seller", r.id);
    if (typeof r.link !== "string" || !r.link.trim()) fail("link", "candidate_offers.link must be a non-empty string");
    assertNoNul(r.link, "candidate_offers", "link", r.id);
    const checked = canonicalTimestamp(r.checked_at);
    if (checked === null) fail("checked_at", "candidate_offers.checked_at must be a full ISO-8601 instant with a Z or offset suffix");
    r.checked_at = checked;
    validateAndCanonicalizeTimestamp(r, "candidate_offers", "created_at");
    validateAndCanonicalizeTimestamp(r, "candidate_offers", "updated_at");
    if (!CANDIDATE_CONDITIONS.includes(r.condition)) fail("condition", "candidate_offers.condition is not a valid value");
    if (!CANDIDATE_AVAILABILITIES.includes(r.availability)) fail("availability", "candidate_offers.availability is not a valid value");
    for (const f of ["price", "delivery"]) {
      const pair = validateMoneyPairField(r[f], "candidate_offers", f, r.id);
      if (pair !== undefined) r[f] = pair;
    }
    for (const f of ["pros", "cons", "unknowns"]) {
      if (r[f] === undefined) { r[f] = []; continue; }
      if (!Array.isArray(r[f])) fail(f, `candidate_offers.${f} must be an array`);
      for (const entry of r[f]) {
        if (typeof entry !== "string") fail(f, `candidate_offers.${f} entries must be strings`);
        assertNoNul(entry, "candidate_offers", f, r.id);
      }
    }
    if (!Array.isArray(r.evidence) || r.evidence.length < 1) fail("evidence", "candidate_offers.evidence must contain at least one entry");
    for (const ev of r.evidence) {
      if (!isPlainObject(ev)) fail("evidence", "candidate_offers.evidence entries must be objects");
      for (const key of Object.keys(ev)) if (!["label", "url"].includes(key)) fail("evidence", `candidate_offers.evidence entry has unknown field ${key}`);
      if (typeof ev.label !== "string" || !ev.label.trim() || typeof ev.url !== "string" || !ev.url.trim()) {
        fail("evidence", "candidate_offers.evidence entries need a non-empty label and url");
      }
      assertNoNul(ev.label, "candidate_offers", "evidence", r.id);
      assertNoNul(ev.url, "candidate_offers", "evidence", r.id);
    }
    if (r.current_observation_id!=null) validateUlidField(r.current_observation_id,'candidate_offers','current_observation_id');
    if (r.purchase_flow_status!=null) validateEnum(r.purchase_flow_status,['supported','unsupported'],'purchase_flow_status');
    if (r.purchase_flow_reason!=null) purchaseText(r.purchase_flow_reason,'purchase_flow_reason');
    if (r.purchase_flow_checked_at!=null) purchaseTimestamp(r.purchase_flow_checked_at,'purchase_flow_checked_at');
    if (r.purchase_flow_status!=null && !r.purchase_flow_checked_at) badImport('purchase preflight needs checked_at');
    if (r.purchase_flow_status==='unsupported'&&!r.purchase_flow_reason) badImport('unsupported preflight needs reason');
    if (r.history === undefined) r.history = [];
    if (!Array.isArray(r.history)) fail("history", "candidate_offers.history must be an array");
    for (const h of r.history) {
      if (!isPlainObject(h)) fail("history", "candidate_offers.history entries must be objects");
      for (const key of Object.keys(h)) if (!["price", "delivery", "checked_at"].includes(key)) fail("history", `candidate_offers.history entry has unknown field ${key}`);
      for (const f of ["price", "delivery"]) {
        const pair = validateMoneyPairField(h[f], "candidate_offers", `history.${f}`, r.id);
        if (pair !== undefined) h[f] = pair;
      }
      const hc = canonicalTimestamp(h.checked_at);
      if (hc === null) fail("history", "candidate_offers.history checked_at must be a full ISO-8601 instant");
      h.checked_at = hc;
    }
    if (r.archived === undefined) r.archived = false;
    if (typeof r.archived !== "boolean" && r.archived !== 0 && r.archived !== 1) fail("archived", "candidate_offers.archived must be a boolean");
  }
  const docDecisions = data.decisions || [];
  const decisionIds = new Set();
  for (const r of docDecisions) {
    requireRow(r, "decisions");
    const fail = (field, msg) => badImport(msg, { table: "decisions", field, ids: r.id ? [r.id] : [] });
    for (const key of Object.keys(r)) {
      if (!DECISION_KEYS.includes(key)) fail(key, `decisions row has unknown field ${key}`);
    }
    validateUlidField(r.id, "decisions", "id");
    if (decisionIds.has(r.id)) fail("id", `duplicate decisions id ${r.id}`);
    decisionIds.add(r.id);
    validateUlidField(r.item_id, "decisions", "item_id");
    if (!itemIds.has(r.item_id)) fail("item_id", "decisions row references an item absent from the document");
    if (!["offer", "product"].includes(r.scope)) fail("scope", "decisions.scope is not a valid value");
    if (!["accepted", "rejected"].includes(r.decision)) fail("decision", "decisions.decision is not a valid value");
    for (const f of ["model", "variant", "reason"]) {
      validateOptTextField(r[f], "decisions", f, r.id);
      r[f] = blankTextToNull(r[f]);
    }
    validateAndCanonicalizeTimestamp(r, "decisions", "created_at");
    if (r.scope === "offer") {
      if (!r.candidate_id || !candidatesById.has(r.candidate_id)) fail("candidate_id", "decisions row references a candidate absent from the document");
      if (candidatesById.get(r.candidate_id).item_id !== r.item_id) fail("candidate_id", "decisions candidate belongs to a different item");
    }
    if (r.scope === "product") {
      if (r.candidate_id !== null && r.candidate_id !== undefined) fail("candidate_id", "product decisions must not reference a candidate");
      if (typeof r.model !== "string" || !r.model.trim()) fail("model", "product decisions require a model");
    }
    if (r.decision === "rejected" && (typeof r.reason !== "string" || !r.reason.trim())) fail("reason", "a rejected decision requires a reason");
  }
  // Chosen pointers must agree with the in-document decisions.
  for (const it of items) {
    const chosen = it.chosen_candidate_id === undefined ? null : it.chosen_candidate_id;
    if (chosen !== null && !isUlid(chosen)) badImport("items.chosen_candidate_id must be a ULID or null", { table: "items", field: "chosen_candidate_id" });
    const expected = expectedChosenFor(it.id, candidatesById, docDecisions);
    if (chosen !== expected) {
      badImport(`item ${it.id} chosen_candidate_id does not agree with its decisions`, { table: "items", field: "chosen_candidate_id", ids: [it.id] });
    }
  }
  validatePurchaseDocument(data);
  validateOrderDocument(data, doc.exported_at);
  // Reserved
  for (const t of RESERVED_TABLES) {
    const rows = data[t] || [];
    const seen = new Set();
    for (const r of rows) {
      requireRow(r, t);
      for (const key of Object.keys(r)) {
        if (!RESERVED_COLUMNS[t].includes(key)) badImport(`${t} row has unknown field ${key}`, { table: t, field: key });
        const v = r[key];
        if (v !== null && v !== undefined && typeof v !== "string" && typeof v !== "number" && typeof v !== "boolean") {
          badImport(`${t}.${key} must be a scalar value`, { table: t, field: key });
        }
        assertNoNul(v, t, key, r.id);
      }
      validateUlidField(r.id, t, "id");
      if (seen.has(r.id)) badImport(`duplicate ${t} id ${r.id}`, { table: t, field: "id" });
      seen.add(r.id);
      if (r.item_id !== null && r.item_id !== undefined) validateUlidField(r.item_id, t, "item_id");
      validateAndCanonicalizeTimestamp(r, t, "created_at");
      if (RESERVED_COLUMNS[t].includes("updated_at")) validateAndCanonicalizeTimestamp(r, t, "updated_at");
      for (const cf of ["price_currency", "target_currency"]) {
        if (r[cf] !== null && r[cf] !== undefined) r[cf] = validateCurrency(r[cf], `${t}.${cf}`);
      }
      for (const df of ["checked_at", "expires_at", "placed_at", "next_due_at", "last_checked_at", "last_alert_at"]) {
        if (r[df] === null || r[df] === undefined) continue;
        // Canonicalize to Z before storing: due/expiry checks compare
        // timestamps as strings, so an offset form stored verbatim
        // would order wrong. Watch timestamps must be full instants
        // (like validateTimestamp); other reserved date fields keep
        // the looser validity check when not a full instant.
        const canonical = canonicalTimestamp(r[df]);
        if (canonical !== null) { r[df] = canonical; continue; }
        if (t === "watches" || typeof r[df] !== "string" || Number.isNaN(Date.parse(r[df]))) {
          badImport(`${t}.${df} is not a valid date`, { table: t, field: df });
        }
      }
      if (r.item_id !== null && r.item_id !== undefined && t !== "todero_mappings" && !itemIds.has(r.item_id)) {
        badImport(`${t} row references an item absent from the document`, { table: t, field: "item_id" });
      }
      if (t === "watches" && r.status !== null && r.status !== undefined && !["active", "paused", "stopped", "expired"].includes(r.status)) {
        badImport("watches.status is not a valid value", { table: t, field: "status" });
      }
      if (t === "watches") {
        if (r.include_shipping !== null && r.include_shipping !== undefined && ![0, 1, true, false].includes(r.include_shipping)) {
          badImport("watches.include_shipping must be 0 or 1", { table: t, field: "include_shipping" });
        }
        for (const tf of ["model", "variant", "notification_destination"]) {
          validateOptTextField(r[tf], t, tf, r.id);
        }
        if (r.frequency !== null && r.frequency !== undefined && !FREQUENCIES.includes(r.frequency)) {
          badImport("watches.frequency is not a valid value", { table: t, field: "frequency" });
        }
        if (r.stop_reason !== null && r.stop_reason !== undefined && !["user", "purchased", "archived"].includes(r.stop_reason)) {
          badImport("watches.stop_reason is not a valid value", { table: t, field: "stop_reason" });
        }
        if (r.alert_generation === null || (r.alert_generation !== undefined && (!Number.isSafeInteger(r.alert_generation) || r.alert_generation < 0))) {
          badImport("watches.alert_generation must be a non-negative integer", { table: t, field: "alert_generation" });
        }
        // Lenient legacy encodings only (bare condition / null); malformed
        // structured values stay invalid_input.
        if (r.acceptable_condition !== null && r.acceptable_condition !== undefined) {
          const v = r.acceptable_condition;
          let ok = typeof v === "string" && CONDITIONS.includes(v.trim().toLowerCase());
          if (!ok && typeof v === "string") {
            try {
              const p = JSON.parse(v);
              ok = Array.isArray(p) && p.every((x) => typeof x === "string" && CONDITIONS.includes(x.trim().toLowerCase()));
            } catch { ok = false; }
          }
          if (!ok) badImport("watches.acceptable_condition is not a valid value", { table: t, field: "acceptable_condition" });
        }
        if (r.sources !== null && r.sources !== undefined) {
          let ok = false;
          if (typeof r.sources === "string") {
            try {
              const p = JSON.parse(r.sources);
              ok = p !== null && typeof p === "object" && !Array.isArray(p)
                && Object.keys(p).every((k) => ["include", "exclude_sources", "exclude_sellers"].includes(k))
                && ["include", "exclude_sources", "exclude_sellers"].every((k) => p[k] === undefined || (Array.isArray(p[k]) && p[k].every((x) => typeof x === "string")));
            } catch { ok = false; }
          }
          if (!ok) badImport("watches.sources is not valid JSON of the expected shape", { table: t, field: "sources" });
        }
      }
      if (t === "todero_mappings") {
        if (r.local_entity_type !== null && r.local_entity_type !== undefined && !["list", "item"].includes(r.local_entity_type)) {
          badImport("todero_mappings.local_entity_type is not a valid value", { table: t, field: "local_entity_type" });
        }
        if (typeof r.local_id !== "string" || !r.local_id.trim() || typeof r.todero_id !== "string" || !r.todero_id.trim()) {
          badImport("todero_mappings row is missing local_id or todero_id", { table: t, field: "local_id" });
        }
      }
      for (const amountField of ["price_amount", "delivery_amount", "target_amount"]) {
        if (r[amountField] !== null && r[amountField] !== undefined && !isValidMoney(r[amountField])) {
          badImport(`${t}.${amountField} is not a valid amount`, { table: t, field: amountField });
        }
      }
    }
  }
  // Watch history tables
  const watchIds = new Set((data.watches || []).map((r) => r.id));
  const checkRunWatchById = new Map();
  const obsWatchById = new Map();
  const notifWatchById = new Map();
  const jsonArrayOfStrings = (v) => {
    if (typeof v !== "string") return false;
    try { const p = JSON.parse(v); return Array.isArray(p) && p.every((x) => typeof x === "string"); } catch { return false; }
  };
  const jsonObject = (v) => {
    if (typeof v !== "string") return false;
    try { const p = JSON.parse(v); return p !== null && typeof p === "object" && !Array.isArray(p); } catch { return false; }
  };
  for (const t of WATCH_HISTORY_TABLES) {
    const rows = data[t] || [];
    const seen = new Set();
    for (const r of rows) {
      requireRow(r, t);
      const fail = (field, msg) => badImport(msg, { table: t, field, ids: r.id ? [r.id] : [] });
      for (const key of Object.keys(r)) {
        if (!WATCH_HISTORY_COLUMNS[t].includes(key)) fail(key, `${t} row has unknown field ${key}`);
        const v = r[key];
        if (v !== null && v !== undefined && typeof v !== "string" && typeof v !== "number" && typeof v !== "boolean") fail(key, `${t}.${key} must be a scalar value`);
        assertNoNul(v, t, key, r.id);
      }
      validateUlidField(r.id, t, "id");
      if (seen.has(r.id)) fail("id", `duplicate ${t} id ${r.id}`);
      seen.add(r.id);
      validateAndCanonicalizeTimestamp(r, t, "created_at");
      if (t === "watch_check_runs" || t === "watch_observations") validateAndCanonicalizeTimestamp(r, t, "checked_at");
      if (t === "watch_notifications" && r.delivered_at !== null && r.delivered_at !== undefined) validateAndCanonicalizeTimestamp(r, t, "delivered_at");
      if (Object.hasOwn(r, "watch_id") || t !== "watch_notification_offers") {
        if (r.watch_id !== undefined) {
          validateUlidField(r.watch_id, t, "watch_id");
          if (!watchIds.has(r.watch_id)) fail("watch_id", `${t} row references a watch absent from the document`);
        } else if (t !== "watch_notification_offers") fail("watch_id", `${t}.watch_id is required`);
      }
      if (t === "watch_check_runs") {
        if (!jsonArrayOfStrings(r.sources_checked)) fail("sources_checked", "watch_check_runs.sources_checked must be a JSON array of strings");
        if (!jsonArrayOfStrings(r.sources_failed)) fail("sources_failed", "watch_check_runs.sources_failed must be a JSON array of strings");
        if (r.all_sources_failed !== undefined && ![0, 1, true, false].includes(r.all_sources_failed)) fail("all_sources_failed", "watch_check_runs.all_sources_failed must be 0 or 1");
        checkRunWatchById.set(r.id, r.watch_id);
      }
      if (t === "watch_observations") {
        validateUlidField(r.check_run_id, t, "check_run_id");
        if (!checkRunWatchById.has(r.check_run_id)) fail("check_run_id", "watch_observations row references a check run absent from the document");
        if (checkRunWatchById.get(r.check_run_id) !== r.watch_id) fail("check_run_id", "watch_observations check run belongs to a different watch");
        for (const tf of ["source", "seller", "link", "model", "variant", "condition"]) validateOptTextField(r[tf], t, tf, r.id);
        if (r.availability !== null && r.availability !== undefined && !["in_stock", "out_of_stock", "preorder", "backorder", "unknown"].includes(r.availability)) fail("availability", "watch_observations.availability is not a valid value");
        if (r.non_match_reason !== null && r.non_match_reason !== undefined && !["model_mismatch", "variant_mismatch", "condition_mismatch", "currency_mismatch", "out_of_stock", "shipping_unknown", "excluded", "above_target"].includes(r.non_match_reason)) fail("non_match_reason", "watch_observations.non_match_reason is not a valid value");
        if (r.matched !== undefined && ![0, 1, true, false].includes(r.matched)) fail("matched", "watch_observations.matched must be 0 or 1");
        if (r.price_currency !== null && r.price_currency !== undefined) r.price_currency = validateCurrency(r.price_currency, "watch_observations.price_currency");
        for (const f of ["price_amount", "delivery_amount", "total_amount", "compared_amount"]) {
          if (r[f] !== null && r[f] !== undefined && !isValidMoney(r[f])) fail(f, `watch_observations.${f} is not a valid amount`);
        }
        obsWatchById.set(r.id, r.watch_id);
      }
      if (t === "watch_notifications") {
        if (r.check_run_id !== null && r.check_run_id !== undefined) {
          validateUlidField(r.check_run_id, t, "check_run_id");
          if (!checkRunWatchById.has(r.check_run_id)) fail("check_run_id", "watch_notifications row references a check run absent from the document");
          if (checkRunWatchById.get(r.check_run_id) !== r.watch_id) fail("check_run_id", "watch_notifications check run belongs to a different watch");
        }
        if (!["alert", "failing", "expired"].includes(r.kind)) fail("kind", "watch_notifications.kind is not a valid value");
        if (!["pending", "delivered", "undelivered", "superseded"].includes(r.status)) fail("status", "watch_notifications.status is not a valid value");
        if (r.alert_generation === null || (r.alert_generation !== undefined && (!Number.isSafeInteger(r.alert_generation) || r.alert_generation < 0))) fail("alert_generation", "watch_notifications.alert_generation must be a non-negative integer");
        if (!jsonObject(r.payload)) fail("payload", "watch_notifications.payload must be a JSON object string");
        notifWatchById.set(r.id, r.watch_id);
      }
      if (t === "watch_notification_offers") {
        validateUlidField(r.notification_id, t, "notification_id");
        if (!notifWatchById.has(r.notification_id)) fail("notification_id", "watch_notification_offers row references a notification absent from the document");
        validateUlidField(r.observation_id, t, "observation_id");
        if (!obsWatchById.has(r.observation_id)) fail("observation_id", "watch_notification_offers row references an observation absent from the document");
        if (notifWatchById.get(r.notification_id) !== obsWatchById.get(r.observation_id)) {
          fail("observation_id", "watch_notification_offers observation belongs to a different watch than its notification");
        }
        for (const tf of ["seller", "link", "variant", "condition"]) validateOptTextField(r[tf], t, tf, r.id);
        if (r.compared_amount !== null && r.compared_amount !== undefined && !isValidMoney(r.compared_amount)) fail("compared_amount", "watch_notification_offers.compared_amount is not a valid amount");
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
  validateDocumentEnvelope(doc);
  // A v1-v4 document migrates first (its raw legacy rows cannot pass the v5
  // validation), then one validation pass governs everything.
  if (doc.schema_version < CURRENT_SCHEMA_VERSION) doc = migrateExportDocument(doc);
  validateDocument(doc);
  const data = doc.data;
  // Capture placeholder identity (optimistic; authority is the locked re-read).
  let placeholder = null;
  const preLists = db.prepare("SELECT * FROM lists").all();
  if (
    preLists.length === 1
    && preLists[0].is_default
    && preLists[0].name_ci === "wants"
    && countRows(db, "items") === 0
    && COUNT_TABLES.every((t) => countRows(db, t) === 0)
    && CHILD_ORPHAN_TABLES.every((t) => countRows(db, t) === 0)
  ) {
    placeholder = { id: preLists[0].id, updated_at: preLists[0].updated_at, name_ci: preLists[0].name_ci };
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
    for (const t of COUNT_TABLES) counts[t] = countRows(db, t);
    const reservedEmpty = COUNT_TABLES.every((t) => counts[t] === 0);
    const childrenEmpty = CHILD_ORPHAN_TABLES.every((t) => countRows(db, t) === 0);
    const shapeEmpty = nowLists.length === 1 && counts.items === 0 && reservedEmpty && childrenEmpty
      && Boolean(nowLists[0].is_default) && nowLists[0].name_ci === "wants";
    const identityOk = placeholder && nowLists.length === 1
      && nowLists[0].id === placeholder.id
      && nowLists[0].updated_at === placeholder.updated_at
      && nowLists[0].name_ci === placeholder.name_ci;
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
      db.prepare(`INSERT INTO items(id,list_id,title,kind,status,link,model,variant,condition,category,recipient,quantity,notes,priority,shortlisted,budget_amount,budget_currency,budget_kind,purchase_date,purchase_amount,purchase_currency,purchase_where,chosen_candidate_id,created_at,updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run(it.id, it.list_id, validateName(it.title, "title"), it.kind || "need", it.status || "active",
          it.link ?? null, it.model ?? null, it.variant ?? null, it.condition ?? null, it.category ?? null, it.recipient ?? null,
          it.quantity ?? 1, it.notes ?? null, it.priority || "medium", it.shortlisted ? 1 : 0,
          budget ? validateMoney(budget.amount) : null, budget ? validateCurrency(budget.currency) : null, budget ? (budget.kind || "target") : null,
          purchase ? (purchase.date ?? null) : null, purchase && purchase.amount ? validateMoney(purchase.amount) : null,
          purchase && purchase.currency ? validateCurrency(purchase.currency) : null, purchase ? (purchase.where ?? null) : null,
          null, it.created_at, it.updated_at);
      db.prepare('UPDATE items SET purchase_order_ref=? WHERE id=?').run(purchase?.order_ref??null,it.id);
      const req = it.requirements || {};
      for (const k of ["must", "prefer", "avoid"]) {
        (req[k] || []).forEach((text, i) => {
          db.prepare("INSERT INTO item_requirements(id,item_id,kind,text,position,created_at) VALUES (?,?,?,?,?,?)")
            .run(ctx.idgen(), it.id, k, text, i, it.created_at);
        });
      }
    }
    for (const c of data.candidate_offers || []) {
      db.prepare(`INSERT INTO candidate_offers(id,item_id,title,model,variant,condition,seller,link,price_amount,price_currency,delivery_amount,delivery_currency,availability,checked_at,notes,archived_at,created_at,updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run(c.id, c.item_id, c.title ?? null, c.model ?? null, c.variant ?? null, c.condition, c.seller, c.link,
          c.price ? c.price.amount : null, c.price ? c.price.currency : null,
          c.delivery ? c.delivery.amount : null, c.delivery ? c.delivery.currency : null,
          c.availability, c.checked_at, c.notes ?? null, c.archived ? c.updated_at : null, c.created_at, c.updated_at);
      db.prepare('UPDATE candidate_offers SET current_observation_id=?,purchase_flow_status=?,purchase_flow_reason=?,purchase_flow_checked_at=? WHERE id=?').run(('current_observation_id' in c?c.current_observation_id:c.id),c.purchase_flow_status??null,c.purchase_flow_reason??null,c.purchase_flow_checked_at??null,c.id);
      const pointKinds = [["pros", "pro"], ["cons", "con"], ["unknowns", "unknown"]];
      for (const [field, kind] of pointKinds) {
        (c[field] || []).forEach((text, i) => {
          db.prepare("INSERT INTO candidate_points(id,candidate_id,kind,text,position,created_at) VALUES (?,?,?,?,?,?)")
            .run(ctx.idgen(), c.id, kind, text, i, c.created_at);
        });
      }
      (c.evidence || []).forEach((ev, i) => {
        db.prepare("INSERT INTO candidate_evidence(id,candidate_id,label,url,position,created_at) VALUES (?,?,?,?,?,?)")
          .run(ctx.idgen(), c.id, ev.label, ev.url, i, c.created_at);
      });
      for (const h of c.history || []) {
        db.prepare("INSERT INTO candidate_observations(id,candidate_id,price_amount,price_currency,delivery_amount,delivery_currency,checked_at,created_at) VALUES (?,?,?,?,?,?,?,?)")
          .run(ctx.idgen(), c.id, h.price ? h.price.amount : null, h.price ? h.price.currency : null,
            h.delivery ? h.delivery.amount : null, h.delivery ? h.delivery.currency : null, h.checked_at, h.checked_at);
      }
    }
    // Array order is the insertion order and carries the latest-wins tie-break.
    for (const d of data.decisions || []) {
      db.prepare("INSERT INTO decisions(id,item_id,candidate_id,scope,model,variant,decision,reason,created_at) VALUES (?,?,?,?,?,?,?,?,?)")
        .run(d.id, d.item_id, d.candidate_id ?? null, d.scope, d.model ?? null, d.variant ?? null, d.decision, d.reason ?? null, d.created_at);
    }
    for (const t of RESERVED_TABLES) {
      for (const r of data[t] || []) {
        const cols = RESERVED_COLUMNS[t].filter((c) => Object.hasOwn(r, c) && r[c] !== undefined);
        const sql = `INSERT INTO ${t}(${cols.join(",")}) VALUES (${cols.map(() => "?").join(",")})`;
        db.prepare(sql).run(...cols.map((c) => (typeof r[c] === "boolean" ? (r[c] ? 1 : 0) : r[c])));
      }
    }
    // Dependency order: runs, observations, notifications, offers.
    for (const t of WATCH_HISTORY_TABLES) {
      for (const r of data[t] || []) {
        const cols = WATCH_HISTORY_COLUMNS[t].filter((c) => Object.hasOwn(r, c) && r[c] !== undefined);
        const sql = `INSERT INTO ${t}(${cols.join(",")}) VALUES (${cols.map(() => "?").join(",")})`;
        db.prepare(sql).run(...cols.map((c) => (typeof r[c] === "boolean" ? (r[c] ? 1 : 0) : r[c])));
      }
    }
    for (const it of items) {
      const chosen = it.chosen_candidate_id === undefined ? null : it.chosen_candidate_id;
      if (chosen !== null) {
        // Validated against the document's decisions; updated_at stays imported.
        db.prepare("UPDATE items SET chosen_candidate_id=? WHERE id=?").run(chosen, it.id);
      }
    }
    importPurchases(db,data);
    importOrders(db,data);
    const fk = db.prepare("PRAGMA foreign_key_check").all();
    if (fk.length) {
      throw new CliError("invalid_input", `import failed foreign key check on ${fk[0].table}`, { details: { table: fk[0].table } });
    }
    db.exec("COMMIT");
    const out = { counts: { lists: (data.lists || []).length, items: items.length } };
    for (const t of COUNT_TABLES) out.counts[t] = (data[t] || []).length;
    Object.assign(out.counts,purchaseCollectionCounts(data));
    Object.assign(out.counts,orderCollectionCounts(data));
    if (warnings.length) out.warnings = warnings;
    return out;
  } catch (e) {
    try { db.exec("ROLLBACK"); } catch { /* ignore */ }
    if (e instanceof CliError) throw e;
    const text = `${e.code || ""} ${e.message || ""}`;
    const baseCode = Number(e.errcode) & 255;
    if (baseCode === 18 || baseCode === 19 || baseCode === 20 || /SQLITE_CONSTRAINT|SQLITE_MISMATCH|SQLITE_TOOBIG|CONSTRAINT|no column|has no column|no such column/i.test(text)) {
      const m = /(?:failed:\s*)([a-z_]+\.[a-z_]+)?/i.exec(e.message || "");
      throw new CliError("invalid_input", `import failed a constraint: ${e.message}`, { details: { constraint: e.message, table: m && m[1] ? m[1].split(".")[0] : undefined } });
    }
    throw mapSqliteError(e, ctx.dbPath) || e;
  }
}

function isSafeToderoStatePath(env = process.env, home = undefined) {
  const stateHome = env.XDG_STATE_HOME || path.join(home || env.HOME || os.homedir(), ".local", "state");
  const appDir = path.join(stateHome, "openclaw-shopping");
  const toderoDir = path.join(appDir, "todero");
  for (const dir of [appDir, toderoDir]) {
    let st;
    try {
      st = fs.lstatSync(dir);
    } catch (e) {
      if (e.code === "ENOENT") return false;
      throw e;
    }
    if (st.isSymbolicLink() || !st.isDirectory()) return false;
  }
  return true;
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
    try {
      entries = fs.readdirSync(dir);
    } catch (e) {
      if (e.code !== "ENOENT") {
        throw new CliError("io_error", `cannot enumerate backups in ${dir}: ${e.message}`);
      }
      entries = [];
    }
    for (const name of entries) {
      if (name.startsWith(`${base}.backup-v`)) targets.push(path.join(dir, name));
    }
    for (const t of targets) {
      try {
        if (t !== canonical) {
          const st = fs.lstatSync(t);
          if (st.isDirectory()) continue;
        }
        fs.unlinkSync(t);
        removed.push(t);
      } catch (e) {
        if (e.code === "ENOENT") continue;
        throw new CliError("io_error", `cannot delete ${t}: ${e.message}`, { details: { removed } });
      }
    }
    try {
      if (isSafeToderoStatePath(env, home)) {
        const toderoRemoved = cleanupToderoStateForStore(canonical, { env, home });
        removed.push(...toderoRemoved);
      }
    } catch (e) {
      throw new CliError("io_error", `cannot delete Todero state for ${canonical}: ${e.message}`, { details: { removed } });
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
