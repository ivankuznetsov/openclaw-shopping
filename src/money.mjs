// Integer minor-unit money arithmetic over canonical 2dp strings.
// Amounts are non-negative, so a BigInt of minor units is exact.

export function toMinor(amount) {
  const s = String(amount);
  const [intPart, frac = ""] = s.split(".");
  return BigInt(intPart) * 100n + BigInt((frac + "00").slice(0, 2));
}

export function fromMinor(minor) {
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
import fs from 'node:fs';
import { invalid } from './validate.mjs';
const ISO_EXPONENTS = JSON.parse(fs.readFileSync(new URL('./currency-exponents.json', import.meta.url), 'utf8')).exponents;
export function currencyExponent(currency) {
  if (!Object.hasOwn(ISO_EXPONENTS,currency)) invalid('unsupported currency exponent; use manual-buy guidance');
  return ISO_EXPONENTS[currency];
}
export function decimalToPurchaseMinor(amount,currency) {
  const s=String(amount), exponent=currencyExponent(currency);
  if (!/^\d+(?:\.\d+)?$/.test(s)) invalid('purchase comparison amount is invalid');
  const [whole,fraction='']=s.split('.');
  if (fraction.slice(exponent).replace(/0/g,'')) invalid('purchase comparison amount is not exactly representable');
  return BigInt(whole)*10n**BigInt(exponent)+BigInt((fraction.slice(0,exponent)+'0'.repeat(exponent)).slice(0,exponent)||'0');
}
export function catalogMinorText(minor,currency) {
  if (!Number.isSafeInteger(minor)||minor<0) invalid('catalog amount must be a nonnegative safe integer');
  const exponent=currencyExponent(currency), n=BigInt(minor);
  if (exponent>2 && n % (10n**BigInt(exponent-2)) !== 0n) invalid('unsupported catalog precision; use manual-buy guidance');
  const hundredths=exponent<=2?n*10n**BigInt(2-exponent):n/10n**BigInt(exponent-2);
  return `${hundredths/100n}.${String(hundredths%100n).padStart(2,'0')}`;
}
