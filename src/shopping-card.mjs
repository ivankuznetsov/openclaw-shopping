import { createHash, randomUUID } from "node:crypto";
import { currencyExponent } from "./money.mjs";
import { invalid, validateName } from "./validate.mjs";

const MAX_URL_LENGTH = 8192;
const MAX_BUTTON_LABEL_CODEPOINTS = 64;
const MAX_CARD_MESSAGE_UNITS = 1024;
const MAX_SHOP_VARIANT = 99999999999999999999n;
const ANSI_ESCAPE = /\x1b\[[0-?]*[ -/]*[@-~]/g;
const CONTROL_OR_BIDI = /[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g;
const DETAIL_CONTROL_OR_BIDI = /[\x00-\x09\x0b-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g;
const MARKDOWN_INJECTED_LINK = /\[([^\]]+)\]\((?:[a-z][a-z0-9+.-]*:|\/\/)[^)]+\)/gi;

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isPrivateIpv4Octets(a, b, c, d) {
  if ([a, b, c, d].some(n => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // RFC 6598 CGNAT
  if (a === 169 && b === 254) return true; // Link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // RFC 1918
  if (a === 192 && b === 168) return true; // RFC 1918
  if (a >= 224) return true; // Multicast & reserved
  return false;
}

function parseIpv6Hextets(addr) {
  if (addr.includes("%")) return null;
  let working = addr;
  let ipv4Tail = null;
  const lastColon = working.lastIndexOf(":");
  if (lastColon !== -1 && working.slice(lastColon + 1).includes(".")) {
    const tail = working.slice(lastColon + 1);
    const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(tail);
    if (!m) return null;
    const octets = m.slice(1).map(Number);
    if (octets.some(n => n > 255)) return null;
    ipv4Tail = [(octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3]];
    working = working.slice(0, lastColon);
  }
  const halves = working.split("::");
  if (halves.length > 2) return null;
  const parsePart = part => {
    if (part === "") return [];
    const out = [];
    for (const tok of part.split(":")) {
      if (!/^[0-9a-f]{1,4}$/i.test(tok)) return null;
      out.push(parseInt(tok, 16));
    }
    return out;
  };
  const left = parsePart(halves[0]);
  const right = halves.length === 2 ? parsePart(halves[1]) : [];
  if (!left || !right) return null;
  const tailLen = ipv4Tail ? 2 : 0;
  const totalFixed = left.length + right.length + tailLen;
  if (halves.length === 1) {
    if (totalFixed !== 8) return null;
    return ipv4Tail ? [...left, ...ipv4Tail] : left;
  }
  if (totalFixed > 7) return null;
  const zeros = new Array(8 - totalFixed).fill(0);
  return ipv4Tail ? [...left, ...zeros, ...right, ...ipv4Tail] : [...left, ...zeros, ...right];
}

function isPrivateIpv6(addr) {
  const h = parseIpv6Hextets(addr);
  if (!h) return true;
  const allZeroPrefix5 = h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0;
  if (allZeroPrefix5 && h[5] === 0) return true; // ::, ::1, IPv4-compatible
  if (allZeroPrefix5 && h[5] === 0xffff) return true; // IPv4-mapped ::ffff:0:0/96
  if ((h[0] & 0xfe00) === 0xfc00) return true; // ULA fc00::/7
  if ((h[0] & 0xffc0) === 0xfe80) return true; // Link-local fe80::/10
  if ((h[0] & 0xff00) === 0xff00) return true; // Multicast ff00::/8
  return false;
}

function isPrivateHost(hostname) {
  const unwrapped = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  const host = unwrapped.replace(/\.+$/, "");
  if (!host) return true;
  if (host.includes(":")) return isPrivateIpv6(host);
  if (
    host === "localhost" ||
    host.endsWith(".local") ||
    host.endsWith(".localhost") ||
    host.endsWith(".lan") ||
    host.endsWith(".internal") ||
    host.endsWith(".home.arpa")
  ) {
    return true;
  }
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (ipv4) {
    const [a, b, c, d] = ipv4.slice(1).map(Number);
    return isPrivateIpv4Octets(a, b, c, d);
  }
  if (!host.includes(".")) return true;
  return false;
}

export function productUrl(value) {
  if (typeof value !== "string" || !value || value.length > MAX_URL_LENGTH) {
    invalid("a complete HTTPS product URL is required");
  }
  if (/[\x00-\x20\x7f]/.test(value)) {
    invalid("use a public HTTPS product URL");
  }
  let url;
  try { url = new URL(value); } catch { invalid("a complete HTTPS product URL is required"); }
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    /^https:\/\/[^/?#]*@/i.test(value) ||
    isPrivateHost(url.hostname)
  ) {
    invalid("use a public HTTPS product URL");
  }
  return value;
}

export function webReference(url) {
  return "w" + createHash("sha256").update(productUrl(url)).digest("hex").slice(0, 24);
}

export function savedProductIdentity(link) {
  const url = new URL(productUrl(link));
  // Shop assigns a fresh attribution tag on each lookup. Preserve the variant
  // and all other product/merchant parameters when comparing saved links.
  if (/^\d+$/.test(url.searchParams.get("variant") ?? "")) {
    for (const key of ["_gsid", "utm_source", "utm_medium", "utm_campaign"]) url.searchParams.delete(key);
  }
  return url.href;
}

const lists = Object.assign(Object.create(null), { wish: "Wishlist", list: "Shopping list" });
function callback(label, value) {
  return { label, action: { type: "callback", value } };
}

function decodeShopVariantRef(reference) {
  if (reference.startsWith("s")) return reference.slice(1);
  if (!reference.startsWith("b")) return undefined;
  const raw = reference.slice(1);
  let n = 0n;
  for (const ch of raw) {
    const code = ch.charCodeAt(0);
    const digit = code >= 48 && code <= 57 ? code - 48 : code - 87;
    n = n * 36n + BigInt(digit);
  }
  if (n < 1n || n > MAX_SHOP_VARIANT || n.toString(36) !== raw) {
    invalid("unrecognized shopping button");
  }
  return n.toString();
}

function shopCartReference(variant) {
  // OpenClaw Telegram prepends a 12-byte envelope (tgcb1:<5ch>:), leaving 52 UTF-8
  // bytes for action.value. "shopping cart " (14) + " " (1) + nonce (22) leaves 15
  // bytes for the reference: decimal "s"+variant fits <=14 digits; 15-20 digit IDs
  // encode in canonical base36 as "b"+base36 (at most 14 bytes).
  return variant.length <= 14 ? "s" + variant : "b" + BigInt(variant).toString(36);
}

export function readTap(value) {
  if (typeof value !== "string") invalid("unrecognized shopping button");
  const browse = /^shopping (view|share|todero) (wish|list)$/.exec(value);
  if (browse) return { action: browse[1], list: lists[browse[2]] };
  const match = /^shopping (wish|list|cart) (s[1-9]\d{0,19}|b[1-9a-z][0-9a-z]{0,12}|w[0-9a-f]{24})(?: ([A-Za-z0-9_-]{22}))?$/.exec(value);
  if (!match) invalid("unrecognized shopping button");
  const [, action, rawReference, nonce] = match;
  const variantDigits = decodeShopVariantRef(rawReference);
  const variant = variantDigits ? "gid://shopify/ProductVariant/" + variantDigits : undefined;
  const reference = variantDigits ? "s" + variantDigits : rawReference;
  if (action === "cart") {
    if (!variant || !nonce) invalid("cart button requires a Shop variant and request key");
    const bytes = Buffer.from(nonce, "base64url");
    if (bytes.length !== 16 || bytes.toString("base64url") !== nonce) invalid("invalid cart request key");
    const idempotencyKey = bytes.toString("hex").replace(/^(........)(....)(....)(....)(............)$/, "$1-$2-$3-$4-$5");
    return { action, variant, idempotencyKey };
  }
  if (nonce) invalid("unexpected request key on list button");
  return { action, list: lists[action], reference, variant };
}

function cleanSingleLine(value, label, { defangLinks = false } = {}) {
  if (typeof value !== "string") invalid(`${label} must be a string`);
  let text = value.replace(ANSI_ESCAPE, "").replace(CONTROL_OR_BIDI, " ");
  if (defangLinks) text = text.replace(MARKDOWN_INJECTED_LINK, "$1");
  return text.replace(/\s+/gu, " ").trim();
}

function cleanDetail(value) {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") invalid("card detail must be a string");
  const text = value
    .replace(/\r\n?/g, "\n")
    .replace(ANSI_ESCAPE, "")
    .replace(DETAIL_CONTROL_OR_BIDI, " ")
    .replace(MARKDOWN_INJECTED_LINK, "$1")
    .split("\n")
    .map(line => line.replace(/[ \t]+/gu, " ").trim())
    .filter(Boolean)
    .join("\n");
  return text || undefined;
}

function truncateCodePoints(text, max) {
  const chars = [...text];
  if (chars.length <= max) return text;
  return chars.slice(0, max - 1).join("").trimEnd() + "…";
}

function truncateUtf16Units(text, max) {
  if (text.length <= max) return text;
  if (max <= 1) return "…".slice(0, max);
  let end = max - 1;
  const code = text.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return text.slice(0, end).trimEnd() + "…";
}

function formatShopPrice(amount, currency) {
  if (!Number.isSafeInteger(amount) || amount < 0) invalid("expected a Shop price in minor units");
  if (typeof currency !== "string") invalid("expected a valid Shop currency");
  const exponent = currencyExponent(currency);
  const n = BigInt(amount);
  const scale = 10n ** BigInt(exponent);
  const whole = n / scale;
  const frac = n % scale;
  const decimal = exponent === 0 ? whole.toString() : `${whole}.${frac.toString().padStart(exponent, "0")}`;
  return new Intl.NumberFormat("en-GB", {
    style: "currency",
    currency,
    minimumFractionDigits: exponent,
    maximumFractionDigits: exponent,
  }).format(decimal);
}

function validateShopCheckoutUrl(checkoutUrl, variant) {
  const checkout = new URL(productUrl(checkoutUrl));
  for (const seg of checkout.pathname.matchAll(/(?:^|\/)(?:buy|cart)\/([^/]+)(?=\/|$)/gi)) {
    if (/^\d+:/.test(seg[1]) && seg[1] !== variant + ":1") {
      invalid("the Shop checkout link identifies a different variant or quantity");
    }
  }
  if (checkout.searchParams.getAll("variant").some(value => value !== variant)) {
    invalid("the Shop checkout URL identifies a different variant");
  }
}

function shopProduct(offer) {
  if (!isPlainObject(offer)) invalid("use the selected Shop variant");
  if (typeof offer.id !== "string") invalid("use the selected Shop variant");
  const match = /^gid:\/\/shopify\/ProductVariant\/([1-9]\d{0,19})$/.exec(offer.id);
  if (!match) invalid("use the selected Shop variant");
  const variant = match[1];
  const product = new URL(productUrl(offer.url));
  if (product.searchParams.getAll("variant").some(value => value !== variant)) {
    invalid("the Shop product URL identifies a different variant");
  }
  if (offer.checkout_url !== undefined && offer.checkout_url !== null && offer.checkout_url !== "") {
    validateShopCheckoutUrl(offer.checkout_url, variant);
  }
  if (!isPlainObject(offer.price)) invalid("expected a Shop price in minor units");
  const price = formatShopPrice(offer.price.amount, offer.price.currency);

  let options;
  if (offer.options !== undefined && offer.options !== null) {
    if (!Array.isArray(offer.options)) invalid("Shop offer options must be an array");
    const pairs = [];
    for (const opt of offer.options) {
      if (!isPlainObject(opt) || typeof opt.name !== "string" || typeof opt.label !== "string") {
        invalid("Shop offer options must contain name and label strings");
      }
      const name = cleanSingleLine(opt.name, "option name", { defangLinks: true });
      const label = cleanSingleLine(opt.label, "option label", { defangLinks: true });
      if (name && label) pairs.push(`${name}: ${label}`);
    }
    if (pairs.length) options = pairs.join(" · ");
  }

  let media;
  if (offer.media !== undefined && offer.media !== null) {
    if (!Array.isArray(offer.media)) invalid("Shop offer media must be an array");
    const image = offer.media.find(m => isPlainObject(m) && m.type === "image" && typeof m.url === "string" && m.url.length > 0);
    if (image) media = image.url;
  }

  const seller = isPlainObject(offer.seller) ? offer.seller : null;
  const availability = isPlainObject(offer.availability) ? offer.availability : null;
  return {
    title: offer.title,
    seller: seller?.name,
    url: offer.url,
    price,
    options,
    media,
    checkout: offer.checkout_url || undefined,
    available: availability?.available === true,
    cartSupported: typeof seller?.domain === "string" && seller.domain.trim().length > 0,
    reference: "s" + variant,
    cartReference: shopCartReference(variant),
  };
}

function buildCardMessage({ title, price, seller, options, detail }) {
  const head = [title, price].filter(Boolean).join(" · ");
  const join = parts => parts.filter(Boolean).join("\n");
  const full = join([head, seller, options, detail]);
  if (full.length <= MAX_CARD_MESSAGE_UNITS) return full;

  const baseWithOptions = join([head, seller, options]);
  if (detail && baseWithOptions.length + 11 <= MAX_CARD_MESSAGE_UNITS) {
    const budget = MAX_CARD_MESSAGE_UNITS - baseWithOptions.length - 1;
    return join([head, seller, options, truncateUtf16Units(detail, budget)]);
  }
  if (baseWithOptions.length <= MAX_CARD_MESSAGE_UNITS) return baseWithOptions;

  const base = join([head, seller]);
  if (options && base.length + 11 <= MAX_CARD_MESSAGE_UNITS) {
    const budget = MAX_CARD_MESSAGE_UNITS - base.length - 1;
    return join([head, seller, truncateUtf16Units(options, budget)]);
  }
  if (base.length <= MAX_CARD_MESSAGE_UNITS) return base;
  return truncateUtf16Units(base, MAX_CARD_MESSAGE_UNITS);
}

export function renderCard(input, { shared = false } = {}) {
  if (!isPlainObject(input)) invalid("product card input must be an object");
  const isShop = Object.hasOwn(input, "offer") && input.offer !== undefined;
  const p = isShop ? shopProduct(input.offer) : input;
  const url = productUrl(p.url);
  const title = validateName(cleanSingleLine(p.title, "product title", { defangLinks: true }), "product title");
  const seller = validateName(cleanSingleLine(p.seller, "seller", { defangLinks: true }), "seller");
  let price;
  if (isShop) {
    price = p.price;
  } else if (p.price !== undefined && p.price !== null) {
    price = cleanSingleLine(p.price, "price", { defangLinks: true }) || undefined;
  }
  let options;
  if (isShop) {
    options = p.options;
  } else if (p.options !== undefined && p.options !== null) {
    options = cleanSingleLine(p.options, "options", { defangLinks: true }) || undefined;
  }
  const detail = cleanDetail(input.detail);
  const available = p.available === true;
  const buy = available && (isShop && !shared ? p.checkout : url);
  const reference = isShop ? p.reference : webReference(url);
  const primaryLabel = truncateCodePoints((buy ? "Buy at " : "View at ") + seller, MAX_BUTTON_LABEL_CODEPOINTS);
  const primary = [{ label: primaryLabel, action: { type: "url", url: productUrl(buy || url) } }];
  if (!shared && isShop && available && p.cartSupported) {
    primary.push(callback(
      "Add to cart",
      "shopping cart " + p.cartReference + " " + Buffer.from(randomUUID().replaceAll("-", ""), "hex").toString("base64url"),
    ));
  }
  const blocks = [{ type: "buttons", buttons: primary }];
  if (!shared) blocks.push({
    type: "buttons",
    buttons: [
      callback("Add to wishlist", "shopping wish " + reference),
      callback("Add to shopping list", "shopping list " + reference),
    ],
  });
  if (buy && buy !== url) blocks.push({
    type: "buttons",
    buttons: [
      { label: "Product details", action: { type: "url", url } },
    ],
  });
  const message = buildCardMessage({ title, price, seller, options, detail });
  const media = p.media !== undefined && p.media !== null && p.media !== "" ? productUrl(p.media) : undefined;
  return { action: "send", message, ...(media ? { media } : {}), presentation: { blocks } };
}
