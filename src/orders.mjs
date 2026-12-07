import fs from "node:fs";
import { txn } from "./commands.mjs";
import { CliError } from "./errors.mjs";
import { isUlid } from "./ids.mjs";
import { exponentMinorText, validateExponentMoney } from "./money.mjs";
import {
  MAX_REMINDER_OFFSET_DAYS, ORDER_CHECK_OUTCOMES, ORDER_LINK_KINDS, ORDER_LINK_SOURCES,
  ORDER_NOTIFICATION_STATUSES, ORDER_POLL_INTERVAL_MS, ORDER_STATUSES,
  addMs, dateUtcMs, isOrderInHistory, reminderFireAt, utcDateOf,
  validateOrderTimestamp, validateOrderUrl,
} from "./order-records.mjs";
import { purchaseText } from "./purchase-records.mjs";
import { resolveItemRef } from "./resolve.mjs";
import {
  invalid, nameCi, optionalText, validateCurrency, validateDate, validateEnum,
  validateName, validateNonNegativeInt,
} from "./validate.mjs";

// Free text passes the shared PAN/credential guard (never echoes the value).
export function guardFreeText(value, label, max = 5000) {
  const t = optionalText(value, label);
  if (t !== null) purchaseText(t, label, max);
  return t;
}
function typedRef(value, label) {
  if (value === undefined || value === null) return null;
  const s = String(value).trim();
  if (!s) return null;
  if (s.length > 500 || /[\x00-\x1f\x7f]/.test(s)) invalid(`${label} must be bounded text`);
  return s;
}
function exactRef(value, label) {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") invalid(`${label} must be a string or null`);
  if (!value.trim() || value.length > 500 || /[\x00-\x1f\x7f]/.test(value)) invalid(`${label} must be bounded non-empty text`);
  return value;
}
export function getOrderRow(db, id) { return db.prepare("SELECT * FROM orders WHERE id=?").get(id); }

