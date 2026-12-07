#!/usr/bin/env node
// Optional Shop adapter. The wants CLI and the card renderer remain offline.
import { spawnSync } from "node:child_process";
import { readSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { productUrl, renderCard } from "../src/shopping-card.mjs";
import { privateTelegramTarget, sendPrivateTelegram } from "./private-telegram.mjs";

const MAX_STDIN_BYTES = 4 * 1024 * 1024;
const SHOP_VARIANT_GID = /^gid:\/\/shopify\/ProductVariant\/[1-9]\d{0,19}$/;

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function readStdinBounded() {
  const chunks = [];
  let total = 0;
  const buf = Buffer.allocUnsafe(65536);
  for (;;) {
    let n;
    try {
      n = readSync(0, buf, 0, buf.length, null);
    } catch (err) {
      if (err?.code === "EAGAIN") continue;
      if (err?.code === "EOF") break;
      throw err;
    }
    if (n === 0) break;
    total += n;
    if (total > MAX_STDIN_BYTES) throw new Error("Card input exceeds the 4 MiB limit.");
    chunks.push(Buffer.from(buf.subarray(0, n)));
  }
  return Buffer.concat(chunks, total).toString("utf8");
}

function catalogLookup(url, country, currency) {
  const run = spawnSync("shop", ["catalog", "lookup", url, "--country", country, "--currency", currency], {
    encoding: "utf8", timeout: 20_000, maxBuffer: 8 * 1024 * 1024,
  });
  if (run.error || run.signal || run.status !== 0 || !run.stdout) return;
  let result;
  try { result = JSON.parse(run.stdout); } catch { return; }
  if (result?.ok === true && Array.isArray(result.data?.products)) return result.data.products;
}

export function buildRecommendation(input, { shared = false, lookup = catalogLookup } = {}) {
  if (!isPlainObject(input)) throw new Error("Recommendation input must be a JSON object.");
  if (Object.hasOwn(input, "offer") && input.offer !== undefined) return renderCard(input, { shared });
  const url = productUrl(input.url);
  if (
    typeof input.country !== "string" || !/^[A-Z]{2}$/.test(input.country) ||
    typeof input.currency !== "string" || !/^[A-Z]{3}$/.test(input.currency)
  ) {
    throw new Error("Specify the shopper's country and currency for the Shop lookup.");
  }
  if (Object.hasOwn(input, "selectedShopVariant") && input.selectedShopVariant !== undefined) {
    if (typeof input.selectedShopVariant !== "string" || !SHOP_VARIANT_GID.test(input.selectedShopVariant)) {
      throw new Error("selectedShopVariant must be a Shopify ProductVariant ID.");
    }
  }
  if (input.available === false) return renderCard(input, { shared });
  const target = new URL(url);
  const variantParams = target.searchParams.getAll("variant");
  let id = null;
  if (variantParams.length > 0) {
    const distinct = new Set(variantParams);
    if (distinct.size > 1 || !/^[1-9]\d{0,19}$/.test(variantParams[0])) {
      throw new Error("The product URL contains conflicting or invalid variant parameters.");
    }
    id = variantParams[0];
  }
  const products = lookup(url, input.country, input.currency);
  const variants = (Array.isArray(products) ? products : [])
    .flatMap(p => (Array.isArray(p?.variants) ? p.variants : []))
    .filter(v => {
      if (!isPlainObject(v) || !Array.isArray(v.inputs) || typeof v.url !== "string") return false;
      if (!v.inputs.some(i => isPlainObject(i) && i.id === url)) return false;
      const returned = URL.parse(v.url);
      if (!returned || returned.protocol !== "https:") return false;
      return returned.origin === target.origin && returned.pathname === target.pathname &&
        (!id || v.id === "gid://shopify/ProductVariant/" + id);
    });
  const selected = input.selectedShopVariant;
  const matches = selected ? variants.filter(v => v.id === selected) : variants;
  if (!matches.length && selected) throw new Error("The selected Shop variant no longer matches this listing.");
  if (!matches.length) return renderCard(input, { shared });
  if (matches.length !== 1) throw new Error("Several Shop variants match; select the requested option and render its exact offer.");
  const offer = matches[0];
  // Without a variant in the URL, Shop can return just the featured option for
  // a multi-option listing. Ask the caller to match the option before showing it.
  if (!id && !offer.inputs.some(i => isPlainObject(i) && i.id === url && i.match === "exact") && selected !== offer.id) {
    throw new Error("Confirm the Shop selection, then supply selectedShopVariant: " + JSON.stringify({ id: offer.id, title: offer.title, options: offer.options }));
  }
  return renderCard({ offer, detail: input.detail }, { shared });
}

function isDirectEntrypoint() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]);
  } catch {
    return false;
  }
}

if (isDirectEntrypoint()) {
  try {
    const { values } = parseArgs({ options: {
      shared: { type: "boolean" }, "telegram-private": { type: "string" }, account: { type: "string" },
    } });
    const target = privateTelegramTarget(values);
    const raw = readStdinBounded();
    let parsed;
    try { parsed = JSON.parse(raw); } catch { throw new Error("Recommendation input must be valid JSON."); }
    const card = buildRecommendation(parsed, { shared: values.shared });
    if (!target) {
      console.log(JSON.stringify(card));
    } else {
      console.log(JSON.stringify(sendPrivateTelegram(card, target, values.account)));
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 2;
  }
}
