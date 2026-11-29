// Shared order enums and pure date/history helpers (write, view, transfer).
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

export function utcDateOf(iso) { return String(iso).slice(0, 10); }
export function addDaysToDate(dateStr, days) {
  const d = new Date(`${dateStr}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}
export function addMs(iso, ms) { return new Date(Date.parse(iso) + ms).toISOString(); }
export function reminderFireAt(deadline, offsetDays) {
  return `${addDaysToDate(deadline, -offsetDays)}T09:00:00.000Z`;
}

// KTD7 history rule, derived at read time.
export function isOrderInHistory(row, nowIso) {
  if (!row) return false;
  if (row.status === "cancelled") return true;
  if (row.disposition === "returned") return true;
  const deliveredAt = row.delivered_at ?? (row.status === "delivered" ? (row.updated_at ?? null) : null);
  if (row.status === "delivered" && deliveredAt) {
    if (row.return_deadline) return utcDateOf(nowIso) > row.return_deadline;
    return nowIso > addMs(deliveredAt, 30 * 24 * 60 * 60 * 1000);
  }
  return false;
}
