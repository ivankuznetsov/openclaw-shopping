import { CliError } from "./errors.mjs";
import { isUlid } from "./ids.mjs";
import { invalid, nameCi } from "./validate.mjs";

export const PRIORITY_ORDER = Object.freeze(
  Object.assign(Object.create(null), { high: 0, medium: 1, low: 2 }),
);

export function compareItems(a, b) {
  const pa = Object.hasOwn(PRIORITY_ORDER, a.priority) ? PRIORITY_ORDER[a.priority] : 1;
  const pb = Object.hasOwn(PRIORITY_ORDER, b.priority) ? PRIORITY_ORDER[b.priority] : 1;
  if (pa !== pb) return pa - pb;
  if (a.created_at !== b.created_at) return a.created_at < b.created_at ? -1 : 1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

export function resolveListRef(db, ref) {
  if (ref === undefined || ref === null) {
    throw new CliError("not_found", `list not found: ${ref}`);
  }
  const s = String(ref).trim();
  if (s === "") {
    throw new CliError("not_found", `list not found: ${ref}`);
  }
  if (isUlid(s)) {
    const row = db.prepare("SELECT * FROM lists WHERE id = ?").get(s.toUpperCase()) || db.prepare("SELECT * FROM lists WHERE id = ?").get(s);
    if (row) return row;
  }
  const row = db.prepare("SELECT * FROM lists WHERE name_ci = ?").get(nameCi(s));
  if (row) return row;
  throw new CliError("not_found", `list not found: ${ref}`);
}

export function getDefaultList(db) {
  const row = db.prepare("SELECT * FROM lists WHERE is_default = 1").get();
  if (!row) throw new CliError("internal", "store has no default list");
  return row;
}

function candidateSummary(db, row) {
  const list = db.prepare("SELECT name FROM lists WHERE id = ?").get(row.list_id);
  return {
    id: row.id,
    title: row.title,
    model: row.model ?? null,
    list_name: list ? list.name : null,
    status: row.status,
    priority: row.priority,
  };
}

export function resolveItemRef(db, ref) {
  const s = String(ref ?? "").trim();
  if (s === "") {
    throw new CliError("invalid_input", "item reference must not be empty");
  }
  if (isUlid(s)) {
    const row =
      db.prepare("SELECT * FROM items WHERE id = ?").get(s.toUpperCase()) ||
      db.prepare("SELECT * FROM items WHERE id = ?").get(s);
    if (row) return row;
    throw new CliError("not_found", `item not found: ${ref}`, { details: { candidates: [] } });
  }
  const needle = s.toLowerCase();
  const all = db.prepare("SELECT * FROM items").all();
  const exact = all.filter((r) => r.title.toLowerCase() === needle);
  let tier = exact;
  if (tier.length === 0) {
    tier = all.filter((r) =>
      [r.title, r.model, r.variant].some((f) => f !== null && f !== undefined && String(f).toLowerCase().includes(needle)),
    );
  }
  if (tier.length === 0) {
    throw new CliError("not_found", `item not found: ${ref}`, { details: { candidates: [] } });
  }
  if (tier.length === 1) return tier[0];
  const sorted = [...tier].sort(compareItems);
  const candidates = sorted.slice(0, 10).map((r) => candidateSummary(db, r));
  const details = { candidates };
  if (sorted.length > 10) details.truncated = true;
  throw new CliError("ambiguous", `item reference is ambiguous: ${ref}`, { details });
}

export function findItems(db, text, { status, listId } = {}) {
  const needle = String(text ?? "").trim().toLowerCase();
  if (!needle) invalid("find text must not be empty");
  let rows = db.prepare("SELECT * FROM items").all();
  rows = rows.filter((r) =>
    [r.title, r.model, r.variant, r.recipient, r.category].some(
      (f) => f !== null && f !== undefined && String(f).toLowerCase().includes(needle),
    ),
  );
  if (status && status !== "all") rows = rows.filter((r) => r.status === status);
  if (listId) rows = rows.filter((r) => r.list_id === listId);
  return rows.sort(compareItems);
}

export function resolveCandidateRef(db, ref) {
  const s = String(ref ?? "").trim();
  if (isUlid(s)) {
    const row =
      db.prepare("SELECT * FROM candidate_offers WHERE id = ?").get(s.toUpperCase()) ||
      db.prepare("SELECT * FROM candidate_offers WHERE id = ?").get(s);
    if (row) return row;
  }
  throw new CliError("not_found", `candidate not found: ${ref}`);
}

// Preserve foundation title matching without reflecting a mistyped secret.
export function resolvePurchaseItemRef(db,ref) {
  try { return resolveItemRef(db,ref); }
  catch (e) {
    if (e instanceof CliError && ['not_found','ambiguous'].includes(e.code)) e.message=`purchase item reference ${e.code==='not_found'?'not found':'is ambiguous'}`;
    throw e;
  }
}
export function resolveAttemptRef(db, ref) {
  const s=String(ref??'').trim();
  if (isUlid(s)) {
    const a=db.prepare('SELECT * FROM purchase_attempts WHERE id=?').get(s.toUpperCase()) || db.prepare('SELECT * FROM purchase_attempts WHERE id=?').get(s);
    if (a) return a;
    throw new CliError('not_found','purchase attempt not found');
  }
  const item=resolvePurchaseItemRef(db,ref);
  const a=db.prepare('SELECT a.* FROM purchase_attempts a JOIN purchase_attempt_lines l ON l.attempt_id=a.id WHERE l.item_id=? AND l.open=1').get(item.id);
  if (!a) throw new CliError('not_found','item has no open purchase attempt; use purchase list for history');
  return a;
}
