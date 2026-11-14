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
