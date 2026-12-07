// Pure additive, deduplicated two-way sync planner and wishlist-safe field
// sanitizer for Todero. Offline module: performs no network or process calls.
const PRIVATE_URL_PATH = /(?:^|\/)(?:checkouts?|cart|orders?|mcp\/open|account|auth|login|signin|sign-in|session|oauth|payment|billing)(?:\/|$)/i;
const PRIVATE_QUERY_PARAM = /^(?:token|access_token|id_token|refresh_token|auth|auth_token|sig|signature|session|session_id|sessionid|sid|secret|client_secret|key|api_key|apikey|api-key|private_key|password|passwd|checkout|checkout_token|checkout_id|cart_token|order_token|order_id|csrf_token|xsrf_token|reset_token|verify_token|invite_token|magic_token|download_token|receipt_token|payment_intent|payment_intent_client_secret|setup_intent_client_secret|x-amz-signature|x-amz-credential|x-amz-security-token|x-goog-signature|x-goog-credential|email|user_email|.+_(?:token|secret|signature|api_key|private_key|password|passwd))$/i;
const PRIVATE_HASH_PARAM = /(?:^|[&#?;,/])(?:access_token|id_token|refresh_token|auth_token|token|auth|sig|signature|secret|client_secret|key|api_key|apikey|api-key|private_key|session|session_id|sessionid|password|passwd|order_token|checkout_token|cart_token|x-amz-signature|x-amz-credential|x-amz-security-token|email|user_email)=/i;
const TRACKING_QUERY_PARAM = /^(?:utm_[a-z0-9_]+|_gsid|_gl|fbclid|gclid|gbraid|wbraid|msclkid|dclid|ttclid|yclid|igshid|srsltid|mc_cid|mc_eid|_hsenc|_hsmi|mkt_tok|gad_source|gad_campaignid|epik|vero_id|irclickid|s_kwcid|oly_enc_id|oly_anon_id|ref|ref_src)$/i;
const SECRET_PATTERN = /(?:\bBearer\s+[A-Za-z0-9._~+/=-]{8,}|\bBasic\s+[A-Za-z0-9+/=]{8,}|\b(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9]{12,}|\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{16,}|\bgh[pousr]_[A-Za-z0-9]{20,}|\bgithub_pat_[A-Za-z0-9_]{20,}|\bA(?:KIA|SIA)[0-9A-Z]{16}\b|\bAIza[0-9A-Za-z_-]{35}\b|\bxox[baprs]-[A-Za-z0-9-]{10,}\b|\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{16,}\b|-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----|\b(?:cvv2?|cvc2?|cid|security[_ -]?code)\s*(?:[:=#-]|\bis\b)?\s*\d{3,4}\b|\b(?:password|passwd|passcode|secret|api[_ -]?key|access[_ -]?token|refresh[_ -]?token|auth[_ -]?token|client[_ -]?secret|private[_ -]?key|session[_ -]?id|credential|pan)\s*[:=]\s*\S+|\btoken\s*[:=]\s*[A-Za-z0-9._~+/-]{4,})/i;
const EMAIL_PATTERN = /\b[A-Za-z0-9._%+-]+@(?:[A-Za-z0-9-]+\.)+[A-Za-z]{2,}\b/;
const STREET_ADDRESS_PATTERN = /(?:\b\d{1,5}[A-Za-z]?(?:\s*-\s*\d{1,5}[A-Za-z]?)?\s+(?:(?:N|S|E|W|NE|NW|SE|SW)\.?\s+)?(?:[A-Za-z0-9.'-]+\s+){1,4}(?:Street|St|Avenue|Ave|Road|Rd|Boulevard|Blvd|Lane|Ln|Drive|Dr|Court|Ct|Terrace|Ter|Parkway|Pkwy|Crescent|Cres|Close|Mews|Way|Place|Pl|Circle|Cir)\.?(?=\s*(?:[,;#]|$|\b(?:Apt|Apartment|Suite|Ste|Unit|Flat|Floor|Fl|Room|Rm|Bldg|Building|NE|NW|SE|SW|N|S|E|W)\b|\d{5}\b|[A-Z]{1,2}\d[A-Z\d]?\s*\d[A-Z]{2}\b))|\bP\.?\s*O\.?\s*Box\s+\d+\b)/i;
const UK_POSTCODE_PATTERN = /\b(?:GIR\s*0AA|[A-PR-UWYZ][A-HK-Y]?\d[A-Z\d]?\s+\d[ABD-HJLNP-UW-Z]{2})\b/;
const EMBEDDED_ANY_URL = /(?:\b[a-z][a-z0-9+.-]*:\/\/|\b(?:javascript|data|vbscript|file|mailto):|\bwww\.|\blocalhost(?=[/?#]|:\d)|(?<!\d)(?:\d{1,3}\.){3}\d{1,3}(?=[/?#]|:\d)|\[[0-9a-f:.]+\](?=[/?#]|:\d)|\b(?:[\p{L}\p{N}-]+\.)+[\p{L}]{2,}(?=[/?#]|:\d))\S*/giu;

function isPrivateIpv4Octets(a, b, c, d) {
  if ([a, b, c, d].some(n => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // RFC 6598 CGNAT 100.64.0.0/10
  if (a === 169 && b === 254) return true; // Link-local 169.254.0.0/16
  if (a === 172 && b >= 16 && b <= 31) return true; // RFC 1918 172.16.0.0/12
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true; // 192.0.0.0/24 & TEST-NET-1 192.0.2.0/24
  if (a === 192 && b === 88 && c === 99) return true; // 6to4 relay 192.88.99.0/24
  if (a === 192 && b === 168) return true; // RFC 1918 192.168.0.0/16
  if (a === 198 && (b === 18 || b === 19)) return true; // Benchmarking 198.18.0.0/15
  if (a === 198 && b === 51 && c === 100) return true; // TEST-NET-2 198.51.100.0/24
  if (a === 203 && b === 0 && c === 113) return true; // TEST-NET-3 203.0.113.0/24
  if (a >= 224) return true; // Multicast 224.0.0.0/4 & reserved 240.0.0.0/4+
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
    const tokens = part.split(":");
    const out = [];
    for (const tok of tokens) {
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
  if (!h) return true; // Fail closed on unparseable IPv6 literal.
  const allZeroPrefix5 = h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0;
  // Unspecified ::, loopback ::1, and IPv4-compatible ::/96
  if (allZeroPrefix5 && h[5] === 0) return true;
  // IPv4-mapped ::ffff:0:0/96 (both dotted and hex forms)
  if (allZeroPrefix5 && h[5] === 0xffff) return true;
  // IPv4-translated ::ffff:0:0:0/96
  if (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0xffff && h[5] === 0) return true;
  // NAT64 well-known prefix 64:ff9b::/96 & local-use 64:ff9b:1::/48
  if (h[0] === 0x0064 && h[1] === 0xff9b && (h[2] === 0x0001 || (h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0))) return true;
  // Discard-only 100::/64
  if (h[0] === 0x0100 && h[1] === 0 && h[2] === 0 && h[3] === 0) return true;
  // Teredo 2001::/32, ORCHID 2001:10::/28, ORCHIDv2 2001:20::/28, documentation 2001:db8::/32
  if (h[0] === 0x2001 && (h[1] === 0 || (h[1] & 0xfff0) === 0x0010 || (h[1] & 0xfff0) === 0x0020 || h[1] === 0x0db8)) return true;
  // 6to4 2002::/16
  if (h[0] === 0x2002) return true;
  // ULA fc00::/7 (fc00..fdff)
  if ((h[0] & 0xfe00) === 0xfc00) return true;
  // Link-local fe80::/10 (fe80..febf)
  if ((h[0] & 0xffc0) === 0xfe80) return true;
  // Deprecated site-local fec0::/10 (fec0..feff)
  if ((h[0] & 0xffc0) === 0xfec0) return true;
  // Multicast ff00::/8
  if ((h[0] & 0xff00) === 0xff00) return true;
  return false;
}

function isPrivateHost(hostname) {
  const unwrapped = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (!unwrapped || unwrapped.includes("..")) return true;
  const host = unwrapped.endsWith(".") ? unwrapped.slice(0, -1) : unwrapped;
  if (!host) return true;
  if (host.includes(":")) return isPrivateIpv6(host);
  if (
    host === "localhost" ||
    host.endsWith(".local") ||
    host.endsWith(".localhost") ||
    host.endsWith(".localdomain") ||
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
  const labels = host.split(".");
  // Reject single-label hostnames, empty labels, and numeric/hex/octal IP shorthands.
  if (labels.length < 2 || labels.some(l => l.length === 0)) return true;
  if (labels.every(l => /^(?:0x[0-9a-f]+|\d+)$/i.test(l))) return true;
  return false;
}

function luhnValid(digits) {
  let sum = 0;
  let alt = false;
  for (let i = digits.length - 1; i >= 0; i -= 1) {
    let n = digits.charCodeAt(i) - 48;
    if (alt) {
      n *= 2;
      if (n > 9) n -= 9;
    }
    sum += n;
    alt = !alt;
  }
  return sum % 10 === 0;
}

function isCardNetworkPan(s) {
  const n = s.length;
  const p = k => Number(s.slice(0, k));
  return (
    (s[0] === "4" && [13, 16, 19].includes(n)) ||
    (n === 16 && ((p(2) >= 51 && p(2) <= 55) || (p(4) >= 2221 && p(4) <= 2720))) ||
    (n === 15 && (p(2) === 34 || p(2) === 37)) ||
    ([16, 19].includes(n) && (p(4) === 6011 || p(2) === 65 || (p(3) >= 644 && p(3) <= 649) || (p(6) >= 622126 && p(6) <= 622925))) ||
    ([16, 17, 18, 19].includes(n) && p(4) >= 3528 && p(4) <= 3589) ||
    (n === 14 && ((p(3) >= 300 && p(3) <= 305) || p(2) === 36 || p(2) === 38 || p(2) === 39)) ||
    ([16, 17, 18, 19].includes(n) && p(2) === 62) ||
    (n >= 12 && n <= 19 && [5018, 5020, 5038, 5893, 6304, 6759, 6761, 6762, 6763].includes(p(4)))
  );
}

function isValidIban(raw) {
  const s = raw.replace(/[ -]/g, "").toUpperCase();
  if (s.length < 15 || s.length > 34 || !/^[A-Z]{2}\d{2}[A-Z0-9]+$/.test(s)) return false;
  const digitCount = (s.match(/\d/g) ?? []).length;
  if (digitCount < 8) return false;
  const rearranged = s.slice(4) + s.slice(0, 4);
  let rem = 0;
  for (let i = 0; i < rearranged.length; i += 1) {
    const code = rearranged.charCodeAt(i);
    if (code >= 48 && code <= 57) {
      rem = (rem * 10 + (code - 48)) % 97;
    } else {
      const val = code - 55; // A=10..Z=35
      rem = (rem * 100 + val) % 97;
    }
  }
  return rem === 1;
}

function hasCardPan(text) {
  // Check contiguous digit runs (including PAN glued to expiry/CVV digits).
  for (const match of text.matchAll(/(?<!\d)\d{13,}(?!\d)/g)) {
    const run = match[0];
    const maxLen = Math.min(19, run.length);
    for (let len = 13; len <= maxLen; len += 1) {
      const prefix = run.slice(0, len);
      if (isCardNetworkPan(prefix) && luhnValid(prefix)) return true;
    }
  }
  // Check grouped PANs (4-4-4-4, Amex 4-6-5, Diners 4-6-4, dotted/spaced/hyphenated/NBSP, and glued expiry/CVV).
  for (const match of text.matchAll(/(?<!\d)\d{4,6}(?:[ ._\u00a0-]\d{1,6})+(?!\d)/g)) {
    let prefix = "";
    for (const group of match[0].split(/[ ._\u00a0-]/)) {
      prefix += group;
      if (prefix.length > 19) break;
      if (prefix.length >= 12 && isCardNetworkPan(prefix) && luhnValid(prefix)) return true;
    }
  }
  return false;
}

function hasIban(text) {
  for (const match of text.matchAll(/\b[A-Z]{2}\d{2}(?:[ -]?[A-Z0-9]){11,30}\b/gi)) {
    if (isValidIban(match[0])) return true;
  }
  return false;
}

function looksLikePaymentOrSecret(text) {
  if (SECRET_PATTERN.test(text)) return true;
  if (EMAIL_PATTERN.test(text)) return true;
  if (STREET_ADDRESS_PATTERN.test(text) || UK_POSTCODE_PATTERN.test(text)) return true;
  if (hasCardPan(text)) return true;
  if (hasIban(text)) return true;
  return false;
}

function safeDecode(text) {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

function hasPrivateHash(hash) {
  if (!hash || hash === "#") return false;
  const rawBody = hash.slice(1);
  const decodedBody = safeDecode(rawBody);
  if (PRIVATE_HASH_PARAM.test(rawBody) || PRIVATE_HASH_PARAM.test(decodedBody)) return true;
  if (looksLikePaymentOrSecret(rawBody) || looksLikePaymentOrSecret(decodedBody)) return true;
  return false;
}

function truncateUtf16(str, max) {
  if (str.length <= max) return str;
  let end = max;
  const code = str.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return str.slice(0, end);
}

function cleanRawTitle(raw) {
  if (typeof raw !== "string") return "";
  return raw.replace(/[\x00-\x1f\x7f-\x9f]/g, " ").replace(/\s+/gu, " ").trim();
}

function hasNonBlankText(raw) {
  return typeof raw === "string" && raw.trim().length > 0;
}

function sanitizeTitleUrls(raw) {
  let extractedLink = null;
  let omittedLink = false;
  const text = String(raw ?? "").replace(EMBEDDED_ANY_URL, match => {
    let candidate = match;
    let trailing = "";
    while (candidate.length > 0 && /[.,;:!?)\]}>"']$/.test(candidate)) {
      const last = candidate.slice(-1);
      if (last === ")" && (candidate.match(/\(/g)?.length ?? 0) >= (candidate.match(/\)/g)?.length ?? 0)) {
        break;
      }
      if (last === "]" && (candidate.match(/\[/g)?.length ?? 0) >= (candidate.match(/\]/g)?.length ?? 0)) {
        break;
      }
      if (last === "}" && (candidate.match(/\{/g)?.length ?? 0) >= (candidate.match(/\}/g)?.length ?? 0)) {
        break;
      }
      trailing = last + trailing;
      candidate = candidate.slice(0, -1);
    }
    const checked = syncableLink(candidate);
    if (!checked.omitted && checked.value) {
      if (!extractedLink) extractedLink = checked.value;
      return checked.value + trailing;
    }
    omittedLink = true;
    return "[link omitted]" + trailing;
  });
  return { text, extractedLink, omittedLink };
}

export function syncableTitle(raw) {
  if (typeof raw !== "string") return null;
  if (looksLikePaymentOrSecret(raw)) return null;
  const { text } = sanitizeTitleUrls(raw);
  const cleaned = cleanRawTitle(text);
  if (!cleaned || cleaned.length > 500 || looksLikePaymentOrSecret(cleaned)) return null;
  return cleaned;
}

function encodeRfc3986Unsafe(part) {
  return part.replace(/[\[\]|{}^`\\]/g, ch => "%" + ch.charCodeAt(0).toString(16).toUpperCase());
}

export function syncableLink(raw) {
  if (raw === null || raw === undefined) return { value: null, omitted: false };
  if (typeof raw !== "string") return { value: null, omitted: true };
  const trimmed = raw.trim();
  if (!trimmed) return { value: null, omitted: false };
  if (trimmed.length > 2048 || /[\x00-\x1f\x7f-\x9f]/.test(trimmed)) return { value: null, omitted: true };
  const authority = trimmed.split("://", 2)[1]?.split(/[/?#]/, 1)[0] ?? "";
  if (authority.includes("%") || authority.includes("\\")) return { value: null, omitted: true };
  let url;
  try {
    url = new URL(trimmed);
  } catch {
    return { value: null, omitted: true };
  }
  if (url.protocol !== "https:" || !url.hostname || url.username || url.password) {
    return { value: null, omitted: true };
  }
  if (url.port && url.port !== "443") {
    return { value: null, omitted: true };
  }
  if (isPrivateHost(url.hostname)) return { value: null, omitted: true };
  const decodedPath1 = safeDecode(url.pathname);
  const decodedPath2 = safeDecode(decodedPath1);
  if (
    PRIVATE_URL_PATH.test(url.pathname) ||
    PRIVATE_URL_PATH.test(decodedPath1) ||
    PRIVATE_URL_PATH.test(decodedPath2) ||
    looksLikePaymentOrSecret(url.pathname) ||
    looksLikePaymentOrSecret(decodedPath1)
  ) {
    return { value: null, omitted: true };
  }
  if (hasPrivateHash(url.hash)) return { value: null, omitted: true };
  for (const [key, value] of url.searchParams) {
    const decodedKey = safeDecode(key);
    if (PRIVATE_QUERY_PARAM.test(key) || PRIVATE_QUERY_PARAM.test(decodedKey)) {
      return { value: null, omitted: true };
    }
    if (
      looksLikePaymentOrSecret(key) ||
      looksLikePaymentOrSecret(decodedKey) ||
      looksLikePaymentOrSecret(value) ||
      looksLikePaymentOrSecret(safeDecode(value))
    ) {
      return { value: null, omitted: true };
    }
  }
  // Strip tracking/subscriber parameters so attribution IDs never leave the device.
  for (const key of [...url.searchParams.keys()]) {
    if (TRACKING_QUERY_PARAM.test(key)) url.searchParams.delete(key);
  }
  const safePath = encodeRfc3986Unsafe(url.pathname);
  const safeHash = url.hash ? "#" + encodeRfc3986Unsafe(url.hash.slice(1)) : "";
  const finalHref = `${url.origin}${safePath}${url.search}${safeHash}`;
  if (finalHref.length > 2048) return { value: null, omitted: true };
  return { value: finalHref, omitted: false };
}

function normalizePathnameEncoding(pathname) {
  return pathname.replace(/%([0-9a-f]{2})/gi, (_, hex) => {
    const code = parseInt(hex, 16);
    const ch = String.fromCharCode(code);
    // Decode RFC 3986 unreserved characters; uppercase hex escapes for everything else.
    if (/^[A-Za-z0-9\-._~]$/.test(ch)) return ch;
    return "%" + hex.toUpperCase();
  });
}

export function canonicalMatchUrl(raw) {
  const checked = syncableLink(raw);
  if (!checked.value) return null;
  const url = new URL(checked.value);
  let host = url.hostname.toLowerCase().replace(/\.+$/, "");
  if (host.startsWith("www.") && host.slice(4).includes(".")) host = host.slice(4);
  const port = url.port ? `:${url.port}` : "";
  const pathname = normalizePathnameEncoding(url.pathname).replace(/\/+$/, "") || "/";
  const kept = [];
  for (const [key, value] of url.searchParams.entries()) {
    if (TRACKING_QUERY_PARAM.test(key)) continue;
    kept.push([key, value]);
  }
  kept.sort((a, b) => (a[0] === b[0] ? (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0) : (a[0] < b[0] ? -1 : 1)));
  const query = kept.length ? "?" + new URLSearchParams(kept).toString() : "";
  return `https://${host}${port}${pathname}${query}`;
}

export function normalizeMatchTitle(title) {
  return String(title ?? "")
    .replace(EMBEDDED_ANY_URL, " ")
    .replace(/\[link omitted\]/gi, " ")
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\p{P}\p{S}]+/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
}

export function syncableVariant(raw, kind) {
  if (kind !== "wishlist") return { value: null, unsupported: raw != null && String(raw).trim() !== "", omitted: false };
  if (raw === null || raw === undefined) return { value: null, unsupported: false, omitted: false };
  const cleaned = String(raw).replace(/[\x00-\x1f\x7f-\x9f]/g, " ").replace(/\s+/gu, " ").trim();
  if (!cleaned) return { value: null, unsupported: false, omitted: false };
  if (looksLikePaymentOrSecret(cleaned)) return { value: null, unsupported: false, omitted: true };
  const urlInfo = sanitizeTitleUrls(cleaned);
  const sanitized = cleanRawTitle(urlInfo.text);
  if (!sanitized) return { value: null, unsupported: false, omitted: urlInfo.omittedLink };
  if (looksLikePaymentOrSecret(sanitized)) return { value: null, unsupported: false, omitted: true };
  const truncated = truncateUtf16(sanitized, 500).trim();
  if (!truncated) return { value: null, unsupported: false, omitted: urlInfo.omittedLink };
  return {
    value: truncated,
    unsupported: false,
    omitted: urlInfo.omittedLink,
  };
}

export function syncableNotes(raw) {
  if (raw === null || raw === undefined) return { value: null, omitted: false };
  const cleaned = String(raw).replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g, "").trim();
  if (!cleaned) return { value: null, omitted: false };
  if (looksLikePaymentOrSecret(cleaned)) return { value: null, omitted: true };
  const urlInfo = sanitizeTitleUrls(cleaned);
  const sanitized = urlInfo.text.trim();
  if (!sanitized) return { value: null, omitted: urlInfo.omittedLink };
  if (looksLikePaymentOrSecret(sanitized)) return { value: null, omitted: true };
  const truncated = truncateUtf16(sanitized, 2000).trim();
  if (!truncated) return { value: null, omitted: urlInfo.omittedLink };
  return {
    value: truncated,
    omitted: urlInfo.omittedLink,
  };
}

export function localBucket(status) {
  if (status === "active") return "active";
  if (status === "purchased") return "done";
  return "archived";
}

export function remoteBucket(remoteItem) {
  if (remoteItem.archived) return "archived";
  if (remoteItem.status === "done") return "done";
  return "active";
}

export function localToSyncFields(item, kind) {
  const rawTitle = typeof item.title === "string" ? item.title : "";
  const titleUrlInfo = sanitizeTitleUrls(rawTitle);
  const cleanedTitle = cleanRawTitle(titleUrlInfo.text);
  const omittedTitle = Boolean(rawTitle.trim()) && (looksLikePaymentOrSecret(rawTitle) || looksLikePaymentOrSecret(cleanedTitle));
  const title = !omittedTitle && cleanedTitle && cleanedTitle.length <= 500 ? cleanedTitle : null;

  const explicitLink = syncableLink(item.link);
  const link = explicitLink.value ?? titleUrlInfo.extractedLink ?? null;
  const omittedLink = explicitLink.omitted || titleUrlInfo.omittedLink;

  const variantRes = syncableVariant(item.variant, kind);
  const notesRes = syncableNotes(item.notes);
  return {
    fields: {
      title,
      link,
      variant: variantRes.value,
      notes: notesRes.value,
      bucket: localBucket(item.status),
    },
    omittedTitle,
    omittedTitleUrl: titleUrlInfo.omittedLink,
    omittedExplicitLink: explicitLink.omitted,
    omittedLink,
    omittedVariant: variantRes.omitted,
    omittedNotes: notesRes.omitted,
    unsupportedVariant: variantRes.unsupported,
  };
}

export function remoteToSyncFields(remoteItem, kind) {
  const rawTitle = cleanRawTitle(remoteItem.title);
  const titleUrlInfo = sanitizeTitleUrls(rawTitle);
  const explicitLink = syncableLink(remoteItem.link);
  const link = explicitLink.value ?? titleUrlInfo.extractedLink ?? null;
  const variantRes = syncableVariant(remoteItem.variant, kind);
  const notesRes = syncableNotes(remoteItem.notes);
  return {
    title: rawTitle && rawTitle.length <= 500 ? rawTitle : null,
    link,
    variant: variantRes.value,
    notes: notesRes.value,
    bucket: remoteBucket(remoteItem),
  };
}

function remoteToSyncInfo(remoteItem, kind) {
  return {
    fields: remoteToSyncFields(remoteItem, kind),
    hasRawTitle: hasNonBlankText(remoteItem.title),
    hasRawLink: hasNonBlankText(remoteItem.link),
    hasRawVariant: kind === "wishlist" && hasNonBlankText(remoteItem.variant),
    hasRawNotes: hasNonBlankText(remoteItem.notes),
  };
}

function eq(a, b) {
  return (a ?? null) === (b ?? null);
}

function sameFields(a, b) {
  return eq(a.title, b.title) && eq(a.link, b.link) && eq(a.variant, b.variant) && eq(a.notes, b.notes) && eq(a.bucket, b.bucket);
}

function fieldsToRemoteCreatePayload(fields, kind, { includeExternalId } = {}) {
  const payload = {
    title: fields.title,
    link: fields.link ?? null,
    notes: fields.notes ?? null,
    status: fields.bucket === "done" ? "done" : "todo",
    archived: fields.bucket === "archived",
  };
  if (kind === "wishlist") payload.variant = fields.variant ?? null;
  if (includeExternalId != null) payload.external_id = includeExternalId;
  return payload;
}

function fieldsToRemoteUpdatePayload(merged, rFields, remote, kind, { itemId, includeExternalId } = {}) {
  const payload = {};
  if (itemId != null) payload.item_id = itemId;
  if (includeExternalId != null) payload.external_id = includeExternalId;
  if (sameFields(merged, rFields)) return payload;

  payload.title = eq(merged.title, rFields.title) ? remote.title : merged.title;
  if (!eq(merged.link, rFields.link)) payload.link = merged.link ?? null;
  if (kind === "wishlist" && !eq(merged.variant, rFields.variant)) payload.variant = merged.variant ?? null;
  if (!eq(merged.notes, rFields.notes)) payload.notes = merged.notes ?? null;
  if (!eq(merged.bucket, rFields.bucket)) {
    payload.status = merged.bucket === "done" ? "done" : "todo";
    payload.archived = merged.bucket === "archived";
  }
  return payload;
}

function parseMillis(ts) {
  const ms = Date.parse(ts ?? "");
  return Number.isNaN(ms) ? 0 : ms;
}

function normalizeOptionalText(value) {
  if (value === null || value === undefined) return null;
  const cleaned = String(value).replace(/\s+/gu, " ").trim().toLowerCase();
  return cleaned || null;
}

function warningRef(local, lInfo) {
  return lInfo.fields.title
    ? { local_id: local.id, title: lInfo.fields.title }
    : { local_id: local.id };
}

// Compute a deterministic, additive, deduplicated sync or pull plan between
// local wants items and remote Todero items.
// - In mode="pull", no remote mutations are emitted.
// - In mode="sync", existing Todero items are NEVER archived or deleted;
//   explicit remote removal happens only via `todero-list.mjs remove`.
export function planSync({ kind, localItems, remoteItems, syncState, mode = "sync" }) {
  const pullOnly = mode === "pull";
  const localById = new Map(localItems.map(item => [item.id, item]));
  const remoteById = new Map(remoteItems.map(item => [item.item_id, item]));
  const prevEntries = syncState?.items ?? {};

  const localInfoById = new Map(localItems.map(item => [item.id, localToSyncFields(item, kind)]));
  const remoteInfoById = new Map(remoteItems.map(item => [item.item_id, remoteToSyncInfo(item, kind)]));
  const remoteFieldsById = new Map(remoteItems.map(item => [item.item_id, remoteInfoById.get(item.item_id).fields]));

  const matchedLocal = new Set();
  const matchedRemote = new Set();
  const pairs = []; // { local, remote, baseline, hadBaseline, matchedByExternalId }

  // 1. Match items previously recorded in local sync state.
  for (const [localId, meta] of Object.entries(prevEntries)) {
    const local = localById.get(localId);
    const remote = remoteById.get(meta.todero_id);
    if (local && remote) {
      matchedLocal.add(local.id);
      matchedRemote.add(remote.item_id);
      pairs.push({ local, remote, baseline: meta.baseline, hadBaseline: true, matchedByExternalId: false });
    }
  }

  // 2. Match items linked via Todero's external_id (e.g. fresh/recovered state after unlink).
  for (const remote of remoteItems) {
    if (matchedRemote.has(remote.item_id) || !remote.external_id) continue;
    const local = localById.get(remote.external_id);
    if (!local || matchedLocal.has(local.id)) continue;
    matchedLocal.add(local.id);
    matchedRemote.add(remote.item_id);
    const prev = prevEntries[local.id];
    pairs.push({
      local,
      remote,
      baseline: prev?.baseline ?? null,
      hadBaseline: Boolean(prev?.baseline),
      matchedByExternalId: true,
    });
  }

  const localCreates = [];
  const localUpdates = [];
  const remoteUpserts = [];
  const remoteDeletes = []; // Always empty during sync/pull; explicit removal only.
  const unchanged = [];
  const conflicts = [];
  const warnings = [];

  // 3. Reconcile previously mapped items missing on one side.
  //    - If deleted locally (!local && remote): NEVER archive/delete in Todero;
  //      leave remote unmatched so step 4 can re-adopt or step 7 can re-pull it.
  //    - If deleted remotely (local && !remote): archive unchanged local copy.
  for (const [localId, meta] of Object.entries(prevEntries)) {
    const local = localById.get(localId);
    const remote = remoteById.get(meta.todero_id);
    if (local && remote) continue;

    if (local && !remote) {
      if (matchedLocal.has(local.id)) continue;
      matchedLocal.add(local.id);
      const lInfo = localInfoById.get(local.id);
      if (local.status === "active") {
        if (meta.baseline && sameFields(lInfo.fields, meta.baseline)) {
          localUpdates.push({
            local_id: local.id,
            todero_id: null,
            dropMapping: true,
            patch: {},
            bucketAction: "archive",
            baseline: null,
          });
        } else {
          // Local was edited after remote delete: keep local item, drop stale mapping, report conflict.
          conflicts.push({
            local_id: local.id,
            todero_id: meta.todero_id,
            field: "item",
            winner: "local",
            reason: "remote_deleted_local_modified",
          });
        }
      }
    }
  }

  // 4. Adopt & deduplicate unmapped active local items against unmapped adoptable
  //    remote items:
  //    - On shopping lists, exclude `done` remote items so re-adding a recurring
  //      grocery item pushes a fresh active item instead of adopting last week's
  //      checked-off row.
  //    - On wishlists, keep `done` adoption for received gifts (preferring active,
  //      exact canonical URL match, and matching title/variant).
  const unmappedActiveLocal = localItems.filter(item => !matchedLocal.has(item.id) && item.status === "active");
  const unmappedAdoptableRemote = remoteItems.filter(item => {
    if (matchedRemote.has(item.item_id)) return false;
    const bucket = remoteBucket(item);
    if (bucket === "archived") return false;
    if (kind === "shopping" && bucket === "done") return false;
    return true;
  });

  function pickBestRemote(candidates, lCanonicalUrl, lNormTitle, lVariant = null) {
    if (!candidates.length) return null;
    const sorted = [...candidates].sort((a, b) => {
      const aActive = remoteBucket(a) === "active" ? 0 : 1;
      const bActive = remoteBucket(b) === "active" ? 0 : 1;
      if (aActive !== bActive) return aActive - bActive;
      if (kind === "wishlist" && lVariant) {
        const aVar = normalizeOptionalText(remoteFieldsById.get(a.item_id).variant);
        const bVar = normalizeOptionalText(remoteFieldsById.get(b.item_id).variant);
        const aVarExact = aVar === lVariant ? 0 : (aVar === null ? 1 : 2);
        const bVarExact = bVar === lVariant ? 0 : (bVar === null ? 1 : 2);
        if (aVarExact !== bVarExact) return aVarExact - bVarExact;
      }
      const aTitleMatch = lNormTitle && normalizeMatchTitle(a.title) === lNormTitle ? 0 : 1;
      const bTitleMatch = lNormTitle && normalizeMatchTitle(b.title) === lNormTitle ? 0 : 1;
      if (aTitleMatch !== bTitleMatch) return aTitleMatch - bTitleMatch;
      const aUrl = canonicalMatchUrl(remoteFieldsById.get(a.item_id).link);
      const bUrl = canonicalMatchUrl(remoteFieldsById.get(b.item_id).link);
      const aCompat = (!lCanonicalUrl || !aUrl || aUrl === lCanonicalUrl) ? 0 : 1;
      const bCompat = (!lCanonicalUrl || !bUrl || bUrl === lCanonicalUrl) ? 0 : 1;
      return aCompat - bCompat;
    });
    return sorted[0];
  }

  // Pass 4a-1: canonical normalized product URL match with variant compatibility.
  for (const local of unmappedActiveLocal) {
    if (matchedLocal.has(local.id)) continue;
    const lFields = localInfoById.get(local.id).fields;
    const lUrl = canonicalMatchUrl(lFields.link);
    if (!lUrl) continue;
    const lNormTitle = normalizeMatchTitle(lFields.title ?? local.title);
    const lVariant = kind === "wishlist" ? normalizeOptionalText(lFields.variant) : null;
    const urlMatches = unmappedAdoptableRemote.filter(r => {
      if (matchedRemote.has(r.item_id)) return false;
      const rf = remoteFieldsById.get(r.item_id);
      if (canonicalMatchUrl(rf.link) !== lUrl) return false;
      if (kind === "wishlist") {
        const rVariant = normalizeOptionalText(rf.variant);
        if (lVariant && rVariant && lVariant !== rVariant) return false;
      }
      return true;
    });
    const candidate = pickBestRemote(urlMatches, lUrl, lNormTitle, lVariant);
    if (candidate) {
      matchedLocal.add(local.id);
      matchedRemote.add(candidate.item_id);
      pairs.push({ local, remote: candidate, baseline: null, hadBaseline: false, matchedByExternalId: false });
    }
  }

  // Pass 4a-2: canonical normalized product URL match (relaxed variant wording when no compatible match existed).
  for (const local of unmappedActiveLocal) {
    if (matchedLocal.has(local.id)) continue;
    const lFields = localInfoById.get(local.id).fields;
    const lUrl = canonicalMatchUrl(lFields.link);
    if (!lUrl) continue;
    const lNormTitle = normalizeMatchTitle(lFields.title ?? local.title);
    const lVariant = kind === "wishlist" ? normalizeOptionalText(lFields.variant) : null;
    const urlMatches = unmappedAdoptableRemote.filter(
      r => !matchedRemote.has(r.item_id) && canonicalMatchUrl(remoteFieldsById.get(r.item_id).link) === lUrl
    );
    const candidate = pickBestRemote(urlMatches, lUrl, lNormTitle, lVariant);
    if (candidate) {
      matchedLocal.add(local.id);
      matchedRemote.add(candidate.item_id);
      pairs.push({ local, remote: candidate, baseline: null, hadBaseline: false, matchedByExternalId: false });
    }
  }

  // Pass 4b: normalized title match (punctuation/em-dash/case/URL-insensitive),
  // requiring URL compatibility and (on wishlists) variant compatibility.
  for (const local of unmappedActiveLocal) {
    if (matchedLocal.has(local.id)) continue;
    const lFields = localInfoById.get(local.id).fields;
    const lNormTitle = normalizeMatchTitle(lFields.title ?? local.title);
    if (!lNormTitle) continue;
    const lUrl = canonicalMatchUrl(lFields.link);
    const lVariant = kind === "wishlist" ? normalizeOptionalText(lFields.variant) : null;
    const titleMatches = unmappedAdoptableRemote.filter(r => {
      if (matchedRemote.has(r.item_id)) return false;
      if (normalizeMatchTitle(r.title) !== lNormTitle) return false;
      const rf = remoteFieldsById.get(r.item_id);
      const rUrl = canonicalMatchUrl(rf.link);
      if (lUrl && rUrl && rUrl !== lUrl) return false;
      if (kind === "wishlist") {
        const rVariant = normalizeOptionalText(rf.variant);
        if (lVariant && rVariant && lVariant !== rVariant) return false;
      }
      return true;
    });
    const candidate = pickBestRemote(titleMatches, lUrl, lNormTitle, lVariant);
    if (candidate) {
      matchedLocal.add(local.id);
      matchedRemote.add(candidate.item_id);
      pairs.push({ local, remote: candidate, baseline: null, hadBaseline: false, matchedByExternalId: false });
    }
  }

  // 5. Merge every matched pair.
  //    - Newly adopted (!hadBaseline && !matchedByExternalId): preserve every
  //      non-empty Todero field (including raw screened fields); only fill fields
  //      truly missing in Todero from OpenClaw.
  //    - Matched by external_id without a baseline (e.g. after unlink): resolve
  //      differing non-null fields by updated_at instead of blindly letting older
  //      remote values overwrite newer local edits.
  //    - Previously synced (hadBaseline): three-way per-field merge, never
  //      archiving an existing non-archived Todero item during sync.
  const fieldsList = kind === "wishlist" ? ["title", "link", "variant", "notes", "bucket"] : ["title", "link", "notes", "bucket"];

  for (const { local, remote, baseline, hadBaseline, matchedByExternalId } of pairs) {
    const lInfo = localInfoById.get(local.id);
    if (lInfo.omittedTitle) warnings.push({ code: "private_title_omitted", local_id: local.id });
    else if (!lInfo.fields.title) warnings.push({ code: "invalid_title_skipped", local_id: local.id });
    if (lInfo.omittedLink) warnings.push({ code: "private_link_omitted", ...warningRef(local, lInfo) });
    if (lInfo.omittedVariant) warnings.push({ code: "private_variant_omitted", ...warningRef(local, lInfo) });
    if (lInfo.omittedNotes) warnings.push({ code: "private_notes_omitted", ...warningRef(local, lInfo) });
    const lFields = lInfo.fields;
    const rInfo = remoteInfoById.get(remote.item_id);
    const rFields = rInfo.fields;
    // wants represents remotely checked-off ("done") items as "archived" locally
    // (never inventing a purchase record). Treat archived local + done baseline
    // as unchanged so a later sync does not archive the checked-off Todero item.
    const effectiveLocalBucket = (local.status === "archived" && hadBaseline && baseline?.bucket === "done")
      ? "done"
      : lFields.bucket;
    const effectiveLocal = { ...lFields, bucket: effectiveLocalBucket };
    const merged = { ...effectiveLocal };
    const sameRawTitle = cleanRawTitle(local.title) === cleanRawTitle(remote.title);

    for (const field of fieldsList) {
      const lv = effectiveLocal[field] ?? null;
      const rv = rFields[field] ?? null;
      const remoteHasRaw =
        (field === "title" && rInfo.hasRawTitle) ||
        (field === "link" && rInfo.hasRawLink) ||
        (field === "variant" && rInfo.hasRawVariant) ||
        (field === "notes" && rInfo.hasRawNotes);
      const localOmitted =
        (field === "title" && (lInfo.omittedTitle || lFields.title === null)) ||
        (field === "link" && lInfo.omittedExplicitLink) ||
        (field === "variant" && lInfo.omittedVariant) ||
        (field === "notes" && lInfo.omittedNotes);

      if (eq(lv, rv)) {
        merged[field] = lv;
        continue;
      }

      if (field === "title" && sameRawTitle && !lInfo.omittedTitle) {
        merged.title = rv;
        continue;
      }

      if (pullOnly) {
        if (hadBaseline && baseline) {
          const bv = baseline[field] ?? null;
          const lChanged = !eq(lv, bv);
          const rChanged = !eq(rv, bv);
          if (rChanged && !lChanged) {
            merged[field] = rv;
          } else if (lChanged && !rChanged) {
            merged[field] = lv;
          } else {
            merged[field] = rv;
            conflicts.push({ local_id: local.id, todero_id: remote.item_id, field, winner: "remote", local_value: lv, remote_value: rv });
          }
        } else if (matchedByExternalId && lv !== null && rv !== null && parseMillis(local.updated_at) > parseMillis(remote.updated_at)) {
          merged[field] = lv;
        } else {
          merged[field] = (rv !== null || remoteHasRaw) ? rv : lv;
        }
        continue;
      }

      if (hadBaseline && baseline) {
        if (localOmitted && (rv !== null || remoteHasRaw)) {
          merged[field] = rv;
          continue;
        }
        const bv = baseline[field] ?? null;
        const lChanged = !eq(lv, bv);
        const rChanged = !eq(rv, bv);
        if (lChanged && !rChanged) {
          merged[field] = lv;
        } else if (!lChanged && rChanged) {
          merged[field] = rv;
        } else {
          // Both changed the same field differently: newer timestamp wins, report conflict.
          const winner = parseMillis(local.updated_at) > parseMillis(remote.updated_at) ? "local" : "remote";
          merged[field] = winner === "local" ? lv : rv;
          conflicts.push({
            local_id: local.id,
            todero_id: remote.item_id,
            field,
            winner,
            local_value: lv,
            remote_value: rv,
          });
        }
      } else if (matchedByExternalId) {
        // Re-linking via external_id after unlink/state loss: resolve differing
        // non-null fields by updated_at while respecting omitted/screened fields.
        if (localOmitted && (rv !== null || remoteHasRaw)) {
          merged[field] = rv;
        } else if (rv === null && remoteHasRaw) {
          merged[field] = rv;
          if (lv !== null) {
            conflicts.push({
              local_id: local.id,
              todero_id: remote.item_id,
              field,
              winner: "remote",
              reason: "remote_field_preserved",
            });
          }
        } else if (lv !== null && rv !== null) {
          const winner = parseMillis(local.updated_at) > parseMillis(remote.updated_at) ? "local" : "remote";
          merged[field] = winner === "local" ? lv : rv;
          const minorTitleDiff = field === "title" && normalizeMatchTitle(lv) === normalizeMatchTitle(rv);
          const minorLinkDiff = field === "link" && canonicalMatchUrl(lv) !== null && canonicalMatchUrl(lv) === canonicalMatchUrl(rv);
          if (!minorTitleDiff && !minorLinkDiff) {
            conflicts.push({
              local_id: local.id,
              todero_id: remote.item_id,
              field,
              winner,
              local_value: lv,
              remote_value: rv,
            });
          }
        } else {
          merged[field] = rv !== null ? rv : lv;
        }
      } else {
        // First-time link / adoption: NEVER overwrite existing non-empty Todero
        // fields (even if screened); only fill in fields truly missing in Todero.
        if (rv !== null || remoteHasRaw) {
          merged[field] = rv;
          if (lv !== null && rv !== null) {
            const minorTitleDiff = field === "title" && normalizeMatchTitle(lv) === normalizeMatchTitle(rv);
            const minorLinkDiff = field === "link" && canonicalMatchUrl(lv) !== null && canonicalMatchUrl(lv) === canonicalMatchUrl(rv);
            if (!minorTitleDiff && !minorLinkDiff) {
              conflicts.push({
                local_id: local.id,
                todero_id: remote.item_id,
                field,
                winner: "remote",
                local_value: lv,
                remote_value: rv,
              });
            }
          } else if (lv !== null && remoteHasRaw) {
            conflicts.push({
              local_id: local.id,
              todero_id: remote.item_id,
              field,
              winner: "remote",
              reason: "remote_field_preserved",
            });
          }
        } else {
          merged[field] = lv;
        }
      }
    }

    // Never archive an existing non-archived Todero item during sync.
    if (!pullOnly && rFields.bucket !== "archived" && merged.bucket === "archived") {
      merged.bucket = rFields.bucket;
    }

    // Build local patch only for fields that differ from stored local fields,
    // never destroying raw private local fields or wiping valid local fields
    // when Todero holds a screened raw field.
    const storedLocalLink = syncableLink(local.link);
    const localPatch = {};
    if (!lInfo.omittedTitle && !lInfo.omittedTitleUrl && !eq(merged.title, lFields.title) && !eq(merged.title, cleanRawTitle(local.title)) && merged.title) {
      localPatch.title = merged.title;
    }
    if (!storedLocalLink.omitted && !(rInfo.hasRawLink && rFields.link === null && merged.link === null) && !eq(merged.link, storedLocalLink.value)) {
      localPatch.link = merged.link;
    }
    if (kind === "wishlist" && !lInfo.omittedVariant && !(rInfo.hasRawVariant && rFields.variant === null && merged.variant === null) && !eq(merged.variant, lFields.variant)) {
      localPatch.variant = merged.variant;
    }
    if (!lInfo.omittedNotes && !(rInfo.hasRawNotes && rFields.notes === null && merged.notes === null) && !eq(merged.notes, lFields.notes)) {
      localPatch.notes = merged.notes;
    }

    let bucketAction = null;
    let blockedPurchaseReopen = false;
    if (!eq(merged.bucket, effectiveLocalBucket)) {
      if (merged.bucket === "active" && (local.status === "archived" || local.status === "purchased")) {
        if (Boolean(local.purchase) || local.status === "purchased") {
          blockedPurchaseReopen = true;
          conflicts.push({
            local_id: local.id,
            todero_id: remote.item_id,
            field: "bucket",
            winner: "local",
            reason: "purchase_recorded_locally",
          });
        } else {
          bucketAction = "reopen";
        }
      } else if ((merged.bucket === "archived" || merged.bucket === "done") && local.status === "active") {
        bucketAction = "archive";
      }
    }

    // Never attempt to rebind an item already bound to a different store's external_id
    // (Todero rejects conflicting external_id rebinds with Conflict). Only bind when
    // remote has no external_id yet.
    const needsBind = !remote.external_id;
    const includeExternalId = (!remote.external_id || remote.external_id === local.id)
      ? local.id
      : undefined;
    const needsLocal = Object.keys(localPatch).length > 0 || bucketAction !== null;
    const needsRemote = !pullOnly && (!sameFields(merged, rFields) || needsBind);

    const baseSaved = pullOnly ? rFields : merged;
    // If local purchase history blocked reopening, keep baseline.bucket aligned with
    // effectiveLocalBucket so the next sync does not misclassify local as changed and
    // silently overwrite Todero back to done.
    const savedBaseline = blockedPurchaseReopen
      ? { ...baseSaved, bucket: effectiveLocalBucket }
      : baseSaved;
    if (needsLocal) {
      localUpdates.push({
        local_id: local.id,
        todero_id: remote.item_id,
        patch: localPatch,
        bucketAction,
        baseline: savedBaseline,
        remote_updated_at: remote.updated_at,
      });
    }
    if (needsRemote) {
      remoteUpserts.push({
        local_id: local.id,
        item_id: remote.item_id,
        external_id: includeExternalId ?? null,
        payload: fieldsToRemoteUpdatePayload(merged, rFields, remote, kind, {
          itemId: remote.item_id,
          includeExternalId,
        }),
        baseline: savedBaseline,
        reason: sameFields(merged, rFields) ? "bind" : "update",
      });
    }
    if (!needsLocal && !needsRemote) {
      unchanged.push({
        local_id: local.id,
        todero_id: remote.item_id,
        baseline: savedBaseline,
        remote_updated_at: remote.updated_at,
        local_updated_at: local.updated_at,
      });
    }
  }

  // 6. Push remaining unmapped active local items (sync mode only), skipping any
  //    duplicate already represented on the Todero list or queued.
  //    On shopping lists, exclude done and already-matched remote items so a
  //    previously checked-off grocery item does not block a fresh re-addition.
  if (!pullOnly) {
    const remoteRepresented = remoteItems
      .filter(r => {
        const bucket = remoteBucket(r);
        if (bucket === "archived") return false;
        if (kind === "shopping" && (bucket === "done" || matchedRemote.has(r.item_id))) return false;
        return true;
      })
      .map(r => {
        const rf = remoteFieldsById.get(r.item_id);
        return {
          canonicalUrl: canonicalMatchUrl(rf.link),
          normTitle: normalizeMatchTitle(r.title),
          variant: kind === "wishlist" ? normalizeOptionalText(rf.variant) : null,
          notes: normalizeOptionalText(rf.notes),
        };
      });

    for (const local of localItems) {
      if (matchedLocal.has(local.id) || local.status !== "active") continue;
      const lInfo = localInfoById.get(local.id);
      if (!lInfo.fields.title) {
        warnings.push({ code: lInfo.omittedTitle ? "private_title_omitted" : "invalid_title_skipped", local_id: local.id });
        continue;
      }
      if (lInfo.omittedLink) warnings.push({ code: "private_link_omitted", ...warningRef(local, lInfo) });
      if (lInfo.omittedVariant) warnings.push({ code: "private_variant_omitted", ...warningRef(local, lInfo) });
      if (lInfo.omittedNotes) warnings.push({ code: "private_notes_omitted", ...warningRef(local, lInfo) });

      const lUrl = canonicalMatchUrl(lInfo.fields.link);
      const lNormTitle = normalizeMatchTitle(lInfo.fields.title);
      const lVariant = kind === "wishlist" ? normalizeOptionalText(lInfo.fields.variant) : null;
      const lNotes = normalizeOptionalText(lInfo.fields.notes);
      const alreadyOnRemote = remoteRepresented.some(entry =>
        (
          lUrl && entry.canonicalUrl && entry.canonicalUrl === lUrl &&
          (!lVariant || !entry.variant || entry.variant === lVariant)
        ) ||
        (
          lNormTitle && entry.normTitle && entry.normTitle === lNormTitle &&
          (!lUrl || !entry.canonicalUrl || entry.canonicalUrl === lUrl) &&
          (!lVariant || !entry.variant || entry.variant === lVariant) &&
          (!lNotes || !entry.notes || entry.notes === lNotes)
        )
      );
      if (alreadyOnRemote) continue;

      remoteUpserts.push({
        local_id: local.id,
        item_id: null,
        external_id: local.id,
        payload: fieldsToRemoteCreatePayload(lInfo.fields, kind, { includeExternalId: local.id }),
        baseline: lInfo.fields,
        reason: "create",
      });
      remoteRepresented.push({ canonicalUrl: lUrl, normTitle: lNormTitle, variant: lVariant, notes: lNotes });
    }
  }

  // 7. Pull remaining unmapped active remote items into local wants, skipping
  //    exact duplicates already present locally (while leaving Todero untouched).
  const archivedBySync = new Set(
    localUpdates.filter(u => u.bucketAction === "archive").map(u => u.local_id)
  );
  const localRepresented = localItems
    .filter(i => i.status === "active" && !archivedBySync.has(i.id))
    .map(i => {
      const f = localInfoById.get(i.id).fields;
      return {
        canonicalUrl: canonicalMatchUrl(f.link),
        normTitle: normalizeMatchTitle(f.title ?? i.title),
        variant: kind === "wishlist" ? normalizeOptionalText(f.variant) : null,
        notes: normalizeOptionalText(f.notes),
      };
    });

  for (const remote of remoteItems) {
    if (matchedRemote.has(remote.item_id)) continue;
    const rFields = remoteFieldsById.get(remote.item_id);
    if (rFields.bucket !== "active") continue;
    if (!rFields.title) {
      if (hasNonBlankText(remote.title)) {
        warnings.push({ code: "remote_item_not_imported", todero_id: remote.item_id });
      }
      continue;
    }

    const rUrl = canonicalMatchUrl(rFields.link);
    const rNormTitle = normalizeMatchTitle(rFields.title);
    const rVariant = kind === "wishlist" ? normalizeOptionalText(rFields.variant) : null;
    const rNotes = normalizeOptionalText(rFields.notes);
    const alreadyInLocal = localRepresented.some(entry =>
      (
        rUrl && entry.canonicalUrl && entry.canonicalUrl === rUrl &&
        (!rVariant || !entry.variant || entry.variant === rVariant)
      ) ||
      (
        rNormTitle && entry.normTitle && entry.normTitle === rNormTitle &&
        (!rUrl || !entry.canonicalUrl || entry.canonicalUrl === rUrl) &&
        (!rVariant || !entry.variant || entry.variant === rVariant) &&
        (!rNotes || !entry.notes || entry.notes === rNotes)
      )
    );
    if (alreadyInLocal) continue;

    localCreates.push({
      todero_id: remote.item_id,
      remote_external_id: remote.external_id ?? null,
      fields: rFields,
      remote_updated_at: remote.updated_at,
    });
    localRepresented.push({ canonicalUrl: rUrl, normTitle: rNormTitle, variant: rVariant, notes: rNotes });
  }

  return { localCreates, localUpdates, remoteUpserts, remoteDeletes, unchanged, conflicts, warnings };
}
