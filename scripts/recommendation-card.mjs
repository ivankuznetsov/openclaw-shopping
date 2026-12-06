#!/usr/bin/env node
// Optional Shop adapter. The wants CLI and the card renderer remain offline.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { productUrl, renderCard } from "../src/shopping-card.mjs";
import { privateTelegramTarget, sendPrivateTelegram } from "./private-telegram.mjs";

function catalogLookup(url, country, currency) {
  const run = spawnSync("shop", ["catalog","lookup",url,"--country",country,"--currency",currency], {
    encoding:"utf8", timeout:20_000, maxBuffer:8*1024*1024,
  });
  if (run.error || run.status !== 0) return;
  const result = JSON.parse(run.stdout);
  if (result.ok) return result.data.products;
}

export function buildRecommendation(input, {shared = false, lookup = catalogLookup} = {}) {
  if (input.offer) return renderCard(input, {shared});
  const url = productUrl(input.url);
  if (!/^[A-Z]{2}$/.test(input.country) || !/^[A-Z]{3}$/.test(input.currency)) {
    throw new Error("Specify the shopper's country and currency for the Shop lookup.");
  }
  if (input.available === false) return renderCard(input, {shared});
  const products = lookup(url, input.country, input.currency);
  const target = new URL(url);
  const id = target.searchParams.get("variant");
  const variants = (products ?? []).flatMap(p => p.variants ?? []).filter(v => {
    if (!v.inputs?.some(i => i.id === url) || !v.url) return false;
    const returned = new URL(v.url);
    return returned.origin === target.origin && returned.pathname === target.pathname &&
      (!id || v.id === "gid://shopify/ProductVariant/" + id);
  });
  const selected = input.selectedShopVariant;
  const matches = selected ? variants.filter(v => v.id === selected) : variants;
  if (!matches.length && selected) throw new Error("The selected Shop variant no longer matches this listing.");
  if (!matches.length) return renderCard(input, {shared});
  if (matches.length !== 1) throw new Error("Several Shop variants match; select the requested option and render its exact offer.");
  const offer = matches[0];
  // Without a variant in the URL, Shop can return just the featured option for
  // a multi-option listing. Ask the caller to match the option before showing it.
  if (!id && !offer.inputs.some(i => i.id === url && i.match === "exact") && input.selectedShopVariant !== offer.id) {
    throw new Error("Confirm the Shop selection, then supply selectedShopVariant: " + JSON.stringify({id:offer.id,title:offer.title,options:offer.options}));
  }
  return renderCard({offer, detail:input.detail}, {shared});
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const { values } = parseArgs({options:{
      shared:{type:"boolean"}, "telegram-private":{type:"string"}, account:{type:"string"},
    }});
    const target = privateTelegramTarget(values);
    const card = buildRecommendation(JSON.parse(readFileSync(0,"utf8")), {shared:values.shared});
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
