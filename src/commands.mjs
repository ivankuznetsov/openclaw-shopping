import { saveConfirmation } from "./shopping-list.mjs";
import { productUrl, savedProductIdentity } from "./shopping-card.mjs";
import { isUlid } from './ids.mjs';
import { APPROVAL_TTL_MS, PURCHASE_TRANSITIONS, validPurchaseTransition, PURCHASE_COLUMNS, PURCHASE_STATES, allowFields, insertPurchaseRow, parsePurchaseJson, purchaseCurrency, purchaseDigest, purchaseMinor, purchaseOptions, purchaseQuantity, purchaseRef, purchaseShop, purchaseText, purchaseTimestamp, purchaseUuid, purchaseUrl, purchaseTermsDigest, validApprovalFor, validatePurchaseRow } from './purchase-records.mjs';
import { randomUUID } from "node:crypto";
import { CliError } from "./errors.mjs";
import { compareItems, findItems, getDefaultList, resolveAttemptRef, resolveCandidateRef, resolveItemRef, resolvePurchaseItemRef, resolveListRef } from "./resolve.mjs";
import { catalogMinorText, decimalToPurchaseMinor, compareMoney, deliveredTotal, moneyPair, validateCurrencyMoney2dp } from "./money.mjs";
import { CANDIDATE_AVAILABILITIES, CANDIDATE_CONDITIONS } from "./schema.mjs";
import { mapSqliteError } from "./store.mjs";
import {
  canonicalTimestamp, invalid, nameCi, optionalText, validateCurrency, validateDate, validateEnum, validateMoney, validateName, validateQuantity, validateTimestamp,
} from "./validate.mjs";
import { materialiseConfirmedOrder } from "./orders.mjs";

export function requirementsFor(db, itemId) {
  const byKind = { must: [], prefer: [], avoid: [] };
  const ordered = db
    .prepare("SELECT kind, text, position FROM item_requirements WHERE item_id = ? ORDER BY position")
    .all(itemId);
  for (const r of ordered) byKind[r.kind].push(r.text);
  return byKind;
}

