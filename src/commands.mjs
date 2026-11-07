import { CliError } from "./errors.mjs";
import { compareItems, findItems, getDefaultList, resolveItemRef, resolveListRef } from "./resolve.mjs";
import { mapSqliteError } from "./store.mjs";
import {
  invalid, nameCi, optionalText, validateCurrency, validateDate, validateEnum, validateMoney, validateName, validateQuantity,
} from "./validate.mjs";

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
    row.purchase_date !== null || row.purchase_amount !== null || row.purchase_currency !== null || row.purchase_where !== null;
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
    budget,
    requirements: requirementsFor(db, row.id),
    purchase: finalPurchase,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

export function itemStorageForm(db, row) {
  const v = buildItemView(db, row);
  const { list_name, ...rest } = v;
  return rest;
}

function txn(db, fn) {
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
    // Unique name_ci violations surface as constraint errors.
    if (/UNIQUE constraint failed: lists\.name_ci/i.test(e.message || "")) {
      throw new CliError("name_exists", "a list with that name already exists");
    }
    if (/CONSTRAINT/i.test(`${e.code || ""} ${e.message || ""}`) && /lists/i.test(e.message || "")) {
      throw new CliError("name_exists", "a list with that name already exists");
    }
    throw e;
  }
}

function setRequirements(ctx, itemId, kind, texts) {
  ctx.db.prepare("DELETE FROM item_requirements WHERE item_id = ? AND kind = ?").run(itemId, kind);
  // Recompute positions across all kinds? Positions are per (item,kind) via unique.
  texts.forEach((text, i) => {
    ctx.db
      .prepare("INSERT INTO item_requirements(id, item_id, kind, text, position, created_at) VALUES (?,?,?,?,?,?)")
      .run(ctx.idgen(), itemId, kind, text, i, ctx.now());
  });
}

function parseBudget(flags, existing) {
  const hasAmount = flags["budget-amount"] !== undefined;
  const hasCurrency = flags["budget-currency"] !== undefined;
  const hasKind = flags["budget-kind"] !== undefined;
  if (!hasAmount && !hasCurrency && !hasKind) return existing ?? null;
  const amount = hasAmount ? validateMoney(flags["budget-amount"], "budget amount") : existing?.amount;
  const currency = hasCurrency ? validateCurrency(flags["budget-currency"], "budget currency") : existing?.currency;
  if ((amount === undefined) !== (currency === undefined) || !amount || !currency) {
    invalid("budget amount and currency must be given together");
  }
  const kind = hasKind ? validateEnum(flags["budget-kind"], ["firm_max", "target"], "budget kind") : (existing ? existing.kind : "target");
  return { amount, currency, kind };
}

