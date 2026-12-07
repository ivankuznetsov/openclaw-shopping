import { openPurchaseSummary } from './commands.mjs';
import fs from "node:fs";
import { txn } from "./commands.mjs";
import { CliError } from "./errors.mjs";
import { isUlid } from "./ids.mjs";
import { addMoney, compareMoney, toMinor } from "./money.mjs";
import { compareItems, resolveItemRef } from "./resolve.mjs";
import {
  CONDITIONS, FREQUENCIES, FREQUENCY_SECONDS, invalid,
  optionalText, validateCurrency, validateEnum, validateMoney, validateTimestamp,
} from "./validate.mjs";

export const AVAILABILITIES = ["in_stock", "out_of_stock", "preorder", "backorder", "unknown"];
export const NON_MATCH_REASONS = ["model_mismatch", "variant_mismatch", "condition_mismatch", "currency_mismatch", "out_of_stock", "shipping_unknown", "excluded", "above_target"];

const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/;
const MAX_TEXT_LEN = 500;
const MAX_LINK_LEN = 8192;

export function fold(v) { return v === null || v === undefined ? "" : String(v).trim().toLowerCase(); }

function guardSingleLineText(value, label, max = MAX_TEXT_LEN) {
  if (typeof value !== "string") invalid(`${label} must be a string`);
  if (CONTROL_CHARS_RE.test(value)) invalid(`${label} must not contain control characters`);
  if (value.length > max) invalid(`${label} must be at most ${max} characters`);
  return value;
}

function validateWatchMoney(value, label) {
  const s = String(value);
  if (CONTROL_CHARS_RE.test(s) || s.length > MAX_TEXT_LEN) invalid(`${label} must be a valid non-negative amount`);
  return validateMoney(s, label);
}

function validateWatchTimestamp(value, label) {
  const ts = validateTimestamp(value, label);
  if (!/^\d{4}-\d{2}-\d{2}T/.test(ts)) invalid(`${label} must be within years 0000-9999 UTC`);
  return ts;
}

function instantMs(ts) {
  if (typeof ts !== "string" || ts.trim() === "") return NaN;
  return Date.parse(ts);
}

function compareInstant(a, b) {
  const ma = instantMs(a);
  const mb = instantMs(b);
  if (Number.isFinite(ma) && Number.isFinite(mb)) return ma < mb ? -1 : ma > mb ? 1 : 0;
  return a < b ? -1 : a > b ? 1 : 0;
}

function sameFoldedSet(a, b) {
  const sa = [...new Set(a.map(fold))].sort();
  const sb = [...new Set(b.map(fold))].sort();
  return sa.length === sb.length && sa.every((v, i) => v === sb[i]);
}

function sameSourcesSet(a, b) {
  return sameFoldedSet(a.include, b.include)
    && sameFoldedSet(a.exclude_sources, b.exclude_sources)
    && sameFoldedSet(a.exclude_sellers, b.exclude_sellers);
}

function dedupeFolded(list) {
  const seen = new Set();
  const out = [];
  for (const v of list) {
    const k = fold(v);
    if (!seen.has(k)) {
      seen.add(k);
      out.push(v);
    }
  }
  return out;
}

// Lenient legacy readers (U1): bare/null forms are legal; anything
// unparseable reads as empty and marks the row incomplete-or-invalid.
export function parseConditions(raw) {
  if (raw === null || raw === undefined) return { values: [], valid: true };
  if (typeof raw !== "string") return { values: [], valid: false };
  const s = raw.trim();
  if (s === "") return { values: [], valid: true };
  try {
    const parsed = JSON.parse(s);
    if (Array.isArray(parsed) && parsed.every((v) => typeof v === "string" && CONDITIONS.includes(fold(v)))) {
      return { values: parsed.map(fold), valid: true };
    }
    return { values: [], valid: false };
  } catch {
    if (CONDITIONS.includes(fold(s))) return { values: [fold(s)], valid: true };
    return { values: [], valid: false };
  }
}

export function parseSources(raw) {
  const empty = { include: [], exclude_sources: [], exclude_sellers: [] };
  if (raw === null || raw === undefined) return { values: empty, valid: true };
  if (typeof raw !== "string" || raw.trim() === "") {
    return raw === "" ? { values: empty, valid: true } : { values: empty, valid: false };
  }
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { values: empty, valid: false };
    const out = { ...empty };
    for (const k of ["include", "exclude_sources", "exclude_sellers"]) {
      if (parsed[k] === undefined) continue;
      if (!Array.isArray(parsed[k]) || !parsed[k].every((v) => typeof v === "string")) return { values: empty, valid: false };
      out[k] = parsed[k];
    }
    return { values: out, valid: true };
  } catch {
    return { values: empty, valid: false };
  }
}

export function isIncompleteWatch(row) {
  if (!row) return true;
  const cond = parseConditions(row.acceptable_condition);
  const src = parseSources(row.sources);
  if (!cond.valid || !src.valid) return true;
  if (!row.item_id || !row.target_amount || !row.target_currency) return true;
  if (!row.model || !String(row.model).trim() || !row.variant || !String(row.variant).trim()) return true;
  if (!FREQUENCIES.includes(row.frequency)) return true;
  return false;
}

function lastCheckFor(db, watchId) {
  const r = db.prepare("SELECT * FROM watch_check_runs WHERE watch_id=? ORDER BY created_at DESC, rowid DESC LIMIT 1").get(watchId);
  if (!r) return null;
  let checked = []; let failed = [];
  try { checked = JSON.parse(r.sources_checked); } catch { /* stored by us */ }
  try { failed = JSON.parse(r.sources_failed); } catch { /* stored by us */ }
  return { checked_at: r.checked_at, sources_checked: checked, sources_failed: failed };
}