export function buildItemView(db, row) {
  const list = db.prepare("SELECT name FROM lists WHERE id = ?").get(row.list_id);
  const budget = row.budget_amount !== null && row.budget_amount !== undefined
    ? { amount: row.budget_amount, currency: row.budget_currency, kind: row.budget_kind }
    : null;
  const hasPurchase =
    row.purchase_date !== null || row.purchase_amount !== null || row.purchase_currency !== null || row.purchase_where !== null || row.purchase_order_ref != null;
  const purchase = row.status === "active" || !hasPurchase
    ? (row.status === "purchased" || (row.status === "archived" && hasPurchase)
        ? { date: row.purchase_date ?? null, amount: row.purchase_amount ?? null, currency: row.purchase_currency ?? null, where: row.purchase_where ?? null }
        : null)
    : { date: row.purchase_date ?? null, amount: row.purchase_amount ?? null, currency: row.purchase_currency ?? null, where: row.purchase_where ?? null };
  // Purchased items always expose a purchase object (fields may be null).
  const finalPurchase = row.status === "active" ? null : (row.status === "purchased" ? (purchase || { date: null, amount: null, currency: null, where: null }) : purchase);
  return {
    id: row.id,
    list_id: row.list_id,
    list_name: list ? list.name : null,
    title: row.title,
    kind: row.kind,
    status: row.status,
    link: row.link ?? null,
    model: row.model ?? null,
    variant: row.variant ?? null,
    condition: row.condition ?? null,
    category: row.category ?? null,
    recipient: row.recipient ?? null,
    quantity: row.quantity,
    notes: row.notes ?? null,
    priority: row.priority,
    shortlisted: Boolean(row.shortlisted),
    chosen_candidate_id: row.chosen_candidate_id ?? null,
    budget,
    requirements: requirementsFor(db, row.id),
    purchase: finalPurchase && row.purchase_order_ref ? {...finalPurchase,order_ref:row.purchase_order_ref} : finalPurchase,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

export function itemStorageForm(db, row) {
  const v = buildItemView(db, row);
  const { list_name, ...rest } = v;
  return rest;
}

export function txn(db, fn) {
  try {
    db.exec("BEGIN IMMEDIATE");
  } catch (e) {
    throw mapSqliteError(e, "store") || e;
  }
  try {
    const r = fn();
    db.exec("COMMIT");
    return r;
  } catch (e) {
    try { db.exec("ROLLBACK"); } catch { /* ignore */ }
    if (e instanceof CliError) throw e;
    const mapped = mapSqliteError(e, "store");
    if (mapped) throw mapped;
    if (/UNIQUE constraint failed: (purchase_attempt_lines|purchase_attempts)/i.test(e.message || '')) throw new CliError('invalid_transition','purchase checkout or item already belongs to an attempt');
    // Unique name_ci violations surface as constraint errors.
    if (/UNIQUE constraint failed: lists\.name_ci/i.test(e.message || "")) {
      throw new CliError("name_exists", "a list with that name already exists");
    }
    if (/CONSTRAINT/i.test(`${e.code || ""} ${e.message || ""}`) && /lists\.name_ci/i.test(e.message || "")) {
      throw new CliError("name_exists", "a list with that name already exists");
    }
    throw e;
  }
}

// Stop active/paused watches for items (purchase/archive) and invalidate
// their queued alert/failing notifications. SQL only: commands.mjs must
// not import watches.mjs (watches.mjs imports txn from here).
export function stopWatchesForItems(db, itemIds, reason, ts) {
  for (const itemId of itemIds) {
    const ids = db.prepare("SELECT id FROM watches WHERE item_id=? AND status IN ('active','paused')").all(itemId).map((r) => r.id);
    if (!ids.length) continue;
    db.prepare("UPDATE watches SET status='stopped', stop_reason=?, updated_at=? WHERE item_id=? AND status IN ('active','paused')").run(reason, ts, itemId);
    for (const wid of ids) {
      db.prepare("UPDATE watch_notifications SET status='superseded' WHERE watch_id=? AND status='pending' AND kind IN ('alert','failing')").run(wid);
    }
  }
}

const REQ_CONTROL_RE = /[\x00-\x1f\x7f-\x9f]/;
const REQ_INVISIBLE_RE = /[\u00ad\u034f\u061c\u180e\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/g;

function validateRequirements(texts, kind) {
  const out = [];
  const seen = new Set();
  for (const raw of texts) {
    if (typeof raw !== "string") invalid(`${kind} requirement must be a string`);
    if (REQ_CONTROL_RE.test(raw)) invalid(`${kind} requirement must not contain control characters`);
    const s = raw.trim();
    if (!s || !s.replace(REQ_INVISIBLE_RE, "").trim()) invalid(`${kind} requirement must not be empty`);
    if (s.length > 5000) invalid(`${kind} requirement is too long`);
    const key = s.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      out.push(s);
    }
  }
  return out;
}

function setRequirements(ctx, itemId, kind, texts) {
  const clean = validateRequirements(texts, kind);
  ctx.db.prepare("DELETE FROM item_requirements WHERE item_id = ? AND kind = ?").run(itemId, kind);
  const insert = ctx.db.prepare("INSERT INTO item_requirements(id, item_id, kind, text, position, created_at) VALUES (?,?,?,?,?,?)");
  const ts = ctx.now();
  clean.forEach((text, i) => {
    insert.run(ctx.idgen(), itemId, kind, text, i, ts);
  });
}

function parseBudget(flags, existing) {
  const hasAmount = flags["budget-amount"] !== undefined;
  const hasCurrency = flags["budget-currency"] !== undefined;
  const hasKind = flags["budget-kind"] !== undefined;
  if (!hasAmount && !hasCurrency && !hasKind) return existing ?? null;
  const currency = hasCurrency ? validateCurrency(flags["budget-currency"], "budget currency") : existing?.currency;
  const rawAmount = hasAmount ? flags["budget-amount"] : existing?.amount;
  if ((rawAmount === undefined) !== (currency === undefined) || rawAmount === undefined || !currency) {
    invalid("budget amount and currency must be given together");
  }
  const amount = validateCurrencyMoney2dp(rawAmount, currency, "budget amount");
  const kind = hasKind ? validateEnum(flags["budget-kind"], ["firm_max", "target"], "budget kind") : (existing ? existing.kind : "target");
  return { amount, currency, kind };
}

function normalizeDuplicateLink(raw) {
  const trimmed = String(raw).trim();
  try {
    const u = new URL(trimmed);
    if (u.protocol === "http:" || u.protocol === "https:") {
      if (u.pathname.length > 1 && u.pathname.endsWith("/")) {
        u.pathname = u.pathname.replace(/\/+$/, "") || "/";
      }
      return u.href;
    }
  } catch { /* plain-text non-URL link */ }
  return trimmed;
}

function duplicateWarnings(db, item) {
  const rows = db.prepare("SELECT * FROM items WHERE status = 'active' AND id <> ?").all(item.id);
  const itemLink = item.link ? normalizeDuplicateLink(item.link) : null;
  const itemTitle = item.title.trim().toLowerCase();
  const itemModel = item.model ? String(item.model).trim().toLowerCase() : null;
  const matches = rows.filter((r) => {
    if (itemLink && r.link && normalizeDuplicateLink(r.link) === itemLink) return true;
    if (itemModel && r.list_id === item.list_id && r.title.trim().toLowerCase() === itemTitle
        && String(r.model || "").trim().toLowerCase() === itemModel) return true;
    return false;
  });
  if (!matches.length) return null;
  return [{
    code: "possible_duplicate",
    message: "a similar active item already exists",
    candidates: matches.map((r) => {
      const list = db.prepare("SELECT name FROM lists WHERE id = ?").get(r.list_id);
      return { id: r.id, title: r.title, list_name: list ? list.name : null };
    }),
  }];
}

// --- Lists ---
export function listCreate(ctx, { positionals }) {
  const name = validateName(positionals[0], "list name");
  const ci = nameCi(name);
  return txn(ctx.db, () => {
    const existing = ctx.db.prepare("SELECT id FROM lists WHERE name_ci = ?").get(ci);
    if (existing) throw new CliError("name_exists", `list already exists: ${name}`);
    const id = insertList(ctx, name);
    const row = ctx.db.prepare("SELECT * FROM lists WHERE id = ?").get(id);
    return { data: { list: listView(ctx.db, row) } };
  });
}

function insertList(ctx, name) {
  const id = ctx.idgen();
  const ts = ctx.now();
  ctx.db.prepare("INSERT INTO lists(id,name,name_ci,is_default,created_at,updated_at) VALUES (?,?,?,?,?,?)")
    .run(id, name, nameCi(name), 0, ts, ts);
  return id;
}

export function listView(db, row) {
  const counts = db.prepare("SELECT COUNT(*) AS c FROM items WHERE list_id = ?").get(row.id);
  const active = db.prepare("SELECT COUNT(*) AS c FROM items WHERE list_id = ? AND status='active'").get(row.id);
  return {
    id: row.id, name: row.name, is_default: Boolean(row.is_default),
    item_count: counts.c, active_item_count: active.c,
    created_at: row.created_at, updated_at: row.updated_at,
  };
}

export function listList(ctx) {
  return readSnapshot(ctx.db, () => {
    const rows = ctx.db.prepare("SELECT * FROM lists ORDER BY is_default DESC, created_at ASC, id ASC").all();
    return { data: { lists: rows.map((r) => listView(ctx.db, r)) } };
  });
}

export function listTitles(ctx, { positionals }) {
  return readSnapshot(ctx.db, () => {
    const list = resolveListRef(ctx.db, positionals[0]);
    const rows = ctx.db.prepare("SELECT title, id, priority, created_at FROM items WHERE list_id=? AND status='active'").all(list.id);
    return { data: { titles: rows.sort(compareItems).map(row => row.title) } };
  });
}

export function listRename(ctx, { positionals, flags }) {
  return txn(ctx.db, () => {
    const list = resolveListRef(ctx.db, positionals[0]);
    const name = validateName(flags.name, "list name");
    const ci = nameCi(name);
    const clash = ctx.db.prepare("SELECT id FROM lists WHERE name_ci = ? AND id <> ?").get(ci, list.id);
    if (clash) throw new CliError("name_exists", `list already exists: ${name}`);
    ctx.db.prepare("UPDATE lists SET name=?, name_ci=?, updated_at=? WHERE id=?").run(name, ci, ctx.now(), list.id);
    const row = ctx.db.prepare("SELECT * FROM lists WHERE id = ?").get(list.id);
    return { data: { list: listView(ctx.db, row) } };
  });
}

export function listDelete(ctx, { positionals, flags }) {
  return txn(ctx.db, () => {
    const list = resolveListRef(ctx.db, positionals[0]);
    if (list.is_default) throw new CliError("default_list", "the default list cannot be deleted");
    if (flags["move-items-to"] !== undefined && flags["archive-items"]) invalid("--move-items-to and --archive-items cannot be combined");
    const count = ctx.db.prepare("SELECT COUNT(*) AS c FROM items WHERE list_id = ?").get(list.id).c;
    if (count > 0 && flags["move-items-to"] === undefined && !flags["archive-items"]) {
      throw new CliError("list_not_empty", `list is not empty: ${list.name}`, { details: { item_count: count } });
    }
    // A supplied move target is always validated, even for an empty list.
    let moveTarget = null;
    if (flags["move-items-to"] !== undefined) {
      moveTarget = resolveListRef(ctx.db, flags["move-items-to"]);
      if (moveTarget.id === list.id) invalid("cannot move items into the list being deleted");
    }
    if (count > 0 && moveTarget) {
      ctx.db.prepare("UPDATE items SET list_id=?, updated_at=? WHERE list_id=?").run(moveTarget.id, ctx.now(), list.id);
    } else if (count > 0 && flags["archive-items"]) {
      const def = getDefaultList(ctx.db);
      const transitioning = ctx.db.prepare("SELECT id FROM items WHERE list_id=? AND status='active'").all(list.id).map((r) => r.id);
      ctx.db.prepare("UPDATE items SET status='archived', updated_at=? WHERE list_id=? AND status='active'").run(ctx.now(), list.id);
      stopWatchesForItems(ctx.db, transitioning, "archived", ctx.now());
      ctx.db.prepare("UPDATE items SET list_id=?, updated_at=? WHERE list_id=?").run(def.id, ctx.now(), list.id);
    }
    ctx.db.prepare("DELETE FROM lists WHERE id=?").run(list.id);
    return { data: { deleted: true, list: { id: list.id, name: list.name } } };
  });
}

// --- Items ---
const TEXT_FIELDS = ["link", "model", "variant", "condition", "category", "recipient", "notes"];

export function itemAdd(ctx, args) {
  return txn(ctx.db, () => insertItem(ctx, args));
}

function insertItem(ctx, { positionals, flags }) {
  const title = validateName(positionals[0], "title");
  const list = flags.list !== undefined ? resolveListRef(ctx.db, flags.list) : getDefaultList(ctx.db);
  const kind = flags.kind !== undefined ? validateEnum(flags.kind, ["specific", "need"], "kind") : "need";
  const priority = flags.priority !== undefined ? validateEnum(flags.priority, ["low", "medium", "high"], "priority") : "medium";
  const quantity = flags.quantity !== undefined ? validateQuantity(flags.quantity) : 1;
  const budget = parseBudget(flags, null);
  const reqs = {};
  for (const k of ["must", "prefer", "avoid"]) {
    if (flags[k] && flags[k].length) reqs[k] = validateRequirements(flags[k], k);
  }
  const id = ctx.idgen();
  const ts = ctx.now();
  const vals = {};
  for (const f of TEXT_FIELDS) vals[f] = flags[f] !== undefined ? optionalText(flags[f], f) : null;
  ctx.db.prepare(`INSERT INTO items(id,list_id,title,kind,status,link,model,variant,condition,category,recipient,quantity,notes,priority,shortlisted,budget_amount,budget_currency,budget_kind,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(id, list.id, title, kind, "active", vals.link, vals.model, vals.variant, vals.condition, vals.category, vals.recipient, quantity, vals.notes, priority, flags.shortlisted ? 1 : 0,
        budget ? budget.amount : null, budget ? budget.currency : null, budget ? budget.kind : null, ts, ts);
  for (const k of ["must", "prefer", "avoid"]) {
    if (reqs[k]) setRequirements(ctx, id, k, reqs[k]);
  }
  const row = ctx.db.prepare("SELECT * FROM items WHERE id=?").get(id);
  const warnings = duplicateWarnings(ctx.db, row);
  const out = { data: { item: buildItemView(ctx.db, row) } };
  if (warnings) out.warnings = warnings;
  return out;
}

export function cardSave(ctx, { positionals, flags }) {
  validateName(positionals[0], "title");
  const listName = {wishlist:"Wishlist", shopping:"Shopping list"}[validateEnum(flags.list, ["wishlist","shopping"], "list")];
  const link = productUrl(flags.link);
  const identity = savedProductIdentity(link);
  return txn(ctx.db, () => {
    const listId = ctx.db.prepare("SELECT id FROM lists WHERE name_ci=?").get(nameCi(listName))?.id ?? insertList(ctx, listName);
    const active = ctx.db.prepare("SELECT * FROM items WHERE list_id=? AND status='active' AND link IS NOT NULL").all(listId);
    const found = active.find(item => {
      try { return savedProductIdentity(item.link) === identity; }
      catch { return false; } // Older items may contain a plain-text reference.
    });
    const result = found
      ? {data:{item:buildItemView(ctx.db, found)}}
      : insertItem(ctx, {positionals,flags:{list:listId,kind:"specific",link}});
    const created = !found;
    return {...result,data:{...result.data,created,reply:saveConfirmation(listName, created)}};
  });
}

export function itemList(ctx, { flags }) {
  return readSnapshot(ctx.db, () => {
    const status = flags.status !== undefined ? validateEnum(flags.status, ["active", "purchased", "archived", "all"], "status") : "active";
    const priorityFilter = flags.priority !== undefined ? validateEnum(flags.priority, ["low", "medium", "high"], "priority") : undefined;
    const kindFilter = flags.kind !== undefined ? validateEnum(flags.kind, ["specific", "need"], "kind") : undefined;
    let rows = ctx.db.prepare("SELECT * FROM items").all();
    if (status !== "all") rows = rows.filter((r) => r.status === status);
    if (flags.list !== undefined) {
      const list = resolveListRef(ctx.db, flags.list);
      rows = rows.filter((r) => r.list_id === list.id);
    }
    if (flags.shortlisted) rows = rows.filter((r) => r.shortlisted);
    if (priorityFilter !== undefined) rows = rows.filter((r) => r.priority === priorityFilter);
    if (kindFilter !== undefined) rows = rows.filter((r) => r.kind === kindFilter);
    rows.sort(compareItems);
    return { data: { items: rows.map((r) => buildItemView(ctx.db, r)) } };
  });
}

export function itemShow(ctx, { positionals }) {
  return readSnapshot(ctx.db, () => {
    const row = resolveItemRef(ctx.db, positionals[0]);
    return { data: { item: buildItemView(ctx.db, row) } };
  });
}

export function itemFind(ctx, { positionals, flags }) {
  return readSnapshot(ctx.db, () => {
    const text = String(positionals[0] ?? "");
    if (!text.trim()) invalid("find text must not be empty");
    const status = flags.status !== undefined ? validateEnum(flags.status, ["active", "purchased", "archived", "all"], "status") : undefined;
    let listId;
    if (flags.list !== undefined) listId = resolveListRef(ctx.db, flags.list).id;
    const rows = findItems(ctx.db, text, { status, listId });
    return { data: { items: rows.map((r) => buildItemView(ctx.db, r)) } };
  });
}

export function itemEdit(ctx, { positionals, flags }) {
  return txn(ctx.db, () => {
    const row = resolveItemRef(ctx.db, positionals[0]);
    // Contradictory flags
    if (flags.shortlist && flags.unshortlist) invalid("--shortlist and --unshortlist cannot be combined");
    const clearMap = { "clear-link": "link", "clear-model": "model", "clear-variant": "variant", "clear-condition": "condition", "clear-category": "category", "clear-recipient": "recipient", "clear-notes": "notes" };
    for (const [cf, field] of Object.entries(clearMap)) {
      if (flags[cf] && flags[field] !== undefined) invalid(`--${field} and --${cf} cannot be combined`);
    }
    if (flags["clear-budget"] && (flags["budget-amount"] !== undefined || flags["budget-currency"] !== undefined || flags["budget-kind"] !== undefined)) {
      invalid("--clear-budget cannot be combined with budget flags");
    }
    const updates = {};
    if (flags.title !== undefined) updates.title = validateName(flags.title, "title");
    if (flags.kind !== undefined) updates.kind = validateEnum(flags.kind, ["specific", "need"], "kind");
    if (flags.priority !== undefined) updates.priority = validateEnum(flags.priority, ["low", "medium", "high"], "priority");
    if (flags.quantity !== undefined) updates.quantity = validateQuantity(flags.quantity);
    for (const f of TEXT_FIELDS) if (flags[f] !== undefined) updates[f] = optionalText(flags[f], f);
    for (const [cf, field] of Object.entries(clearMap)) if (flags[cf]) updates[field] = null;
    if (flags.shortlist) updates.shortlisted = 1;
    if (flags.unshortlist) updates.shortlisted = 0;
    if (flags.list !== undefined) updates.list_id = resolveListRef(ctx.db, flags.list).id;
    const clearReq = flags["clear-requirements"];
    if (clearReq !== undefined) validateEnum(clearReq, ["must", "prefer", "avoid", "all"], "clear-requirements");
    const reqs = {};
    for (const k of ["must", "prefer", "avoid"]) {
      if (flags[k] && flags[k].length) {
        if (clearReq === k || clearReq === "all") invalid(`--${k} and --clear-requirements cannot be combined`);
        reqs[k] = validateRequirements(flags[k], k);
      }
    }
    let budgetUpdate;
    if (flags["clear-budget"]) budgetUpdate = null;
    else if (flags["budget-amount"] !== undefined || flags["budget-currency"] !== undefined || flags["budget-kind"] !== undefined) {
      const existing = row.budget_amount ? { amount: row.budget_amount, currency: row.budget_currency, kind: row.budget_kind } : null;
      budgetUpdate = parseBudget(flags, existing);
    }
    if (budgetUpdate !== undefined) {
      updates.budget_amount = budgetUpdate ? budgetUpdate.amount : null;
      updates.budget_currency = budgetUpdate ? budgetUpdate.currency : null;
      updates.budget_kind = budgetUpdate ? budgetUpdate.kind : null;
    }
    const keys = Object.keys(updates);
    if (keys.length) {
      const sql = `UPDATE items SET ${keys.map((k) => `${k}=?`).join(",")}, updated_at=? WHERE id=?`;
      ctx.db.prepare(sql).run(...keys.map((k) => updates[k]), ctx.now(), row.id);
    } else if (flags.must || flags.prefer || flags.avoid || clearReq) {
      ctx.db.prepare("UPDATE items SET updated_at=? WHERE id=?").run(ctx.now(), row.id);
    }
    for (const k of ["must", "prefer", "avoid"]) {
      if (reqs[k]) setRequirements(ctx, row.id, k, reqs[k]);
    }
    if (clearReq === "all") {
      ctx.db.prepare("DELETE FROM item_requirements WHERE item_id=?").run(row.id);
    } else if (clearReq) {
      ctx.db.prepare("DELETE FROM item_requirements WHERE item_id=? AND kind=?").run(row.id, clearReq);
    }
    const fresh = ctx.db.prepare("SELECT * FROM items WHERE id=?").get(row.id);
    return { data: { item: buildItemView(ctx.db, fresh) } };
  });
}

export function itemMove(ctx, { positionals, flags }) {
  return txn(ctx.db, () => {
    const row = resolveItemRef(ctx.db, positionals[0]);
    if (flags.to === undefined) invalid("--to is required");
    const target = resolveListRef(ctx.db, flags.to);
    const moved = target.id !== row.list_id;
    if (moved) {
      ctx.db.prepare("UPDATE items SET list_id=?, updated_at=? WHERE id=?").run(target.id, ctx.now(), row.id);
    }
    const fresh = ctx.db.prepare("SELECT * FROM items WHERE id=?").get(row.id);
    return { data: { item: buildItemView(ctx.db, fresh), moved } };
  });
}

export function itemArchive(ctx, { positionals }) {
  return txn(ctx.db, () => {
    const row = resolveItemRef(ctx.db, positionals[0]);
    const changed = row.status !== "archived";
    if (changed) {
      ctx.db.prepare("UPDATE items SET status='archived', updated_at=? WHERE id=?").run(ctx.now(), row.id);
      stopWatchesForItems(ctx.db, [row.id], "archived", ctx.now());
    }
    const fresh = ctx.db.prepare("SELECT * FROM items WHERE id=?").get(row.id);
    return { data: { item: buildItemView(ctx.db, fresh), changed } };
  });
}

export function itemReopen(ctx, { positionals }) {
  return txn(ctx.db, () => {
    const row = resolveItemRef(ctx.db, positionals[0]);
    const changed = row.status !== "active";
    if (changed) {
      if (confirmedProviderForItem(ctx.db,row.id)) throw new CliError('invalid_transition','provider-confirmed purchases cannot be reopened; reversal is deferred');
      ctx.db.prepare("UPDATE items SET status='active', purchase_date=NULL, purchase_amount=NULL, purchase_currency=NULL, purchase_where=NULL, purchase_order_ref=NULL, updated_at=? WHERE id=?").run(ctx.now(), row.id);
    }
    const fresh = ctx.db.prepare("SELECT * FROM items WHERE id=?").get(row.id);
    return { data: { item: buildItemView(ctx.db, fresh), changed } };
  });
}

export function itemPurchase(ctx, { positionals, flags }) {
  return txn(ctx.db, () => {
    const current = resolveItemRef(ctx.db, positionals[0]);
    const hasPrice = flags.price !== undefined;
    const hasCurrency = flags.currency !== undefined;
    if (hasPrice !== hasCurrency) invalid("price and currency must be given together");
    // Omitted date defaults to today (UTC), including repeat purchases.
    // Omitted price/currency/where preserve any prior purchase record
    // (purchased, or archived with purchase fields kept).
    const purchaseDate = flags.date !== undefined ? validateDate(flags.date, "purchase date") : ctx.now().slice(0, 10);
    const suppliedCurrency = hasCurrency ? validateCurrency(flags.currency) : undefined;
    const suppliedAmount = hasPrice ? validateCurrencyMoney2dp(flags.price, suppliedCurrency, "price") : undefined;
    const suppliedWhere = flags.where !== undefined ? optionalText(flags.where, "where") : undefined;
    if (suppliedWhere != null) purchaseText(suppliedWhere, "where", 5000);
    guardManualPurchase(ctx,current.id);
    const orderRef=flags['order-ref']===undefined?current.purchase_order_ref:purchaseRef(flags['order-ref'],'order_ref',500);
    const hasPriorPurchase =
      current.purchase_date !== null || current.purchase_amount !== null || current.purchase_currency !== null || current.purchase_where !== null || current.purchase_order_ref !== null;
    const amount = suppliedAmount !== undefined ? suppliedAmount : (hasPriorPurchase ? current.purchase_amount : null);
    const currency = suppliedCurrency !== undefined ? suppliedCurrency : (hasPriorPurchase ? current.purchase_currency : null);
    const where = suppliedWhere !== undefined ? suppliedWhere : (hasPriorPurchase ? current.purchase_where : null);
    ctx.db.prepare("UPDATE items SET status='purchased', purchase_date=?, purchase_amount=?, purchase_currency=?, purchase_where=?, updated_at=? WHERE id=?")
      .run(purchaseDate, amount, currency, where ?? null, ctx.now(), current.id);
    ctx.db.prepare("UPDATE items SET purchase_order_ref=? WHERE id=?").run(orderRef??null,current.id);
    stopWatchesForItems(ctx.db, [current.id], "purchased", ctx.now());
    const fresh = ctx.db.prepare("SELECT * FROM items WHERE id=?").get(current.id);
    return { data: { item: buildItemView(ctx.db, fresh) } };
  });
}

export function itemRemove(ctx, { positionals }) {
  return txn(ctx.db, () => {
    const row = resolveItemRef(ctx.db, positionals[0]);
    const view = buildItemView(ctx.db, row);
    const open=openAttemptsForItem(ctx.db,row.id)[0];
    if (open) purchaseTransitionError(open,'open purchase history prevents item removal');
    const attempts=ctx.db.prepare('SELECT attempt_id FROM purchase_attempt_lines WHERE item_id=?').all(row.id);
    for (const {attempt_id} of attempts) {
      const a=ctx.db.prepare('SELECT * FROM purchase_attempts WHERE id=?').get(attempt_id);
      voidPurchaseApprovals(ctx,a,'terminal member permanently removed');
      recordAttemptEvent(ctx,a,'note',{note:'Terminal member permanently removed'});
    }
    ctx.db.prepare("DELETE FROM items WHERE id=?").run(row.id);
    // Remove orphaned checkout history only after its last terminal member.
    for (const a of attempts) ctx.db.prepare('DELETE FROM purchase_attempts WHERE id=? AND NOT EXISTS (SELECT 1 FROM purchase_attempt_lines WHERE attempt_id=?)').run(a.attempt_id,a.attempt_id);
    return { data: { removed: true, item: view } };
  });
}

export function info(ctx) {
  return readSnapshot(ctx.db, () => {
    const def = getDefaultList(ctx.db);
    const lists = ctx.db.prepare("SELECT COUNT(*) AS c FROM lists").get().c;
    const items = ctx.db.prepare("SELECT COUNT(*) AS c FROM items").get().c;
    const active = ctx.db.prepare("SELECT COUNT(*) AS c FROM items WHERE status='active'").get().c;
    const candidates = ctx.db.prepare("SELECT COUNT(*) AS c FROM candidate_offers").get().c;
    const decisions = ctx.db.prepare("SELECT COUNT(*) AS c FROM decisions").get().c;
    const purchaseCounts=Object.fromEntries(['purchase_attempts','purchase_approvals','purchase_attempt_events','order_references'].map(t=>[t,ctx.db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n]));
    const orderCounts={orders:ctx.db.prepare("SELECT COUNT(*) AS n FROM orders").get().n,open_orders:ctx.db.prepare("SELECT COUNT(*) AS n FROM orders WHERE status NOT IN ('delivered','cancelled') AND disposition IS NULL").get().n};
    const purchaseStates=Object.fromEntries(PURCHASE_STATES.map(state=>[state,ctx.db.prepare('SELECT COUNT(*) AS n FROM purchase_attempts WHERE state=?').get(state).n]));
    const versionRow = ctx.db.prepare("PRAGMA user_version").get();
    return {
      data: {
        db_path: ctx.dbPath,
        schema_version: versionRow.user_version,
        default_list_id: def.id,
        counts: { lists, items, active_items: active, candidates, decisions, ...purchaseCounts, ...orderCounts },
        purchase_states: purchaseStates,
      },
    };
  });
}

// --- Candidates ---

export const CANONICAL_UNKNOWN_TEXTS = [
  "price not confirmed",
  "delivery cost not confirmed",
  "availability not confirmed",
  "exact model not confirmed",
  "exact variant not confirmed",
  "condition not confirmed",
];

export function autoUnknownsFor(fields) {
  const out = [];
  if (!fields.price) out.push("price not confirmed");
  if (!fields.delivery) out.push("delivery cost not confirmed");
  if (fields.availability === "unknown") out.push("availability not confirmed");
  if (fields.model === null || fields.model === undefined || String(fields.model).trim() === "") out.push("exact model not confirmed");
  if (fields.variant === null || fields.variant === undefined || String(fields.variant).trim() === "") out.push("exact variant not confirmed");
  if (fields.condition === "unknown") out.push("condition not confirmed");
  return out;
}

export function applyAutoUnknowns(userUnknowns, fields) {
  const kept = (userUnknowns || []).filter((t) => !CANONICAL_UNKNOWN_TEXTS.includes(t));
  return [...kept, ...autoUnknownsFor(fields)];
}

export function parseEvidenceEntry(value) {
  const raw = String(value ?? "");
  const idx = raw.indexOf("|");
  let label;
  let url;
  if (idx === -1) {
    url = raw.trim();
    label = url;
  } else {
    label = raw.slice(0, idx).trim();
    url = raw.slice(idx + 1).trim();
    if (!label) label = url;
  }
  if (!url) invalid("evidence entries must be \"<label>|<url>\" or a bare URL, with a non-empty URL");
  if (label.length > 5000 || url.length > 5000) invalid("evidence entry is too long");
  return { label, url };
}

export function pointsFor(db, candidateId) {
  const byKind = { pro: [], con: [], unknown: [] };
  const rows = db.prepare("SELECT kind, text FROM candidate_points WHERE candidate_id = ? ORDER BY position").all(candidateId);
  for (const r of rows) byKind[r.kind].push(r.text);
  return { pros: byKind.pro, cons: byKind.con, unknowns: byKind.unknown };
}

export function evidenceFor(db, candidateId) {
  return db.prepare("SELECT label, url FROM candidate_evidence WHERE candidate_id = ? ORDER BY position").all(candidateId)
    .map((r) => ({ label: r.label, url: r.url }));
}

export function historyFor(db, candidateId) {
  return db.prepare("SELECT price_amount, price_currency, delivery_amount, delivery_currency, checked_at FROM candidate_observations WHERE candidate_id = ? ORDER BY rowid").all(candidateId)
    .map((r) => ({
      price: moneyPair(r.price_amount, r.price_currency),
      delivery: moneyPair(r.delivery_amount, r.delivery_currency),
      checked_at: r.checked_at,
    }));
}

export function buildCandidateView(db, row) {
  const price = moneyPair(row.price_amount, row.price_currency);
  const delivery = moneyPair(row.delivery_amount, row.delivery_currency);
  const points = pointsFor(db, row.id);
  return {
    id: row.id,
    item_id: row.item_id,
    title: row.title ?? null,
    model: row.model ?? null,
    variant: row.variant ?? null,
    condition: row.condition,
    seller: row.seller ?? null,
    link: row.link ?? null,
    price,
    delivery,
    delivered_total: deliveredTotal(price, delivery),
    availability: row.availability,
    pros: points.pros,
    cons: points.cons,
    unknowns: points.unknowns,
    evidence: evidenceFor(db, row.id),
    notes: row.notes ?? null,
    checked_at: row.checked_at ?? null,
    current_observation_id: row.current_observation_id ?? null,
    purchase_flow_status: row.purchase_flow_status ?? null,
    purchase_flow_reason: row.purchase_flow_reason ?? null,
    purchase_flow_checked_at: row.purchase_flow_checked_at ?? null,
    archived: row.archived_at !== null && row.archived_at !== undefined,
    history: historyFor(db, row.id),
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

export function candidateStorageForm(db, row) {
  const view = buildCandidateView(db, row);
  const { delivered_total, ...rest } = view;
  return rest;
}

function setPoints(ctx, candidateId, kind, texts) {
  ctx.db.prepare("DELETE FROM candidate_points WHERE candidate_id = ? AND kind = ?").run(candidateId, kind);
  texts.forEach((text, i) => {
    ctx.db.prepare("INSERT INTO candidate_points(id,candidate_id,kind,text,position,created_at) VALUES (?,?,?,?,?,?)")
      .run(ctx.idgen(), candidateId, kind, text, i, ctx.now());
  });
}

function setEvidence(ctx, candidateId, entries) {
  ctx.db.prepare("DELETE FROM candidate_evidence WHERE candidate_id = ?").run(candidateId);
  entries.forEach((e, i) => {
    ctx.db.prepare("INSERT INTO candidate_evidence(id,candidate_id,label,url,position,created_at) VALUES (?,?,?,?,?,?)")
      .run(ctx.idgen(), candidateId, e.label, e.url, i, ctx.now());
  });
}

function requiredTrimmed(value, label) {
  const s = String(value ?? "").trim();
  if (!s) invalid(`${label} must not be empty`);
  if (s.length > 5000) invalid(`${label} is too long`);
  return s;
}

function pointTexts(values, label) {
  return (values || []).map((v) => requiredTrimmed(v, label));
}

function parseMoneyPairFlags(flags, amountFlag, currencyFlag, label) {
  const hasAmount = flags[amountFlag] !== undefined;
  const hasCurrency = flags[currencyFlag] !== undefined;
  if (!hasAmount && !hasCurrency) return undefined;
  if (hasAmount !== hasCurrency) invalid(`${label} amount and currency must be given together (--${amountFlag} with --${currencyFlag})`);
  return { amount: validateMoney(flags[amountFlag], `${label} amount`), currency: validateCurrency(flags[currencyFlag], `${label} currency`) };
}

function variantKey(value) {
  if (value === null || value === undefined) return null;
  const s = String(value).trim();
  return s === "" ? null : s.toLowerCase();
}

function candidateLinkKey(link) {
  const trimmed = String(link ?? "").trim();
  if (!trimmed) return "";
  try {
    return savedProductIdentity(trimmed);
  } catch {
    return trimmed;
  }
}

function validateCandidateTimestamp(value, label) {
  const canonical = validateTimestamp(value, label);
  if (canonicalTimestamp(canonical) === null) {
    invalid(`${label} must canonicalize to a 4-digit UTC ISO-8601 instant`);
  }
  return canonical;
}

export function identityMatches(db, itemId, identity) {
  const rows = db.prepare("SELECT * FROM candidate_offers WHERE item_id = ? ORDER BY created_at ASC, id ASC").all(itemId);
  const targetSeller = identity.seller.trim().toLowerCase();
  const targetLink = candidateLinkKey(identity.link);
  const targetVariant = variantKey(identity.variant);
  return rows.filter((r) =>
    String(r.seller ?? "").trim().toLowerCase() === targetSeller &&
    candidateLinkKey(r.link) === targetLink &&
    variantKey(r.variant) === targetVariant &&
    r.condition === identity.condition);
}

export function compareCheckedDesc(a, b) {
  const ka = canonicalTimestamp(a.checked_at);
  const kb = canonicalTimestamp(b.checked_at);
  if (ka === null && kb === null) return 0;
  if (ka === null) return 1;
  if (kb === null) return -1;
  return ka < kb ? 1 : ka > kb ? -1 : 0;
}

function sortByCheckedDesc(rows) {
  return [...rows].sort((a, b) => {
    const c = compareCheckedDesc(a, b);
    if (c !== 0) return c;
    if (a.created_at !== b.created_at) return a.created_at < b.created_at ? -1 : 1;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
}

export function candidateAdd(ctx, { positionals, flags }) {
  const item = resolveItemRef(ctx.db, positionals[0]);
  const seller = requiredTrimmed(flags.seller, "seller");
  const link = requiredTrimmed(flags.link, "link");
  const checkedAt = validateCandidateTimestamp(flags["checked-at"], "checked_at");
  const evidenceFlags = flags.evidence || [];
  if (evidenceFlags.length < 1) invalid("candidate add requires at least one --evidence entry");
  const evidence = evidenceFlags.map(parseEvidenceEntry);
  const condition = flags.condition !== undefined ? validateEnum(flags.condition, CANDIDATE_CONDITIONS, "condition") : "unknown";
  const availabilitySupplied = flags.availability !== undefined ? validateEnum(flags.availability, CANDIDATE_AVAILABILITIES, "availability") : undefined;
  const priceSupplied = parseMoneyPairFlags(flags, "price-amount", "price-currency", "price");
  const deliverySupplied = parseMoneyPairFlags(flags, "delivery-amount", "delivery-currency", "delivery");
  const supplied = {
    title: flags.title !== undefined ? optionalText(flags.title, "title") : undefined,
    model: flags.model !== undefined ? optionalText(flags.model, "model") : undefined,
    variant: flags.variant !== undefined ? optionalText(flags.variant, "variant") : undefined,
    notes: flags.notes !== undefined ? optionalText(flags.notes, "notes") : undefined,
  };
  const pros = flags.pro ? pointTexts(flags.pro, "pro") : undefined;
  const cons = flags.con ? pointTexts(flags.con, "con") : undefined;
  const userUnknowns = flags.unknown ? pointTexts(flags.unknown, "unknown") : undefined;
  const warnings = [];
  const result = txn(ctx.db, () => {
    const currentItem = ctx.db.prepare("SELECT id FROM items WHERE id=?").get(item.id);
    if (!currentItem) throw new CliError("not_found", `item not found: ${positionals[0]}`, { details: { candidates: [] } });
    const identity = { seller, link, variant: supplied.variant === undefined ? null : supplied.variant, condition };
    const matches = identityMatches(ctx.db, item.id, identity);
    const ts = ctx.now();
    if (matches.length === 0) {
      const fields = {
        title: supplied.title ?? null, model: supplied.model ?? null, variant: supplied.variant ?? null,
        condition, price: priceSupplied ?? null, delivery: deliverySupplied ?? null,
        availability: availabilitySupplied ?? "unknown",
      };
      const id = ctx.idgen();
      ctx.db.prepare(`INSERT INTO candidate_offers(id,item_id,title,model,variant,condition,seller,link,price_amount,price_currency,delivery_amount,delivery_currency,availability,checked_at,notes,archived_at,created_at,updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run(id, item.id, fields.title, fields.model, fields.variant, condition, seller, link,
          fields.price ? fields.price.amount : null, fields.price ? fields.price.currency : null,
          fields.delivery ? fields.delivery.amount : null, fields.delivery ? fields.delivery.currency : null,
          fields.availability, checkedAt, supplied.notes ?? null, null, ts, ts);
      ctx.db.prepare("UPDATE candidate_offers SET current_observation_id=? WHERE id=?").run(ctx.idgen(),id);
      setPoints(ctx, id, "pro", pros ?? []);
      setPoints(ctx, id, "con", cons ?? []);
      setPoints(ctx, id, "unknown", applyAutoUnknowns(userUnknowns ?? [], fields));
      setEvidence(ctx, id, evidence);
      const row = ctx.db.prepare("SELECT * FROM candidate_offers WHERE id=?").get(id);
      return { candidate: buildCandidateView(ctx.db, row), created: true };
    }
    const target = matches[0];
    // The previous observation's check time is evidence: if a legacy row
    // never recorded one, refuse rather than inventing it from created_at.
    const previousCheckedAt = canonicalTimestamp(target.checked_at);
    if (previousCheckedAt === null) {
      invalid(`candidate ${target.id} has no recorded checked_at for its current observation; repair it first with candidate edit --checked-at <instant> (supplying any other missing seller/link/evidence), then re-record`);
    }
    // Retain the previous observation before applying the new one.
    const prevObsId = target.current_observation_id && !ctx.db.prepare("SELECT 1 FROM candidate_observations WHERE id=?").get(target.current_observation_id)
      ? target.current_observation_id
      : ctx.idgen();
    ctx.db.prepare("INSERT INTO candidate_observations(id,candidate_id,price_amount,price_currency,delivery_amount,delivery_currency,checked_at,created_at) VALUES (?,?,?,?,?,?,?,?)")
      .run(prevObsId, target.id, target.price_amount ?? null, target.price_currency ?? null,
        target.delivery_amount ?? null, target.delivery_currency ?? null,
        previousCheckedAt, ts);
    // A re-record is a new observation: omitted volatile facts become unknown.
    const fields = {
      title: supplied.title !== undefined ? supplied.title : (target.title ?? null),
      model: supplied.model !== undefined ? supplied.model : (target.model ?? null),
      variant: supplied.variant !== undefined ? supplied.variant : (target.variant ?? null),
      condition,
      price: priceSupplied ?? null,
      delivery: deliverySupplied ?? null,
      availability: availabilitySupplied ?? "unknown",
    };
    ctx.db.prepare(`UPDATE candidate_offers SET title=?, model=?, variant=?, condition=?, seller=?, link=?,
      price_amount=?, price_currency=?, delivery_amount=?, delivery_currency=?, availability=?, checked_at=?, notes=?, updated_at=? WHERE id=?`)
      .run(fields.title, fields.model, fields.variant, condition, seller, link,
        fields.price ? fields.price.amount : null, fields.price ? fields.price.currency : null,
        fields.delivery ? fields.delivery.amount : null, fields.delivery ? fields.delivery.currency : null,
        fields.availability, checkedAt, supplied.notes !== undefined ? supplied.notes : (target.notes ?? null), ts, target.id);
    ctx.db.prepare("UPDATE candidate_offers SET current_observation_id=? WHERE id=?").run(ctx.idgen(),target.id);
    if (pros !== undefined) setPoints(ctx, target.id, "pro", pros);
    if (cons !== undefined) setPoints(ctx, target.id, "con", cons);
    const baseUnknowns = userUnknowns !== undefined ? userUnknowns : pointsFor(ctx.db, target.id).unknowns;
    setPoints(ctx, target.id, "unknown", applyAutoUnknowns(baseUnknowns, fields));
    setEvidence(ctx, target.id, evidence);
    // A re-record can change the model/variant a product decision matches
    // on, so the chosen pointer must be re-derived (as in candidateEdit).
    if (fields.model !== (target.model ?? null) || fields.variant !== (target.variant ?? null)) {
      recomputeChosenCandidate(ctx.db, item.id);
    }
    if (target.archived_at !== null && target.archived_at !== undefined) {
      warnings.push({ code: "archived_match", message: "re-record updated an archived candidate; it stays archived until unarchived", candidates: [{ id: target.id }] });
    }
    if (matches.length > 1) {
      warnings.push({ code: "possible_duplicate", message: "more than one candidate matches this seller, link, variant and condition; the oldest was updated", candidates: matches.slice(1).map((r) => ({ id: r.id })) });
    }
    const row = ctx.db.prepare("SELECT * FROM candidate_offers WHERE id=?").get(target.id);
    return { candidate: buildCandidateView(ctx.db, row), created: false };
  });
  const out = { data: { candidate: result.candidate, created: result.created } };
  if (warnings.length) out.warnings = warnings;
  return out;
}

export function candidateList(ctx, { positionals, flags }) {
  return readSnapshot(ctx.db, () => {
    const item = resolveItemRef(ctx.db, positionals[0]);
    let rows = ctx.db.prepare("SELECT * FROM candidate_offers WHERE item_id = ?").all(item.id);
    if (!flags["include-archived"]) rows = rows.filter((r) => r.archived_at === null || r.archived_at === undefined);
    rows = sortByCheckedDesc(rows);
    return { data: { candidates: rows.map((r) => buildCandidateView(ctx.db, r)) } };
  });
}

export function candidateShow(ctx, { positionals }) {
  return readSnapshot(ctx.db, () => {
    const row = resolveCandidateRef(ctx.db, positionals[0]);
    return { data: { candidate: buildCandidateView(ctx.db, row) } };
  });
}

export function candidateEdit(ctx, { positionals, flags }) {
  const existing = resolveCandidateRef(ctx.db, positionals[0]);
  const clearMap = { "clear-title": "title", "clear-model": "model", "clear-variant": "variant", "clear-notes": "notes" };
  for (const [cf, field] of Object.entries(clearMap)) {
    if (flags[cf] && flags[field] !== undefined) invalid(`--${field} and --${cf} cannot be combined`);
  }
  if (flags["clear-price"] && (flags["price-amount"] !== undefined || flags["price-currency"] !== undefined)) invalid("--clear-price cannot be combined with price flags");
  if (flags["clear-delivery"] && (flags["delivery-amount"] !== undefined || flags["delivery-currency"] !== undefined)) invalid("--clear-delivery cannot be combined with delivery flags");
  const clearPoints = flags["clear-points"];
  if (clearPoints !== undefined) validateEnum(clearPoints, ["pro", "con", "unknown", "all"], "clear-points");
  for (const k of ["pro", "con", "unknown"]) {
    if (flags[k] && flags[k].length && (clearPoints === k || clearPoints === "all")) invalid(`--${k} and --clear-points cannot be combined`);
  }
  const staticVals = {
    seller: flags.seller !== undefined ? requiredTrimmed(flags.seller, "seller") : undefined,
    link: flags.link !== undefined ? requiredTrimmed(flags.link, "link") : undefined,
    checked_at: flags["checked-at"] !== undefined ? validateCandidateTimestamp(flags["checked-at"], "checked_at") : undefined,
    condition: flags.condition !== undefined ? validateEnum(flags.condition, CANDIDATE_CONDITIONS, "condition") : undefined,
    availability: flags.availability !== undefined ? validateEnum(flags.availability, CANDIDATE_AVAILABILITIES, "availability") : undefined,
    title: flags.title !== undefined ? optionalText(flags.title, "title") : undefined,
    model: flags.model !== undefined ? optionalText(flags.model, "model") : undefined,
    variant: flags.variant !== undefined ? optionalText(flags.variant, "variant") : undefined,
    notes: flags.notes !== undefined ? optionalText(flags.notes, "notes") : undefined,
  };
  for (const [cf, field] of Object.entries(clearMap)) if (flags[cf]) staticVals[field] = null;
  const evidence = flags.evidence ? flags.evidence.map(parseEvidenceEntry) : undefined;
  const pros = flags.pro ? pointTexts(flags.pro, "pro") : undefined;
  const cons = flags.con ? pointTexts(flags.con, "con") : undefined;
  const userUnknowns = flags.unknown ? pointTexts(flags.unknown, "unknown") : undefined;
  let modelOrVariantChanged = false;
  const candidate = txn(ctx.db, () => {
    const current = ctx.db.prepare("SELECT * FROM candidate_offers WHERE id=?").get(existing.id);
    if (!current) throw new CliError("not_found", `candidate not found: ${positionals[0]}`);
    const mergePair = (amountFlag, currencyFlag, clearFlag, curAmount, curCurrency, label) => {
      if (flags[clearFlag]) return null;
      if (flags[amountFlag] === undefined && flags[currencyFlag] === undefined) return moneyPair(curAmount, curCurrency);
      const amount = flags[amountFlag] !== undefined ? validateMoney(flags[amountFlag], `${label} amount`) : curAmount;
      const currency = flags[currencyFlag] !== undefined ? validateCurrency(flags[currencyFlag], `${label} currency`) : curCurrency;
      if (!amount || !currency) invalid(`${label} amount and currency must be given together (--${amountFlag} with --${currencyFlag})`);
      return { amount, currency };
    };
    const price = mergePair("price-amount", "price-currency", "clear-price", current.price_amount, current.price_currency, "price");
    const delivery = mergePair("delivery-amount", "delivery-currency", "clear-delivery", current.delivery_amount, current.delivery_currency, "delivery");
    const merged = {
      title: staticVals.title !== undefined ? staticVals.title : (current.title ?? null),
      model: staticVals.model !== undefined ? staticVals.model : (current.model ?? null),
      variant: staticVals.variant !== undefined ? staticVals.variant : (current.variant ?? null),
      condition: staticVals.condition !== undefined ? staticVals.condition : current.condition,
      seller: staticVals.seller !== undefined ? staticVals.seller : (current.seller ?? null),
      link: staticVals.link !== undefined ? staticVals.link : (current.link ?? null),
      price, delivery,
      availability: staticVals.availability !== undefined ? staticVals.availability : current.availability,
      checked_at: staticVals.checked_at !== undefined ? staticVals.checked_at : (current.checked_at ?? null),
      notes: staticVals.notes !== undefined ? staticVals.notes : (current.notes ?? null),
    };
    const mergedEvidence = evidence !== undefined ? evidence : evidenceFor(ctx.db, current.id);
    const missing = [];
    if (!merged.seller || !String(merged.seller).trim()) missing.push("seller");
    if (!merged.link || !String(merged.link).trim()) missing.push("link");
    if (mergedEvidence.length < 1) missing.push("evidence");
    if (canonicalTimestamp(merged.checked_at) === null) missing.push("checked_at");
    if (missing.length) invalid(`candidate edit would leave required field(s) missing: ${missing.join(", ")}`);
    const collisions = identityMatches(ctx.db, current.item_id, merged).filter((r) => r.id !== current.id);
    if (collisions.length) {
      invalid(`candidate edit would duplicate the seller, link, variant and condition of candidate ${collisions[0].id}`, );
    }
    modelOrVariantChanged = merged.model !== (current.model ?? null) || merged.variant !== (current.variant ?? null);
    ctx.db.prepare(`UPDATE candidate_offers SET title=?, model=?, variant=?, condition=?, seller=?, link=?,
      price_amount=?, price_currency=?, delivery_amount=?, delivery_currency=?, availability=?, checked_at=?, notes=?, updated_at=? WHERE id=?`)
      .run(merged.title, merged.model, merged.variant, merged.condition, String(merged.seller).trim(), String(merged.link).trim(),
        price ? price.amount : null, price ? price.currency : null,
        delivery ? delivery.amount : null, delivery ? delivery.currency : null,
        merged.availability, canonicalTimestamp(merged.checked_at), merged.notes, ctx.now(), current.id);
    if (evidence !== undefined) setEvidence(ctx, current.id, evidence);
    if (pros !== undefined) setPoints(ctx, current.id, "pro", pros);
    if (cons !== undefined) setPoints(ctx, current.id, "con", cons);
    if (clearPoints === "all") {
      setPoints(ctx, current.id, "pro", []);
      setPoints(ctx, current.id, "con", []);
    } else if (clearPoints === "pro" || clearPoints === "con") {
      setPoints(ctx, current.id, clearPoints, []);
    }
    let baseUnknowns;
    if (clearPoints === "unknown" || clearPoints === "all") baseUnknowns = [];
    else if (userUnknowns !== undefined) baseUnknowns = userUnknowns;
    else baseUnknowns = pointsFor(ctx.db, current.id).unknowns;
    setPoints(ctx, current.id, "unknown", applyAutoUnknowns(baseUnknowns, merged));
    if (modelOrVariantChanged) recomputeChosenCandidate(ctx.db, current.item_id);
    const row = ctx.db.prepare("SELECT * FROM candidate_offers WHERE id=?").get(current.id);
    return buildCandidateView(ctx.db, row);
  });
  return { data: { candidate } };
}

export function candidateArchive(ctx, { positionals }) {
  return {
    data: txn(ctx.db, () => {
      const row = resolveCandidateRef(ctx.db, positionals[0]);
      const changed = row.archived_at === null || row.archived_at === undefined;
      if (changed) {
        const ts = ctx.now();
        ctx.db.prepare("UPDATE candidate_offers SET archived_at=?, updated_at=? WHERE id=?").run(ts, ts, row.id);
      }
      const fresh = ctx.db.prepare("SELECT * FROM candidate_offers WHERE id=?").get(row.id);
      return { candidate: buildCandidateView(ctx.db, fresh), changed };
    }),
  };
}

export function candidateUnarchive(ctx, { positionals }) {
  return {
    data: txn(ctx.db, () => {
      const row = resolveCandidateRef(ctx.db, positionals[0]);
      const changed = row.archived_at !== null && row.archived_at !== undefined;
      if (changed) {
        ctx.db.prepare("UPDATE candidate_offers SET archived_at=NULL, updated_at=? WHERE id=?").run(ctx.now(), row.id);
      }
      const fresh = ctx.db.prepare("SELECT * FROM candidate_offers WHERE id=?").get(row.id);
      return { candidate: buildCandidateView(ctx.db, fresh), changed };
    }),
  };
}

// --- Decisions ---

export function decisionScopeKey(row) {
  if (row.scope === "product") {
    return JSON.stringify(["product", String(row.model ?? "").trim().toLowerCase(), String(row.variant ?? "").trim().toLowerCase()]);
  }
  return `offer:${row.candidate_id}`;
}

export function allDecisionsFor(db, itemId) {
  return db.prepare("SELECT *, rowid AS _rowid FROM decisions WHERE item_id = ? ORDER BY created_at ASC, rowid ASC").all(itemId);
}

export function currentDecisionsFor(db, itemId) {
  const current = new Map();
  for (const row of allDecisionsFor(db, itemId)) current.set(decisionScopeKey(row), row);
  return current;
}

export function productDecisionMatches(decision, candidate) {
  const candModel = String(candidate.model ?? "").trim().toLowerCase();
  const decModel = String(decision.model ?? "").trim().toLowerCase();
  if (!candModel || !decModel || candModel !== decModel) return false;
  const decVariant = String(decision.variant ?? "").trim().toLowerCase();
  if (decVariant !== "") {
    const candVariant = String(candidate.variant ?? "").trim().toLowerCase();
    if (!candVariant || candVariant !== decVariant) return false;
  }
  return true;
}

export function matchingProductRejections(candidate, current) {
  const out = [];
  for (const row of current.values()) {
    if (row.scope === "product" && row.decision === "rejected" && productDecisionMatches(row, candidate)) out.push(row);
  }
  return out;
}

export function effectiveRejection(candidate, current) {
  const offer = current.get(`offer:${candidate.id}`);
  const offerDecision = offer && offer.decision === "rejected" ? offer : null;
  const productDecisions = matchingProductRejections(candidate, current);
  return { rejected: Boolean(offerDecision) || productDecisions.length > 0, offerDecision, productDecisions };
}

export function recomputeChosenCandidate(db, itemId) {
  const current = currentDecisionsFor(db, itemId);
  const accepted = [...current.values()]
    .filter((r) => r.scope === "offer" && r.decision === "accepted")
    .sort((a, b) => (a.created_at === b.created_at ? b._rowid - a._rowid : (a.created_at < b.created_at ? 1 : -1)));
  let chosen = null;
  for (const row of accepted) {
    const candidate = db.prepare("SELECT * FROM candidate_offers WHERE id=?").get(row.candidate_id);
    if (!candidate) continue;
    if (effectiveRejection(candidate, current).rejected) continue;
    chosen = candidate.id;
    break;
  }
  // Deliberately no updated_at bump: decision side effects are not criteria
  // changes and must never trip needs_rereview on earlier rejections.
  db.prepare("UPDATE items SET chosen_candidate_id=? WHERE id=?").run(chosen, itemId);
  return chosen;
}

export function buildDecisionView(row, current) {
  const cur = current ? current.get(decisionScopeKey(row)) : null;
  return {
    id: row.id,
    item_id: row.item_id,
    candidate_id: row.candidate_id ?? null,
    scope: row.scope,
    model: row.model ?? null,
    variant: row.variant ?? null,
    decision: row.decision,
    reason: row.reason ?? null,
    created_at: row.created_at,
    current: cur ? cur._rowid === row._rowid : false,
  };
}

export function decisionAdd(ctx, { positionals, flags }) {
  const item = resolveItemRef(ctx.db, positionals[0]);
  const decision = validateEnum(flags.decision, ["accepted", "rejected"], "decision");
  const scopeFlag = flags.scope !== undefined ? validateEnum(flags.scope, ["offer", "product"], "scope") : undefined;
  const hasCandidate = flags.candidate !== undefined;
  if (hasCandidate && scopeFlag === "product") invalid("--candidate cannot be combined with --scope product");
  if (!hasCandidate && scopeFlag !== "product") invalid("decision add needs --candidate <candidate-ref> or --scope product --model <text>");
  if (scopeFlag === "product" && (flags.model === undefined || !String(flags.model).trim())) invalid("--scope product requires a non-empty --model");
  if (scopeFlag !== "product" && (flags.model !== undefined || flags.variant !== undefined)) invalid("--model/--variant require --scope product");
  const productModel = scopeFlag === "product" ? requiredTrimmed(flags.model, "model") : null;
  const productVariant = scopeFlag === "product" && flags.variant !== undefined ? (optionalText(flags.variant, "variant") ?? "").trim() || null : null;
  const reason = flags.reason !== undefined ? optionalText(flags.reason, "reason") : null;
  if (decision === "rejected" && (!reason || !String(reason).trim())) invalid("a rejected decision requires --reason");
  const scope = hasCandidate ? "offer" : "product";
  const id = ctx.idgen();
  const view = txn(ctx.db, () => {
    const currentItem = ctx.db.prepare("SELECT id FROM items WHERE id=?").get(item.id);
    if (!currentItem) throw new CliError("not_found", `item not found: ${positionals[0]}`, { details: { candidates: [] } });
    let candidateId = null;
    let model = null;
    let variant = null;
    if (scope === "offer") {
      const candidate = resolveCandidateRef(ctx.db, flags.candidate);
      if (candidate.item_id !== item.id) invalid("candidate belongs to a different item");
      candidateId = candidate.id;
      model = candidate.model ?? null;
      variant = candidate.variant ?? null;
      if (decision === "accepted") {
        if (candidate.archived_at !== null && candidate.archived_at !== undefined) {
          invalid("cannot accept an archived candidate; unarchive it first");
        }
        const current = currentDecisionsFor(ctx.db, item.id);
        const standing = matchingProductRejections(candidate, current);
        if (standing.length) {
          invalid(`candidate is under a standing product rejection (${standing[0].reason}); reverse the product decision first`);
        }
      }
    } else {
      model = productModel;
      variant = productVariant;
    }
    ctx.db.prepare("INSERT INTO decisions(id,item_id,candidate_id,scope,model,variant,decision,reason,created_at) VALUES (?,?,?,?,?,?,?,?,?)")
      .run(id, item.id, candidateId, scope, model, variant, decision, reason, ctx.now());
    recomputeChosenCandidate(ctx.db, item.id);
    if (scope === "offer" && decision === "accepted") {
      // No updated_at bump (see recomputeChosenCandidate).
      ctx.db.prepare("UPDATE items SET shortlisted=1 WHERE id=?").run(item.id);
    }
    const rows = allDecisionsFor(ctx.db, item.id);
    const current = currentDecisionsFor(ctx.db, item.id);
    const row = rows.find((r) => r.id === id);
    return buildDecisionView(row, current);
  });
  return { data: { decision: view } };
}

export function decisionList(ctx, { positionals, flags }) {
  return readSnapshot(ctx.db, () => {
    const item = resolveItemRef(ctx.db, positionals[0]);
    let candidateId = null;
    if (flags.candidate !== undefined) {
      const cand = resolveCandidateRef(ctx.db, flags.candidate);
      if (cand.item_id !== item.id) invalid("candidate belongs to a different item");
      candidateId = cand.id;
    }
    const current = currentDecisionsFor(ctx.db, item.id);
    let rows = allDecisionsFor(ctx.db, item.id);
    if (candidateId) rows = rows.filter((r) => r.scope === "offer" && r.candidate_id === candidateId);
    rows.sort((a, b) => (a.created_at === b.created_at ? b._rowid - a._rowid : (a.created_at < b.created_at ? 1 : -1)));
    return { data: { decisions: rows.map((r) => buildDecisionView(r, current)) } };
  });
}


// --- Comparison and resume ---

function readSnapshot(db, fn) {
  try {
    db.exec("BEGIN");
  } catch (e) {
    throw mapSqliteError(e, "store") || e;
  }
  try {
    const r = fn();
    db.exec("COMMIT");
    return r;
  } catch (e) {
    try { db.exec("ROLLBACK"); } catch { /* ignore */ }
    throw e;
  }
}

const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;

function evaluateCandidates(db, itemRow, nowIso) {
  const itemView = buildItemView(db, itemRow);
  const current = currentDecisionsFor(db, itemRow.id);
  const rows = db.prepare("SELECT * FROM candidate_offers WHERE item_id = ?").all(itemRow.id)
    .filter((r) => r.archived_at === null || r.archived_at === undefined);
  const budget = itemView.budget;
  const evaluated = rows.map((row) => {
    const view = buildCandidateView(db, row);
    const violations = [];
    const warnings = [];
    const exclusionReasons = [];
    const rejection = effectiveRejection(row, current);
    if (rejection.offerDecision) {
      exclusionReasons.push({ code: "rejected", message: `rejected: ${rejection.offerDecision.reason}` });
    }
    for (const d of rejection.productDecisions) {
      exclusionReasons.push({ code: "product_rejected", message: `product rejected: ${d.reason}` });
    }
    const canonicalChecked = canonicalTimestamp(row.checked_at);
    let stale;
    if (canonicalChecked === null) {
      stale = true;
      warnings.push({ code: "checked_at_unknown", message: "checked_at is missing or not a valid timestamp" });
    } else {
      stale = Date.parse(canonicalChecked) < Date.parse(nowIso) - SEVEN_DAYS_MS;
    }
    if (view.price === null) warnings.push({ code: "price_unknown", message: "price is not confirmed" });
    const deliveryMismatch = view.delivery !== null && (view.price === null || view.delivery.currency !== view.price.currency);
    if (deliveryMismatch) {
      warnings.push({ code: "delivery_currency_differs", message: "delivery currency differs from the price currency; no delivered total can be computed" });
    } else if (view.price !== null && view.delivery === null) {
      warnings.push({ code: "delivery_unknown", message: "delivery cost is not confirmed; ranked on price only" });
    }
    if (budget) {
      const evaluable = view.delivered_total ?? view.price ?? view.delivery;
      if (view.price !== null && view.price.currency !== budget.currency) {
        warnings.push({ code: "budget_currency_differs", message: `price currency ${view.price.currency} differs from budget currency ${budget.currency}` });
      } else if (evaluable && evaluable.currency === budget.currency && compareMoney(evaluable.amount, budget.amount) > 0) {
        if (budget.kind === "firm_max") {
          exclusionReasons.push({ code: "over_firm_budget", message: `${evaluable.amount} ${evaluable.currency} is over the firm maximum budget of ${budget.amount} ${budget.currency}` });
        } else {
          warnings.push({ code: "over_target_budget", message: `${evaluable.amount} ${evaluable.currency} is over the target budget of ${budget.amount} ${budget.currency}` });
        }
      }
    }
    if (itemView.variant) {
      if (view.variant === null || String(view.variant).trim() === "") {
        violations.push({ code: "variant_unconfirmed", message: `item needs variant "${itemView.variant}" but the candidate variant is not confirmed` });
      } else if (String(view.variant).trim().toLowerCase() !== String(itemView.variant).trim().toLowerCase()) {
        violations.push({ code: "variant_mismatch", message: `candidate variant "${view.variant}" does not match item variant "${itemView.variant}"` });
      }
    }
    if (itemView.condition) {
      const wanted = String(itemView.condition).trim().toLowerCase();
      if (wanted !== view.condition) {
        if (view.condition === "unknown") {
          violations.push({ code: "condition_unconfirmed", message: `item needs condition "${itemView.condition}" but the candidate condition is not confirmed` });
        } else {
          violations.push({ code: "condition_mismatch", message: `candidate condition "${view.condition}" does not match item condition "${itemView.condition}"` });
        }
      }
    }
    const positiveSearchable = [view.title, view.model, view.variant, view.seller, view.notes, ...view.pros]
      .filter((v) => v !== null && v !== undefined).join("\n").toLowerCase();
    const confirmedSearchable = [view.title, view.model, view.variant, view.seller, view.notes, ...view.pros, ...view.cons]
      .filter((v) => v !== null && v !== undefined).join("\n").toLowerCase();
    for (const entry of itemView.requirements.avoid) {
      const needle = String(entry ?? "").trim().toLowerCase();
      if (!needle) continue;
      if (confirmedSearchable.includes(needle)) {
        violations.push({ code: "avoid_match", message: `candidate text matches avoid requirement "${entry}"` });
      }
    }
    for (const entry of itemView.requirements.must) {
      const needle = String(entry ?? "").trim().toLowerCase();
      if (!needle) continue;
      if (!positiveSearchable.includes(needle)) {
        warnings.push({ code: "must_unconfirmed", message: `must-have "${entry}" is not confirmed by candidate text` });
      }
    }
    return { row, view, violations, warnings, stale, exclusionReasons, rejection };
  });
  const seen = new Map();
  for (const e of evaluated) {
    for (const ev of e.view.evidence) seen.set(JSON.stringify([ev.label, ev.url]), { label: ev.label, url: ev.url });
  }
  const sourcesChecked = [...seen.values()].sort((a, b) =>
    a.label === b.label ? (a.url < b.url ? -1 : a.url > b.url ? 1 : 0) : (a.label < b.label ? -1 : 1));
  const parseable = evaluated.map((e) => canonicalTimestamp(e.row.checked_at)).filter((v) => v !== null).sort();
  return {
    itemView,
    current,
    evaluated,
    sources_checked: sourcesChecked,
    checked_at_oldest: parseable.length ? parseable[0] : null,
    checked_at_newest: parseable.length ? parseable[parseable.length - 1] : null,
  };
}

function rankComparator(a, b) {
  const va = a.violations.length ? 1 : 0;
  const vb = b.violations.length ? 1 : 0;
  if (va !== vb) return va - vb;
  const tier = (e) => (e.view.delivered_total ? 0 : e.view.price ? 1 : 2);
  const ta = tier(a);
  const tb = tier(b);
  if (ta !== tb) return ta - tb;
  const amount = (e) => (e.view.delivered_total ? e.view.delivered_total.amount : e.view.price ? e.view.price.amount : null);
  const aa = amount(a);
  const ab = amount(b);
  if (aa !== null && ab !== null) {
    const c = compareMoney(aa, ab);
    if (c !== 0) return c;
  }
  const cc = compareCheckedDesc(a.row, b.row);
  if (cc !== 0) return cc;
  if (a.row.created_at !== b.row.created_at) return a.row.created_at < b.row.created_at ? -1 : 1;
  return a.row.id < b.row.id ? -1 : a.row.id > b.row.id ? 1 : 0;
}

export function candidateCompare(ctx, { positionals }) {
  const nowIso = ctx.now();
  return readSnapshot(ctx.db, () => {
    const itemRow = resolveItemRef(ctx.db, positionals[0]);
    const { itemView, evaluated, sources_checked, checked_at_oldest, checked_at_newest } =
      evaluateCandidates(ctx.db, itemRow, nowIso);
    const purchase=purchaseContextForItem(ctx.db,itemRow,nowIso);
    const live = evaluated.filter((e) => e.exclusionReasons.length === 0 && purchase.buy_suggestion_allowed);
    const excluded = evaluated.filter((e) => e.exclusionReasons.length > 0)
      .sort((a, b) => {
        const c = compareCheckedDesc(a.row, b.row);
        if (c !== 0) return c;
        return a.row.id < b.row.id ? -1 : a.row.id > b.row.id ? 1 : 0;
      })
      .map((e) => ({ candidate: e.view, reasons: e.exclusionReasons }));
    const byCurrency = new Map();
    for (const e of live) {
      const key = e.view.price ? e.view.price.currency : null;
      if (!byCurrency.has(key)) byCurrency.set(key, []);
      byCurrency.get(key).push(e);
    }
    const keys = [...byCurrency.keys()];
    const budgetCurrency = itemView.budget ? itemView.budget.currency : null;
    keys.sort((a, b) => {
      if (a === null) return 1;
      if (b === null) return -1;
      if (a === budgetCurrency) return -1;
      if (b === budgetCurrency) return 1;
      return a < b ? -1 : a > b ? 1 : 0;
    });
    const groups = keys.map((currency) => ({
      currency,
      candidates: byCurrency.get(currency).sort(rankComparator)
        .map((e) => ({ ...e.view, violations: e.violations, warnings: e.warnings, stale: e.stale })),
    }));
    return { data: { item: itemView, sources_checked, checked_at_oldest, checked_at_newest, groups, excluded, purchase } };
  });
}

export function itemResume(ctx, { positionals }) {
  const nowIso = ctx.now();
  return readSnapshot(ctx.db, () => {
    const itemRow = resolveItemRef(ctx.db, positionals[0]);
    const { itemView, current, evaluated, sources_checked, checked_at_oldest, checked_at_newest } =
      evaluateCandidates(ctx.db, itemRow, nowIso);
    let chosenCandidate = null;
    if (itemRow.chosen_candidate_id) {
      const row = ctx.db.prepare("SELECT * FROM candidate_offers WHERE id=?").get(itemRow.chosen_candidate_id);
      if (row && (row.archived_at === null || row.archived_at === undefined) && !effectiveRejection(row, current).rejected) {
        chosenCandidate = buildCandidateView(ctx.db, row);
      }
    }
    const liveCandidates = evaluated
      .filter((e) => !e.rejection.rejected)
      .sort((a, b) => {
        const c = compareCheckedDesc(a.row, b.row);
        if (c !== 0) return c;
        if (a.row.created_at !== b.row.created_at) return a.row.created_at < b.row.created_at ? -1 : 1;
        return a.row.id < b.row.id ? -1 : a.row.id > b.row.id ? 1 : 0;
      })
      .map((e) => ({ ...e.view, stale: e.stale }));
    const itemUpdatedAt = canonicalTimestamp(itemRow.updated_at) ?? itemRow.updated_at;
    const rejected = [];
    for (const d of current.values()) {
      if (d.decision !== "rejected") continue;
      const decidedAt = canonicalTimestamp(d.created_at) ?? d.created_at;
      const needs_rereview = itemUpdatedAt > decidedAt;
      if (d.scope === "offer") {
        const row = ctx.db.prepare("SELECT * FROM candidate_offers WHERE id=?").get(d.candidate_id);
        if (!row) continue;
        rejected.push({ scope: "offer", candidate: buildCandidateView(ctx.db, row), reason: d.reason, decided_at: d.created_at, needs_rereview, _rowid: d._rowid });
      } else {
        rejected.push({ scope: "product", candidate: null, model: d.model ?? null, variant: d.variant ?? null, reason: d.reason, decided_at: d.created_at, needs_rereview, _rowid: d._rowid });
      }
    }
    rejected.sort((a, b) => (a.decided_at === b.decided_at ? b._rowid - a._rowid : (a.decided_at < b.decided_at ? 1 : -1)));
    for (const r of rejected) delete r._rowid;
    return {
      data: {
        item: itemView,
        purchase: purchaseContextForItem(ctx.db,itemRow,nowIso),
        chosen_candidate: chosenCandidate,
        live_candidates: liveCandidates,
        rejected,
        sources_checked,
        checked_at_oldest,
        checked_at_newest,
      },
    };
  });
}

// --- Purchase assistance: local records only ---
const resolvePurchaseItem = resolvePurchaseItemRef;
function resolvePurchaseCandidate(db,ref) {if(!isUlid(ref))invalid('candidate reference must be a ULID');return resolveCandidateRef(db,ref);}
export const UNKNOWN_PURCHASE_WARNING = 'not confirmed, outcome unknown; do not buy again until checked';
function purchaseTransitionError(a, message='action refused') {
  throw new CliError('invalid_transition',`purchase attempt ${a.id} (${a.state}): ${message}`);
}
function requirePurchaseTransition(a,kind) { if (!Object.hasOwn(PURCHASE_TRANSITIONS[kind],a.state)) purchaseTransitionError(a); }
function purchaseLines(db,id) {
  return db.prepare('SELECT * FROM purchase_attempt_lines WHERE attempt_id=? ORDER BY created_at,id').all(id).map(l=>({...l,selected_options:JSON.parse(l.selected_options)}));
}
function approvalHistory(db,id) { return db.prepare('SELECT * FROM purchase_approvals WHERE attempt_id=? ORDER BY approved_at,rowid').all(id); }
export function buildAttemptView(db,a,now) {
  const approvals=approvalHistory(db,a.id);
  const approval=[...approvals].reverse().find(p=>!p.voided_at)??null;
  const money=f=>a[f]===null?null:{amount_minor:a[f],currency:a.currency};
  return {...a,was_unresolved:Boolean(a.was_unresolved),price:money('price_minor'),delivery:money('delivery_minor'),total:money('total_minor'),
    lines:purchaseLines(db,a.id).map(l=>({...l,open:Boolean(l.open)})),
    approval:approval?{...approval,expires_at:new Date(Date.parse(approval.approved_at)+APPROVAL_TTL_MS).toISOString(),valid:a.state==='approved'&&validApprovalFor(approval,now)}:null,
    approvals,events:db.prepare('SELECT * FROM purchase_attempt_events WHERE attempt_id=? ORDER BY recorded_at,rowid').all(a.id),
    order_references:db.prepare('SELECT * FROM order_references WHERE attempt_id=? ORDER BY created_at,id').all(a.id),
    warning:['completion_attempted','unresolved'].includes(a.state)?UNKNOWN_PURCHASE_WARNING:null};
}
export function recordAttemptEvent(ctx,a,kind,extra={}) {
  const last=ctx.db.prepare('SELECT MAX(recorded_at) AS t FROM purchase_attempt_events WHERE attempt_id=?').get(a.id).t;
  if(ctx.now()<a.created_at||ctx.now()<a.updated_at||(last&&ctx.now()<last)) invalid('purchase clock precedes recorded history');
  if(extra.checked_at && extra.checked_at>ctx.now()) invalid('purchase checked_at cannot be in the future');
  const row={id:ctx.idgen(),attempt_id:a.id,kind,prior_state:a.state,new_state:a.state,checked_at:null,recorded_at:ctx.now(),note:null,provider_status:null,error_category:null,provider_error_code:null,user_requested:0,accept_duplicate_risk:0,utterance:null,...extra};
  if (!validPurchaseTransition(row.kind,row.prior_state,row.new_state)) purchaseTransitionError(a);
  insertPurchaseRow(ctx.db,'purchase_attempt_events',row);
  return row;
}
function patchPurchaseRow(db,table,id,patch) {
  const row=db.prepare(`SELECT * FROM ${table} WHERE id=?`).get(id);
  if (table==='purchase_attempt_lines') row.selected_options=JSON.parse(row.selected_options);
  validatePurchaseRow(table,{...row,...patch});
  const keys=Object.keys(patch);
  db.prepare(`UPDATE ${table} SET ${keys.map(k=>k+'=?').join(',')} WHERE id=?`).run(...keys.map(k=>k==='selected_options'?JSON.stringify(patch[k]):patch[k]),id);
}
function voidPurchaseApprovals(ctx,a,reason) {
  for (const p of approvalHistory(ctx.db,a.id).filter(p=>!p.voided_at)) patchPurchaseRow(ctx.db,'purchase_approvals',p.id,{voided_at:ctx.now(),void_reason:reason});
}
function finishAttempt(ctx,a,state,reason,extra={}) {
  voidPurchaseApprovals(ctx,a,reason);
  patchPurchaseRow(ctx.db,'purchase_attempts',a.id,{state,reason,updated_at:ctx.now()});
  ctx.db.prepare('UPDATE purchase_attempt_lines SET open=0 WHERE attempt_id=?').run(a.id);
  recordAttemptEvent(ctx,a,state,{new_state:state,note:reason,...extra});
  // A closed attempt returns still-active members to their shortlist.
  ctx.db.prepare("UPDATE items SET shortlisted=1 WHERE status='active' AND id IN (SELECT item_id FROM purchase_attempt_lines WHERE attempt_id=?)").run(a.id);
}
function purchaseResult(ctx,id) { return {data:{attempt:buildAttemptView(ctx.db,ctx.db.prepare('SELECT * FROM purchase_attempts WHERE id=?').get(id),ctx.now())}}; }
function purchaseWrite(ctx,ref,fn) {
  return txn(ctx.db,()=>{
    const a=resolveAttemptRef(ctx.db,ref);
    fn(a);
    return purchaseResult(ctx,a.id);
  });
}
function assertPurchaseMembers(ctx,a,lines,{baseline=false}={}) {
  for (const l of lines) {
    const item=ctx.db.prepare('SELECT * FROM items WHERE id=?').get(l.item_id);
    const c=ctx.db.prepare('SELECT * FROM candidate_offers WHERE id=?').get(l.candidate_id);
    if (!item || item.status!=='active' || !c || c.item_id!==item.id || item.chosen_candidate_id!==c.id || c.archived_at || c.availability!=='in_stock' || effectiveRejection(c,currentDecisionsFor(ctx.db,item.id)).rejected) purchaseTransitionError(a,'each member must be active with its accepted, available chosen candidate');
    if (c.purchase_flow_status==='unsupported') purchaseTransitionError(a,`${c.purchase_flow_reason} (checked ${c.purchase_flow_checked_at})`);
    const primary=ctx.db.prepare('SELECT seller FROM candidate_offers WHERE id=?').get(lines[0].candidate_id);
    if (c.seller!==primary.seller) purchaseTransitionError(a,'members must have the same recorded seller; verify the exact shared Shop domain before grouping');
    catalogMinorText(l.price_minor,l.currency); // Research supports at most 2dp.
    if (baseline && (c.current_observation_id!==l.observation_id || c.checked_at!==l.checked_at || c.price_currency!==l.currency || c.price_amount===null || decimalToPurchaseMinor(c.price_amount,c.price_currency)!==BigInt(l.price_minor))) purchaseTransitionError(a,'catalog baseline is stale or mismatched');
  }
}
function purchaseBudgetCheck(db,a,lines,{complete=false,acknowledge=false}={}) {
  let mismatch=false;
  for (const l of lines) {
    const item=db.prepare('SELECT * FROM items WHERE id=?').get(l.item_id);
    if (item.budget_kind!=='firm_max' || item.budget_amount===null) continue;
    const max=decimalToPurchaseMinor(item.budget_amount,item.budget_currency);
    if (item.budget_currency!==a.currency) { mismatch=true; continue; }
    let amount;
    if (lines.length===1) amount=a.total_minor??(complete?null:(l.currency===a.currency?BigInt(l.price_minor)*BigInt(l.quantity):null));
    else amount=l.attributable_total_minor??(complete||a.total_minor!==null?null:(l.currency===a.currency?BigInt(l.price_minor)*BigInt(l.quantity):null));
    if (amount===null) purchaseTransitionError(a,'firm maximum cannot be checked without allocating totals; use individually reviewable checkouts');
    if (BigInt(amount)>max) purchaseTransitionError(a,'firm maximum exceeded');
  }
  if (complete && mismatch && !acknowledge) purchaseTransitionError(a,'currency mismatch requires explicit acknowledgement');
  return mismatch;
}
export function purchasePrepare(ctx,{positionals,flags}) {
  return txn(ctx.db,()=>{
    const item=resolvePurchaseItem(ctx.db,positionals[0]);
    const c=resolvePurchaseCandidate(ctx.db,flags.candidate);
    const ts=ctx.now(), id=ctx.idgen();
    const a=Object.fromEntries(PURCHASE_COLUMNS.purchase_attempts.map(k=>[k,null]));
    Object.assign(a,{id,state:'prepared',shop:purchaseShop(flags.shop),currency:purchaseCurrency(flags.currency),address_country:flags.country,mode:flags.mode??'agent',create_idempotency_key:flags['idempotency-key']??randomUUID(),was_unresolved:0,created_at:ts,updated_at:ts});
    for (const [f,k] of [['price-minor','price_minor'],['delivery-minor','delivery_minor'],['total-minor','total_minor'],['checkout-id','checkout_id'],['continue-url','continue_url']]) if (flags[f]!==undefined) a[k]=flags[f];
    const primary={item_ref:item.id,candidate_ref:c.id,product_id:flags['product-id'],variant_id:flags['variant-id'],selected_options:(flags.option??[]).map(v=>parsePurchaseJson(v,'option')),quantity:flags.quantity??item.quantity,checked_at:flags['checked-at'],observation_id:flags['observation-id']??c.current_observation_id,price_minor:flags['price-minor'],currency:flags.currency};
    const inputs=[primary,...(flags.line??[]).map(v=>parsePurchaseJson(v,'line'))];
    const lines=inputs.map(v=>{
      allowFields(v,['item_ref','candidate_ref','product_id','variant_id','selected_options','quantity','checked_at','observation_id','price_minor','currency','checkout_unit_minor','checkout_line_minor','attributable_total_minor'],'line');
      const member=resolvePurchaseItem(ctx.db,v.item_ref),candidate=resolvePurchaseCandidate(ctx.db,v.candidate_ref);
      const open=ctx.db.prepare('SELECT a.id,a.state FROM purchase_attempts a JOIN purchase_attempt_lines l ON l.attempt_id=a.id WHERE l.item_id=? AND l.open=1').get(member.id);
      if (open) purchaseTransitionError(open,'item already has an open attempt');
      return validatePurchaseRow('purchase_attempt_lines',{id:ctx.idgen(),attempt_id:id,item_id:member.id,candidate_id:candidate.id,product_id:v.product_id,variant_id:v.variant_id,shop_line_id:null,selected_options:v.selected_options??[],condition:candidate.condition??null,quantity:v.quantity??member.quantity,observation_id:v.observation_id??candidate.current_observation_id,checked_at:v.checked_at,price_minor:v.price_minor,currency:v.currency,checkout_unit_minor:v.checkout_unit_minor??null,checkout_line_minor:v.checkout_line_minor??null,attributable_total_minor:v.attributable_total_minor??null,open:1,created_at:ts});
    });
    validatePurchaseRow('purchase_attempts',a);
    if (new Set(lines.map(l=>l.item_id)).size!==lines.length) invalid('line membership must be unique');
    if(lines.some(l=>l.checked_at>ts)) invalid('catalog checked_at cannot be in the future');
    assertPurchaseMembers(ctx,a,lines,{baseline:true});
    purchaseBudgetCheck(ctx.db,a,lines);
    insertPurchaseRow(ctx.db,'purchase_attempts',a);
    for (const l of lines) insertPurchaseRow(ctx.db,'purchase_attempt_lines',l);
    recordAttemptEvent(ctx,a,'prepared',{prior_state:null});
    return purchaseResult(ctx,id);
  });
}
export function purchaseShow(ctx,{positionals}) { return readSnapshot(ctx.db,()=>purchaseResult(ctx,resolveAttemptRef(ctx.db,positionals[0]).id)); }
export function purchaseList(ctx,{positionals,flags}) {
  return readSnapshot(ctx.db,()=>{
    const item=resolvePurchaseItem(ctx.db,positionals[0]);
    if (flags.state!==undefined) validateEnum(flags.state,PURCHASE_STATES,'state');
    const rows=ctx.db.prepare('SELECT a.* FROM purchase_attempts a JOIN purchase_attempt_lines l ON l.attempt_id=a.id WHERE l.item_id=? ORDER BY a.created_at DESC,a.rowid DESC').all(item.id).filter(a=>flags.state===undefined||a.state===flags.state);
    return {data:{attempts:rows.map(a=>buildAttemptView(ctx.db,a,ctx.now()))}};
  });
}
export function purchaseUpdate(ctx,{positionals,flags}) {
  if (!Object.keys(flags).length) invalid('purchase update requires supplied change fields');
  if (flags['clear-delivery'] && ['delivery-minor','delivery-option-id','delivery-option-label','delivery-date'].some(k=>flags[k]!==undefined)) {
    invalid('--clear-delivery cannot be combined with delivery flags');
  }
  if (flags['clear-address'] && ['address-id','address-label'].some(k=>flags[k]!==undefined)) {
    invalid('--clear-address cannot be combined with address flags');
  }
  return purchaseWrite(ctx,positionals[0],a=>{
    requirePurchaseTransition(a,'updated');
    const patch={updated_at:ctx.now()};
    for (const key of ['checkout-id','continue-url','provider-status','mode','price-minor','delivery-minor','total-minor','currency','address-id','address-label','delivery-option-id','delivery-option-label','delivery-date','private-terms-digest']) if (flags[key]!==undefined) patch[key.replaceAll('-','_')]=flags[key];
    if (flags['idempotency-key']!==undefined) patch.update_idempotency_key=flags['idempotency-key'];
    if (flags['clear-delivery']) Object.assign(patch,{delivery_minor:null,delivery_option_id:null,delivery_option_label:null,delivery_date:null});
    if (flags['clear-address']) Object.assign(patch,{address_id:null,address_label:null});
    if (a.checkout_id && patch.checkout_id!==undefined && patch.checkout_id!==a.checkout_id) purchaseTransitionError(a,'attached checkout ID is immutable');
    for (const raw of flags['line-update']??[]) {
      const p=allowFields(parsePurchaseJson(raw,'line-update'),['id','shop_line_id','quantity','checkout_unit_minor','checkout_line_minor','attributable_total_minor'],'line-update');
      const l=purchaseLines(ctx.db,a.id).find(l=>l.id===p.id);
      if (!l) invalid('line-update must name an existing member');
      if (Object.keys(p).length<2) invalid('line-update requires a supplied change');
      const {id,...change}=p; patchPurchaseRow(ctx.db,'purchase_attempt_lines',id,change);
    }
    voidPurchaseApprovals(ctx,a,'checkout update');
    patch.state='prepared';
    patchPurchaseRow(ctx.db,'purchase_attempts',a.id,patch);
    recordAttemptEvent(ctx,a,'updated',{new_state:'prepared'});
  });
}
export function purchasePreflight(ctx,{positionals,flags}) {
  return txn(ctx.db,()=>{
    const item=resolvePurchaseItem(ctx.db,positionals[0]),c=resolvePurchaseCandidate(ctx.db,flags.candidate);
    if (c.item_id!==item.id) invalid('candidate belongs to another item');
    const status=validateEnum(flags.status,['supported','unsupported'],'status');
    const reason=flags.reason===undefined?null:purchaseText(flags.reason,'reason');
    if (status==='unsupported'&&!reason) invalid('unsupported preflight requires a reason');
    const checked=purchaseTimestamp(flags['checked-at'],'checked_at');
    if(checked>ctx.now() || (c.purchase_flow_checked_at&&checked<c.purchase_flow_checked_at)) invalid('preflight checked_at must be current and not precede recorded preflight');
    ctx.db.prepare('UPDATE candidate_offers SET purchase_flow_status=?,purchase_flow_reason=?,purchase_flow_checked_at=? WHERE id=?').run(status,reason,checked,c.id);
    return {data:{candidate:buildCandidateView(ctx.db,ctx.db.prepare('SELECT * FROM candidate_offers WHERE id=?').get(c.id))}};
  });
}
export function purchaseNote(ctx,{positionals,flags}) {
  return purchaseWrite(ctx,positionals[0],a=>{
    const note=purchaseText(flags.note,'note');
    if (flags['user-requested'] && !flags['checked-at']) invalid('recheck requires checked_at');
    const checkedAt=flags['checked-at']===undefined?null:purchaseTimestamp(flags['checked-at'],'checked_at');
    recordAttemptEvent(ctx,a,checkedAt?'recheck':'note',{note,checked_at:checkedAt,provider_status:flags['provider-status']??null,error_category:flags['error-category']??null,user_requested:flags['user-requested']?1:0});
  });
}
function closePurchase(ctx,args,state) {
  return purchaseWrite(ctx,args.positionals[0],a=>{
    requirePurchaseTransition(a,state);
    const extra={};
    if (a.state==='completion_attempted') {
      if (state==='abandoned') purchaseTransitionError(a,'attempted outcome must be checked or marked unresolved');
      const category=args.flags['evidence-category'];
      const allowed=state==='expired'?['complete_expired']:['complete_declined','complete_validation_refused'];
      if (!allowed.includes(category)) purchaseTransitionError(a,'synchronous complete-call refusal evidence is required; otherwise mark unresolved');
      if (!args.flags['provider-error-code']) invalid('provider-error-code is required for synchronous refusal');
      Object.assign(extra,{error_category:category,provider_error_code:purchaseText(args.flags['provider-error-code'],'provider_error_code')});
    } else if (args.flags['evidence-category']!==undefined || args.flags['provider-error-code']!==undefined) {
      invalid('--evidence-category and --provider-error-code apply only to synchronous completion_attempted refusals');
    }
    finishAttempt(ctx,a,state,purchaseText(args.flags.reason,'reason'),extra);
  });
}
export function purchaseAbandon(ctx,args) { return closePurchase(ctx,args,'abandoned'); }
export function purchaseExpire(ctx,args) { return closePurchase(ctx,args,'expired'); }
export function purchaseFail(ctx,args) { return closePurchase(ctx,args,'failed'); }

function requireCompletePurchaseTerms(ctx,a,lines,acknowledge) {
  if (a.mode!=='agent'||a.provider_status!=='ready_for_complete'||!a.checkout_id||a.total_minor===null||a.price_minor===null||!a.private_terms_digest||!a.address_id) purchaseTransitionError(a,'fresh ready checkout and complete safe terms are required');
  if (lines.some(l=>!l.shop_line_id||l.checkout_unit_minor===null||l.checkout_line_minor===null)) purchaseTransitionError(a,'returned line IDs and money are required');
  assertPurchaseMembers(ctx,a,lines);
  purchaseBudgetCheck(ctx.db,a,lines,{complete:true,acknowledge});
}
export function purchaseApprove(ctx,{positionals,flags}) {
  return purchaseWrite(ctx,positionals[0],a=>{
    requirePurchaseTransition(a,'approved');
    const previous=approvalHistory(ctx.db,a.id).filter(p=>!p.voided_at).at(-1);
    if (previous && (validApprovalFor(previous,ctx.now())||Date.parse(previous.approved_at)>Date.parse(ctx.now()))) purchaseTransitionError(a,'void or update the existing approval first');
    const lines=purchaseLines(ctx.db,a.id),ack=flags['acknowledge-currency-mismatch']?1:0;
    requireCompletePurchaseTerms(ctx,a,lines,ack);
    const p={id:ctx.idgen(),attempt_id:a.id,checkout_id:a.checkout_id,terms_digest:null,
      utterance:flags.utterance,instrument_brand:flags['instrument-brand']??null,instrument_last_digits:flags['instrument-last-digits']??null,instrument_description:flags['instrument-description']??null,
      acknowledge_currency_mismatch:ack,approved_at:ctx.now(),voided_at:null,void_reason:null};
    p.terms_digest=purchaseTermsDigest(a,lines,p);
    validatePurchaseRow('purchase_approvals',p);
    if (previous) voidPurchaseApprovals(ctx,a,'approval expired');
    insertPurchaseRow(ctx.db,'purchase_approvals',p);
    patchPurchaseRow(ctx.db,'purchase_attempts',a.id,{state:'approved',updated_at:ctx.now()});
    recordAttemptEvent(ctx,a,'approved',{new_state:'approved'});
  });
}
export function purchaseVoidApproval(ctx,{positionals,flags}) {
  return purchaseWrite(ctx,positionals[0],a=>{
    requirePurchaseTransition(a,'voided');
    const reason=purchaseText(flags.reason,'reason');
    voidPurchaseApprovals(ctx,a,reason);
    patchPurchaseRow(ctx.db,'purchase_attempts',a.id,{state:'prepared',updated_at:ctx.now()});
    recordAttemptEvent(ctx,a,'voided',{new_state:'prepared',note:reason});
  });
}
export function purchaseBeginCompletion(ctx,{positionals,flags}) {
  return purchaseWrite(ctx,positionals[0],a=>{
    requirePurchaseTransition(a,'begin_completion');
    const p=approvalHistory(ctx.db,a.id).filter(p=>!p.voided_at).at(-1);
    if (!validApprovalFor(p,ctx.now())) purchaseTransitionError(a,'approval is absent, expired or future-dated');
    const lines=purchaseLines(ctx.db,a.id);
    requireCompletePurchaseTerms(ctx,a,lines,p.acknowledge_currency_mismatch);
    purchaseRef(flags['checkout-id'],'checkout_id'); purchaseDigest(flags['terms-digest']);
    if (flags['provider-status']!=='ready_for_complete'||flags['checkout-id']!==a.checkout_id||p.checkout_id!==a.checkout_id||flags['terms-digest']!==p.terms_digest||purchaseTermsDigest(a,lines,p)!==p.terms_digest) purchaseTransitionError(a,'fresh checkout/status/terms do not match approval');
    patchPurchaseRow(ctx.db,'purchase_attempts',a.id,{state:'completion_attempted',completion_attempted_at:ctx.now(),completion_idempotency_key:flags['idempotency-key']??randomUUID(),updated_at:ctx.now()});
    recordAttemptEvent(ctx,a,'begin_completion',{new_state:'completion_attempted',provider_status:'ready_for_complete'});
  });
}
export function purchaseMarkUnresolved(ctx,{positionals,flags}) {
  return purchaseWrite(ctx,positionals[0],a=>{
    requirePurchaseTransition(a,'unresolved');
    const reason=purchaseText(flags.reason,'reason');
    patchPurchaseRow(ctx.db,'purchase_attempts',a.id,{state:'unresolved',was_unresolved:1,reason,updated_at:ctx.now()});
    recordAttemptEvent(ctx,a,'unresolved',{new_state:'unresolved',note:reason});
  });
}
export function purchaseCloseUnresolved(ctx,{positionals,flags}) {
  return purchaseWrite(ctx,positionals[0],a=>{
    requirePurchaseTransition(a,'closed_unresolved');
    if (!flags['accept-duplicate-risk']) throw new CliError('confirmation_required','closing an unknown outcome requires explicit duplicate-charge risk acknowledgement');
    finishAttempt(ctx,a,'abandoned',purchaseText(flags.reason,'reason'),{kind:'closed_unresolved',accept_duplicate_risk:1,utterance:purchaseText(flags.utterance,'utterance')});
  });
}
export function purchaseConfirm(ctx,{positionals,flags}) {
  return purchaseWrite(ctx,positionals[0],a=>{
    requirePurchaseTransition(a,'confirmed');
    if (a.mode!=='agent'||flags['provider-status']!=='completed'||flags['checkout-id']!==a.checkout_id) purchaseTransitionError(a,'only completed plus order for the attached agent checkout confirms');
    const source=validateEnum(flags.source,['complete','get'],'source');
    if (a.state==='unresolved' && source!=='get') purchaseTransitionError(a,'unresolved confirmation requires a requested checkout get');
    if (source==='get') {
      const evidence=ctx.db.prepare("SELECT * FROM purchase_attempt_events WHERE attempt_id=? AND kind='recheck' AND user_requested=1 ORDER BY recorded_at DESC,rowid DESC LIMIT 1").get(a.id);
      if (!flags['user-requested']||!evidence||evidence.provider_status!=='completed'||evidence.error_category||evidence.checked_at<a.completion_attempted_at) purchaseTransitionError(a,'record the user-requested completed checkout re-check first');
    }
    const order=purchaseRef(flags['order-id'],'order_id');
    const total=flags['paid-total-minor']===undefined?null:purchaseMinor(flags['paid-total-minor'],'paid_total_minor');
    const currency=flags.currency===undefined?null:purchaseCurrency(flags.currency);
    if ((total===null)!==(currency===null)) invalid('paid total and currency must be given together');
    const lines=purchaseLines(ctx.db,a.id),ts=ctx.now();
    for (const l of lines) {
      insertPurchaseRow(ctx.db,'order_references',{id:ctx.idgen(),item_id:l.item_id,provider:'shop',order_ref:order,status:'confirmed',placed_at:ts,notes:null,created_at:ts,updated_at:ts,attempt_id:a.id,checkout_id:a.checkout_id,shop:a.shop,paid_total_minor:total,currency,permalink_url:flags['permalink-url']??null,confirmation_source:source});
      ctx.db.prepare("UPDATE items SET status='purchased',purchase_date=?,purchase_amount=NULL,purchase_currency=NULL,purchase_where=?,purchase_order_ref=NULL,updated_at=? WHERE id=?").run(ts.slice(0,10),a.shop,ts,l.item_id);
    }
    materialiseConfirmedOrder(ctx,{attempt:a,orderRef:order,paidTotalMinor:total,currency,permalinkUrl:flags['permalink-url']??null});
    patchPurchaseRow(ctx.db,'purchase_attempts',a.id,{state:'confirmed',confirmed_at:ts,updated_at:ts});
    ctx.db.prepare('UPDATE purchase_attempt_lines SET open=0 WHERE attempt_id=?').run(a.id);
    recordAttemptEvent(ctx,a,'confirmed',{new_state:'confirmed',provider_status:'completed',checked_at:source==='get'?ts:null,user_requested:source==='get'?1:0});
    stopWatchesForItems(ctx.db,lines.map(l=>l.item_id),'purchased',ts);
  });
}

function confirmedProviderForItem(db,id) { return db.prepare('SELECT id FROM order_references WHERE item_id=? AND attempt_id IS NOT NULL').get(id); }
function openAttemptsForItem(db,id) { return db.prepare('SELECT a.* FROM purchase_attempts a JOIN purchase_attempt_lines l ON l.attempt_id=a.id WHERE l.item_id=? AND l.open=1').all(id); }
function guardManualPurchase(ctx,id) {
  if (confirmedProviderForItem(ctx.db,id)) throw new CliError('invalid_transition','provider-confirmed purchases cannot be manually overwritten or reopened');
  for (const a of openAttemptsForItem(ctx.db,id)) {
    if (['completion_attempted','unresolved'].includes(a.state)) purchaseTransitionError(a,UNKNOWN_PURCHASE_WARNING);
    finishAttempt(ctx,a,'abandoned','User explicitly reported a manual purchase');
  }
}

export function purchaseContextForItem(db,item,now) {
  const rows=db.prepare('SELECT a.* FROM purchase_attempts a JOIN purchase_attempt_lines l ON l.attempt_id=a.id WHERE l.item_id=? ORDER BY a.created_at DESC,a.rowid DESC').all(item.id);
  const open=rows.find(a=>['prepared','approved','completion_attempted','unresolved'].includes(a.state));
  const refs=db.prepare('SELECT * FROM order_references WHERE item_id=? AND attempt_id IS NOT NULL ORDER BY created_at,id').all(item.id);
  return {open_attempt:open?buildAttemptView(db,open,now):null,latest_attempt:rows[0]?buildAttemptView(db,rows[0],now):null,confirmed_references:refs,buy_suggestion_allowed:item.status==='active'&&!open&&!refs.length};
}
export function openPurchaseSummary(db,itemId) {
  const a=openAttemptsForItem(db,itemId)[0];
  return a?{id:a.id,state:a.state,warning:['completion_attempted','unresolved'].includes(a.state)?UNKNOWN_PURCHASE_WARNING:null}:null;
}