function duplicateWarnings(db, item) {
  const rows = db.prepare("SELECT * FROM items WHERE status = 'active' AND id <> ?").all(item.id);
  const matches = rows.filter((r) => {
    if (item.link && r.link && String(r.link).trim() === String(item.link).trim()) return true;
    if (item.model && r.list_id === item.list_id && r.title.toLowerCase() === item.title.toLowerCase()
        && String(r.model || "").toLowerCase() === String(item.model).toLowerCase()) return true;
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
  const existing = ctx.db.prepare("SELECT id FROM lists WHERE name_ci = ?").get(ci);
  if (existing) throw new CliError("name_exists", `list already exists: ${name}`);
  const id = ctx.idgen();
  const ts = ctx.now();
  txn(ctx.db, () => {
    ctx.db.prepare("INSERT INTO lists(id,name,name_ci,is_default,created_at,updated_at) VALUES (?,?,?,?,?,?)")
      .run(id, name, ci, 0, ts, ts);
  });
  const row = ctx.db.prepare("SELECT * FROM lists WHERE id = ?").get(id);
  return { data: { list: listView(ctx.db, row) } };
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
  const rows = ctx.db.prepare("SELECT * FROM lists ORDER BY is_default DESC, created_at ASC, id ASC").all();
  return { data: { lists: rows.map((r) => listView(ctx.db, r)) } };
}

export function listRename(ctx, { positionals, flags }) {
  const list = resolveListRef(ctx.db, positionals[0]);
  const name = validateName(flags.name, "list name");
  const ci = nameCi(name);
  const clash = ctx.db.prepare("SELECT id FROM lists WHERE name_ci = ? AND id <> ?").get(ci, list.id);
  if (clash) throw new CliError("name_exists", `list already exists: ${name}`);
  txn(ctx.db, () => {
    ctx.db.prepare("UPDATE lists SET name=?, name_ci=?, updated_at=? WHERE id=?").run(name, ci, ctx.now(), list.id);
  });
  const row = ctx.db.prepare("SELECT * FROM lists WHERE id = ?").get(list.id);
  return { data: { list: listView(ctx.db, row) } };
}

export function listDelete(ctx, { positionals, flags }) {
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
  txn(ctx.db, () => {
    if (count > 0 && moveTarget) {
      ctx.db.prepare("UPDATE items SET list_id=?, updated_at=? WHERE list_id=?").run(moveTarget.id, ctx.now(), list.id);
    } else if (count > 0 && flags["archive-items"]) {
      const def = getDefaultList(ctx.db);
      ctx.db.prepare("UPDATE items SET status='archived', updated_at=? WHERE list_id=? AND status='active'").run(ctx.now(), list.id);
      ctx.db.prepare("UPDATE items SET list_id=?, updated_at=? WHERE list_id=?").run(def.id, ctx.now(), list.id);
    }
    ctx.db.prepare("DELETE FROM lists WHERE id=?").run(list.id);
  });
  return { data: { deleted: true, list: { id: list.id, name: list.name } } };
}

// --- Items ---
const TEXT_FIELDS = ["link", "model", "variant", "condition", "category", "recipient", "notes"];

export function itemAdd(ctx, { positionals, flags }) {
  const title = validateName(positionals[0], "title");
  const list = flags.list !== undefined ? resolveListRef(ctx.db, flags.list) : getDefaultList(ctx.db);
  const kind = flags.kind !== undefined ? validateEnum(flags.kind, ["specific", "need"], "kind") : "need";
  const priority = flags.priority !== undefined ? validateEnum(flags.priority, ["low", "medium", "high"], "priority") : "medium";
  const quantity = flags.quantity !== undefined ? validateQuantity(flags.quantity) : 1;
  const budget = parseBudget(flags, null);
  const id = ctx.idgen();
  const ts = ctx.now();
  const vals = {};
  for (const f of TEXT_FIELDS) vals[f] = flags[f] !== undefined ? optionalText(flags[f], f) : null;
  txn(ctx.db, () => {
    ctx.db.prepare(`INSERT INTO items(id,list_id,title,kind,status,link,model,variant,condition,category,recipient,quantity,notes,priority,shortlisted,budget_amount,budget_currency,budget_kind,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(id, list.id, title, kind, "active", vals.link, vals.model, vals.variant, vals.condition, vals.category, vals.recipient, quantity, vals.notes, priority, flags.shortlisted ? 1 : 0,
        budget ? budget.amount : null, budget ? budget.currency : null, budget ? budget.kind : null, ts, ts);
    for (const k of ["must", "prefer", "avoid"]) {
      if (flags[k] && flags[k].length) setRequirements(ctx, id, k, flags[k]);
    }
  });
  const row = ctx.db.prepare("SELECT * FROM items WHERE id=?").get(id);
  const warnings = duplicateWarnings(ctx.db, row);
  const out = { data: { item: buildItemView(ctx.db, row) } };
  if (warnings) out.warnings = warnings;
  return out;
}

export function itemList(ctx, { flags }) {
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
}

export function itemShow(ctx, { positionals }) {
  const row = resolveItemRef(ctx.db, positionals[0]);
  return { data: { item: buildItemView(ctx.db, row) } };
}

export function itemFind(ctx, { positionals, flags }) {
  const text = String(positionals[0] ?? "");
  if (!text.trim()) invalid("find text must not be empty");
  const status = flags.status !== undefined ? validateEnum(flags.status, ["active", "purchased", "archived", "all"], "status") : undefined;
  let listId;
  if (flags.list !== undefined) listId = resolveListRef(ctx.db, flags.list).id;
  const rows = findItems(ctx.db, text, { status, listId });
  return { data: { items: rows.map((r) => buildItemView(ctx.db, r)) } };
}

export function itemEdit(ctx, { positionals, flags }) {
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
  for (const k of ["must", "prefer", "avoid"]) {
    if (flags[k] && flags[k].length && (clearReq === k || clearReq === "all")) invalid(`--${k} and --clear-requirements cannot be combined`);
  }
  txn(ctx.db, () => {
    // Re-read and merge the current budget inside the write transaction so a
    // concurrent edit committed since resolveItemRef is not overwritten.
    let budgetUpdate;
    if (flags["clear-budget"]) budgetUpdate = null;
    else if (flags["budget-amount"] !== undefined || flags["budget-currency"] !== undefined || flags["budget-kind"] !== undefined) {
      const current = ctx.db.prepare("SELECT * FROM items WHERE id=?").get(row.id);
      if (!current) throw new CliError("not_found", `item not found: ${positionals[0]}`, { details: { candidates: [] } });
      const existing = current.budget_amount ? { amount: current.budget_amount, currency: current.budget_currency, kind: current.budget_kind } : null;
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
      if (flags[k] && flags[k].length) setRequirements(ctx, row.id, k, flags[k]);
    }
    if (clearReq === "all") {
      ctx.db.prepare("DELETE FROM item_requirements WHERE item_id=?").run(row.id);
    } else if (clearReq) {
      ctx.db.prepare("DELETE FROM item_requirements WHERE item_id=? AND kind=?").run(row.id, clearReq);
    }
  });
  const fresh = ctx.db.prepare("SELECT * FROM items WHERE id=?").get(row.id);
  return { data: { item: buildItemView(ctx.db, fresh) } };
}

export function itemMove(ctx, { positionals, flags }) {
  const row = resolveItemRef(ctx.db, positionals[0]);
  if (flags.to === undefined) invalid("--to is required");
  const target = resolveListRef(ctx.db, flags.to);
  const moved = target.id !== row.list_id;
  if (moved) {
    txn(ctx.db, () => {
      ctx.db.prepare("UPDATE items SET list_id=?, updated_at=? WHERE id=?").run(target.id, ctx.now(), row.id);
    });
  }
  const fresh = ctx.db.prepare("SELECT * FROM items WHERE id=?").get(row.id);
  return { data: { item: buildItemView(ctx.db, fresh), moved } };
}

export function itemArchive(ctx, { positionals }) {
  const row = resolveItemRef(ctx.db, positionals[0]);
  const changed = row.status !== "archived";
  if (changed) {
    txn(ctx.db, () => {
      ctx.db.prepare("UPDATE items SET status='archived', updated_at=? WHERE id=?").run(ctx.now(), row.id);
    });
  }
  const fresh = ctx.db.prepare("SELECT * FROM items WHERE id=?").get(row.id);
  return { data: { item: buildItemView(ctx.db, fresh), changed } };
}

export function itemReopen(ctx, { positionals }) {
  const row = resolveItemRef(ctx.db, positionals[0]);
  const changed = row.status !== "active";
  if (changed) {
    txn(ctx.db, () => {
      ctx.db.prepare("UPDATE items SET status='active', purchase_date=NULL, purchase_amount=NULL, purchase_currency=NULL, purchase_where=NULL, updated_at=? WHERE id=?").run(ctx.now(), row.id);
    });
  }
  const fresh = ctx.db.prepare("SELECT * FROM items WHERE id=?").get(row.id);
  return { data: { item: buildItemView(ctx.db, fresh), changed } };
}

export function itemPurchase(ctx, { positionals, flags }) {
  const row = resolveItemRef(ctx.db, positionals[0]);
  const hasPrice = flags.price !== undefined;
  const hasCurrency = flags.currency !== undefined;
  if (hasPrice !== hasCurrency) invalid("price and currency must be given together");
  // Omitted date defaults to today (UTC), including repeat purchases.
  // Omitted price/currency/where preserve any prior purchase record
  // (purchased, or archived with purchase fields kept).
  const purchaseDate = flags.date !== undefined ? validateDate(flags.date, "purchase date") : ctx.now().slice(0, 10);
  const suppliedAmount = hasPrice ? validateMoney(flags.price, "price") : undefined;
  const suppliedCurrency = hasCurrency ? validateCurrency(flags.currency) : undefined;
  const suppliedWhere = flags.where !== undefined ? optionalText(flags.where, "where") : undefined;
  txn(ctx.db, () => {
    // Re-read and merge the current purchase record inside the write
    // transaction so a concurrent purchase committed since resolveItemRef
    // is not overwritten by stale preserved fields.
    const current = ctx.db.prepare("SELECT * FROM items WHERE id=?").get(row.id);
    if (!current) throw new CliError("not_found", `item not found: ${positionals[0]}`, { details: { candidates: [] } });
    const hasPriorPurchase =
      current.purchase_date !== null || current.purchase_amount !== null || current.purchase_currency !== null || current.purchase_where !== null;
    const amount = suppliedAmount !== undefined ? suppliedAmount : (hasPriorPurchase ? current.purchase_amount : null);
    const currency = suppliedCurrency !== undefined ? suppliedCurrency : (hasPriorPurchase ? current.purchase_currency : null);
    const where = suppliedWhere !== undefined ? suppliedWhere : (hasPriorPurchase ? current.purchase_where : null);
    ctx.db.prepare("UPDATE items SET status='purchased', purchase_date=?, purchase_amount=?, purchase_currency=?, purchase_where=?, updated_at=? WHERE id=?")
      .run(purchaseDate, amount, currency, where ?? null, ctx.now(), row.id);
  });
  const fresh = ctx.db.prepare("SELECT * FROM items WHERE id=?").get(row.id);
  return { data: { item: buildItemView(ctx.db, fresh) } };
}

export function itemRemove(ctx, { positionals }) {
  const row = resolveItemRef(ctx.db, positionals[0]);
  const view = buildItemView(ctx.db, row);
  txn(ctx.db, () => {
    ctx.db.prepare("DELETE FROM items WHERE id=?").run(row.id);
  });
  return { data: { removed: true, item: view } };
}

export function info(ctx) {
  const def = getDefaultList(ctx.db);
  const lists = ctx.db.prepare("SELECT COUNT(*) AS c FROM lists").get().c;
  const items = ctx.db.prepare("SELECT COUNT(*) AS c FROM items").get().c;
  const active = ctx.db.prepare("SELECT COUNT(*) AS c FROM items WHERE status='active'").get().c;
  const versionRow = ctx.db.prepare("PRAGMA user_version").get();
  return {
    data: {
      db_path: ctx.dbPath,
      schema_version: versionRow.user_version,
      default_list_id: def.id,
      counts: { lists, items, active_items: active },
    },
  };
}