export function derivedOrderItems(db, row) {
  const rows = db.prepare("SELECT text, status FROM order_items WHERE order_id=? ORDER BY position").all(row.id);
  if (rows.length) return rows.map((r) => ({ text: r.text, status: r.status ?? null }));
  if (row.items_text) return [{ text: row.items_text, status: null }];
  return [];
}
export function derivedItemsText(db, row) {
  const items = derivedOrderItems(db, row);
  return items.length ? items.map((i) => i.text).join(", ") : null;
}
function linksFor(db, orderId) {
  const out = {};
  for (const k of ORDER_LINK_KINDS) out[k] = [];
  for (const r of db.prepare("SELECT * FROM order_links WHERE order_id=? ORDER BY position, id").all(orderId)) {
    out[r.kind].push({ url: r.url, source: r.source });
  }
  return out;
}
function pendingReminderRow(db, orderId) {
  return db.prepare("SELECT * FROM order_reminders WHERE order_id=? AND status='pending' ORDER BY created_at, id LIMIT 1").get(orderId) ?? null;
}
export function renderReminderText(db, orderRow) {
  const item = orderRow.item_id ? db.prepare("SELECT title FROM items WHERE id=?").get(orderRow.item_id) : null;
  const what = derivedItemsText(db, orderRow) ?? (item ? item.title : "your order");
  const lines = [`Return deadline reminder: ${what} from ${orderRow.retailer}${orderRow.order_ref ? ` (order ${orderRow.order_ref})` : ""}`];
  if (orderRow.return_deadline) lines.push(`Return deadline: ${orderRow.return_deadline}`);
  const returns = db.prepare("SELECT url FROM order_links WHERE order_id=? AND kind='returns' ORDER BY position, id LIMIT 1").get(orderRow.id);
  if (returns) lines.push(`Returns: ${returns.url}`);
  return lines.join("\n");
}
export function buildReminderView(db, row) {
  const order = getOrderRow(db, row.order_id);
  return {
    id: row.id, order_id: row.order_id, mode: row.mode,
    offset_days: row.offset_days ?? null, fire_at: row.fire_at, status: row.status,
    destination: row.destination,
    due_immediately: row.status === "pending" && row.fire_at <= row.updated_at,
    claimed_at: row.claimed_at ?? null, sent_at: row.sent_at ?? null,
    text: order ? renderReminderText(db, order) : null,
    created_at: row.created_at, updated_at: row.updated_at,
  };
}
function trackingDerivation(db, row) {
  const links = linksFor(db, row.id);
  const linkOut = (links.retailer_order[0]?.url) ?? row.tracking_link ?? null;
  const notes = [];
  let state = "unknown";
  const outcome = row.last_check_outcome ?? null;
  if (outcome === "failed") {
    state = "unreachable";
    notes.push(`Couldn't reach ${row.retailer} just now (last checked ${row.estimate_checked_at ?? row.last_checked_at}); will retry`);
  } else if (outcome === "auth_required") {
    state = "auth_required";
    notes.push(`${row.retailer} needs you to reconnect`);
  } else if (outcome === "unsupported" || (outcome === null && row.source === "manual" && !row.tracking_number)) {
    state = "unsupported";
    notes.push(`Tracking isn't available from ${row.retailer}`);
  } else if (outcome === "ok") state = "supported";
  if (!row.delivery_estimate && !row.delivery_estimate_text) notes.push("estimate not available");
  return { state, notes, linkOut, links };
}
export function buildOrderView(db, row, nowIso) {
  const now = nowIso ?? new Date().toISOString();
  const item = row.item_id ? db.prepare("SELECT title FROM items WHERE id=?").get(row.item_id) : null;
  const { state, notes, linkOut, links } = trackingDerivation(db, row);
  const reminder = pendingReminderRow(db, row.id);
  return {
    id: row.id, source: row.source, manually_tracked: row.source === "manual",
    provider: row.provider, retailer: row.retailer,
    order_ref: row.order_ref ?? null, order_reference_id: row.order_reference_id ?? null,
    item_id: row.item_id ?? null, item_title: item ? item.title : null,
    carrier: row.carrier ?? null, tracking_number: row.tracking_number ?? null,
    tracking_link: row.tracking_link ?? null, tracking_link_out: linkOut,
    items: derivedOrderItems(db, row), ordered_at: row.ordered_at ?? null,
    status: row.status, disposition: row.disposition ?? null,
    amount_paid: row.amount_paid ? { amount: row.amount_paid, currency: row.amount_currency } : null,
    delivery_estimate: row.delivery_estimate ?? null,
    delivery_estimate_text: row.delivery_estimate_text ?? null,
    estimate_source: row.estimate_source ?? null, estimate_checked_at: row.estimate_checked_at ?? null,
    return_deadline: row.return_deadline ?? null, return_deadline_source: row.return_deadline_source ?? null,
    links,
    polling: {
      enabled: Boolean(row.poll_enabled), enabled_at: row.poll_enabled_at ?? null,
      next_poll_at: row.next_poll_at ?? null, last_checked_at: row.last_checked_at ?? null,
      stop_reason: row.poll_stop_reason ?? null, destination: row.notification_destination ?? null,
    },
    reminder: reminder ? buildReminderView(db, reminder) : null,
    delivered_at: row.delivered_at ?? null, cancelled_at: row.cancelled_at ?? null,
    in_history: isOrderInHistory(row, now),
    last_check: row.last_checked_at ? { checked_at: row.last_checked_at, outcome: row.last_check_outcome ?? null, source: row.last_check_source ?? null } : null,
    tracking_state: state, availability_notes: notes,
    created_at: row.created_at, updated_at: row.updated_at,
  };
}
function orderSummary(row) {
  return { id: row.id, retailer: row.retailer, order_ref: row.order_ref ?? null, status: row.status, ordered_at: row.ordered_at ?? null };
}
export function resolveOrderRef(db, ref, { now } = {}) {
  const s = String(ref ?? "");
  if (s.trim() === "") invalid("order reference must not be empty");
  const nowIso = now ?? new Date().toISOString();
  if (isUlid(s)) {
    const row = getOrderRow(db, s.toUpperCase()) || getOrderRow(db, s);
    if (row) return row;
    throw new CliError("not_found", `order not found: ${ref}`, { details: { candidates: [] } });
  }
  const t = s.trim();
  const preferOpen = (rows) => {
    const open = rows.filter((r) => !isOrderInHistory(r, nowIso));
    return open.length ? open : rows;
  };
  const pick = (rows) => {
    const chosen = preferOpen(rows);
    if (chosen.length === 1) return chosen[0];
    throw new CliError("ambiguous", `order reference is ambiguous: ${ref}`, { details: { candidates: chosen.map(orderSummary) } });
  };
  let byRef = db.prepare("SELECT * FROM orders WHERE order_ref=? ORDER BY created_at, id").all(t);
  if (!byRef.length && s !== t) byRef = db.prepare("SELECT * FROM orders WHERE order_ref=? ORDER BY created_at, id").all(s);
  if (byRef.length) return pick(byRef);
  const byTracking = db.prepare("SELECT * FROM orders WHERE tracking_number=? ORDER BY created_at, id").all(t);
  if (byTracking.length) return pick(byTracking);
  let item;
  try { item = resolveItemRef(db, ref); } catch (e) {
    if (e instanceof CliError && e.code === "not_found") throw new CliError("not_found", `order not found: ${ref}`, { details: { candidates: [] } });
    throw e;
  }
  const all = db.prepare("SELECT * FROM orders WHERE item_id=? ORDER BY created_at, id").all(item.id);
  if (!all.length) throw new CliError("not_found", `order not found: ${ref}`, { details: { candidates: [] } });
  return pick(all);
}
// Dedupe is judged on the effective post-update row: a patch that reopens a
// history order (via return_deadline, status, disposition, delivered_at, or
// the delivered_at fallback to updated_at) must not leave two open orders
// sharing one retailer/tracking-number key.
function assertNoOpenTrackingCollision(db, candidate, now) {
  if (!candidate?.tracking_number || isOrderInHistory(candidate, now)) return;
  const rows = db.prepare("SELECT * FROM orders WHERE retailer_ci=? AND tracking_number=? AND id<>? ORDER BY created_at, id")
    .all(candidate.retailer_ci, candidate.tracking_number, candidate.id ?? "");
  const other = rows.find((r) => !isOrderInHistory(r, now));
  if (other) collisionError(other);
}
function updateOrder(db, id, patch, now) {
  const keys = Object.keys(patch);
  if (!keys.length) return;
  const current = getOrderRow(db, id);
  if (!current) return;
  const candidate = { ...current, ...patch };
  // Undated legacy deliveries use their last update to anchor the 30-day
  // history window. Preserve it until the order leaves that state.
  if (candidate.status !== "delivered" || candidate.delivered_at) candidate.updated_at = now;
  assertNoOpenTrackingCollision(db, candidate, now);
  db.prepare(`UPDATE orders SET ${keys.map((k) => `${k}=?`).join(",")}, updated_at=? WHERE id=?`).run(...keys.map((k) => patch[k]), candidate.updated_at, id);
  if (candidate.status !== current.status && ["delivered", "cancelled"].includes(current.status)) {
    supersedePendingNotifications(db, id);
  } else {
    if (candidate.status !== current.status) {
      if (["delivered", "cancelled"].includes(candidate.status)) {
        db.prepare("UPDATE order_notifications SET status='superseded' WHERE order_id=? AND kind IN ('shipped','estimate_moved') AND status IN ('pending','undelivered')").run(id);
      } else if (["shipped", "partially_shipped"].includes(current.status) && !["shipped", "partially_shipped"].includes(candidate.status)) {
        db.prepare("UPDATE order_notifications SET status='superseded' WHERE order_id=? AND kind='shipped' AND status IN ('pending','undelivered')").run(id);
      }
    }
    if (candidate.delivery_estimate !== current.delivery_estimate) {
      db.prepare("UPDATE order_notifications SET status='superseded' WHERE order_id=? AND kind='estimate_moved' AND status IN ('pending','undelivered')").run(id);
    }
    if (candidate.return_deadline !== current.return_deadline) {
      db.prepare("UPDATE order_notifications SET status='superseded' WHERE order_id=? AND kind='return_deadline_changed' AND status IN ('pending','undelivered')").run(id);
    }
  }
}
function setOrderStatus(patch, row, status, at) {
  patch.status = status;
  if (status !== "delivered") patch.delivered_at = null;
  else if (row.status !== status) patch.delivered_at = at;
  if (status !== "cancelled") patch.cancelled_at = null;
  else if (row.status !== status) patch.cancelled_at = at;
}
function setOrderItems(ctx, orderId, items, now) {
  ctx.db.prepare("DELETE FROM order_items WHERE order_id=?").run(orderId);
  items.forEach((it, i) => {
    ctx.db.prepare("INSERT INTO order_items(id,order_id,text,status,position,created_at,updated_at) VALUES (?,?,?,?,?,?,?)")
      .run(ctx.idgen(), orderId, it.text, it.status ?? null, i, now, now);
  });
}
function mergeOrderLinks(ctx, orderId, links, now) {
  const existing = ctx.db.prepare("SELECT kind, url, position FROM order_links WHERE order_id=?").all(orderId);
  const seen = new Set(existing.map((r) => JSON.stringify([r.kind, r.url])));
  let pos = existing.length;
  for (const l of links) {
    const key = JSON.stringify([l.kind, l.url]);
    if (seen.has(key)) continue;
    seen.add(key);
    ctx.db.prepare("INSERT INTO order_links(id,order_id,kind,url,source,position,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)")
      .run(ctx.idgen(), orderId, l.kind, l.url, l.source, pos++, now, now);
  }
}
export function cancelPendingReminder(db, orderId, now) {
  const r = pendingReminderRow(db, orderId);
  if (!r) return null;
  db.prepare("UPDATE order_reminders SET status='cancelled', updated_at=? WHERE id=?").run(now, r.id);
  return r;
}
export function rescheduleReminderForDeadline(db, orderRow, newDeadline, now) {
  const r = pendingReminderRow(db, orderRow.id);
  if (!r || r.mode !== "offset") return { rescheduled: false, reminder: r ? buildReminderView(db, r) : null };
  if (!newDeadline) return { rescheduled: false, reminder: buildReminderView(db, r) };
  let fireAt = reminderFireAt(newDeadline, r.offset_days);
  if (fireAt < now) fireAt = now;
  db.prepare("UPDATE order_reminders SET fire_at=?, updated_at=? WHERE id=?").run(fireAt, now, r.id);
  return { rescheduled: true, reminder: buildReminderView(db, { ...r, fire_at: fireAt, updated_at: now }) };
}
export function applyPollStopRules(db, row, now) {
  if (!row.poll_enabled) return null;
  let reason = null;
  if (row.status === "delivered") reason = "delivered";
  else if (row.status === "cancelled") reason = "cancelled";
  else if (row.disposition === "returned") reason = "returned";
  else if (row.disposition === "kept") reason = "kept";
  else if (row.delivery_estimate && dateUtcMs(utcDateOf(now)) > dateUtcMs(row.delivery_estimate) + 14 * 24 * 60 * 60 * 1000) reason = "estimate_passed";
  else if (!row.delivery_estimate && row.poll_enabled_at && Date.parse(now) > Date.parse(row.poll_enabled_at) + 30 * 24 * 60 * 60 * 1000) reason = "no_estimate";
  if (!reason) return null;
  updateOrder(db, row.id, { poll_enabled: 0, poll_stop_reason: reason, next_poll_at: null }, now);
  return reason;
}
function supersedePendingNotifications(db, orderId) {
  db.prepare("UPDATE order_notifications SET status='superseded' WHERE order_id=? AND status IN ('pending','undelivered')").run(orderId);
}
function findProviderRefOrder(db, provider, orderRef) {
  if (!orderRef || provider === "manual") return null;
  return db.prepare("SELECT * FROM orders WHERE provider=? AND order_ref=? ORDER BY created_at, id LIMIT 1").get(provider, orderRef) ?? null;
}
function assertConfirmedIdentity(row, provider, orderRef) {
  if (row.source !== "provider") return;
  if (provider !== row.provider) invalid("cannot change the provider of a confirmed order");
  if (row.order_ref !== null && orderRef !== row.order_ref) invalid("cannot change the reference of a confirmed order");
}
function confirmedItemIds(db, row) {
  if (row.source !== "provider") return null;
  if (row.order_reference_id) {
    const ref = db.prepare("SELECT item_id, attempt_id FROM order_references WHERE id=?").get(row.order_reference_id);
    if (ref?.attempt_id) {
      const rows = db.prepare("SELECT DISTINCT item_id FROM order_references WHERE attempt_id=? AND item_id IS NOT NULL").all(ref.attempt_id);
      const existing = rows.map((r) => r.item_id).filter((id) => db.prepare("SELECT 1 FROM items WHERE id=?").get(id));
      return existing.length ? new Set(existing) : null;
    }
    if (ref?.item_id && db.prepare("SELECT 1 FROM items WHERE id=?").get(ref.item_id)) {
      return new Set([ref.item_id]);
    }
  }
  if (row.item_id && db.prepare("SELECT 1 FROM items WHERE id=?").get(row.item_id)) {
    return new Set([row.item_id]);
  }
  return null;
}
function assertConfirmedItem(db, row, nextItemId) {
  if (row.source !== "provider") return;
  const allowed = confirmedItemIds(db, row);
  if (!allowed) return;
  if (!nextItemId || !allowed.has(nextItemId)) {
    invalid("cannot unlink or reassign the item of a confirmed order");
  }
}
function findTrackingOrder(db, retailerCiValue, trackingNumber, now) {
  if (!trackingNumber) return null;
  const rows = db.prepare("SELECT * FROM orders WHERE retailer_ci=? AND tracking_number=? ORDER BY created_at, id").all(retailerCiValue, trackingNumber);
  return rows.find((r) => !isOrderInHistory(r, now)) ?? null;
}
function collisionError(other) {
  invalid(`order identifier already belongs to order ${other.id}`, { conflicting_order_id: other.id });
}
function parseLinkFlags(flags) {
  const source = flags["link-source"] !== undefined ? validateEnum(flags["link-source"], ORDER_LINK_SOURCES, "link source") : "user";
  return (flags.link ?? []).map((entry) => {
    const eq = String(entry).indexOf("=");
    if (eq === -1) invalid("--link entries must be kind=url");
    const kind = validateEnum(String(entry).slice(0, eq), ORDER_LINK_KINDS, "link kind");
    return { kind, url: validateOrderUrl(String(entry).slice(eq + 1), "link url"), source };
  });
}
function parseOrderedAt(value) {
  const s = String(value).trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return `${validateDate(s, "ordered-at")}T00:00:00.000Z`;
  return validateOrderTimestamp(s, "ordered-at");
}
function parseAmountFlags(flags, amountFlag = "amount", currencyFlag = "currency") {
  const hasA = flags[amountFlag] !== undefined; const hasC = flags[currencyFlag] !== undefined;
  if (hasA !== hasC) invalid("amount and currency must be given together");
  if (!hasA) return null;
  if (String(flags[amountFlag]).trim().length > 64) invalid("amount is too long");
  const currency = validateCurrency(flags[currencyFlag], "currency");
  return { amount: validateExponentMoney(flags[amountFlag], currency, "amount"), currency };
}
function parseItemFlags(flags) {
  const rawItems = flags.item ?? [];
  const items = rawItems.map((v) => {
    const text = guardFreeText(String(v), "item");
    if (!text) invalid("item must not be empty");
    return { text, status: null };
  });
  const itemsText = flags["items-text"] !== undefined ? guardFreeText(flags["items-text"], "items-text") : null;
  if (flags["items-text"] !== undefined && !itemsText) invalid("items-text must not be empty");
  if (rawItems.length && flags["items-text"] !== undefined) invalid("--item and --items-text cannot be combined");
  return { items, itemsText };
}

