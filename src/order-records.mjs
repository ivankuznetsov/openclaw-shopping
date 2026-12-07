// Shared order enums and pure date/history helpers (write, view, transfer).
import { canonicalTimestamp, invalid } from "./validate.mjs";

export const ORDER_STATUSES = ["placed", "shipped", "partially_shipped", "partially_delivered", "delivered", "cancelled"];
export const ORDER_SOURCES = ["provider", "manual"];
export const ORDER_DISPOSITIONS = ["returned", "kept"];
export const ORDER_LINK_KINDS = ["product", "retailer_order", "returns", "manufacturer", "warranty_registration"];
export const ORDER_LINK_SOURCES = ["provider", "research", "user"];
export const ORDER_CHECK_OUTCOMES = ["ok", "failed", "auth_required", "unsupported"];
export const ORDER_POLL_STOP_REASONS = ["delivered", "cancelled", "estimate_passed", "no_estimate", "returned", "kept", "user"];
export const ORDER_NOTIFICATION_KINDS = ["shipped", "estimate_moved", "delivered", "cancelled", "return_deadline_changed"];
export const ORDER_NOTIFICATION_STATUSES = ["pending", "delivered", "undelivered", "superseded"];
export const REMINDER_MODES = ["offset", "explicit"];
export const REMINDER_STATUSES = ["pending", "claimed", "sent", "cancelled"];
export const ORDER_POLL_INTERVAL_MS = 6 * 60 * 60 * 1000;
export const MAX_REMINDER_OFFSET_DAYS = 3650;

const DAY_MS = 24 * 60 * 60 * 1000;
const ISO_4DIGIT_INSTANT_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const ISO_4DIGIT_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MIN_INSTANT_MS = Date.parse("0000-01-01T00:00:00.000Z");
const MAX_INSTANT_MS = Date.parse("9999-12-31T23:59:59.999Z");

export function canonicalOrderTimestamp(value) {
  const c = canonicalTimestamp(value);
  return c !== null && ISO_4DIGIT_INSTANT_RE.test(c) ? c : null;
}
export function validateOrderTimestamp(value, label = "timestamp") {
  const c = canonicalOrderTimestamp(value);
  if (c === null) invalid(`${label} must be a full ISO-8601 instant in years 0000-9999 with a Z or offset suffix`);
  return c;
}
export function validateOrderDateExact(value, label = "date") {
  if (typeof value !== "string" || !ISO_4DIGIT_DATE_RE.test(value)) invalid(`${label} must be a YYYY-MM-DD date`);
  const [y, mo, d] = value.split("-").map(Number);
  const dt = new Date(0);
  dt.setUTCFullYear(y, mo - 1, d);
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) {
    invalid(`${label} must be a real calendar date`);
  }
  return value;
}
export function validateOrderUrl(value, label = "url") {
  if (
    typeof value !== "string"
    || !value.trim()
    || value !== value.trim()
    || value.length > 8192
    || /[\x00-\x1f\x7f]/.test(value)
  ) {
    invalid(`${label} must be an HTTP(S) URL without control characters or surrounding whitespace`);
  }
  let u;
  try { u = new URL(value); } catch { invalid(`${label} must be an HTTP(S) URL`); }
  if (!["http:", "https:"].includes(u.protocol) || u.username || u.password) {
    invalid(`${label} must be an HTTP(S) URL without embedded credentials`);
  }
  return value;
}

export function dateUtcMs(dateStr) {
  return Date.parse(`${dateStr}T00:00:00.000Z`);
}
export function utcDateOf(iso) { return String(iso).slice(0, 10); }
export function addDaysToDate(dateStr, days) {
  const ms = dateUtcMs(dateStr) + days * DAY_MS;
  const clamped = Number.isFinite(ms) ? Math.min(MAX_INSTANT_MS, Math.max(MIN_INSTANT_MS, ms)) : MIN_INSTANT_MS;
  return new Date(clamped).toISOString().slice(0, 10);
}
export function addMs(iso, ms) {
  const t = Date.parse(iso) + ms;
  const clamped = Number.isFinite(t) ? Math.min(MAX_INSTANT_MS, Math.max(MIN_INSTANT_MS, t)) : MAX_INSTANT_MS;
  return new Date(clamped).toISOString();
}
export function reminderFireAt(deadline, offsetDays) {
  const ms = dateUtcMs(deadline) - offsetDays * DAY_MS;
  const clamped = Number.isFinite(ms) ? Math.max(MIN_INSTANT_MS, ms) : MIN_INSTANT_MS;
  return `${new Date(clamped).toISOString().slice(0, 10)}T09:00:00.000Z`;
}

// KTD7 history rule, derived at read time.
export function isOrderInHistory(row, nowIso) {
  if (!row) return false;
  if (row.status === "cancelled") return true;
  if (row.disposition === "returned") return true;
  const deliveredAt = row.delivered_at ?? (row.status === "delivered" ? (row.updated_at ?? null) : null);
  if (row.status === "delivered" && deliveredAt) {
    if (row.return_deadline) return utcDateOf(nowIso) > row.return_deadline;
    return Date.parse(nowIso) > Date.parse(deliveredAt) + 30 * DAY_MS;
  }
  return false;
}
