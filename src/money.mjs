// Integer minor-unit money arithmetic over canonical 2dp strings.
// Amounts are non-negative, so a BigInt of minor units is exact.
import fs from "node:fs";
import { invalid, validateCurrency } from "./validate.mjs";

const MAX_SAFE_INT_BIG = BigInt(Number.MAX_SAFE_INTEGER);

function isMoneyScalar(amount) {
  return typeof amount === "string" || (typeof amount === "number" && Number.isFinite(amount) && !Object.is(amount, -0));
}

export function toMinor(amount) {
  if (!isMoneyScalar(amount)) invalid("amount must be a non-negative amount with at most 2 decimal places");
  const s = String(amount).trim();
  if (!/^\d+(?:\.\d{1,2})?$/.test(s)) invalid("amount must be a non-negative amount with at most 2 decimal places");
  const [intPart, frac = ""] = s.split(".");
  return BigInt(intPart) * 100n + BigInt((frac + "00").slice(0, 2));
}

export function fromMinor(minor) {
  if (typeof minor !== "bigint" || minor < 0n) invalid("minor units must be a non-negative BigInt");
  const whole = minor / 100n;
  const part = minor % 100n;
  return `${whole}.${String(part).padStart(2, "0")}`;
}

export function addMoney(a, b) {
  return fromMinor(toMinor(a) + toMinor(b));
}

export function compareMoney(a, b) {
  const diff = toMinor(a) - toMinor(b);
  return diff < 0n ? -1 : diff > 0n ? 1 : 0;
}

export function moneyPair(amount, currency) {
  if (amount === null || amount === undefined) return null;
  return { amount, currency };
}

export function deliveredTotal(price, delivery) {
  if (!price || !delivery) return null;
  if (price.currency !== delivery.currency) return null;
  return { amount: addMoney(price.amount, delivery.amount), currency: price.currency };
}

