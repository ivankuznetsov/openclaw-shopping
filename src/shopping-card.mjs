import { createHash, randomUUID } from "node:crypto";
import { currencyExponent } from "./money.mjs";
import { invalid, validateName } from "./validate.mjs";

export function productUrl(value) {
  let url;
  try { url = new URL(value); } catch { invalid("a complete HTTPS product URL is required"); }
  if (url.protocol !== "https:" || url.username || url.password) invalid("use a public HTTPS product URL");
  return value;
}

export function webReference(url) {
  return "w" + createHash("sha256").update(productUrl(url)).digest("hex").slice(0,24);
}

export function savedProductIdentity(link) {
  const url = new URL(productUrl(link));
  // Shop assigns a fresh attribution tag on each lookup. Preserve the variant
  // and all other product/merchant parameters when comparing saved links.
  if (/^\d+$/.test(url.searchParams.get("variant") ?? "")) {
    for (const key of ["_gsid","utm_source","utm_medium","utm_campaign"]) url.searchParams.delete(key);
  }
  return url.href;
}

const lists = { wish: "Wishlist", list: "Shopping list" };
function callback(label, value) {
  return { label, action: { type: "callback", value } };
}

export function readTap(value) {
  const browse = /^shopping (view|share|todero) (wish|list)$/.exec(value);
  if (browse) return {action: browse[1], list: lists[browse[2]]};
  const match = /^shopping (wish|list|cart) (s[1-9]\d{0,19}|w[0-9a-f]{24})(?: ([A-Za-z0-9_-]{22}))?$/.exec(value);
  if (!match) invalid("unrecognized shopping button");
  const [,action,reference,nonce] = match;
  const variant = reference.startsWith("s") ? "gid://shopify/ProductVariant/" + reference.slice(1) : undefined;
  if (action === "cart") {
    if (!variant || !nonce) invalid("cart button requires a Shop variant and request key");
    const bytes = Buffer.from(nonce, "base64url");
    if (bytes.toString("base64url") !== nonce) invalid("invalid cart request key");
    const idempotencyKey = bytes.toString("hex").replace(/^(........)(....)(....)(....)(............)$/, "$1-$2-$3-$4-$5");
    return {action, variant, idempotencyKey};
  }
  if (nonce) invalid("unexpected request key on list button");
  return {action, list: lists[action], reference, variant};
}

function shopProduct(offer) {
  const match = /^gid:\/\/shopify\/ProductVariant\/([1-9]\d{0,19})$/.exec(offer.id);
  if (!match) invalid("use the selected Shop variant");
  const variant = match[1];
  const product = new URL(productUrl(offer.url));
  if (product.searchParams.getAll("variant").some(value => value !== variant)) {
    invalid("the Shop product URL identifies a different variant");
  }
  if (offer.checkout_url) {
    const checkout = new URL(productUrl(offer.checkout_url));
    const line = /^\/(?:buy|cart)\/([^/]+)\/?$/.exec(checkout.pathname);
    if (line && /^\d+:/.test(line[1]) && line[1] !== variant + ":1") {
      invalid("the Shop checkout link identifies a different variant or quantity");
    }
    if (checkout.searchParams.getAll("variant").some(value => value !== variant)) {
      invalid("the Shop checkout URL identifies a different variant");
    }
  }
  const { amount, currency } = offer.price ?? {};
  if (!Number.isSafeInteger(amount) || amount < 0) invalid("expected a Shop price in minor units");
  const price = new Intl.NumberFormat("en-GB",{style: "currency", currency}).format(amount / 10 ** currencyExponent(currency));
  return {
    title: offer.title, seller: offer.seller?.name, url: offer.url, price,
    options: offer.options?.map(({name,label}) => name + ": " + label).join(" · "),
    media: offer.media?.find(m => m.type === "image")?.url,
    checkout: offer.checkout_url, available: offer.availability?.available === true,
    cartSupported: typeof offer.seller?.domain === "string" && offer.seller.domain.length > 0,
    reference: "s" + match[1],
  };
}

export function renderCard(input, {shared = false} = {}) {
  const p = input.offer ? shopProduct(input.offer) : input;
  const url = productUrl(p.url);
  const title = validateName(p.title, "product title");
  const seller = validateName(p.seller, "seller");
  const available = p.available === true;
  const buy = available && (input.offer && !shared ? p.checkout : url);
  const reference = input.offer ? p.reference : webReference(url);
  const primary = [{label: (buy ? "Buy at " : "View at ") + seller, action: {type:"url", url:productUrl(buy || url)}}];
  if (!shared && input.offer && available && p.cartSupported) {
    primary.push(callback("Add to cart", "shopping cart " + reference + " " + Buffer.from(randomUUID().replaceAll("-",""), "hex").toString("base64url")));
  }
  const blocks = [{type:"buttons", buttons:primary}];
  if (!shared) blocks.push({type:"buttons", buttons:[
    callback("Add to wishlist", "shopping wish " + reference),
    callback("Add to shopping list", "shopping list " + reference),
  ]});
  if (buy && buy !== url) blocks.push({type:"buttons", buttons:[
    {label:"Product details", action:{type:"url", url}},
  ]});
  const message = [[title,p.price].filter(Boolean).join(" · "),seller,p.options,input.detail].filter(Boolean).join("\n");
  return {action:"send",message,...(p.media ? {media:productUrl(p.media)} : {}),presentation:{blocks}};
}
