import { CliError } from "./errors.mjs";

const MAX_SAFE_INT_BIG = BigInt(Number.MAX_SAFE_INTEGER);
const CONTROL_CHARS_RE = /[\x00-\x1f\x7f-\x9f]/;
const INVISIBLE_FORMAT_RE = /[\u00ad\u034f\u061c\u180e\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/g;

export function invalid(message, details) {
  throw new CliError("invalid_input", message, details ? { details } : {});
}

export function nameCi(name) {
  return String(name).trim().toLowerCase();
}

export function validateName(value, label = "name") {
  if (typeof value !== "string") invalid(`${label} must be a string`);
  if (CONTROL_CHARS_RE.test(value)) invalid(`${label} must not contain control characters`);
  const t = value.trim();
  if (!t || !t.replace(INVISIBLE_FORMAT_RE, "").trim()) invalid(`${label} must not be empty`);
  if (t.length > 500) invalid(`${label} must be at most 500 characters`);
  return t;
}

function parseMoney2dpBig(value, label = "amount") {
  if (typeof value !== "string" && (typeof value !== "number" || !Number.isFinite(value) || Object.is(value, -0))) {
    invalid(`${label} must be a non-negative amount with at most 2 decimal places`);
  }
  const s = String(value).trim();
  if (!/^\d+(?:\.\d{1,2})?$/.test(s)) {
    invalid(`${label} must be a non-negative amount with at most 2 decimal places`);
  }
  const [intPart, frac = ""] = s.split(".");
  const cleanInt = intPart.replace(/^0+(?=\d)/, "");
  const frac2 = (frac + "00").slice(0, 2);
  return { text: `${cleanInt}.${frac2}`, minor: BigInt(cleanInt) * 100n + BigInt(frac2), rawLength: s.length };
}

function parseMoney2dpSafe(value, label = "amount") {
  const parsed = parseMoney2dpBig(value, label);
  if (parsed.rawLength > 100 || parsed.minor > MAX_SAFE_INT_BIG) {
    invalid(`${label} exceeds maximum supported amount`);
  }
  return parsed;
}

export function validateMoney(value, label = "amount") {
  return parseMoney2dpSafe(value, label).text;
}

export function isValidMoney(value) {
  if (typeof value !== "string") return false;
  const s = value.trim();
  if (s.length > 100 || !/^\d+(?:\.\d{1,2})?$/.test(s)) return false;
  const [intPart, frac = ""] = s.split(".");
  const cleanInt = intPart.replace(/^0+(?=\d)/, "");
  const frac2 = (frac + "00").slice(0, 2);
  return BigInt(cleanInt) * 100n + BigInt(frac2) <= MAX_SAFE_INT_BIG;
}

export function validateCurrency(value, label = "currency") {
  if (typeof value !== "string") invalid(`${label} must be a 3-letter currency code`);
  const s = value.trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(s)) invalid(`${label} must be a 3-letter currency code`);
  return s;
}

function isRealCalendarDate(y, mo, d) {
  if (y < 1 || y > 9999 || mo < 1 || mo > 12 || d < 1 || d > 31) return false;
  const dt = new Date(0);
  dt.setUTCFullYear(y, mo - 1, d);
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
}

export function validateDate(value, label = "date") {
  if (typeof value !== "string") invalid(`${label} must be a YYYY-MM-DD date`);
  const s = value.trim();
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (!m) invalid(`${label} must be a YYYY-MM-DD date`);
  if (!isRealCalendarDate(Number(m[1]), Number(m[2]), Number(m[3]))) {
    invalid(`${label} must be a real calendar date`);
  }
  return s;
}

export function isValidDate(value) {
  if (typeof value !== "string") return false;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim());
  if (!m) return false;
  return isRealCalendarDate(Number(m[1]), Number(m[2]), Number(m[3]));
}

function parseSafeBoundedInt(value, min, message) {
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value) || value < min) invalid(message);
    return value === 0 ? 0 : value;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!/^\d+$/.test(trimmed) || trimmed.length > 100) invalid(message);
    const big = BigInt(trimmed);
    if (big < BigInt(min) || big > MAX_SAFE_INT_BIG) invalid(message);
    return Number(big);
  }
  invalid(message);
}

export function validateQuantity(value) {
  return parseSafeBoundedInt(value, 1, "quantity must be an integer >= 1");
}

export function validateEnum(value, allowed, label) {
  if (!allowed.includes(value)) invalid(`${label} must be one of: ${allowed.join(", ")}`);
  return value;
}

export function optionalText(value, label = "value") {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") invalid(`${label} must be a string`);
  if (value.includes("\0")) invalid(`${label} must not contain NUL bytes`);
  if (value.length > 5000) invalid(`${label} is too long`);
  // Blank text means "not confirmed", the same as omitting the field: store
  // null, never "", so null checks (canonical unknowns, variant matching)
  // see the unconfirmed state.
  if (value.trim() === "") return null;
  return value;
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
  if (!isRealCalendarDate(y, mo, d)) return null;
  if (m[8] !== "Z") {
    const oh = Number(m[8].slice(1, 3));
    const om = Number(m[8].slice(4, 6));
    if (oh > 23 || om > 59) return null;
  }
  const parsed = new Date(s);
  if (Number.isNaN(parsed.getTime())) return null;
  const utcYear = parsed.getUTCFullYear();
  if (utcYear < 1 || utcYear > 9999) return null;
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
  return parseSafeBoundedInt(value, 0, `${label} must be a non-negative integer`);
}

// Shared order URL rule: parseable absolute http/https, no credentials or control chars.
export function validateHttpUrl(value, label = "url") {
  if (
    typeof value !== "string" ||
    !value.trim() ||
    value !== value.trim() ||
    value.length > 8192 ||
    CONTROL_CHARS_RE.test(value)
  ) {
    invalid(`${label} must be an HTTP(S) URL`);
  }
  let u;
  try { u = new URL(value); } catch { invalid(`${label} must be an HTTP(S) URL`); }
  if (!["http:", "https:"].includes(u.protocol) || u.username || u.password || /^https?:\/\/[^/?#]*@/i.test(value)) {
    invalid(`${label} must be an HTTP(S) URL without embedded credentials`);
  }
  return value;
}

export const CONDITIONS = ["new", "used", "refurbished", "open-box"];
export const FREQUENCIES = ["6h", "12h", "daily", "weekly"];
export const FREQUENCY_SECONDS = Object.freeze(
  Object.assign(Object.create(null), { "6h": 21600, "12h": 43200, daily: 86400, weekly: 604800 }),
);

// Integer minor units over canonical 2dp text; BigInt parse, never floats.
export function moneyToMinor(amount) {
  return Number(parseMoney2dpSafe(amount, "amount").minor);
}
export function minorToMoney(minor) {
  let n;
  if (typeof minor === "bigint") {
    if (minor < 0n) invalid("minor units must be a non-negative integer");
    n = minor;
  } else if (typeof minor === "number" && Number.isSafeInteger(minor) && minor >= 0) {
    n = BigInt(minor);
  } else {
    invalid("minor units must be a non-negative safe integer");
  }
  const whole = n / 100n;
  const part = n % 100n;
  return `${whole}.${String(part).padStart(2, "0")}`;
}
export function addMoneyMinor(a, b) {
  return minorToMoney(parseMoney2dpBig(a, "amount").minor + parseMoney2dpBig(b, "amount").minor);
}
export function compareMoneyMinor(a, b) {
  const d = parseMoney2dpBig(a, "amount").minor - parseMoney2dpBig(b, "amount").minor;
  return d < 0n ? -1 : d > 0n ? 1 : 0;
}
