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
  return s;
}