export function buildWatchView(db, row) {
  const item = row.item_id ? db.prepare("SELECT title FROM items WHERE id=?").get(row.item_id) : null;
  const cond = parseConditions(row.acceptable_condition);
  const src = parseSources(row.sources);
  return {
    id: row.id,
    purchase: row.item_id ? openPurchaseSummary(db,row.item_id) : null,
    item_id: row.item_id ?? null,
    item_title: item ? item.title : null,
    model: row.model ?? null,
    variant: row.variant ?? null,
    target: row.target_amount ? { amount: row.target_amount, currency: row.target_currency ?? null } : null,
    include_shipping: Boolean(row.include_shipping),
    conditions: cond.values,
    sources: src.values,
    frequency: row.frequency ?? null,
    expires_at: row.expires_at ?? null,
    destination: row.notification_destination ?? null,
    status: row.status ?? null,
    stop_reason: row.stop_reason ?? null,
    alert_generation: row.alert_generation ?? 0,
    next_due_at: row.next_due_at ?? null,
    last_checked_at: row.last_checked_at ?? null,
    last_alert_at: row.last_alert_at ?? null,
    last_check: lastCheckFor(db, row.id),
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

export function resolveWatchRef(db, ref, { allStatuses = false, terminalFallback = false } = {}) {
  const s = String(ref ?? "").trim();
  if (s === "") invalid("watch reference must not be empty");
  let item = null;
  if (isUlid(s)) {
    const row = db.prepare("SELECT * FROM watches WHERE id=?").get(s.toUpperCase()) || db.prepare("SELECT * FROM watches WHERE id=?").get(s);
    if (row) return row;
    // A watch reference may also be an item ULID or an item whose exact title
    // happens to be ULID-shaped. Never fall back to substring matching for
    // ULID-shaped unknown references.
    item = db.prepare("SELECT * FROM items WHERE id=?").get(s.toUpperCase())
      || db.prepare("SELECT * FROM items WHERE id=?").get(s);
    if (!item) {
      const needle = s.toLowerCase();
      const exactTitle = db.prepare("SELECT * FROM items").all().filter((r) => r.title.toLowerCase() === needle);
      if (exactTitle.length === 1) {
        item = exactTitle[0];
      } else if (exactTitle.length > 1) {
        const sorted = [...exactTitle].sort(compareItems);
        throw new CliError("ambiguous", `item reference is ambiguous: ${ref}`, {
          details: {
            candidates: sorted.slice(0, 10).map((r) => {
              const list = db.prepare("SELECT name FROM lists WHERE id = ?").get(r.list_id);
              return { id: r.id, title: r.title, model: r.model ?? null, list_name: list ? list.name : null, status: r.status, priority: r.priority };
            }),
          },
        });
      }
    }
    if (!item) throw new CliError("not_found", `watch not found: ${ref}`, { details: { candidates: [] } });
  } else {
    item = resolveItemRef(db, s);
  }
  const all = db.prepare("SELECT * FROM watches WHERE item_id=? ORDER BY created_at, id").all(item.id);
  let rows = allStatuses ? all : all.filter((r) => ["active", "paused"].includes(r.status));
  // Management/record-check commands judge ambiguity on eligible
  // (active/paused) watches only, so terminal history never blocks the
  // single current watch. When no eligible watch exists, fall back to
  // the terminal rows so the caller reports watch_not_active (not
  // not_found) for a stopped/expired watch addressed by title.
  if (!allStatuses && rows.length === 0 && terminalFallback) rows = all;
  if (rows.length === 0) throw new CliError("not_found", `watch not found: ${ref}`, { details: { candidates: [] } });
  if (rows.length === 1) return rows[0];
  throw new CliError("ambiguous", `watch reference is ambiguous: ${ref}`, {
    details: {
      candidates: rows.map((r) => ({
        id: r.id, variant: r.variant ?? null,
        target: r.target_amount ? { amount: r.target_amount, currency: r.target_currency ?? null } : null,
        status: r.status,
      })),
    },
  });
}

export function supersedePending(db, watchId) {
  db.prepare("UPDATE watch_notifications SET status='superseded' WHERE watch_id=? AND status='pending' AND kind IN ('alert','failing')").run(watchId);
}

function parsePayload(row) {
  try { return JSON.parse(row.payload); } catch { return null; }
}

export function buildNotificationView(db, row) {
  const item=db.prepare('SELECT item_id FROM watches WHERE id=?').get(row.watch_id);
  const purchase=item?.item_id?openPurchaseSummary(db,item.item_id):null;
  const payload=parsePayload(row);
  if (purchase && payload && typeof payload.text==='string') payload.text+=`\nPurchase attempt ${purchase.id}: ${purchase.state}.${purchase.warning?' '+purchase.warning:''} Check its status before discussing another purchase.`;
  return {
    id: row.id, watch_id: row.watch_id, kind: row.kind, status: row.status,
    payload, purchase, created_at: row.created_at, delivered_at: row.delivered_at ?? null,
  };
}

function offerIdentity(o) {
  return JSON.stringify([fold(o.seller), String(o.link ?? "").trim(), fold(o.variant), fold(o.condition)]);
}

function renderAlertText({ watchView, offers, checkedAt, sourcesChecked, sourcesFailed }) {
  const successful = sourcesChecked.filter((s) => !sourcesFailed.some((f) => fold(f) === fold(s)));
  const lines = [];
  lines.push(`Price watch alert: ${watchView.item_title} (${watchView.model} / ${watchView.variant})`);
  lines.push(`Target: at or below ${watchView.target.amount} ${watchView.target.currency}${watchView.include_shipping ? " including shipping" : " (item price only)"}`);
  lines.push(`Checked at ${checkedAt}`);
  for (const o of offers) {
    const delivery = o.delivery_amount !== null && o.delivery_amount !== undefined
      ? `delivery ${o.delivery_amount}`
      : (watchView.include_shipping ? "delivery unknown" : "delivery not included in comparison");
    // Carried offers keep their original attribution: an offer observed
    // in an earlier run is never presented as freshly checked now.
    const carriedNote = o.checked_at && o.checked_at !== checkedAt
      ? ` [source: ${o.source ?? "unknown"}, checked at ${o.checked_at}]`
      : "";
    lines.push(`- ${o.seller}: ${o.compared_amount} ${watchView.target.currency} (item price ${o.price_amount}, ${delivery}, condition ${o.condition}) ${o.link}${carriedNote}`);
  }
  lines.push(`Best offer found among the sources checked: ${successful.join(", ")}`);
  if (sourcesFailed.length) lines.push(`Sources that could not be checked: ${sourcesFailed.join(", ")}`);
  lines.push(`Reply to pause or stop this watch (watch ${watchView.id}).`);
  return lines.join("\n");
}

function createNotification(ctx, { watchRow, watchView, kind, checkRunId, payload, offers }) {
  const id = ctx.idgen();
  const ts = ctx.now();
  ctx.db.prepare("INSERT INTO watch_notifications(id,watch_id,check_run_id,kind,alert_generation,status,payload,created_at,delivered_at) VALUES (?,?,?,?,?,'pending',?,?,NULL)")
    .run(id, watchRow.id, checkRunId ?? null, kind, watchRow.alert_generation ?? 0, JSON.stringify(payload), ts);
  for (const o of offers || []) {
    ctx.db.prepare("INSERT INTO watch_notification_offers(id,notification_id,observation_id,seller,link,variant,condition,compared_amount,created_at) VALUES (?,?,?,?,?,?,?,?,?)")
      .run(ctx.idgen(), id, o.observation_id, o.seller, o.link, o.variant ?? null, o.condition ?? null, o.compared_amount ?? null, ts);
  }
  return ctx.db.prepare("SELECT * FROM watch_notifications WHERE id=?").get(id);
}

// Expiry transition + one final notice. Caller must be inside a txn.
export function expireWatch(ctx, row) {
  const db = ctx.db;
  const now = ctx.now();
  db.prepare("UPDATE watches SET status='expired', updated_at=? WHERE id=?").run(now, row.id);
  supersedePending(db, row.id);
  const fresh = db.prepare("SELECT * FROM watches WHERE id=?").get(row.id);
  const view = buildWatchView(db, fresh);
  const anyAlert = db.prepare("SELECT COUNT(*) AS c FROM watch_notifications WHERE watch_id=? AND kind='alert' AND status='delivered'").get(row.id).c > 0;
  let best = null;
  const obs = db.prepare("SELECT * FROM watch_observations WHERE watch_id=? ORDER BY created_at, rowid").all(row.id)
    .filter((o) => o.price_currency === row.target_currency && o.compared_amount !== null && (o.matched === 1 || o.non_match_reason === "above_target"));
  for (const o of obs) {
    if (!best || compareMoney(o.compared_amount, best.compared_amount) < 0) best = o;
  }
  const bestObs = best ? { compared_amount: best.compared_amount, seller: best.seller, link: best.link, checked_at: best.checked_at } : null;
  const textLines = [
    `Price watch expired: ${view.item_title} (${view.model} / ${view.variant})`,
    anyAlert ? "An alert was sent for this watch." : "No alert was sent for this watch.",
    bestObs
      ? `Best offer found among the sources checked: ${bestObs.compared_amount} ${view.target ? view.target.currency : ""} from ${bestObs.seller} ${bestObs.link} (checked at ${bestObs.checked_at})`
      : "No qualifying offer was found among the sources checked.",
  ];
  const payload = {
    kind: "expired", watch_id: row.id, item_title: view.item_title, model: view.model, variant: view.variant,
    target: view.target, include_shipping: view.include_shipping, destination: view.destination,
    checked_at: now, any_alert_delivered: anyAlert, best_observation: bestObs, text: textLines.join("\n"),
  };
  return createNotification(ctx, { watchRow: fresh, watchView: view, kind: "expired", checkRunId: null, payload, offers: [] });
}

// --- U2: lifecycle commands ---

function parseConditionFlags(flags) {
  if (!flags.condition || !flags.condition.length) return undefined;
  const out = [];
  for (const c of flags.condition) {
    const v = fold(c);
    validateEnum(v, CONDITIONS, "condition");
    if (!out.includes(v)) out.push(v);
  }
  return out;
}

function textList(values) {
  if (!values || !values.length) return undefined;
  const raw = values.map((v) => {
    const s = guardSingleLineText(String(v), "source/seller value");
    const t = s.trim();
    if (!t) invalid("source/seller values must not be empty");
    return t;
  });
  return dedupeFolded(raw);
}

function optionalSingleLine(value, label) {
  const t = optionalText(value, label);
  if (t !== null) guardSingleLineText(t, label);
  return t;
}

export function watchAdd(ctx, { positionals, flags }) {
  const itemRef = String(positionals[0] ?? "").trim();
  if (itemRef === "") invalid("item reference must not be empty");
  const variantFlag = flags.variant !== undefined ? optionalSingleLine(flags.variant, "variant") : undefined;
  const modelFlag = flags.model !== undefined ? optionalSingleLine(flags.model, "model") : undefined;
  if (flags["target-amount"] === undefined) invalid("watch requires --target-amount (blocker: target amount)");
  const targetAmount = validateWatchMoney(flags["target-amount"], "target amount");
  const targetCurrencyFlag = flags["target-currency"] !== undefined ? validateCurrency(flags["target-currency"], "target currency") : undefined;
  const conditions = parseConditionFlags(flags) ?? ["new"];
  const frequency = flags.frequency !== undefined ? validateEnum(flags.frequency, FREQUENCIES, "frequency") : "daily";
  const expiresAt = flags["expires-at"] !== undefined ? validateWatchTimestamp(flags["expires-at"], "expires-at") : null;
  const destination = flags.destination !== undefined ? optionalSingleLine(flags.destination, "destination") : null;
  const includeFlag = textList(flags.source);
  const excludeSources = textList(flags["exclude-source"]) ?? [];
  const excludeSellers = textList(flags["exclude-seller"]) ?? [];
  const id = ctx.idgen();
  const ts = ctx.now();
  if (expiresAt !== null && compareInstant(expiresAt, ts) <= 0) {
    invalid("expires-at must be in the future");
  }
  txn(ctx.db, () => {
    // Resolve and validate the item inside the insert txn so concurrent
    // purchase/archive/edit cannot race watch creation or inherited defaults.
    const fresh = resolveItemRef(ctx.db, itemRef);
    if (fresh.status !== "active") invalid(`cannot watch a ${fresh.status} item: record the watch before purchase/archive (blocker: item status)`);
    if (fresh.kind === "need") invalid("cannot watch an open-ended need: a watch needs an exact product (blocker: item kind)");
    const variant = variantFlag !== undefined ? variantFlag : (fresh.variant ?? null);
    if (!variant) invalid("watch requires an exact variant (blocker: variant)");
    const model = modelFlag !== undefined ? modelFlag : (fresh.model ?? null);
    if (!model) invalid("watch requires an exact model (blocker: model)");
    let targetCurrency;
    if (targetCurrencyFlag !== undefined) targetCurrency = targetCurrencyFlag;
    else if (fresh.budget_currency) targetCurrency = fresh.budget_currency;
    else invalid("watch requires a target currency: no --target-currency and the item has no budget currency (blocker: currency)");
    let include = includeFlag;
    if (include === undefined) {
      // Landed research shape: a comparison's checked sources are its
      // live (non-archived) candidate evidence labels.
      const rows = ctx.db.prepare(
        "SELECT DISTINCT ce.label AS label FROM candidate_evidence ce JOIN candidate_offers c ON c.id=ce.candidate_id WHERE c.item_id=? AND c.archived_at IS NULL ORDER BY ce.label",
      ).all(fresh.id);
      include = dedupeFolded(rows.map((r) => r.label));
    }
    const sources = {
      include,
      exclude_sources: excludeSources,
      exclude_sellers: excludeSellers,
    };
    ctx.db.prepare(`INSERT INTO watches(id,item_id,target_amount,target_currency,include_shipping,acceptable_condition,sources,frequency,expires_at,notification_destination,status,model,variant,next_due_at,last_checked_at,last_alert_at,stop_reason,alert_generation,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,0,?,?)`)
      .run(id, fresh.id, targetAmount, targetCurrency, flags["include-shipping"] ? 1 : 0,
        JSON.stringify(conditions), JSON.stringify(sources), frequency, expiresAt, destination,
        "active", model, variant, ts, null, null, null, ts, ts);
  });
  const row = ctx.db.prepare("SELECT * FROM watches WHERE id=?").get(id);
  return { data: { watch: buildWatchView(ctx.db, row) } };
}

const STATUS_ORDER = { active: 0, paused: 1, stopped: 2, expired: 3 };

export function watchList(ctx, { flags }) {
  const status = flags.status !== undefined ? validateEnum(flags.status, ["active", "paused", "stopped", "expired", "all"], "status") : undefined;
  let rows = ctx.db.prepare("SELECT * FROM watches").all();
  if (status === undefined) rows = rows.filter((r) => ["active", "paused"].includes(r.status));
  else if (status !== "all") rows = rows.filter((r) => r.status === status);
  if (flags.item !== undefined) {
    const itemRef = String(flags.item ?? "").trim();
    if (itemRef === "") invalid("item reference must not be empty");
    const item = resolveItemRef(ctx.db, itemRef);
    rows = rows.filter((r) => r.item_id === item.id);
  }
  rows.sort((a, b) => {
    const sa = STATUS_ORDER[a.status] ?? 4; const sb = STATUS_ORDER[b.status] ?? 4;
    if (sa !== sb) return sa - sb;
    const na = a.next_due_at ?? null; const nb = b.next_due_at ?? null;
    if (na === null && nb !== null) return 1;
    if (na !== null && nb === null) return -1;
    if (na !== null && nb !== null) {
      const dc = compareInstant(na, nb);
      if (dc !== 0) return dc;
    }
    if (a.created_at !== b.created_at) return a.created_at < b.created_at ? -1 : 1;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
  return { data: { watches: rows.map((r) => buildWatchView(ctx.db, r)) } };
}

export function watchShow(ctx, { positionals }) {
  const row = resolveWatchRef(ctx.db, positionals[0], { allStatuses: true });
  const view = buildWatchView(ctx.db, row);
  const last = ctx.db.prepare("SELECT * FROM watch_notifications WHERE watch_id=? AND kind='alert' AND status='delivered' ORDER BY created_at DESC, rowid DESC LIMIT 1").get(row.id);
  view.last_alert = last ? buildNotificationView(ctx.db, last) : null;
  return { data: { watch: view } };
}

export function watchEdit(ctx, { positionals, flags }) {
  if (flags["include-shipping"] && flags["exclude-shipping"]) invalid("--include-shipping and --exclude-shipping cannot be combined");
  if (flags["expires-at"] !== undefined && flags["clear-expires-at"]) invalid("--expires-at and --clear-expires-at cannot be combined");
  if (flags.destination !== undefined && flags["clear-destination"]) invalid("--destination and --clear-destination cannot be combined");
  const hasSourceFlags = flags.source !== undefined || flags["exclude-source"] !== undefined || flags["exclude-seller"] !== undefined;
  if (flags["clear-sources"] && hasSourceFlags) invalid("--clear-sources cannot be combined with source flags");
  const newConditions = parseConditionFlags(flags);
  const newFrequency = flags.frequency !== undefined ? validateEnum(flags.frequency, FREQUENCIES, "frequency") : undefined;
  const newExpires = flags["expires-at"] !== undefined ? validateWatchTimestamp(flags["expires-at"], "expires-at") : undefined;
  const newTargetAmount = flags["target-amount"] !== undefined ? validateWatchMoney(flags["target-amount"], "target amount") : undefined;
  const newTargetCurrency = flags["target-currency"] !== undefined ? validateCurrency(flags["target-currency"], "target currency") : undefined;
  const newInclude = textList(flags.source);
  const newExcludeSources = textList(flags["exclude-source"]);
  const newExcludeSellers = textList(flags["exclude-seller"]);
  const newDestination = flags.destination !== undefined ? optionalSingleLine(flags.destination, "destination") : undefined;
  const now = ctx.now();
  if (newExpires !== undefined && compareInstant(newExpires, now) <= 0) {
    invalid("expires-at must be in the future");
  }
  const watchId = txn(ctx.db, () => {
    const row = resolveWatchRef(ctx.db, positionals[0], { terminalFallback: true });
    if (!["active", "paused"].includes(row.status) || isIncompleteWatch(row)) {
      throw new CliError("watch_not_active", `watch is ${row.status} and cannot be edited`);
    }
    const targetAmount = newTargetAmount !== undefined ? newTargetAmount : row.target_amount;
    const targetCurrency = newTargetCurrency !== undefined ? newTargetCurrency : row.target_currency;
    if ((newTargetAmount !== undefined || newTargetCurrency !== undefined) && (!targetAmount || !targetCurrency)) {
      invalid("target amount and currency must be given together");
    }
    const oldConditions = parseConditions(row.acceptable_condition).values;
    const conditions = newConditions !== undefined ? newConditions : oldConditions;
    const includeShipping = flags["include-shipping"] ? 1 : flags["exclude-shipping"] ? 0 : (row.include_shipping ? 1 : 0);
    const oldSources = parseSources(row.sources).values;
    const sources = flags["clear-sources"]
      ? { include: [], exclude_sources: [], exclude_sellers: [] }
      : {
        include: newInclude ?? oldSources.include,
        exclude_sources: newExcludeSources ?? oldSources.exclude_sources,
        exclude_sellers: newExcludeSellers ?? oldSources.exclude_sellers,
      };
    const frequency = newFrequency !== undefined ? newFrequency : row.frequency;
    const expiresAt = flags["clear-expires-at"] ? null : (newExpires !== undefined ? newExpires : row.expires_at);
    const destination = flags["clear-destination"] ? null : (newDestination !== undefined ? newDestination : row.notification_destination);
    const targetChanged = targetAmount !== row.target_amount || targetCurrency !== row.target_currency;
    const condChanged = !sameFoldedSet(conditions, oldConditions);
    const shipChanged = includeShipping !== (row.include_shipping ? 1 : 0);
    const sourcesChanged = !sameSourcesSet(sources, oldSources);
    const destChanged = (destination ?? null) !== (row.notification_destination ?? null);
    const generation = (row.alert_generation ?? 0) + ((targetChanged || condChanged || shipChanged) ? 1 : 0);
    let nextDue = row.next_due_at;
    if (frequency !== row.frequency && FREQUENCIES.includes(frequency) && row.last_checked_at) {
      const baseMs = instantMs(row.last_checked_at);
      if (Number.isFinite(baseMs)) {
        nextDue = new Date(baseMs + FREQUENCY_SECONDS[frequency] * 1000).toISOString();
      }
    }
    ctx.db.prepare(`UPDATE watches SET target_amount=?, target_currency=?, include_shipping=?, acceptable_condition=?, sources=?, frequency=?, expires_at=?, notification_destination=?, alert_generation=?, next_due_at=?, updated_at=? WHERE id=?`)
      .run(targetAmount, targetCurrency, includeShipping, JSON.stringify(conditions), JSON.stringify(sources), frequency, expiresAt, destination, generation, nextDue, now, row.id);
    if (targetChanged || condChanged || shipChanged || sourcesChanged || destChanged) supersedePending(ctx.db, row.id);
    return row.id;
  });
  const row = ctx.db.prepare("SELECT * FROM watches WHERE id=?").get(watchId);
  return { data: { watch: buildWatchView(ctx.db, row) } };
}

function transition(ctx, ref, action) {
  let changed = false;
  const watchId = txn(ctx.db, () => {
    const row = resolveWatchRef(ctx.db, ref, { terminalFallback: true });
    const ts = ctx.now();
    if (action === "pause") {
      if (row.status === "paused") { supersedePending(ctx.db, row.id); return row.id; }
      if (row.status !== "active") throw new CliError("watch_not_active", `watch is ${row.status} and cannot be paused`);
      ctx.db.prepare("UPDATE watches SET status='paused', updated_at=? WHERE id=?").run(ts, row.id);
      supersedePending(ctx.db, row.id);
      changed = true;
    } else if (action === "resume") {
      if (row.status === "active") return row.id;
      if (row.status !== "paused") throw new CliError("watch_not_active", `watch is ${row.status} and cannot be resumed`);
      ctx.db.prepare("UPDATE watches SET status='active', next_due_at=?, updated_at=? WHERE id=?").run(ts, ts, row.id);
      changed = true;
    } else if (action === "stop") {
      if (row.status === "stopped") { supersedePending(ctx.db, row.id); return row.id; }
      if (!["active", "paused"].includes(row.status)) throw new CliError("watch_not_active", `watch is ${row.status} and cannot be stopped`);
      ctx.db.prepare("UPDATE watches SET status='stopped', stop_reason='user', updated_at=? WHERE id=?").run(ts, row.id);
      supersedePending(ctx.db, row.id);
      changed = true;
    }
    return row.id;
  });
  const row = ctx.db.prepare("SELECT * FROM watches WHERE id=?").get(watchId);
  return { data: { watch: buildWatchView(ctx.db, row), changed } };
}

export function watchPause(ctx, { positionals }) { return transition(ctx, positionals[0], "pause"); }
export function watchResume(ctx, { positionals }) { return transition(ctx, positionals[0], "resume"); }
export function watchStop(ctx, { positionals }) { return transition(ctx, positionals[0], "stop"); }

export function watchDue(ctx) {
  const now = ctx.now();
  const nowMs = instantMs(now);
  const expired = [];
  const due = txn(ctx.db, () => {
    const rows = ctx.db.prepare("SELECT * FROM watches WHERE status IN ('active','paused')").all();
    for (const r of rows) {
      if (isIncompleteWatch(r)) continue;
      if (r.expires_at) {
        const expMs = instantMs(r.expires_at);
        if (Number.isFinite(expMs) && expMs <= nowMs) {
          expireWatch(ctx, r);
          expired.push(r.id);
        }
      }
    }
    return ctx.db.prepare("SELECT * FROM watches WHERE status='active' AND next_due_at IS NOT NULL").all()
      .filter((r) => {
        if (isIncompleteWatch(r)) return false;
        const dueMs = instantMs(r.next_due_at);
        return Number.isFinite(dueMs) && dueMs <= nowMs;
      })
      .sort((a, b) => {
        const dc = compareInstant(a.next_due_at, b.next_due_at);
        if (dc !== 0) return dc;
        if (a.created_at !== b.created_at) return a.created_at < b.created_at ? -1 : 1;
        return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
      });
  });
  return { data: { due: due.map((r) => buildWatchView(ctx.db, ctx.db.prepare("SELECT * FROM watches WHERE id=?").get(r.id))), expired } };
}

// --- U3: check recording and matching ---

const CHECK_TOP_KEYS = ["format", "format_version", "checked_at", "sources"];
const CHECK_SOURCE_KEYS = ["source", "outcome", "offers"];
const CHECK_OFFER_KEYS = ["seller", "link", "model", "variant", "condition", "availability", "price_amount", "price_currency", "delivery_amount", "total_amount"];

function moneyField(v, label) {
  if (typeof v !== "string") invalid(`${label} must be a string amount`);
  return validateWatchMoney(v, label);
}
function optTextField(v, label) {
  if (v === undefined || v === null) return null;
  if (typeof v !== "string") invalid(`${label} must be a string or null`);
  return guardSingleLineText(v, label);
}

export function parseCheckDocument(text) {
  let doc;
  try { doc = JSON.parse(text); } catch { invalid("check input is not valid JSON"); }
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) invalid("check input must be a JSON object");
  for (const k of Object.keys(doc)) if (!CHECK_TOP_KEYS.includes(k)) invalid(`check input has unknown field ${k}`);
  if (doc.format !== "openclaw-shopping-check") invalid("check input format must be openclaw-shopping-check");
  if (doc.format_version !== 1) invalid("check input format_version must be 1");
  const checkedAt = doc.checked_at !== undefined && doc.checked_at !== null ? validateWatchTimestamp(doc.checked_at, "checked_at") : null;
  if (!Array.isArray(doc.sources) || doc.sources.length === 0) invalid("check input sources must be a non-empty array");
  const seen = new Set();
  const sources = doc.sources.map((s) => {
    if (!s || typeof s !== "object" || Array.isArray(s)) invalid("check source must be an object");
    for (const k of Object.keys(s)) if (!CHECK_SOURCE_KEYS.includes(k)) invalid(`check source has unknown field ${k}`);
    if (typeof s.source !== "string" || !s.source.trim()) invalid("check source name must be a non-empty string");
    guardSingleLineText(s.source, "check source name");
    const name = s.source.trim();
    if (seen.has(fold(name))) invalid(`duplicate source in check input: ${name}`);
    seen.add(fold(name));
    validateEnum(s.outcome, ["ok", "no_matching_offer", "failed"], "source outcome");
    if (!Array.isArray(s.offers)) invalid("check source offers must be an array");
    if (s.outcome !== "ok" && s.offers.length) invalid("check source offers must be empty unless outcome is ok");
    const offers = s.offers.map((o) => {
      if (!o || typeof o !== "object" || Array.isArray(o)) invalid("check offer must be an object");
      for (const k of Object.keys(o)) if (!CHECK_OFFER_KEYS.includes(k)) invalid(`check offer has unknown field ${k}`);
      if (typeof o.seller !== "string" || !o.seller.trim()) invalid("check offer seller must be a non-empty string");
      guardSingleLineText(o.seller, "check offer seller");
      if (typeof o.link !== "string" || !o.link.trim()) invalid("check offer link must be a non-empty string");
      guardSingleLineText(o.link, "check offer link", MAX_LINK_LEN);
      if (typeof o.price_currency !== "string") invalid("price currency must be a 3-letter currency code string");
      guardSingleLineText(o.price_currency, "price currency");
      let availability = "unknown";
      if (o.availability === undefined || o.availability === null) availability = "unknown";
      else if (typeof o.availability === "string") {
        guardSingleLineText(o.availability, "check offer availability");
        availability = AVAILABILITIES.includes(fold(o.availability)) ? fold(o.availability) : "unknown";
      } else invalid("check offer availability must be a string or null");
      return {
        seller: o.seller, link: o.link,
        model: optTextField(o.model, "offer model"), variant: optTextField(o.variant, "offer variant"),
        condition: optTextField(o.condition, "offer condition"), availability,
        price_amount: moneyField(o.price_amount, "price amount"),
        price_currency: validateCurrency(o.price_currency, "price currency"),
        delivery_amount: (o.delivery_amount === undefined || o.delivery_amount === null) ? null : moneyField(o.delivery_amount, "delivery amount"),
        total_amount: (o.total_amount === undefined || o.total_amount === null) ? null : moneyField(o.total_amount, "total amount"),
      };
    });
    return { source: name, outcome: s.outcome, offers };
  });
  return { checkedAt, sources };
}

export function evaluateOffer(watch, offer, sourceName) {
  // watch: {model, variant, conditions[], sources{}, targetAmount, targetCurrency, includeShipping}
  let compared = null;
  let shippingUnknown = false;
  if (watch.includeShipping) {
    if (offer.total_amount !== null) compared = offer.total_amount;
    else if (offer.delivery_amount !== null) compared = addMoney(offer.price_amount, offer.delivery_amount);
    else shippingUnknown = true;
  } else {
    compared = offer.price_amount;
  }
  const fail = (reason) => ({ matched: false, non_match_reason: reason, compared_amount: shippingUnknown && reason === "shipping_unknown" ? null : compared });
  if (!offer.model || fold(offer.model) !== fold(watch.model)) return fail("model_mismatch");
  if (!offer.variant || fold(offer.variant) !== fold(watch.variant)) return fail("variant_mismatch");
  if (!offer.condition || !watch.conditions.map(fold).includes(fold(offer.condition))) return fail("condition_mismatch");
  if (offer.price_currency !== watch.targetCurrency) return fail("currency_mismatch");
  if (offer.availability !== "in_stock") return fail("out_of_stock");
  const inc = watch.sources.include.map(fold);
  if (inc.length && !inc.includes(fold(sourceName))) return fail("excluded");
  if (watch.sources.exclude_sources.map(fold).includes(fold(sourceName))) return fail("excluded");
  if (watch.sources.exclude_sellers.map(fold).includes(fold(offer.seller))) return fail("excluded");
  if (shippingUnknown) return { matched: false, non_match_reason: "shipping_unknown", compared_amount: null };
  if (compareMoney(compared, watch.targetAmount) > 0) return fail("above_target");
  return { matched: true, non_match_reason: null, compared_amount: compared };
}

// --- U4: alert decision, failing notice (called inside record-check txn) ---

function obsOffer(o) {
  return {
    observation_id: o.id, seller: o.seller, link: o.link, variant: o.variant, condition: o.condition,
    price_amount: o.price_amount, delivery_amount: o.delivery_amount, total_amount: o.total_amount,
    compared_amount: o.compared_amount, source: o.source, checked_at: o.checked_at,
  };
}

// One entry per offer identity (seller/link/variant/condition): repeated
// observations of the same offer within or across sources are not
// re-listed. Keep the cheapest observation for each identity.
function dedupeOffers(list) {
  const byIdent = new Map();
  for (const o of list) {
    const ident = offerIdentity(o);
    const prev = byIdent.get(ident);
    if (!prev || compareMoney(o.compared_amount, prev.compared_amount) < 0) byIdent.set(ident, o);
  }
  return [...byIdent.values()];
}

function sortOffers(list) {
  return [...list].sort((a, b) => {
    const d = compareMoney(a.compared_amount, b.compared_amount);
    if (d !== 0) return d;
    if (a.seller !== b.seller) return a.seller < b.seller ? -1 : 1;
    return a.link < b.link ? -1 : a.link > b.link ? 1 : 0;
  });
}

function makeAlertPayload(view, offers, checkedAt, sourcesChecked, sourcesFailed) {
  return {
    kind: "alert", watch_id: view.id, item_title: view.item_title, model: view.model, variant: view.variant,
    target: view.target, include_shipping: view.include_shipping, destination: view.destination,
    checked_at: checkedAt, sources_checked: sourcesChecked, sources_failed: sourcesFailed,
    offers: offers.map((o) => ({
      seller: o.seller, link: o.link, condition: o.condition, price_amount: o.price_amount,
      delivery_amount: o.delivery_amount ?? null, total_amount: o.total_amount ?? null, compared_amount: o.compared_amount,
      source: o.source ?? null, checked_at: o.checked_at ?? checkedAt,
    })),
    text: renderAlertText({ watchView: view, offers, checkedAt, sourcesChecked, sourcesFailed }),
  };
}

function decideAlert(ctx, watchRow, runId, checkedAt, sourcesChecked, sourcesFailed, newObs) {
  const db = ctx.db;
  const successfulFold = sourcesChecked.filter((s) => !sourcesFailed.some((f) => fold(f) === fold(s))).map(fold);
  // Pending reconciliation
  const carried = [];
  const pendings = db.prepare("SELECT * FROM watch_notifications WHERE watch_id=? AND kind='alert' AND status='pending' ORDER BY created_at, rowid").all(watchRow.id);
  for (const p of pendings) {
    const offers = db.prepare(`SELECT o.*, ob.source AS ob_source, ob.checked_at AS ob_checked, ob.check_run_id AS ob_run_id, ob.price_amount AS ob_price, ob.delivery_amount AS ob_delivery, ob.total_amount AS ob_total
      FROM watch_notification_offers o JOIN watch_observations ob ON ob.id=o.observation_id WHERE o.notification_id=? ORDER BY o.created_at, o.rowid`).all(p.id);
    for (const o of offers) {
      const ident = offerIdentity(o);
      const same = newObs.filter((n) => offerIdentity(n) === ident);
      let invalidated = false;
      if (same.some((n) => !n.matched || n.compared_amount !== o.compared_amount)) invalidated = true;
      if (!invalidated && successfulFold.includes(fold(o.ob_source)) && same.length === 0) invalidated = true;
      if (!invalidated) {
        // Always derive origin attribution from the observation's own check run
        // so multi-hop carries (single -> combined -> carried-only) never
        // inherit a later combined alert's failed source list or timestamp.
        const originRun = o.ob_run_id
          ? db.prepare("SELECT checked_at, sources_checked, sources_failed FROM watch_check_runs WHERE id=?").get(o.ob_run_id)
          : null;
        let runChecked = o.ob_source ? [o.ob_source] : [];
        let runFailed = [];
        if (originRun) {
          try { runChecked = JSON.parse(originRun.sources_checked); } catch { /* stored by us */ }
          try { runFailed = JSON.parse(originRun.sources_failed); } catch { /* stored by us */ }
        }
        carried.push({
          observation_id: o.observation_id, seller: o.seller, link: o.link, variant: o.variant, condition: o.condition,
          price_amount: o.ob_price, delivery_amount: o.ob_delivery, total_amount: o.ob_total,
          compared_amount: o.compared_amount, source: o.ob_source, checked_at: o.ob_checked,
          _origin: {
            checked_at: originRun?.checked_at ?? o.ob_checked,
            sources_checked: runChecked,
            sources_failed: runFailed,
          },
        });
      }
    }
    db.prepare("UPDATE watch_notifications SET status='superseded' WHERE id=?").run(p.id);
  }
  // Delivered baseline
  const delivered = db.prepare(`SELECT o.* FROM watch_notification_offers o JOIN watch_notifications n ON n.id=o.notification_id
    WHERE n.watch_id=? AND n.status='delivered' AND n.kind='alert' AND n.alert_generation=? ORDER BY o.created_at, o.rowid`).all(watchRow.id, watchRow.alert_generation ?? 0);
  const deliveredIdents = new Set(delivered.map(offerIdentity));
  let lowest = null;
  for (const d of delivered) {
    const m = toMinor(d.compared_amount);
    if (lowest === null || m < lowest) lowest = m;
  }
  const allObs = db.prepare("SELECT * FROM watch_observations WHERE watch_id=? ORDER BY created_at, rowid").all(watchRow.id);
  const obsIndex = new Map(allObs.map((o, i) => [o.id, i]));
  const matched = newObs.filter((o) => o.matched);
  const alertable = matched.filter((o) => {
    const ident = offerIdentity(o);
    if (!deliveredIdents.has(ident)) return true;
    const minor = toMinor(o.compared_amount);
    if (lowest !== null && minor < lowest && minor * 100n <= lowest * 95n) return true;
    // rise-and-return: must have risen above target in an earlier check run
    // strictly after the latest delivered observation for this identity.
    const deliveredForIdent = delivered.filter((d) => offerIdentity(d) === ident);
    const startIdx = Math.max(-1, ...deliveredForIdent.map((d) => obsIndex.get(d.observation_id) ?? -1));
    for (let i = startIdx + 1; i < allObs.length; i++) {
      if (allObs[i].check_run_id === runId) continue;
      if (offerIdentity(allObs[i]) === ident && allObs[i].non_match_reason === "above_target") return true;
    }
    return false;
  });
  const view = buildWatchView(db, db.prepare("SELECT * FROM watches WHERE id=?").get(watchRow.id));
  if (alertable.length) {
    const alertObs = dedupeOffers(alertable.map(obsOffer));
    const alertIdents = new Set(alertObs.map(offerIdentity));
    const extra = carried.filter((c) => !alertIdents.has(offerIdentity(c)));
    // Carried offers keep their own source/checked_at (per-offer in the
    // payload and annotated in the text); the top-level attribution is
    // this run's, which applies to the newly alertable offers.
    const offers = sortOffers(dedupeOffers([...alertObs, ...extra]));
    const payload = makeAlertPayload(view, offers, checkedAt, sourcesChecked, sourcesFailed);
    return createNotification(ctx, { watchRow, watchView: view, kind: "alert", checkRunId: runId, payload, offers });
  }
  if (carried.length) {
    const offers = sortOffers(dedupeOffers(carried));
    // Pending survives unchanged: reuse the carried offers' true origin run
    // checked_at/source lists, never this run's. Across multiple origin runs,
    // use the newest checked_at and exclude any source that succeeded in at
    // least one represented origin run from sources_failed.
    const origins = offers.map((o) => o._origin).filter(Boolean);
    const originChecked = origins.map((o) => o.checked_at).filter(Boolean).sort((a, b) => compareInstant(b, a))[0];
    const checkedByFold = new Map();
    const succeededFold = new Set();
    const failedByFold = new Map();
    for (const orig of origins) {
      const origFailedFold = new Set((orig.sources_failed || []).map(fold));
      for (const s of orig.sources_checked || []) {
        const f = fold(s);
        if (!checkedByFold.has(f)) checkedByFold.set(f, s);
        if (!origFailedFold.has(f)) succeededFold.add(f);
      }
      for (const s of orig.sources_failed || []) {
        const f = fold(s);
        if (!failedByFold.has(f)) failedByFold.set(f, s);
      }
    }
    const originSourcesChecked = [...checkedByFold.values()];
    const originSourcesFailed = [...failedByFold.entries()]
      .filter(([f]) => !succeededFold.has(f))
      .map(([, s]) => s);
    const payload = makeAlertPayload(
      view, offers,
      originChecked ?? offers[0].checked_at ?? checkedAt,
      originSourcesChecked.length ? originSourcesChecked : sourcesChecked,
      origins.length ? originSourcesFailed : sourcesFailed,
    );
    return createNotification(ctx, { watchRow, watchView: view, kind: "alert", checkRunId: runId, payload, offers });
  }
  return null;
}

function coverageComplete(watchRow, sourcesChecked) {
  const src = parseSources(watchRow.sources).values;
  if (!src.include.length) return true;
  const expected = src.include.map(fold).filter((s) => !src.exclude_sources.map(fold).includes(s));
  const got = sourcesChecked.map(fold);
  return expected.every((e) => got.includes(e));
}

function maybeFailingNotice(ctx, watchRow, runId, sourcesChecked, sourcesFailed, allFailed, checkedAt) {
  const db = ctx.db;
  if (!allFailed || !coverageComplete(watchRow, sourcesChecked)) return null;
  const runs = db.prepare("SELECT * FROM watch_check_runs WHERE watch_id=? ORDER BY created_at DESC, rowid DESC").all(watchRow.id);
  let streak = 0;
  let boundary = null;
  let lastSuccessCheckedAt = null;
  const streakRunIds = new Set();
  for (const r of runs) {
    let sc = [];
    try { sc = JSON.parse(r.sources_checked); } catch { sc = []; }
    if (!coverageComplete(watchRow, sc)) continue;
    if (r.all_sources_failed) { streak++; streakRunIds.add(r.id); continue; }
    boundary = r;
    lastSuccessCheckedAt = r.checked_at;
    break;
  }
  if (streak < 3) return null;
  const existing = db.prepare("SELECT * FROM watch_notifications WHERE watch_id=? AND kind='failing' AND status IN ('pending','delivered') ORDER BY created_at, rowid").all(watchRow.id)
    .filter((n) => {
      if (n.check_run_id) return streakRunIds.has(n.check_run_id);
      return !boundary || n.created_at > boundary.created_at || (n.created_at === boundary.created_at && n.id > boundary.id);
    });
  if (existing.length) return null;
  const view = buildWatchView(db, db.prepare("SELECT * FROM watches WHERE id=?").get(watchRow.id));
  const text = [
    `Price watch is failing: ${view.item_title} (${view.model} / ${view.variant})`,
    `${streak} consecutive checks could not check any source.`,
    `Last successful check: ${lastSuccessCheckedAt ?? "never"}`,
    `Sources that could not be checked: ${sourcesFailed.join(", ")}`,
    `Reply to pause or stop this watch (watch ${view.id}).`,
  ].join("\n");
  const payload = {
    kind: "failing", watch_id: view.id, item_title: view.item_title, model: view.model, variant: view.variant,
    target: view.target, include_shipping: view.include_shipping, destination: view.destination,
    checked_at: checkedAt, sources_checked: sourcesChecked, sources_failed: sourcesFailed,
    streak, last_successful_checked_at: lastSuccessCheckedAt, offers: [], text,
  };
  return createNotification(ctx, { watchRow, watchView: view, kind: "failing", checkRunId: runId, payload, offers: [] });
}

export function watchRecordCheck(ctx, { positionals, flags }) {
  const hasInput = flags.input !== undefined;
  const hasJson = flags["input-json"] !== undefined;
  if (hasInput === hasJson) invalid("record-check requires exactly one of --input or --input-json");
  let text;
  if (hasJson) text = flags["input-json"];
  else {
    try { text = flags.input === "-" ? fs.readFileSync(0, "utf8") : fs.readFileSync(flags.input, "utf8"); }
    catch (e) {
      if (e.code === "ENOENT") throw new CliError("not_found", `check input file not found: ${flags.input}`);
      throw new CliError("io_error", `cannot read check input ${flags.input}: ${e.message}`);
    }
  }
  const doc = parseCheckDocument(text);
  const now = ctx.now();
  const checkedAt = doc.checkedAt ?? now;
  if (doc.checkedAt !== null && compareInstant(doc.checkedAt, now) > 0) {
    invalid("checked_at must not be after now");
  }
  let result = null;
  const marker = txn(ctx.db, () => {
    const row = resolveWatchRef(ctx.db, positionals[0], { terminalFallback: true });
    if (row.last_checked_at && compareInstant(checkedAt, row.last_checked_at) < 0) {
      invalid("checked_at must not be before the last recorded check");
    }
    if (row.status !== "active" || isIncompleteWatch(row)) {
      throw new CliError("watch_not_active", `watch is not active and cannot record checks (status: ${row.status})`);
    }
    if (row.expires_at) {
      const expMs = instantMs(row.expires_at);
      if (Number.isFinite(expMs) && expMs <= instantMs(now)) {
        expireWatch(ctx, row);
        return { expired: true };
      }
    }
    const sourcesChecked = doc.sources.map((s) => s.source);
    const sourcesFailed = doc.sources.filter((s) => s.outcome === "failed").map((s) => s.source);
    const allFailed = sourcesFailed.length === doc.sources.length;
    const runId = ctx.idgen();
    ctx.db.prepare("INSERT INTO watch_check_runs(id,watch_id,checked_at,sources_checked,sources_failed,all_sources_failed,created_at) VALUES (?,?,?,?,?,?,?)")
      .run(runId, row.id, checkedAt, JSON.stringify(sourcesChecked), JSON.stringify(sourcesFailed), allFailed ? 1 : 0, now);
    const watchForEval = {
      model: row.model, variant: row.variant,
      conditions: parseConditions(row.acceptable_condition).values,
      sources: parseSources(row.sources).values,
      targetAmount: row.target_amount, targetCurrency: row.target_currency,
      includeShipping: Boolean(row.include_shipping),
    };
    const newObs = [];
    for (const s of doc.sources) {
      if (s.outcome === "failed") continue;
      for (const o of s.offers) {
        const v = evaluateOffer(watchForEval, o, s.source);
        const id = ctx.idgen();
        ctx.db.prepare(`INSERT INTO watch_observations(id,watch_id,check_run_id,source,seller,link,model,variant,condition,availability,price_amount,price_currency,delivery_amount,total_amount,compared_amount,matched,non_match_reason,checked_at,created_at)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
          .run(id, row.id, runId, s.source, o.seller, o.link, o.model, o.variant, o.condition, o.availability,
            o.price_amount, o.price_currency, o.delivery_amount, o.total_amount, v.compared_amount, v.matched ? 1 : 0, v.non_match_reason, checkedAt, now);
        newObs.push({ id, source: s.source, ...o, compared_amount: v.compared_amount, matched: v.matched, non_match_reason: v.non_match_reason });
      }
    }
    const nextDue = new Date(Date.parse(checkedAt) + FREQUENCY_SECONDS[row.frequency] * 1000).toISOString();
    ctx.db.prepare("UPDATE watches SET last_checked_at=?, next_due_at=?, updated_at=? WHERE id=?").run(checkedAt, nextDue, now, row.id);
    if (!allFailed) {
      ctx.db.prepare("UPDATE watch_notifications SET status='superseded' WHERE watch_id=? AND status='pending' AND kind='failing'").run(row.id);
    }
    const freshRow = ctx.db.prepare("SELECT * FROM watches WHERE id=?").get(row.id);
    let notification = decideAlert(ctx, freshRow, runId, checkedAt, sourcesChecked, sourcesFailed, newObs);
    const failing = maybeFailingNotice(ctx, freshRow, runId, sourcesChecked, sourcesFailed, allFailed, checkedAt);
    if (!notification && failing) notification = failing;
    result = { runId, checkedAt, sourcesChecked, sourcesFailed, allFailed, newObs, notificationId: notification ? notification.id : null, watchId: row.id };
    return { expired: false };
  });
  if (marker.expired) throw new CliError("watch_not_active", "watch has expired and cannot record checks");
  const watchRow = ctx.db.prepare("SELECT * FROM watches WHERE id=?").get(result.watchId);
  const notifRow = result.notificationId ? ctx.db.prepare("SELECT * FROM watch_notifications WHERE id=?").get(result.notificationId) : null;
  return {
    data: {
      watch: buildWatchView(ctx.db, watchRow),
      check_run: { id: result.runId, checked_at: result.checkedAt, sources_checked: result.sourcesChecked, sources_failed: result.sourcesFailed, all_sources_failed: result.allFailed },
      observations: result.newObs.map((o) => ({ id: o.id, source: o.source, seller: o.seller, link: o.link, compared_amount: o.compared_amount, matched: o.matched, non_match_reason: o.non_match_reason })),
      notification: notifRow ? buildNotificationView(ctx.db, notifRow) : null,
    },
  };
}

// --- U4: notification commands ---

export function watchNotifications(ctx, { flags }) {
  const status = flags.status !== undefined ? validateEnum(flags.status, ["pending", "delivered", "undelivered", "superseded", "all"], "status") : undefined;
  let rows = ctx.db.prepare("SELECT * FROM watch_notifications ORDER BY created_at, rowid").all();
  if (flags.watch !== undefined) {
    const w = resolveWatchRef(ctx.db, flags.watch, { allStatuses: true });
    rows = rows.filter((r) => r.watch_id === w.id);
  }
  if (status === undefined) rows = rows.filter((r) => r.status === "pending" || (r.status === "undelivered" && r.kind === "expired"));
  else if (status !== "all") rows = rows.filter((r) => r.status === status);
  return { data: { notifications: rows.map((r) => buildNotificationView(ctx.db, r)) } };
}

function resolveNotification(db, ref) {
  const s = String(ref ?? "").trim();
  if (s === "") invalid("notification reference must not be empty");
  const row = db.prepare("SELECT * FROM watch_notifications WHERE id=?").get(s.toUpperCase()) || db.prepare("SELECT * FROM watch_notifications WHERE id=?").get(s);
  if (!row) throw new CliError("not_found", `notification not found: ${ref}`);
  return row;
}

export function watchConfirmDelivery(ctx, { positionals }) {
  let changed = false;
  let notifId = null;
  const marker = txn(ctx.db, () => {
    const n = resolveNotification(ctx.db, positionals[0]);
    notifId = n.id;
    if (n.status === "delivered") return { stale: false };
    if (n.kind === "expired") {
      if (n.status === "pending" || n.status === "undelivered") {
        ctx.db.prepare("UPDATE watch_notifications SET status='delivered', delivered_at=? WHERE id=?").run(ctx.now(), n.id);
        changed = true;
        return { stale: false };
      }
      invalid(`notification is ${n.status} and cannot be confirmed`);
    }
    if (n.status !== "pending") invalid(`notification is ${n.status} and cannot be confirmed`);
    const w = ctx.db.prepare("SELECT * FROM watches WHERE id=?").get(n.watch_id);
    const payload = parsePayload(n);
    const destOk = (payload ? (payload.destination ?? null) : null) === (w ? (w.notification_destination ?? null) : null);
    if (!w || w.status !== "active" || (n.alert_generation ?? 0) !== (w.alert_generation ?? 0) || !destOk) {
      ctx.db.prepare("UPDATE watch_notifications SET status='superseded' WHERE id=?").run(n.id);
      return { stale: true };
    }
    ctx.db.prepare("UPDATE watch_notifications SET status='delivered', delivered_at=? WHERE id=?").run(ctx.now(), n.id);
    if (n.kind === "alert") ctx.db.prepare("UPDATE watches SET last_alert_at=?, updated_at=? WHERE id=?").run(ctx.now(), ctx.now(), w.id);
    changed = true;
    return { stale: false };
  });
  if (marker.stale) invalid("notification is stale (watch changed since it was queued) and cannot be confirmed; it has been superseded");
  const row = ctx.db.prepare("SELECT * FROM watch_notifications WHERE id=?").get(notifId);
  return { data: { notification: buildNotificationView(ctx.db, row), changed } };
}

export function watchFailDelivery(ctx, { positionals }) {
  let changed = false;
  const notifId = txn(ctx.db, () => {
    const n = resolveNotification(ctx.db, positionals[0]);
    if (n.status === "pending") {
      ctx.db.prepare("UPDATE watch_notifications SET status='undelivered' WHERE id=?").run(n.id);
      changed = true;
    } else if (n.status === "undelivered") {
      changed = false;
    } else {
      invalid(`notification is ${n.status} and cannot be marked undelivered`);
    }
    return n.id;
  });
  const row = ctx.db.prepare("SELECT * FROM watch_notifications WHERE id=?").get(notifId);
  return { data: { notification: buildNotificationView(ctx.db, row), changed } };
}