// --- U2: create / view / edit / disposition / remove ---

export function orderAdd(ctx, { flags }) {
  const now = ctx.now();
  const retailer = guardFreeText(validateName(flags.retailer ?? "", "retailer"), "retailer", 500);
  const orderRef = typedRef(flags["order-ref"], "order-ref");
  const trackingNumber = typedRef(flags["tracking-number"], "tracking-number");
  const { items, itemsText } = parseItemFlags(flags);
  if (!orderRef && !trackingNumber && !items.length && !itemsText) {
    invalid("order add requires at least one of --order-ref, --tracking-number, --item or --items-text");
  }
  const provider = flags.provider !== undefined ? (typedRef(flags.provider, "provider") ?? "manual") : "manual";
  const carrier = flags.carrier !== undefined ? guardFreeText(flags.carrier, "carrier", 500) : null;
  const trackingLink = flags["tracking-link"] !== undefined ? validateOrderUrl(flags["tracking-link"], "tracking-link") : null;
  const orderedAt = flags["ordered-at"] !== undefined ? parseOrderedAt(flags["ordered-at"]) : null;
  const status = flags.status !== undefined ? validateEnum(flags.status, ORDER_STATUSES, "status") : null;
  const amount = parseAmountFlags(flags);
  const returnDeadline = flags["return-deadline"] !== undefined ? validateDate(flags["return-deadline"], "return-deadline") : null;
  const deliveryEstimate = flags["delivery-estimate"] !== undefined ? validateDate(flags["delivery-estimate"], "delivery-estimate") : null;
  const links = parseLinkFlags(flags);
  const retailerCiValue = nameCi(retailer);
  const providerSupplied = flags.provider !== undefined;
  let resultId = null; let created = true;
  let reminderRescheduled = false; let reminderCancelled = false;
  txn(ctx.db, () => {
    const itemRow = flags["item-ref"] !== undefined ? resolveItemRef(ctx.db, flags["item-ref"]) : null;
    let target = findProviderRefOrder(ctx.db, provider, orderRef);
    if (!target) target = findTrackingOrder(ctx.db, retailerCiValue, trackingNumber, now);
    if (target) {
      const beforeDeadline = target.return_deadline ?? null;
      const beforeStatus = target.status;
      const effectiveProvider = providerSupplied ? provider : target.provider;
      const effectiveRef = orderRef ?? target.order_ref;
      if (effectiveProvider !== target.provider || effectiveRef !== target.order_ref) {
        const byProvider = findProviderRefOrder(ctx.db, effectiveProvider, effectiveRef);
        if (byProvider && byProvider.id !== target.id) collisionError(byProvider);
        assertConfirmedIdentity(target, effectiveProvider, effectiveRef);
      }
      if (itemRow) assertConfirmedItem(ctx.db, target, itemRow.id);
      // Tracking dedupe is enforced on the effective row in updateOrder.
      const patch = { retailer, retailer_ci: retailerCiValue };
      if (providerSupplied) patch.provider = provider;
      if (orderRef) patch.order_ref = orderRef;
      if (carrier) patch.carrier = carrier;
      if (trackingNumber) patch.tracking_number = trackingNumber;
      if (trackingLink) patch.tracking_link = trackingLink;
      if (orderedAt) patch.ordered_at = orderedAt;
      if (status) setOrderStatus(patch, target, status, now);
      if (amount) { patch.amount_paid = amount.amount; patch.amount_currency = amount.currency; }
      if (returnDeadline) { patch.return_deadline = returnDeadline; patch.return_deadline_source = "user"; }
      if (deliveryEstimate) {
        patch.delivery_estimate = deliveryEstimate; patch.estimate_source = "user"; patch.estimate_checked_at = now;
        if (deliveryEstimate !== target.delivery_estimate) patch.delivery_estimate_text = null;
      }
      if (itemRow) patch.item_id = itemRow.id;
      updateOrder(ctx.db, target.id, patch, now);
      if (items.length) {
        const existing = derivedOrderItems(ctx.db, target);
        const merged = [...existing];
        for (const it of items) if (!merged.some((e) => e.text === it.text)) merged.push(it);
        setOrderItems(ctx, target.id, merged, now);
        updateOrder(ctx.db, target.id, { items_text: null }, now);
      } else if (itemsText && !derivedOrderItems(ctx.db, target).length) {
        updateOrder(ctx.db, target.id, { items_text: itemsText }, now);
      }
      mergeOrderLinks(ctx, target.id, links, now);
      const fresh = getOrderRow(ctx.db, target.id);
      if (fresh.status === "cancelled" && beforeStatus !== "cancelled") {
        if (cancelPendingReminder(ctx.db, target.id, now)) reminderCancelled = true;
      } else if (returnDeadline && returnDeadline !== beforeDeadline && fresh.status !== "cancelled" && !fresh.disposition) {
        reminderRescheduled = rescheduleReminderForDeadline(ctx.db, fresh, fresh.return_deadline, now).rescheduled;
      }
      applyPollStopRules(ctx.db, getOrderRow(ctx.db, target.id), now);
      resultId = target.id; created = false;
      return;
    }
    const id = ctx.idgen();
    const finalStatus = status ?? "placed";
    assertNoOpenTrackingCollision(ctx.db, {
      id, retailer_ci: retailerCiValue, tracking_number: trackingNumber, status: finalStatus,
      disposition: null, return_deadline: returnDeadline,
      delivered_at: finalStatus === "delivered" ? now : null, updated_at: now,
    }, now);
    ctx.db.prepare(`INSERT INTO orders(id,item_id,order_reference_id,source,provider,retailer,retailer_ci,order_ref,carrier,tracking_number,tracking_link,items_text,ordered_at,status,delivery_estimate,estimate_source,estimate_checked_at,return_deadline,return_deadline_source,amount_paid,amount_currency,delivered_at,cancelled_at,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(id, itemRow ? itemRow.id : null, null, "manual", provider, retailer, retailerCiValue,
        orderRef, carrier, trackingNumber, trackingLink, items.length ? null : itemsText, orderedAt, finalStatus,
        deliveryEstimate, deliveryEstimate ? "user" : null, deliveryEstimate ? now : null,
        returnDeadline, returnDeadline ? "user" : null,
        amount ? amount.amount : null, amount ? amount.currency : null,
        finalStatus === "delivered" ? now : null, finalStatus === "cancelled" ? now : null, now, now);
    if (items.length) setOrderItems(ctx, id, items, now);
    mergeOrderLinks(ctx, id, links, now);
    resultId = id;
  });
  return { data: { order: buildOrderView(ctx.db, getOrderRow(ctx.db, resultId), now), created, reminder_rescheduled: reminderRescheduled, reminder_cancelled: reminderCancelled } };
}

// Confirmation hook (U2): called inside purchaseConfirm's transaction after
// order_references rows exist. One orders row per distinct (provider,
// order_ref); merges into a pre-existing manual row with the same key.
export function materialiseConfirmedOrder(ctx, { attempt, orderRef, paidTotalMinor, currency, permalinkUrl }) {
  const db = ctx.db; const now = ctx.now();
  const refs = db.prepare("SELECT * FROM order_references WHERE attempt_id=? ORDER BY created_at, id").all(attempt.id);
  if (!refs.length) return null;
  const earliest = refs[0];
  const retailer = attempt.shop;
  let amount = null;
  if (paidTotalMinor !== null && paidTotalMinor !== undefined && currency) {
    try { amount = exponentMinorText(paidTotalMinor, currency); } catch { amount = null; }
  }
  const links = [];
  const firstItem = db.prepare("SELECT * FROM items WHERE id=?").get(earliest.item_id);
  if (firstItem?.chosen_candidate_id) {
    const cand = db.prepare("SELECT link FROM candidate_offers WHERE id=?").get(firstItem.chosen_candidate_id);
    if (cand?.link) { try { links.push({ kind: "product", url: validateOrderUrl(cand.link, "link"), source: "provider" }); } catch { /* stored link unusable; omit */ } }
  }
  if (permalinkUrl) { try { links.push({ kind: "retailer_order", url: validateOrderUrl(permalinkUrl, "link"), source: "provider" }); } catch { /* omit */ } }
  const existing = findProviderRefOrder(db, "shop", orderRef)
    ?? db.prepare("SELECT * FROM orders WHERE order_reference_id=?").get(earliest.id);
  if (existing) {
    const patch = { source: "provider", provider: "shop", order_ref: orderRef };
    if (!existing.order_reference_id) patch.order_reference_id = earliest.id;
    if (earliest.item_id && (existing.source === "manual" || !existing.item_id)) patch.item_id = earliest.item_id;
    if (!existing.ordered_at) patch.ordered_at = now;
    if (amount && !existing.amount_paid) { patch.amount_paid = amount; patch.amount_currency = currency; }
    updateOrder(db, existing.id, patch, now);
    mergeOrderLinks(ctx, existing.id, links, now);
    return existing.id;
  }
  const id = ctx.idgen();
  db.prepare(`INSERT INTO orders(id,item_id,order_reference_id,source,provider,retailer,retailer_ci,order_ref,ordered_at,status,amount_paid,amount_currency,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(id, earliest.item_id ?? null, earliest.id, "provider", "shop", retailer, nameCi(retailer), orderRef, now, "placed",
      amount, amount ? currency : null, now, now);
  mergeOrderLinks(ctx, id, links, now);
  return id;
}

export function orderList(ctx, { flags }) {
  const now = ctx.now();
  const status = flags.status !== undefined ? validateEnum(flags.status, ["open", "history", "all", ...ORDER_STATUSES], "status") : "open";
  let rows = ctx.db.prepare("SELECT * FROM orders").all();
  if (flags.item !== undefined) {
    const item = resolveItemRef(ctx.db, flags.item);
    rows = rows.filter((r) => r.item_id === item.id);
  }
  if (status === "open") rows = rows.filter((r) => !isOrderInHistory(r, now));
  else if (status === "history") rows = rows.filter((r) => isOrderInHistory(r, now));
  else if (status !== "all") rows = rows.filter((r) => r.status === status);
  rows.sort((a, b) => {
    const ha = isOrderInHistory(a, now) ? 1 : 0; const hb = isOrderInHistory(b, now) ? 1 : 0;
    if (ha !== hb) return ha - hb;
    const ka = a.ordered_at ?? a.created_at; const kb = b.ordered_at ?? b.created_at;
    if (ka !== kb) return ka < kb ? 1 : -1;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
  return { data: { orders: rows.map((r) => buildOrderView(ctx.db, r, now)) } };
}
export function orderShow(ctx, { positionals }) {
  const row = resolveOrderRef(ctx.db, positionals[0], { now: ctx.now() });
  return { data: { order: buildOrderView(ctx.db, row, ctx.now()) } };
}
export function orderEdit(ctx, { positionals, flags }) {
  const now = ctx.now();
  const resolved = resolveOrderRef(ctx.db, positionals[0], { now });
  const pairs = [["carrier", "clear-carrier"], ["tracking-number", "clear-tracking-number"], ["tracking-link", "clear-tracking-link"],
    ["return-deadline", "clear-return-deadline"], ["delivery-estimate", "clear-delivery-estimate"], ["item-ref", "clear-item"]];
  for (const [s, c] of pairs) if (flags[s] !== undefined && flags[c]) invalid(`--${s} and --${c} cannot be combined`);
  if ((flags.amount !== undefined || flags.currency !== undefined) && flags["clear-amount"]) invalid("--amount/--currency and --clear-amount cannot be combined");
  if ((flags.item !== undefined || flags["items-text"] !== undefined) && flags["clear-items"]) invalid("--item/--items-text and --clear-items cannot be combined");
  const amount = flags["clear-amount"] ? undefined : parseAmountFlags(flags);
  const { items, itemsText } = parseItemFlags(flags);
  const links = parseLinkFlags(flags);
  const clearLinkKinds = (flags["clear-links"] ?? []).map((k) => validateEnum(k, ORDER_LINK_KINDS, "link kind"));
  let reminderRescheduled = false; let reminderCancelled = false;
  txn(ctx.db, () => {
    const row = getOrderRow(ctx.db, resolved.id);
    if (!row) throw new CliError("not_found", `order not found: ${positionals[0]}`);
    const itemRow = flags["item-ref"] !== undefined ? resolveItemRef(ctx.db, flags["item-ref"]) : null;
    const patch = {};
    if (flags.retailer !== undefined) { patch.retailer = guardFreeText(validateName(flags.retailer, "retailer"), "retailer", 500); patch.retailer_ci = nameCi(patch.retailer); }
    if (flags.carrier !== undefined) patch.carrier = guardFreeText(flags.carrier, "carrier", 500);
    if (flags["clear-carrier"]) patch.carrier = null;
    if (flags["tracking-number"] !== undefined) patch.tracking_number = typedRef(flags["tracking-number"], "tracking-number");
    if (flags["clear-tracking-number"]) patch.tracking_number = null;
    if (flags["tracking-link"] !== undefined) patch.tracking_link = validateOrderUrl(flags["tracking-link"], "tracking-link");
    if (flags["clear-tracking-link"]) patch.tracking_link = null;
    if (flags["order-ref"] !== undefined) patch.order_ref = typedRef(flags["order-ref"], "order-ref");
    if (flags["ordered-at"] !== undefined) patch.ordered_at = parseOrderedAt(flags["ordered-at"]);
    if (amount) { patch.amount_paid = amount.amount; patch.amount_currency = amount.currency; }
    if (flags["clear-amount"]) { patch.amount_paid = null; patch.amount_currency = null; }
    let deadlineChanged = false; let deadlineCleared = false;
    if (flags["return-deadline"] !== undefined) {
      patch.return_deadline = validateDate(flags["return-deadline"], "return-deadline");
      patch.return_deadline_source = "user"; deadlineChanged = patch.return_deadline !== row.return_deadline;
    }
    if (flags["clear-return-deadline"]) { patch.return_deadline = null; patch.return_deadline_source = null; deadlineCleared = row.return_deadline !== null; }
    if (flags["delivery-estimate"] !== undefined) {
      patch.delivery_estimate = validateDate(flags["delivery-estimate"], "delivery-estimate");
      patch.estimate_source = "user"; patch.estimate_checked_at = now;
      if (patch.delivery_estimate !== row.delivery_estimate) patch.delivery_estimate_text = null;
    }
    if (flags["clear-delivery-estimate"]) { patch.delivery_estimate = null; patch.delivery_estimate_text = null; patch.estimate_source = null; patch.estimate_checked_at = null; }
    if (itemRow) patch.item_id = itemRow.id;
    if (flags["clear-item"]) patch.item_id = null;
    if (itemRow || flags["clear-item"]) assertConfirmedItem(ctx.db, row, patch.item_id ?? null);
    if (flags.status !== undefined) {
      setOrderStatus(patch, row, validateEnum(flags.status, ORDER_STATUSES, "status"), now);
    }
    // Dedupe collisions are refused, never merged. The tracking key is
    // judged on the effective post-update row in updateOrder.
    const nextRef = patch.order_ref !== undefined ? patch.order_ref : row.order_ref;
    const byProvider = findProviderRefOrder(ctx.db, row.provider, nextRef);
    if (byProvider && byProvider.id !== row.id) collisionError(byProvider);
    assertConfirmedIdentity(row, row.provider, nextRef);
    updateOrder(ctx.db, row.id, patch, now);
    if (items.length) { setOrderItems(ctx, row.id, items, now); updateOrder(ctx.db, row.id, { items_text: null }, now); }
    else if (itemsText) { ctx.db.prepare("DELETE FROM order_items WHERE order_id=?").run(row.id); updateOrder(ctx.db, row.id, { items_text: itemsText }, now); }
    else if (flags["clear-items"]) { ctx.db.prepare("DELETE FROM order_items WHERE order_id=?").run(row.id); updateOrder(ctx.db, row.id, { items_text: null }, now); }
    for (const kind of clearLinkKinds) ctx.db.prepare("DELETE FROM order_links WHERE order_id=? AND kind=?").run(row.id, kind);
    mergeOrderLinks(ctx, row.id, links, now);
    const fresh = getOrderRow(ctx.db, row.id);
    if (fresh.status === "cancelled" && row.status !== "cancelled") {
      if (cancelPendingReminder(ctx.db, row.id, now)) reminderCancelled = true;
    } else if (deadlineCleared) {
      const pending = pendingReminderRow(ctx.db, row.id);
      if (pending && pending.mode === "offset") { cancelPendingReminder(ctx.db, row.id, now); reminderCancelled = true; }
    } else if (deadlineChanged && fresh.status !== "cancelled" && !fresh.disposition) {
      reminderRescheduled = rescheduleReminderForDeadline(ctx.db, fresh, fresh.return_deadline, now).rescheduled;
    }
    applyPollStopRules(ctx.db, getOrderRow(ctx.db, row.id), now);
  });
  return { data: { order: buildOrderView(ctx.db, getOrderRow(ctx.db, resolved.id), now), reminder_rescheduled: reminderRescheduled, reminder_cancelled: reminderCancelled } };
}
function markDisposition(ctx, ref, disposition) {
  const now = ctx.now();
  const resolved = resolveOrderRef(ctx.db, ref, { now });
  let changed = false; let reminderCancelled = false;
  txn(ctx.db, () => {
    const row = getOrderRow(ctx.db, resolved.id);
    if (!row) throw new CliError("not_found", `order not found: ${ref}`);
    if (row.disposition === disposition) return;
    updateOrder(ctx.db, row.id, { disposition, disposition_at: now, poll_enabled: 0, poll_stop_reason: disposition, next_poll_at: null }, now);
    supersedePendingNotifications(ctx.db, row.id);
    if (cancelPendingReminder(ctx.db, row.id, now)) reminderCancelled = true;
    changed = true;
  });
  return { data: { order: buildOrderView(ctx.db, getOrderRow(ctx.db, resolved.id), now), changed, reminder_cancelled: reminderCancelled } };
}
export function orderMarkReturned(ctx, { positionals }) { return markDisposition(ctx, positionals[0], "returned"); }
export function orderMarkKept(ctx, { positionals }) { return markDisposition(ctx, positionals[0], "kept"); }
export function orderRemove(ctx, { positionals }) {
  const now = ctx.now();
  const resolved = resolveOrderRef(ctx.db, positionals[0], { now });
  let view = null;
  txn(ctx.db, () => {
    const live = getOrderRow(ctx.db, resolved.id);
    if (!live) throw new CliError("not_found", `order not found: ${positionals[0]}`);
    view = buildOrderView(ctx.db, live, now);
    const info = ctx.db.prepare("DELETE FROM orders WHERE id=?").run(live.id);
    if (!info.changes) throw new CliError("not_found", `order not found: ${positionals[0]}`);
  });
  return { data: { removed: true, order: view } };
}

// --- U3: check recording, polling, notifications ---

const CHECK_TOP_KEYS = ["format", "format_version", "checked_at", "outcome", "source", "order"];
const CHECK_ORDER_KEYS = ["order_ref", "status", "carrier", "tracking_number", "tracking_link", "delivery_estimate", "delivery_estimate_text", "return_deadline", "amount_amount", "amount_currency", "retailer", "items", "links"];
function optString(v, label) {
  if (v === undefined || v === null) return null;
  if (typeof v !== "string") invalid(`${label} must be a string or null`);
  return v;
}
export function parseOrderCheckDocument(text) {
  let doc;
  try { doc = JSON.parse(text); } catch { invalid("order check input is not valid JSON"); }
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) invalid("order check input must be a JSON object");
  for (const k of Object.keys(doc)) if (!CHECK_TOP_KEYS.includes(k)) invalid(`order check input has unknown field ${k}`);
  if (doc.format !== "openclaw-shopping-order-check") invalid("order check input format must be openclaw-shopping-order-check");
  if (doc.format_version !== 1) invalid("order check input format_version must be 1");
  validateEnum(doc.outcome, ORDER_CHECK_OUTCOMES, "outcome");
  if (typeof doc.source !== "string" || !doc.source.trim()) invalid("order check source must be a non-empty string");
  const source = doc.source.trim();
  purchaseText(source, "source", 200);
  const checkedAt = doc.checked_at !== undefined && doc.checked_at !== null ? validateOrderTimestamp(doc.checked_at, "checked_at") : null;
  const hasOrder = doc.order !== undefined && doc.order !== null && !(typeof doc.order === "object" && !Array.isArray(doc.order) && Object.keys(doc.order).length === 0);
  if (doc.outcome === "ok" && !hasOrder) invalid("order check with outcome ok requires an order object");
  if (doc.outcome !== "ok" && hasOrder) invalid("order check order must be absent or empty unless outcome is ok");
  let order = null;
  if (hasOrder) {
    const o = doc.order;
    if (typeof o !== "object" || Array.isArray(o)) invalid("order check order must be an object");
    for (const k of Object.keys(o)) if (!CHECK_ORDER_KEYS.includes(k)) invalid(`order check order has unknown field ${k}`);
    const hasAmt = o.amount_amount !== undefined && o.amount_amount !== null;
    const hasCur = o.amount_currency !== undefined && o.amount_currency !== null;
    if (hasAmt !== hasCur) invalid("order check amount_amount and amount_currency must be given together");
    if (hasAmt) {
      if (typeof o.amount_amount !== "string" || o.amount_amount.trim().length > 64) invalid("order check amount_amount must be a bounded string");
      if (typeof o.amount_currency !== "string") invalid("order check amount_currency must be a string");
    }
    const rawTracking = optString(o.tracking_number, "tracking_number");
    const trackingNumber = rawTracking !== null ? typedRef(rawTracking, "tracking_number") : null;
    if (rawTracking !== null && !trackingNumber) invalid("tracking_number must not be empty");
    order = {
      order_ref: exactRef(o.order_ref, "order_ref"),
      status: o.status === undefined || o.status === null ? null : validateEnum(o.status, ORDER_STATUSES, "status"),
      carrier: optString(o.carrier, "carrier") !== null ? guardFreeText(o.carrier, "carrier", 500) : null,
      tracking_number: trackingNumber,
      tracking_link: optString(o.tracking_link, "tracking_link") !== null ? validateOrderUrl(o.tracking_link, "tracking_link") : null,
      delivery_estimate: optString(o.delivery_estimate, "delivery_estimate") !== null ? validateDate(o.delivery_estimate, "delivery_estimate") : null,
      delivery_estimate_text: optString(o.delivery_estimate_text, "delivery_estimate_text") !== null ? guardFreeText(o.delivery_estimate_text, "delivery_estimate_text", 500) : null,
      return_deadline: optString(o.return_deadline, "return_deadline") !== null ? validateDate(o.return_deadline, "return_deadline") : null,
      amount: hasAmt ? (() => { const currency = validateCurrency(o.amount_currency, "amount_currency"); return { amount: validateExponentMoney(o.amount_amount, currency, "amount_amount"), currency }; })() : null,
      retailer: optString(o.retailer, "retailer") !== null ? guardFreeText(validateName(o.retailer, "retailer"), "retailer", 500) : null,
      items: null, links: null,
    };
    if (o.items !== undefined && o.items !== null) {
      if (!Array.isArray(o.items)) invalid("order check items must be an array");
      order.items = o.items.map((it) => {
        if (!it || typeof it !== "object" || Array.isArray(it)) invalid("order check item must be an object");
        for (const k of Object.keys(it)) if (!["text", "status"].includes(k)) invalid(`order check item has unknown field ${k}`);
        if (typeof it.text !== "string" || !it.text.trim()) invalid("order check item text must be a non-empty string");
        return { text: guardFreeText(it.text, "item text"), status: it.status === undefined || it.status === null ? null : validateEnum(it.status, ORDER_STATUSES, "item status") };
      });
    }
    if (o.links !== undefined && o.links !== null) {
      if (!Array.isArray(o.links)) invalid("order check links must be an array");
      order.links = o.links.map((l) => {
        if (!l || typeof l !== "object" || Array.isArray(l)) invalid("order check link must be an object");
        for (const k of Object.keys(l)) if (!["kind", "url"].includes(k)) invalid(`order check link has unknown field ${k}`);
        return { kind: validateEnum(l.kind, ORDER_LINK_KINDS, "link kind"), url: validateOrderUrl(l.url, "link url"), source: "provider" };
      });
    }
  }
  return { checkedAt, outcome: doc.outcome, source, order };
}
function deriveStatusFromItems(items) {
  if (!items || !items.length) return null;
  const statuses = items.map((i) => i.status).filter(Boolean);
  if (!statuses.length || statuses.length !== items.length && !statuses.some((s) => ["shipped", "delivered", "partially_shipped", "partially_delivered"].includes(s))) return null;
  if (statuses.length === items.length && statuses.every((s) => s === "delivered")) return "delivered";
  if (statuses.length === items.length && statuses.every((s) => s === "shipped")) return "shipped";
  if (statuses.some((s) => s === "delivered" || s === "partially_delivered")) return "partially_delivered";
  if (statuses.some((s) => ["shipped", "partially_shipped"].includes(s))) return "partially_shipped";
  return null;
}
function buildOrderNotificationView(db, row) {
  let payload = null;
  try { payload = JSON.parse(row.payload); } catch { payload = null; }
  return { id: row.id, order_id: row.order_id, kind: row.kind, status: row.status, dedupe_key: row.dedupe_key, payload, created_at: row.created_at, delivered_at: row.delivered_at ?? null };
}
function notificationKey(kind, order) {
  return `${kind}|${order.status}|${order.delivery_estimate ?? ""}|${order.return_deadline ?? ""}`;
}
function maybeNotify(ctx, { before, after, checkedAt }) {
  const db = ctx.db;
  const kinds = [];
  const shippedStates = ["shipped", "partially_shipped"];
  const isTerminal = ["delivered", "cancelled"].includes(after.status);
  if (!shippedStates.includes(before.status) && shippedStates.includes(after.status)) kinds.push("shipped");
  if (!isTerminal && before.delivery_estimate !== after.delivery_estimate && after.delivery_estimate) kinds.push("estimate_moved");
  if (before.status !== "delivered" && after.status === "delivered") kinds.push("delivered");
  if (before.status !== "cancelled" && after.status === "cancelled") kinds.push("cancelled");
  if ((before.return_deadline ?? null) !== (after.return_deadline ?? null) && after.return_deadline) kinds.push("return_deadline_changed");
  let created = null;
  const view = buildOrderView(db, after, checkedAt);
  const what = derivedItemsText(db, after) ?? view.item_title ?? "your order";
  for (const kind of kinds) {
    const key = notificationKey(kind, after);
    const pendingSame = db.prepare("SELECT id FROM order_notifications WHERE order_id=? AND dedupe_key=? AND status IN ('pending','undelivered')").get(after.id, key);
    if (pendingSame) continue;
    db.prepare("UPDATE order_notifications SET status='superseded' WHERE order_id=? AND kind=? AND status IN ('pending','undelivered')").run(after.id, kind);
    const head = kind === "shipped" ? "Order shipped" : kind === "delivered" ? "Order delivered" : kind === "cancelled" ? "Order cancelled"
      : kind === "return_deadline_changed" ? "Return deadline changed"
      : (before.delivery_estimate && after.delivery_estimate > before.delivery_estimate ? "Delivery delayed" : "Delivery estimate moved");
    const lines = [`${head}: ${what} from ${after.retailer}${after.order_ref ? ` (order ${after.order_ref})` : ""}`];
    if (kind === "estimate_moved") lines.push(`Delivery estimate: ${before.delivery_estimate ?? "not available"} -> ${after.delivery_estimate}`);
    else if (after.delivery_estimate) lines.push(`Delivery estimate: ${after.delivery_estimate}`);
    if (kind === "return_deadline_changed") lines.push(`Return deadline: ${before.return_deadline ?? "not available"} -> ${after.return_deadline}`);
    if (after.tracking_link) lines.push(`Tracking: ${after.tracking_link}`);
    const payload = {
      kind, order_id: after.id, item_title: view.item_title, retailer: after.retailer,
      order_ref: after.order_ref ?? null, destination: after.notification_destination ?? null,
      checked_at: checkedAt, status: after.status, delivery_estimate: after.delivery_estimate ?? null,
      text: lines.join("\n"),
    };
    const id = ctx.idgen();
    db.prepare("INSERT INTO order_notifications(id,order_id,kind,dedupe_key,status,payload,created_at,delivered_at) VALUES (?,?,?,?, 'pending', ?,?,NULL)")
      .run(id, after.id, kind, key, JSON.stringify(payload), ctx.now());
    created = db.prepare("SELECT * FROM order_notifications WHERE id=?").get(id);
  }
  return created;
}
export function orderRecordCheck(ctx, { positionals, flags }) {
  const hasInput = flags.input !== undefined; const hasJson = flags["input-json"] !== undefined;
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
  const doc = parseOrderCheckDocument(text);
  const now = ctx.now();
  const resolved = resolveOrderRef(ctx.db, positionals[0], { now });
  const checkedAt = doc.checkedAt ?? now;
  const scheduled = Boolean(flags.scheduled);
  let changes = []; let notificationRow = null; let reminderRescheduled = false; let reminderCancelled = false;
  txn(ctx.db, () => {
    const row = getOrderRow(ctx.db, resolved.id);
    if (!row) throw new CliError("not_found", `order not found: ${positionals[0]}`);
    if (doc.checkedAt !== null) {
      if (doc.checkedAt > now) invalid("checked_at must not be after now");
      if (row.last_checked_at && doc.checkedAt < row.last_checked_at) invalid("checked_at must not be before the last recorded check");
    }
    const before = { status: row.status, delivery_estimate: row.delivery_estimate ?? null, return_deadline: row.return_deadline ?? null };
    const o = doc.order;
    if (doc.outcome === "ok") {
      // Identifier binding before any write.
      if (row.order_ref) {
        if (!o.order_ref || o.order_ref !== row.order_ref) invalid("order check order_ref does not match the stored order reference");
      } else if (row.tracking_number) {
        if (!o.tracking_number || o.tracking_number !== row.tracking_number) invalid("order check tracking_number does not match the stored tracking number");
      }
      if (!row.order_ref && o.order_ref) {
        const other = findProviderRefOrder(ctx.db, row.provider, o.order_ref);
        if (other && other.id !== row.id) collisionError(other);
      }
      // Tracking dedupe is enforced on the effective row in updateOrder,
      // so a deadline/status change that reopens this order is rechecked
      // even when retailer/tracking themselves do not change.
    }
    const patch = { last_checked_at: checkedAt, last_check_outcome: doc.outcome, last_check_source: doc.source };
    if (row.poll_enabled) patch.next_poll_at = addMs(checkedAt, ORDER_POLL_INTERVAL_MS);
    if (doc.outcome === "ok") {
      const terminal = ["delivered", "cancelled"].includes(row.status);
      let nextStatus = o.status ?? deriveStatusFromItems(o.items);
      if (terminal) nextStatus = null;
      if (nextStatus && nextStatus !== row.status) {
        setOrderStatus(patch, row, nextStatus, checkedAt);
        changes.push({ field: "status", from: row.status, to: nextStatus });
      }
      if (o.order_ref && !row.order_ref) patch.order_ref = o.order_ref;
      if (o.carrier) patch.carrier = o.carrier;
      if (o.tracking_number) patch.tracking_number = o.tracking_number;
      if (o.tracking_link) patch.tracking_link = o.tracking_link;
      if (o.retailer) { patch.retailer = o.retailer; patch.retailer_ci = nameCi(o.retailer); }
      if (o.amount) { patch.amount_paid = o.amount.amount; patch.amount_currency = o.amount.currency; }
      if (o.delivery_estimate || o.delivery_estimate_text) {
        if (o.delivery_estimate && o.delivery_estimate !== row.delivery_estimate) {
          changes.push({ field: "delivery_estimate", from: row.delivery_estimate ?? null, to: o.delivery_estimate });
          if (!o.delivery_estimate_text) patch.delivery_estimate_text = null;
        }
        if (o.delivery_estimate) patch.delivery_estimate = o.delivery_estimate;
        if (o.delivery_estimate_text) patch.delivery_estimate_text = o.delivery_estimate_text;
        patch.estimate_source = doc.source; patch.estimate_checked_at = checkedAt;
      }
      if (o.return_deadline && o.return_deadline !== row.return_deadline) {
        patch.return_deadline = o.return_deadline; patch.return_deadline_source = "provider";
        changes.push({ field: "return_deadline", from: row.return_deadline ?? null, to: o.return_deadline, origin: "provider" });
      }
    }
    updateOrder(ctx.db, row.id, patch, now);
    if (doc.outcome === "ok") {
      if (o.items) { setOrderItems(ctx, row.id, o.items, now); updateOrder(ctx.db, row.id, { items_text: null }, now); }
      if (o.links) mergeOrderLinks(ctx, row.id, o.links, now);
    }
    let after = getOrderRow(ctx.db, row.id);
    if (after.status === "cancelled" && before.status !== "cancelled") {
      if (cancelPendingReminder(ctx.db, row.id, now)) reminderCancelled = true;
    } else if (doc.outcome === "ok" && o.return_deadline && o.return_deadline !== before.return_deadline && after.status !== "cancelled" && !after.disposition) {
      reminderRescheduled = rescheduleReminderForDeadline(ctx.db, after, after.return_deadline, now).rescheduled;
    }
    if (scheduled && after.poll_enabled && doc.outcome === "ok") {
      notificationRow = maybeNotify(ctx, { before, after, checkedAt });
    }
    const stopReason = applyPollStopRules(ctx.db, getOrderRow(ctx.db, row.id), now);
    if (stopReason) {
      for (const n of ctx.db.prepare("SELECT * FROM order_notifications WHERE order_id=? AND status IN ('pending','undelivered')").all(row.id)) {
        if (!notificationEligible(ctx.db, n)) {
          ctx.db.prepare("UPDATE order_notifications SET status='superseded' WHERE id=?").run(n.id);
        }
      }
      if (notificationRow && !notificationEligible(ctx.db, notificationRow)) notificationRow = null;
    }
  });
  const fresh = getOrderRow(ctx.db, resolved.id);
  return {
    data: {
      order: buildOrderView(ctx.db, fresh, now),
      check: { checked_at: fresh.last_checked_at, outcome: fresh.last_check_outcome, source: fresh.last_check_source, trigger: scheduled ? "scheduled" : "on_demand" },
      changes, notification: notificationRow ? buildOrderNotificationView(ctx.db, notificationRow) : null,
      reminder_rescheduled: reminderRescheduled, reminder_cancelled: reminderCancelled,
    },
  };
}
export function orderStartPolling(ctx, { positionals, flags }) {
  const now = ctx.now();
  const resolved = resolveOrderRef(ctx.db, positionals[0], { now });
  txn(ctx.db, () => {
    const row = getOrderRow(ctx.db, resolved.id);
    if (!row) throw new CliError("not_found", `order not found: ${positionals[0]}`);
    if (["delivered", "cancelled"].includes(row.status) || row.disposition) invalid("cannot start polling for a delivered, cancelled, returned or kept order");
    const patch = { poll_enabled: 1, poll_enabled_at: now, next_poll_at: now, poll_stop_reason: null };
    if (flags.destination !== undefined) patch.notification_destination = guardFreeText(flags.destination, "destination", 500);
    if (!row.poll_enabled || (patch.notification_destination !== undefined && patch.notification_destination !== row.notification_destination)) {
      supersedePendingNotifications(ctx.db, row.id);
    }
    updateOrder(ctx.db, row.id, patch, now);
  });
  return { data: { order: buildOrderView(ctx.db, getOrderRow(ctx.db, resolved.id), now) } };
}
export function orderStopPolling(ctx, { positionals }) {
  const now = ctx.now();
  const resolved = resolveOrderRef(ctx.db, positionals[0], { now });
  let changed = false;
  txn(ctx.db, () => {
    const row = getOrderRow(ctx.db, resolved.id);
    if (!row) throw new CliError("not_found", `order not found: ${positionals[0]}`);
    if (row.poll_enabled) changed = true;
    updateOrder(ctx.db, row.id, { poll_enabled: 0, poll_stop_reason: "user", next_poll_at: null }, now);
    supersedePendingNotifications(ctx.db, row.id);
  });
  return { data: { order: buildOrderView(ctx.db, getOrderRow(ctx.db, resolved.id), now), changed } };
}
export function orderDue(ctx) {
  const now = ctx.now();
  const stopped = [];
  const due = txn(ctx.db, () => {
    for (const r of ctx.db.prepare("SELECT * FROM orders WHERE poll_enabled=1").all()) {
      if (applyPollStopRules(ctx.db, r, now)) stopped.push(r.id);
    }
    return ctx.db.prepare("SELECT * FROM orders WHERE poll_enabled=1 AND next_poll_at IS NOT NULL AND next_poll_at<=? ORDER BY next_poll_at, created_at, id").all(now);
  });
  const remindersDue = ctx.db.prepare(`SELECT r.* FROM order_reminders r JOIN orders o ON o.id=r.order_id
    WHERE r.status='pending' AND r.fire_at<=? AND o.status<>'cancelled' AND o.disposition IS NULL ORDER BY r.fire_at, r.id`).all(now);
  return {
    data: {
      due: due.map((r) => buildOrderView(ctx.db, getOrderRow(ctx.db, r.id), now)),
      stopped, reminders_due: remindersDue.map((r) => buildReminderView(ctx.db, r)),
    },
  };
}
function notificationEligible(db, n) {
  const o = getOrderRow(db, n.order_id);
  if (!o || o.disposition) return false;
  let payload; try { payload = JSON.parse(n.payload); } catch { return false; }
  if (!payload || (payload.destination ?? null) !== (o.notification_destination ?? null)) return false;
  const deadlineNotice = n.kind === "return_deadline_changed";
  if (deadlineNotice && (!o.return_deadline || n.dedupe_key !== notificationKey(n.kind, { ...payload, return_deadline: o.return_deadline }))) return false;
  if (n.kind === "shipped" && !["shipped", "partially_shipped"].includes(o.status)) return false;
  if (n.kind === "estimate_moved" && (!o.delivery_estimate || payload.delivery_estimate !== o.delivery_estimate)) return false;
  const terminal = deadlineNotice ? payload.status : n.kind;
  if (terminal === "delivered" || terminal === "cancelled") {
    // Both the terminal notice and an accompanying deadline came from the
    // last opted-in check, before it automatically stopped polling.
    const terminalAt = terminal === "delivered" ? o.delivered_at : o.cancelled_at;
    return o.status === terminal && o.poll_stop_reason === terminal && terminalAt != null && terminalAt === payload.checked_at;
  }
  return Boolean(o.poll_enabled);
}
export function orderNotifications(ctx, { flags }) {
  const status = flags.status !== undefined ? validateEnum(flags.status, [...ORDER_NOTIFICATION_STATUSES, "all"], "status") : undefined;
  let rows = ctx.db.prepare("SELECT * FROM order_notifications ORDER BY created_at, id").all();
  if (flags.order !== undefined) {
    const o = resolveOrderRef(ctx.db, flags.order, { now: ctx.now() });
    rows = rows.filter((r) => r.order_id === o.id);
  }
  if (status === undefined) rows = rows.filter((r) => ["pending", "undelivered"].includes(r.status) && notificationEligible(ctx.db, r));
  else if (status !== "all") rows = rows.filter((r) => r.status === status);
  return { data: { notifications: rows.map((r) => buildOrderNotificationView(ctx.db, r)) } };
}
function resolveOrderNotification(db, ref) {
  const s = String(ref ?? "");
  const row = db.prepare("SELECT * FROM order_notifications WHERE id=?").get(s.toUpperCase()) || db.prepare("SELECT * FROM order_notifications WHERE id=?").get(s);
  if (!row) throw new CliError("not_found", `notification not found: ${ref}`);
  return row;
}
export function orderConfirmDelivery(ctx, { positionals }) {
  const resolved = resolveOrderNotification(ctx.db, positionals[0]);
  let changed = false; let stale = false;
  txn(ctx.db, () => {
    const n = ctx.db.prepare("SELECT * FROM order_notifications WHERE id=?").get(resolved.id);
    if (!n) throw new CliError("not_found", `notification not found: ${positionals[0]}`);
    if (n.status === "delivered") return;
    if (!["pending", "undelivered"].includes(n.status)) invalid(`notification is ${n.status} and cannot be confirmed`);
    if (!notificationEligible(ctx.db, n)) {
      ctx.db.prepare("UPDATE order_notifications SET status='superseded' WHERE id=?").run(n.id);
      stale = true; return;
    }
    ctx.db.prepare("UPDATE order_notifications SET status='delivered', delivered_at=? WHERE id=?").run(ctx.now(), n.id);
    changed = true;
  });
  if (stale) invalid("notification is stale (order changed since it was queued) and cannot be confirmed; it has been superseded");
  return { data: { notification: buildOrderNotificationView(ctx.db, ctx.db.prepare("SELECT * FROM order_notifications WHERE id=?").get(resolved.id)), changed } };
}
export function orderFailDelivery(ctx, { positionals }) {
  const resolved = resolveOrderNotification(ctx.db, positionals[0]);
  let changed = false; let stale = false;
  txn(ctx.db, () => {
    const n = ctx.db.prepare("SELECT * FROM order_notifications WHERE id=?").get(resolved.id);
    if (!n) throw new CliError("not_found", `notification not found: ${positionals[0]}`);
    if (!["pending", "undelivered"].includes(n.status)) invalid(`notification is ${n.status} and cannot be marked undelivered`);
    if (!notificationEligible(ctx.db, n)) {
      ctx.db.prepare("UPDATE order_notifications SET status='superseded' WHERE id=?").run(n.id);
      stale = true; return;
    }
    if (n.status === "pending") { ctx.db.prepare("UPDATE order_notifications SET status='undelivered' WHERE id=?").run(n.id); changed = true; }
  });
  if (stale) invalid("notification is stale (order changed since it was queued) and cannot be marked undelivered; it has been superseded");
  return { data: { notification: buildOrderNotificationView(ctx.db, ctx.db.prepare("SELECT * FROM order_notifications WHERE id=?").get(resolved.id)), changed } };
}

// --- U4: reminders (request-only) ---

function resolveReminder(db, ref) {
  const s = String(ref ?? "");
  const row = db.prepare("SELECT * FROM order_reminders WHERE id=?").get(s.toUpperCase()) || db.prepare("SELECT * FROM order_reminders WHERE id=?").get(s);
  if (!row) throw new CliError("not_found", `reminder not found: ${ref}`);
  return row;
}
export function orderReminderAdd(ctx, { positionals, flags }) {
  const now = ctx.now();
  const resolved = resolveOrderRef(ctx.db, positionals[0], { now });
  if (flags["offset-days"] !== undefined && flags.at !== undefined) invalid("--offset-days and --at cannot be combined");
  const destination = flags.destination !== undefined ? guardFreeText(flags.destination, "destination", 500) : null;
  if (!destination) invalid("reminder-add requires --destination (the requesting conversation)");
  let reminderId = null;
  txn(ctx.db, () => {
    const row = getOrderRow(ctx.db, resolved.id);
    if (!row) throw new CliError("not_found", `order not found: ${positionals[0]}`);
    if (row.status === "cancelled" || row.disposition) invalid("cannot add a reminder for a cancelled, returned or kept order");
    const existing = ctx.db.prepare("SELECT * FROM order_reminders WHERE order_id=? AND status IN ('pending','claimed') ORDER BY created_at, id LIMIT 1").get(row.id) ?? null;
    if (existing) invalid(`order already has a ${existing.status} reminder ${existing.id}`, { reminder_id: existing.id });
    let mode; let offsetDays = null; let fireAt;
    if (flags.at !== undefined) {
      mode = "explicit"; fireAt = validateOrderTimestamp(flags.at, "at");
      if (fireAt < now) invalid("--at must not be in the past");
    } else {
      mode = "offset";
      offsetDays = flags["offset-days"] !== undefined ? validateNonNegativeInt(flags["offset-days"], "offset-days") : 3;
      if (offsetDays > MAX_REMINDER_OFFSET_DAYS) invalid(`offset-days must be at most ${MAX_REMINDER_OFFSET_DAYS}`);
      if (!row.return_deadline) invalid("an offset reminder needs a known return deadline; set one with order edit --return-deadline or use --at");
      fireAt = reminderFireAt(row.return_deadline, offsetDays);
      if (fireAt < now) fireAt = now;
    }
    reminderId = ctx.idgen();
    // The single reminder insert in the codebase (request-only).
    ctx.db.prepare("INSERT INTO order_reminders(id,order_id,mode,offset_days,fire_at,destination,status,claimed_at,sent_at,created_at,updated_at) VALUES (?,?,?,?,?,?,'pending',NULL,NULL,?,?)")
      .run(reminderId, row.id, mode, offsetDays, fireAt, destination, now, now);
  });
  const reminder = ctx.db.prepare("SELECT * FROM order_reminders WHERE id=?").get(reminderId);
  return {
    data: {
      reminder: buildReminderView(ctx.db, reminder),
      schedule: { name: `openclaw-shopping return reminder ${reminderId}`, fire_at: reminder.fire_at, destination: reminder.destination },
    },
  };
}
export function orderReminderList(ctx, { flags }) {
  const status = flags.status !== undefined ? validateEnum(flags.status, ["pending", "claimed", "sent", "cancelled", "all"], "status") : "pending";
  let rows = ctx.db.prepare("SELECT * FROM order_reminders ORDER BY fire_at, id").all();
  if (flags.order !== undefined) {
    const o = resolveOrderRef(ctx.db, flags.order, { now: ctx.now() });
    rows = rows.filter((r) => r.order_id === o.id);
  }
  if (status !== "all") rows = rows.filter((r) => r.status === status);
  return { data: { reminders: rows.map((r) => buildReminderView(ctx.db, r)) } };
}
export function orderReminderShow(ctx, { positionals }) {
  return { data: { reminder: buildReminderView(ctx.db, resolveReminder(ctx.db, positionals[0])) } };
}
export function orderReminderCancel(ctx, { positionals }) {
  const now = ctx.now();
  const resolved = resolveReminder(ctx.db, positionals[0]);
  let changed = false;
  txn(ctx.db, () => {
    const r = ctx.db.prepare("SELECT * FROM order_reminders WHERE id=?").get(resolved.id);
    if (!r) throw new CliError("not_found", `reminder not found: ${positionals[0]}`);
    if (r.status === "pending") { ctx.db.prepare("UPDATE order_reminders SET status='cancelled', updated_at=? WHERE id=?").run(now, r.id); changed = true; }
    else if (r.status !== "cancelled") invalid(`reminder is ${r.status} and cannot be cancelled`);
  });
  const row = ctx.db.prepare("SELECT * FROM order_reminders WHERE id=?").get(resolved.id);
  return { data: { reminder: buildReminderView(ctx.db, row), changed, schedule: { name: `openclaw-shopping return reminder ${row.id}` } } };
}
export function orderReminderClaim(ctx, { positionals }) {
  const now = ctx.now();
  const resolved = resolveReminder(ctx.db, positionals[0]);
  let claimed = false; let reason = null;
  txn(ctx.db, () => {
    const r = ctx.db.prepare("SELECT * FROM order_reminders WHERE id=?").get(resolved.id);
    if (!r) throw new CliError("not_found", `reminder not found: ${positionals[0]}`);
    if (r.status !== "pending") { reason = `reminder is ${r.status}`; return; }
    if (r.fire_at > now) { reason = "reminder is not due yet"; return; }
    const o = getOrderRow(ctx.db, r.order_id);
    if (!o || o.status === "cancelled" || o.disposition) { reason = "order is no longer eligible"; return; }
    ctx.db.prepare("UPDATE order_reminders SET status='claimed', claimed_at=?, updated_at=? WHERE id=?").run(now, now, r.id);
    claimed = true;
  });
  const row = ctx.db.prepare("SELECT * FROM order_reminders WHERE id=?").get(resolved.id);
  const view = buildReminderView(ctx.db, row);
  return { data: claimed ? { claimed: true, reminder: view, text: view.text, destination: view.destination, idempotency_key: row.id } : { claimed: false, reason, reminder: view } };
}
export function orderReminderSent(ctx, { positionals }) {
  const now = ctx.now();
  const resolved = resolveReminder(ctx.db, positionals[0]);
  let changed = false;
  txn(ctx.db, () => {
    const r = ctx.db.prepare("SELECT * FROM order_reminders WHERE id=?").get(resolved.id);
    if (!r) throw new CliError("not_found", `reminder not found: ${positionals[0]}`);
    if (r.status === "sent") return;
    if (r.status !== "claimed") invalid(`reminder is ${r.status} and cannot be marked sent (claim it first)`);
    ctx.db.prepare("UPDATE order_reminders SET status='sent', sent_at=?, updated_at=? WHERE id=?").run(now, now, r.id);
    changed = true;
  });
  return { data: { reminder: buildReminderView(ctx.db, ctx.db.prepare("SELECT * FROM order_reminders WHERE id=?").get(resolved.id)), changed } };
}
export function orderReminderReclaim(ctx, { positionals }) {
  const now = ctx.now();
  const resolved = resolveReminder(ctx.db, positionals[0]);
  let changed = false;
  txn(ctx.db, () => {
    const r = ctx.db.prepare("SELECT * FROM order_reminders WHERE id=?").get(resolved.id);
    if (!r) throw new CliError("not_found", `reminder not found: ${positionals[0]}`);
    if (r.status !== "claimed") invalid(`reminder is ${r.status} and cannot be reclaimed`);
    if (!r.claimed_at || Date.parse(now) <= Date.parse(r.claimed_at) + ORDER_POLL_INTERVAL_MS) invalid("reminder claim is not stale yet; reclaim only after one tick cadence when no send landed");
    const existingPending = pendingReminderRow(ctx.db, r.order_id);
    if (existingPending) invalid(`order already has a pending reminder ${existingPending.id}`, { reminder_id: existingPending.id });
    const o = getOrderRow(ctx.db, r.order_id);
    if (!o || o.status === "cancelled" || o.disposition) invalid("cannot reclaim reminder: order is no longer eligible");
    let nextFireAt = r.fire_at;
    if (r.mode === "offset") {
      if (!o.return_deadline) invalid("cannot reclaim an offset reminder after the return deadline was cleared");
      nextFireAt = reminderFireAt(o.return_deadline, r.offset_days);
      if (nextFireAt < now) nextFireAt = now;
    }
    ctx.db.prepare("UPDATE order_reminders SET status='pending', claimed_at=NULL, fire_at=?, updated_at=? WHERE id=?").run(nextFireAt, now, r.id);
    changed = true;
  });
  return { data: { reminder: buildReminderView(ctx.db, ctx.db.prepare("SELECT * FROM order_reminders WHERE id=?").get(resolved.id)), changed } };
}