// ISO 4217 List One snapshot (SIX, publication date in the data file).
// Unknown exponents fail closed; provider totals are never computed here.
const ISO_EXPONENTS = JSON.parse(fs.readFileSync(new URL("./currency-exponents.json", import.meta.url), "utf8")).exponents;
export function currencyExponent(currency) {
  if (typeof currency !== "string" || !Object.hasOwn(ISO_EXPONENTS, currency)) {
    invalid("unsupported currency exponent; use manual-buy guidance");
  }
  return ISO_EXPONENTS[currency];
}
export function decimalToPurchaseMinor(amount, currency) {
  const exponent = currencyExponent(currency);
  if (!isMoneyScalar(amount)) invalid("purchase comparison amount is invalid");
  const s = String(amount).trim();
  if (!/^\d+(?:\.\d+)?$/.test(s)) invalid("purchase comparison amount is invalid");
  const [whole, fraction = ""] = s.split(".");
  if (fraction.slice(exponent).replace(/0/g, "")) invalid("purchase comparison amount is not exactly representable");
  return BigInt(whole) * 10n ** BigInt(exponent) + BigInt((fraction.slice(0, exponent) + "0".repeat(exponent)).slice(0, exponent) || "0");
}
export function catalogMinorText(minor, currency) {
  if (!Number.isSafeInteger(minor) || minor < 0) invalid("catalog amount must be a nonnegative safe integer");
  const exponent = currencyExponent(currency);
  const n = BigInt(minor);
  if (exponent > 2 && n % (10n ** BigInt(exponent - 2)) !== 0n) invalid("unsupported catalog precision; use manual-buy guidance");
  const hundredths = exponent <= 2 ? n * 10n ** BigInt(2 - exponent) : n / 10n ** BigInt(exponent - 2);
  return `${hundredths / 100n}.${String(hundredths % 100n).padStart(2, "0")}`;
}
// Exact exponent-aware text for paid totals: at least the canonical 2dp,
// widened to the currency exponent so e.g. 1001 KWD minor units stay "1.001".
export function exponentMinorText(minor, currency) {
  if (!Number.isSafeInteger(minor) || minor < 0) invalid("paid amount must be a nonnegative safe integer");
  const exponent = currencyExponent(currency);
  const scale = Math.max(2, exponent);
  const scaled = BigInt(minor) * 10n ** BigInt(scale - exponent);
  const base = 10n ** BigInt(scale);
  return `${scaled / base}.${String(scaled % base).padStart(scale, "0")}`;
}
export function validateExponentMoney(amount, currency, label = "amount") {
  const cur = validateCurrency(currency, `${label} currency`);
  if (!isMoneyScalar(amount)) invalid(`${label} must be a non-negative amount`);
  const s = String(amount).trim();
  if (s.length > 100 || !/^\d+(?:\.\d+)?$/.test(s)) invalid(`${label} must be a non-negative amount`);
  const exponent = Object.hasOwn(ISO_EXPONENTS, cur) ? ISO_EXPONENTS[cur] : 2;
  const [whole, fraction = ""] = s.split(".");
  if (fraction.slice(exponent).replace(/0/g, "")) invalid(`${label} is not exactly representable for currency ${cur}`);
  const cleanWhole = whole.replace(/^0+(?=\d)/, "");
  const minor = BigInt(cleanWhole) * 10n ** BigInt(exponent) + BigInt((fraction.slice(0, exponent) + "0".repeat(exponent)).slice(0, exponent) || "0");
  if (minor > MAX_SAFE_INT_BIG) invalid(`${label} exceeds maximum supported amount`);
  const scale = Math.max(2, exponent);
  return `${cleanWhole}.${(fraction + "0".repeat(scale)).slice(0, scale)}`;
}
// Canonical 2dp money validation that also enforces ISO 4217 currency exponents
// for item budgets and manual purchases: 0-decimal currencies (JPY, KRW, ...)
// reject fractional digits and store ".00"; 3+/4-decimal currencies (BHD, KWD,
// OMR, ...) accept exact 2dp values including trailing-zero notation (e.g.
// "12.500" -> "12.50") while rejecting sub-cent precision without rounding.
export function validateCurrencyMoney2dp(amount, currency, label = "amount") {
  const cur = validateCurrency(currency, `${label} currency`);
  if (!isMoneyScalar(amount)) invalid(`${label} must be a non-negative amount with at most 2 decimal places`);
  const s = String(amount).trim();
  if (s.length > 100 || !/^\d+(?:\.\d+)?$/.test(s)) invalid(`${label} must be a non-negative amount with at most 2 decimal places`);
  const exponent = Object.hasOwn(ISO_EXPONENTS, cur) ? ISO_EXPONENTS[cur] : 2;
  const maxFrac = Math.max(2, exponent);
  const [whole, fraction = ""] = s.split(".");
  if (fraction.length > maxFrac) invalid(`${label} must be a non-negative amount with at most ${maxFrac} decimal places`);
  if (fraction.slice(exponent).replace(/0/g, "")) invalid(`${label} is not exactly representable for currency ${cur}`);
  if (fraction.slice(2).replace(/0/g, "")) invalid(`${label} must be a non-negative amount with at most 2 decimal places`);
  const cleanWhole = whole.replace(/^0+(?=\d)/, "");
  const frac2 = (fraction + "00").slice(0, 2);
  const minor2dp = BigInt(cleanWhole) * 100n + BigInt(frac2);
  const minorExp = BigInt(cleanWhole) * 10n ** BigInt(exponent) + BigInt((fraction.slice(0, exponent) + "0".repeat(exponent)).slice(0, exponent) || "0");
  if (minor2dp > MAX_SAFE_INT_BIG || minorExp > MAX_SAFE_INT_BIG) invalid(`${label} exceeds maximum supported amount`);
  return `${cleanWhole}.${frac2}`;
}
