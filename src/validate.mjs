import { CliError } from "./errors.mjs";

export function invalid(message, details) {
  throw new CliError("invalid_input", message, details ? { details } : {});
}

export function nameCi(name) {
  return String(name).trim().toLowerCase();
}

export function validateName(value, label = "name") {
  if (typeof value !== "string") invalid(`${label} must be a string`);
  const t = value.trim();
  if (!t) invalid(`${label} must not be empty`);
  if (t.length > 500) invalid(`${label} must be at most 500 characters`);
  return t;
}

export function validateMoney(value, label = "amount") {
  const s = String(value).trim();
  if (!/^\d+(\.\d{1,2})?$/.test(s)) invalid(`${label} must be a non-negative amount with at most 2 decimal places`);
  const [intPart, frac = ""] = s.split(".");
  const cleanInt = intPart.replace(/^0+(?=\d)/, "");
  return `${cleanInt}.${(frac + "00").slice(0, 2)}`;
}

export function isValidMoney(value) {
  return typeof value === "string" && /^\d+(\.\d{1,2})?$/.test(value.trim());
}

export function validateCurrency(value, label = "currency") {
  const s = String(value).trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(s)) invalid(`${label} must be a 3-letter currency code`);
  return s;
}

export function validateDate(value, label = "date") {
  const s = String(value).trim();
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (!m) invalid(`${label} must be a YYYY-MM-DD date`);
  const y = Number(m[1]); const mo = Number(m[2]); const d = Number(m[3]);
  const dt = new Date(Date.UTC(y, mo - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) {
    invalid(`${label} must be a real calendar date`);
  }
  return s;
}

export function isValidDate(value) {
  if (typeof value !== "string") return false;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim());
  if (!m) return false;
  const y = Number(m[1]); const mo = Number(m[2]); const d = Number(m[3]);
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
}

export function validateQuantity(value) {
  let n;
  if (typeof value === "number") {
    n = value;
  } else if (typeof value === "string" && /^\d+$/.test(value.trim())) {
    n = Number(value.trim());
  } else {
    invalid("quantity must be an integer >= 1");
  }
  if (!Number.isInteger(n) || n < 1) invalid("quantity must be an integer >= 1");
  return n;
}

export function validateEnum(value, allowed, label) {
  if (!allowed.includes(value)) invalid(`${label} must be one of: ${allowed.join(", ")}`);
  return value;
}

export function optionalText(value, label = "value") {
  if (value === undefined || value === null) return null;
  const s = String(value);
  if (s.length > 5000) invalid(`${label} is too long`);
  // Blank text means "not confirmed", the same as omitting the field: store
  // null, never "", so null checks (canonical unknowns, variant matching)
  // see the unconfirmed state.
  if (s.trim() === "") return null;
  return s;
}

const TIMESTAMP_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;

export function canonicalTimestamp(value) {
  if (typeof value !== "string") return null;
  const s = value.trim();
  const m = TIMESTAMP_RE.exec(s);
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const hh = Number(m[4]);
  const mm = Number(m[5]);
  const ss = Number(m[6]);
  if (hh > 23 || mm > 59 || ss > 59) return null;
  const day = new Date(Date.UTC(y, mo - 1, d));
  if (day.getUTCFullYear() !== y || day.getUTCMonth() !== mo - 1 || day.getUTCDate() !== d) return null;
  if (m[8] !== "Z") {
    const oh = Number(m[8].slice(1, 3));
    const om = Number(m[8].slice(4, 6));
    if (oh > 23 || om > 59) return null;
  }
  const parsed = new Date(s);
  if (Number.isNaN(parsed.getTime())) return null;
  return parsed.toISOString();
}

export function isValidTimestamp(value) {
  return canonicalTimestamp(value) !== null;
}

export function validateTimestamp(value, label = "timestamp") {
  const canonical = canonicalTimestamp(value);
  if (canonical === null) invalid(`${label} must be a full ISO-8601 instant with a Z or offset suffix`);
  return canonical;
}

export function validateNonNegativeInt(value, label = "value") {
  let n;
  if (typeof value === "number") n = value;
  else if (typeof value === "string" && /^\d+$/.test(value.trim())) n = Number(value.trim());
  else invalid(`${label} must be a non-negative integer`);
  if (!Number.isInteger(n) || n < 0) invalid(`${label} must be a non-negative integer`);
  return n;
}

// Shared order URL rule: parseable absolute http/https, no credentials.
export function validateHttpUrl(value, label = "url") {
  if (typeof value !== "string" || !value.trim() || value.length > 8192) invalid(`${label} must be an HTTP(S) URL`);
  let u;
  try { u = new URL(value); } catch { invalid(`${label} must be an HTTP(S) URL`); }
  if (!["http:", "https:"].includes(u.protocol) || u.username || u.password) invalid(`${label} must be an HTTP(S) URL without embedded credentials`);
  return value;
}

export const CONDITIONS = ["new", "used", "refurbished", "open-box"];
export const FREQUENCIES = ["6h", "12h", "daily", "weekly"];
export const FREQUENCY_SECONDS = { "6h": 21600, "12h": 43200, daily: 86400, weekly: 604800 };

// Integer minor units over canonical 2dp text; string parse, never floats.
export function moneyToMinor(amount) {
  const s = String(amount).trim();
  const [intPart, frac = ""] = s.split(".");
  return Number(intPart) * 100 + Number((frac + "00").slice(0, 2));
}
export function minorToMoney(minor) {
  const whole = Math.floor(minor / 100);
  return `${whole}.${String(minor - whole * 100).padStart(2, "0")}`;
}
export function addMoneyMinor(a, b) { return minorToMoney(moneyToMinor(a) + moneyToMinor(b)); }
export function compareMoneyMinor(a, b) { const d = moneyToMinor(a) - moneyToMinor(b); return d < 0 ? -1 : d > 0 ? 1 : 0; }
