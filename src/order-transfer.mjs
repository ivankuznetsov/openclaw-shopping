import { isUlid } from "./ids.mjs";
import { exponentMinorText, validateExponentMoney } from "./money.mjs";
import {
  MAX_REMINDER_OFFSET_DAYS, ORDER_CHECK_OUTCOMES, ORDER_DISPOSITIONS, ORDER_LINK_KINDS,
  ORDER_LINK_SOURCES, ORDER_NOTIFICATION_KINDS, ORDER_NOTIFICATION_STATUSES,
  ORDER_POLL_STOP_REASONS, ORDER_SOURCES, ORDER_STATUSES, REMINDER_MODES, REMINDER_STATUSES,
  canonicalOrderTimestamp, isOrderInHistory, validateOrderDateExact, validateOrderUrl,
} from "./order-records.mjs";
import { purchaseText } from "./purchase-records.mjs";
import { invalid, nameCi, validateCurrency } from "./validate.mjs";

export const ORDER_TABLES = ["orders", "order_items", "order_links", "order_notifications", "order_reminders"];

export function orderStorageForm(db, row) {
  return {
    id: row.id, item_id: row.item_id ?? null, order_reference_id: row.order_reference_id ?? null,
    source: row.source, provider: row.provider, retailer: row.retailer,
    order_ref: row.order_ref ?? null, carrier: row.carrier ?? null,
    tracking_number: row.tracking_number ?? null, tracking_link: row.tracking_link ?? null,
    items_text: row.items_text ?? null, ordered_at: row.ordered_at ?? null,
    status: row.status, disposition: row.disposition ?? null, disposition_at: row.disposition_at ?? null,
    delivery_estimate: row.delivery_estimate ?? null, delivery_estimate_text: row.delivery_estimate_text ?? null,
    estimate_source: row.estimate_source ?? null, estimate_checked_at: row.estimate_checked_at ?? null,
    return_deadline: row.return_deadline ?? null, return_deadline_source: row.return_deadline_source ?? null,
    amount_paid: row.amount_paid ? { amount: row.amount_paid, currency: row.amount_currency } : null,
    poll_enabled: Boolean(row.poll_enabled), poll_enabled_at: row.poll_enabled_at ?? null,
    next_poll_at: row.next_poll_at ?? null, last_checked_at: row.last_checked_at ?? null,
    last_check_outcome: row.last_check_outcome ?? null, last_check_source: row.last_check_source ?? null,
    poll_stop_reason: row.poll_stop_reason ?? null, notification_destination: row.notification_destination ?? null,
    delivered_at: row.delivered_at ?? null, cancelled_at: row.cancelled_at ?? null,
    created_at: row.created_at, updated_at: row.updated_at,
    items: db.prepare("SELECT id,text,status,position,created_at,updated_at FROM order_items WHERE order_id=? ORDER BY position").all(row.id),
    links: db.prepare("SELECT id,kind,url,source,position,created_at,updated_at FROM order_links WHERE order_id=? ORDER BY position, id").all(row.id),
  };
}
export function exportOrders(db, data) {
  data.orders = db.prepare("SELECT * FROM orders ORDER BY created_at, id").all().map((r) => orderStorageForm(db, r));
  data.order_notifications = db.prepare("SELECT * FROM order_notifications ORDER BY created_at, id").all();
  data.order_reminders = db.prepare("SELECT * FROM order_reminders ORDER BY created_at, id").all();
}
export function orderCollectionCounts(data) {
  const orders = data.orders ?? [];
  return {
    orders: orders.length,
    order_items: orders.reduce((n, o) => n + (o.items?.length ?? 0), 0),
    order_links: orders.reduce((n, o) => n + (o.links?.length ?? 0), 0),
    order_notifications: (data.order_notifications ?? []).length,
    order_reminders: (data.order_reminders ?? []).length,
  };
}
const ORDER_KEYS = ["id", "item_id", "order_reference_id", "source", "provider", "retailer", "order_ref", "carrier", "tracking_number", "tracking_link", "items_text", "ordered_at", "status", "disposition", "disposition_at", "delivery_estimate", "delivery_estimate_text", "estimate_source", "estimate_checked_at", "return_deadline", "return_deadline_source", "amount_paid", "poll_enabled", "poll_enabled_at", "next_poll_at", "last_checked_at", "last_check_outcome", "last_check_source", "poll_stop_reason", "notification_destination", "delivered_at", "cancelled_at", "created_at", "updated_at", "items", "links"];
const TS_FIELDS = ["ordered_at", "disposition_at", "estimate_checked_at", "poll_enabled_at", "next_poll_at", "last_checked_at", "delivered_at", "cancelled_at", "created_at", "updated_at"];
function plain(v) { return v !== null && typeof v === "object" && !Array.isArray(v); }
function arr(v, field) { if (!Array.isArray(v)) invalid(`orders.${field} must be an array`); return v; }
function ts(row, field, required = false) {
  if (row[field] === null || row[field] === undefined) { if (required) invalid(`orders.${field} is required`); row[field] = null; return; }
  const c = canonicalOrderTimestamp(row[field]);
  if (!c) invalid(`orders.${field} must be an ISO instant`);
  row[field] = c;
}
function optText(row, field, { guard = false, max = 5000, trimmed = false } = {}) {
  const v = row[field];
  if (v === null || v === undefined) { row[field] = null; return; }
  if (typeof v !== "string") invalid(`orders.${field} must be a string or null`);
  if (!v.trim() || v.length > max || /[\x00-\x1f\x7f]/.test(v)) invalid(`orders.${field} must be bounded non-empty text`);
  if (trimmed && v !== v.trim()) invalid(`orders.${field} must not have surrounding whitespace`);
  if (guard) purchaseText(v, `orders.${field}`, max);
}
function enumOrNull(row, field, values) {
  if (row[field] === null || row[field] === undefined) { row[field] = null; return; }
  if (!values.includes(row[field])) invalid(`orders.${field} is not a valid value`);
}
export function validateOrderDocument(data, exportedAt) {
  for (const t of ["order_items", "order_links"]) if (data[t] !== undefined) invalid("order children must be nested in their order");
  data.orders ??= []; data.order_notifications ??= []; data.order_reminders ??= [];
  const itemIds = new Set((data.items ?? []).map((r) => r.id));
  const refIds = new Set((data.order_references ?? []).map((r) => r.id));
  const refNow = canonicalOrderTimestamp(exportedAt) ?? "1970-01-01T00:00:00.000Z";
  const orderIds = new Set(); const childIds = new Set();
  const providerKeys = new Set(); const trackingKeys = new Set(); const refOwners = new Set();
  for (const o of arr(data.orders, "orders")) {
    if (!plain(o)) invalid("orders row must be an object");
    for (const k of Object.keys(o)) if (!ORDER_KEYS.includes(k)) invalid(`orders row has unknown field ${k}`);
    if (!isUlid(o.id)) invalid("orders.id must be a ULID");
    if (orderIds.has(o.id)) invalid(`duplicate orders id ${o.id}`); orderIds.add(o.id);
    if (o.item_id !== null && o.item_id !== undefined) {
      if (!isUlid(o.item_id) || !itemIds.has(o.item_id)) invalid("orders.item_id references an item absent from the document");
    } else o.item_id = null;
    if (o.order_reference_id !== null && o.order_reference_id !== undefined) {
      if (!isUlid(o.order_reference_id) || !refIds.has(o.order_reference_id)) invalid("orders.order_reference_id references an order reference absent from the document");
      if (refOwners.has(o.order_reference_id)) invalid("two orders point at one order reference");
      refOwners.add(o.order_reference_id);
    } else o.order_reference_id = null;
    if (!ORDER_SOURCES.includes(o.source)) invalid("orders.source is not a valid value");
    if (typeof o.provider !== "string" || !o.provider.trim() || o.provider !== o.provider.trim() || o.provider.length > 500 || /[\x00-\x1f\x7f]/.test(o.provider)) {
      invalid("orders.provider must be bounded non-empty text");
    }
    if (typeof o.retailer !== "string" || !o.retailer.trim()) invalid("orders.retailer must be a non-empty string");
    purchaseText(o.retailer, "orders.retailer", 500);
    if (!ORDER_STATUSES.includes(o.status)) invalid("orders.status is not a valid value");
    enumOrNull(o, "disposition", ORDER_DISPOSITIONS);
    enumOrNull(o, "return_deadline_source", ["provider", "user"]);
    enumOrNull(o, "last_check_outcome", ORDER_CHECK_OUTCOMES);
    enumOrNull(o, "poll_stop_reason", ORDER_POLL_STOP_REASONS);
    for (const f of TS_FIELDS) ts(o, f, f === "created_at" || f === "updated_at");
    if (o.status !== "delivered" && o.delivered_at !== null) invalid("orders.delivered_at is only valid when status is delivered");
    if (o.status !== "cancelled" && o.cancelled_at !== null) invalid("orders.cancelled_at is only valid when status is cancelled");
    if (o.disposition === null && o.disposition_at !== null) invalid("orders.disposition_at requires disposition");
    if (o.last_check_outcome !== null && o.last_checked_at === null) invalid("orders.last_check_outcome requires last_checked_at");
    for (const f of ["delivery_estimate", "return_deadline"]) {
      if (o[f] === null || o[f] === undefined) o[f] = null;
      else validateOrderDateExact(o[f], `orders.${f}`);
    }
    if (o.return_deadline === null && o.return_deadline_source !== null) invalid("orders.return_deadline_source requires return_deadline");
    optText(o, "order_ref", { max: 500 }); optText(o, "tracking_number", { max: 500, trimmed: true });
    optText(o, "carrier", { guard: true, max: 500 });
    optText(o, "items_text", { guard: true });
    optText(o, "delivery_estimate_text", { guard: true, max: 500 });
    optText(o, "estimate_source", { guard: true, max: 200 }); optText(o, "last_check_source", { guard: true, max: 200 }); optText(o, "notification_destination", { guard: true, max: 500 });
    if (o.tracking_link !== null && o.tracking_link !== undefined) validateOrderUrl(o.tracking_link, "orders.tracking_link"); else o.tracking_link = null;
    if (o.amount_paid !== null && o.amount_paid !== undefined) {
      if (!plain(o.amount_paid)) invalid("orders.amount_paid must be an object or null");
      for (const k of Object.keys(o.amount_paid)) if (!["amount", "currency"].includes(k)) invalid(`orders.amount_paid has unknown field ${k}`);
      if (typeof o.amount_paid.amount !== "string" || o.amount_paid.amount.trim().length > 64) invalid("orders.amount_paid.amount must be a bounded string");
      if (typeof o.amount_paid.currency !== "string") invalid("orders.amount_paid.currency must be a string");
      const amountCurrency = validateCurrency(o.amount_paid.currency, "amount_paid currency");
      o.amount_paid = { amount: validateExponentMoney(o.amount_paid.amount, amountCurrency, "amount_paid amount"), currency: amountCurrency };
    } else o.amount_paid = null;
    if (![true, false, 0, 1].includes(o.poll_enabled)) invalid("orders.poll_enabled must be a boolean");
    o.items ??= []; o.links ??= [];
    const positions = new Set();
    for (const it of arr(o.items, "items")) {
      if (!plain(it)) invalid("order_items row must be an object");
      for (const k of Object.keys(it)) if (!["id", "text", "status", "position", "created_at", "updated_at"].includes(k)) invalid(`order_items row has unknown field ${k}`);
      if (!isUlid(it.id) || childIds.has(it.id)) invalid("order_items.id must be a unique ULID"); childIds.add(it.id);
      if (typeof it.text !== "string" || !it.text.trim()) invalid("order_items.text must be a non-empty string");
      purchaseText(it.text, "order_items.text", 5000);
      if (it.status !== null && it.status !== undefined && !ORDER_STATUSES.includes(it.status)) invalid("order_items.status is not a valid value");
      it.status ??= null;
      if (!Number.isSafeInteger(it.position) || it.position < 0 || positions.has(it.position)) invalid("order_items.position must be unique per order");
      positions.add(it.position);
      ts(it, "created_at", true); ts(it, "updated_at", true);
    }
    const linkKeys = new Set();
    for (const l of arr(o.links, "links")) {
      if (!plain(l)) invalid("order_links row must be an object");
      for (const k of Object.keys(l)) if (!["id", "kind", "url", "source", "position", "created_at", "updated_at"].includes(k)) invalid(`order_links row has unknown field ${k}`);
      if (!isUlid(l.id) || childIds.has(l.id)) invalid("order_links.id must be a unique ULID"); childIds.add(l.id);
      if (!ORDER_LINK_KINDS.includes(l.kind)) invalid("order_links.kind is not a valid value");
      if (!ORDER_LINK_SOURCES.includes(l.source)) invalid("order_links.source is not a valid value");
      validateOrderUrl(l.url, "order_links.url");
      const key = JSON.stringify([l.kind, l.url]);
      if (linkKeys.has(key)) invalid("duplicate order link"); linkKeys.add(key);
      if (!Number.isSafeInteger(l.position) || l.position < 0) invalid("order_links.position must be a non-negative integer");
      ts(l, "created_at", true); ts(l, "updated_at", true);
    }
    if (o.provider !== "manual" && o.order_ref) {
      const key = JSON.stringify([o.provider, o.order_ref]);
      if (providerKeys.has(key)) invalid("duplicate provider order reference in document"); providerKeys.add(key);
    }
    if (o.tracking_number && !isOrderInHistory(o, refNow)) {
      const key = JSON.stringify([nameCi(o.retailer), o.tracking_number]);
      if (trackingKeys.has(key)) invalid("duplicate open retailer/tracking-number in document"); trackingKeys.add(key);
    }
  }
  const notifIds = new Set();
  for (const n of arr(data.order_notifications, "order_notifications")) {
    if (!plain(n)) invalid("order_notifications row must be an object");
    for (const k of Object.keys(n)) if (!["id", "order_id", "kind", "dedupe_key", "status", "payload", "created_at", "delivered_at"].includes(k)) invalid(`order_notifications row has unknown field ${k}`);
    if (!isUlid(n.id) || notifIds.has(n.id)) invalid("order_notifications.id must be a unique ULID"); notifIds.add(n.id);
    if (!orderIds.has(n.order_id)) invalid("order_notifications.order_id references an order absent from the document");
    if (!ORDER_NOTIFICATION_KINDS.includes(n.kind)) invalid("order_notifications.kind is not a valid value");
    if (!ORDER_NOTIFICATION_STATUSES.includes(n.status)) invalid("order_notifications.status is not a valid value");
    if (typeof n.dedupe_key !== "string" || !n.dedupe_key.trim() || n.dedupe_key.length > 1000 || /[\x00-\x1f\x7f]/.test(n.dedupe_key)) {
      invalid("order_notifications.dedupe_key must be bounded non-empty text");
    }
    let payloadOk = false;
    try { const p = typeof n.payload === "string" ? JSON.parse(n.payload) : null; payloadOk = plain(p); } catch { payloadOk = false; }
    if (!payloadOk) invalid("order_notifications.payload must be a JSON object string");
    ts(n, "created_at", true); ts(n, "delivered_at");
    if (n.status === "delivered" && n.delivered_at === null) invalid("delivered order_notifications row requires delivered_at");
    if (n.status !== "delivered" && n.delivered_at !== null) invalid("non-delivered order_notifications row must not have delivered_at");
  }
  const reminderIds = new Set(); const pendingByOrder = new Set();
  for (const r of arr(data.order_reminders, "order_reminders")) {
    if (!plain(r)) invalid("order_reminders row must be an object");
    for (const k of Object.keys(r)) if (!["id", "order_id", "mode", "offset_days", "fire_at", "destination", "status", "claimed_at", "sent_at", "created_at", "updated_at"].includes(k)) invalid(`order_reminders row has unknown field ${k}`);
    if (!isUlid(r.id) || reminderIds.has(r.id)) invalid("order_reminders.id must be a unique ULID"); reminderIds.add(r.id);
    if (!orderIds.has(r.order_id)) invalid("order_reminders.order_id references an order absent from the document");
    if (!REMINDER_MODES.includes(r.mode)) invalid("order_reminders.mode is not a valid value");
    if (r.mode === "offset" && (!Number.isInteger(r.offset_days) || r.offset_days < 0 || r.offset_days > MAX_REMINDER_OFFSET_DAYS)) {
      invalid(`offset reminders require an offset_days integer between 0 and ${MAX_REMINDER_OFFSET_DAYS}`);
    }
    if (r.mode === "explicit" && r.offset_days !== null && r.offset_days !== undefined) invalid("explicit reminders must not carry offset_days");
    if (typeof r.destination !== "string" || !r.destination.trim()) invalid("order_reminders.destination is required");
    purchaseText(r.destination, "order_reminders.destination", 500);
    if (!REMINDER_STATUSES.includes(r.status)) invalid("order_reminders.status is not a valid value");
    if (r.status === "pending") {
      if (pendingByOrder.has(r.order_id)) invalid("two pending reminders for one order");
      pendingByOrder.add(r.order_id);
    }
    ts(r, "fire_at", true); ts(r, "claimed_at"); ts(r, "sent_at"); ts(r, "created_at", true); ts(r, "updated_at", true);
    if (r.status === "claimed" && r.claimed_at === null) invalid("claimed order_reminders row requires claimed_at");
    if (r.status === "sent" && r.sent_at === null) invalid("sent order_reminders row requires sent_at");
    if (r.status === "pending" && (r.claimed_at !== null || r.sent_at !== null)) invalid("pending order_reminders row must not have claimed_at or sent_at");
  }
}
export function importOrders(db, data) {
  for (const o of data.orders ?? []) {
    db.prepare(`INSERT INTO orders(id,item_id,order_reference_id,source,provider,retailer,retailer_ci,order_ref,carrier,tracking_number,tracking_link,items_text,ordered_at,status,disposition,disposition_at,delivery_estimate,delivery_estimate_text,estimate_source,estimate_checked_at,return_deadline,return_deadline_source,amount_paid,amount_currency,poll_enabled,poll_enabled_at,next_poll_at,last_checked_at,last_check_outcome,last_check_source,poll_stop_reason,notification_destination,delivered_at,cancelled_at,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(o.id, o.item_id, o.order_reference_id, o.source, o.provider, o.retailer, nameCi(o.retailer),
        o.order_ref, o.carrier, o.tracking_number, o.tracking_link, o.items_text, o.ordered_at, o.status,
        o.disposition, o.disposition_at, o.delivery_estimate, o.delivery_estimate_text, o.estimate_source,
        o.estimate_checked_at, o.return_deadline, o.return_deadline_source,
        o.amount_paid ? o.amount_paid.amount : null, o.amount_paid ? o.amount_paid.currency : null,
        o.poll_enabled ? 1 : 0, o.poll_enabled_at, o.next_poll_at, o.last_checked_at, o.last_check_outcome,
        o.last_check_source, o.poll_stop_reason, o.notification_destination, o.delivered_at, o.cancelled_at,
        o.created_at, o.updated_at);
    for (const it of o.items ?? []) {
      db.prepare("INSERT INTO order_items(id,order_id,text,status,position,created_at,updated_at) VALUES (?,?,?,?,?,?,?)")
        .run(it.id, o.id, it.text, it.status, it.position, it.created_at, it.updated_at);
    }
    for (const l of o.links ?? []) {
      db.prepare("INSERT INTO order_links(id,order_id,kind,url,source,position,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)")
        .run(l.id, o.id, l.kind, l.url, l.source, l.position, l.created_at, l.updated_at);
    }
  }
  for (const n of data.order_notifications ?? []) {
    db.prepare("INSERT INTO order_notifications(id,order_id,kind,dedupe_key,status,payload,created_at,delivered_at) VALUES (?,?,?,?,?,?,?,?)")
      .run(n.id, n.order_id, n.kind, n.dedupe_key, n.status, n.payload, n.created_at, n.delivered_at ?? null);
  }
  for (const r of data.order_reminders ?? []) {
    db.prepare("INSERT INTO order_reminders(id,order_id,mode,offset_days,fire_at,destination,status,claimed_at,sent_at,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)")
      .run(r.id, r.order_id, r.mode, r.offset_days ?? null, r.fire_at, r.destination, r.status, r.claimed_at ?? null, r.sent_at ?? null, r.created_at, r.updated_at);
  }
}
function scalarText(v) {
  return typeof v === "string" || typeof v === "number" || typeof v === "boolean" ? String(v) : "";
}
export function backfillOrdersFromReferences(refs, itemIds, idgen) {
  // Mirrors the v5 migration grouping for pre-v5 export documents.
  const sorted = [...refs].sort((a, b) => {
    const ca = canonicalOrderTimestamp(a.created_at) ?? scalarText(a.created_at);
    const cb = canonicalOrderTimestamp(b.created_at) ?? scalarText(b.created_at);
    if (ca !== cb) return ca < cb ? -1 : 1;
    const ia = scalarText(a.id); const ib = scalarText(b.id);
    return ia < ib ? -1 : ia > ib ? 1 : 0;
  });
  const normRef = (v) => { const s = scalarText(v); return !s.trim() ? null : s; };
  const normProvider = (v) => { const s = scalarText(v).trim(); return !s ? "unknown" : s; };
  const groups = []; const byKey = new Map();
  for (const r of sorted) {
    const ref = normRef(r.order_ref);
    if (ref === null) { groups.push(r); continue; }
    const provider = normProvider(r.provider);
    const key = JSON.stringify([provider, ref]);
    if (!byKey.has(key)) { byKey.set(key, r); groups.push(r); }
  }
  return groups.map((r) => {
    const provider = normProvider(r.provider);
    const rawShop = scalarText(r.shop).trim();
    const retailer = rawShop ? rawShop : provider;
    const status = ORDER_STATUSES.includes(r.status) ? r.status : "placed";
    const orderedAt = canonicalOrderTimestamp(r.placed_at) ?? canonicalOrderTimestamp(r.created_at);
    let amount = null;
    if (r.paid_total_minor !== null && r.paid_total_minor !== undefined && typeof r.currency === "string" && r.currency) {
      try { amount = { amount: exponentMinorText(r.paid_total_minor, r.currency), currency: r.currency }; } catch { amount = null; }
    }
    const tsValue = canonicalOrderTimestamp(r.created_at) ?? orderedAt ?? "1970-01-01T00:00:00.000Z";
    return {
      id: idgen(), item_id: r.item_id && itemIds.has(r.item_id) ? r.item_id : null,
      order_reference_id: r.id, source: "provider", provider, retailer,
      order_ref: normRef(r.order_ref),
      carrier: null, tracking_number: null, tracking_link: null, items_text: null,
      ordered_at: orderedAt, status, disposition: null, disposition_at: null,
      delivery_estimate: null, delivery_estimate_text: null, estimate_source: null, estimate_checked_at: null,
      return_deadline: null, return_deadline_source: null, amount_paid: amount,
      poll_enabled: false, poll_enabled_at: null, next_poll_at: null, last_checked_at: null,
      last_check_outcome: null, last_check_source: null, poll_stop_reason: null,
      notification_destination: null,
      delivered_at: status === "delivered" ? orderedAt : null, cancelled_at: status === "cancelled" ? orderedAt : null,
      created_at: tsValue, updated_at: tsValue, items: [], links: [],
    };
  });
}
