#!/usr/bin/env node
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { parseArgs } from "node:util";
import { renderCard } from "../src/shopping-card.mjs";
import { verifyTelegramProductCards } from "./telegram-product-card-evidence.mjs";

const usage = `Usage: node scripts/verify-product-cards.mjs <built OpenClaw package directory>
  [--telegram-export <single-chat.json> --bot-id <numeric bot id> --since <inclusive UTC start, YYYY-MM-DDTHH:MM:SSZ>]`;
let args;
try {
  args = parseArgs({ allowPositionals: true, options: {
    help: { type: "boolean" }, "telegram-export": { type: "string" }, "bot-id": { type: "string" }, since: { type: "string" },
  } });
} catch { console.error(usage); process.exit(2); }
const { "telegram-export": file, "bot-id": botId, since, help } = args.values;
const privateOptions = [file, botId, since].filter(value => value !== undefined);
if (help || args.positionals.length !== 1 || (privateOptions.length !== 0 && privateOptions.length !== 3)) {
  console.error(usage);
  process.exit(help ? 0 : 2);
}
const [root] = args.positionals;

const built = pathToFileURL(resolve(root, "dist") + "/");
const { renderPresentationForDelivery } = await import(new URL("plugin-sdk/interactive-runtime.js", built));
const { version } = JSON.parse(await readFile(new URL("../package.json", built), "utf8"));
const historicalCard = JSON.parse(await readFile(new URL("../examples/product-card.json", import.meta.url), "utf8"));
const card = renderCard({offer: {
  id: "gid://shopify/ProductVariant/100", title: "Pocket notebook",
  url: "https://stationery.example/products/pocket?variant=100", checkout_url: "https://stationery.example/buy/100:1",
  seller: {name: "Stationery", domain: "stationery.example"}, availability: {available:true}, price: {amount:350, currency:"GBP"},
  media:[{type:"image",url:historicalCard.media}],
}});
const callbacks = card.presentation.blocks.flatMap(block => block.buttons).filter(button => button.action.type === "callback");
const { label, action } = card.presentation.blocks[0].buttons[0];
assert.equal(card.action, "send");
assert.equal(action.type, "url");
assert.ok(label && card.message && card.media);
assert.equal(new URL(action.url).protocol, "https:");
assert.equal(new URL(card.media).protocol, "https:");

const payload = { text: card.message, mediaUrl: card.media, presentation: card.presentation };
const surfaces = { telegram: "1234567", discord: "channel:234567891234567890", slack: "C12345" };
const results = {};
for (const [channel, target] of Object.entries(surfaces)) {
  const module = await import(new URL(`extensions/${channel}/channel-plugin-api.js`, built));
  const adapter = module[`${channel}Plugin`].outbound;
  const ctx = { cfg: {}, to: target, text: card.message, payload };
  const capabilities = await adapter.resolvePresentationCapabilities?.(ctx) ?? adapter.presentationCapabilities;
  const rendered = await renderPresentationForDelivery({
    presentationCapabilities: capabilities,
    renderPresentation: (adapted, sourcePresentation) => adapter.renderPresentation({
      ctx: { ...ctx, payload: adapted }, payload: adapted, presentation: adapted.presentation,
      sourcePresentation, capabilities,
    }),
  }, payload);
  assert.equal(rendered.text, card.message, channel + " caption");
  assert.equal(rendered.mediaUrl, card.media, channel + " photo");

  if (channel === "discord") {
    const blocks = rendered.channelData.discord.presentationComponents.blocks;
    const buttons = blocks.filter(block => block.type === "actions").flatMap(block => block.buttons);
    assert.ok(buttons.some(button => button.style === "link" && button.label === label && button.url === action.url));
    for (const expected of callbacks) assert.ok(buttons.some(b => b.label === expected.label && b.style !== "link"), expected.label);
    results.discord = { checked: "outbound renderer", control: "link button", photoUrlRetained: true };
    continue;
  }

  // These adapters accept an injected provider transport. Inspect their final
  // send units without bot credentials, network access or a real destination.
  const calls = [];
  const capture = async (to, text, options) => {
    calls.push({ to, text, options });
    return { messageId: String(calls.length), channelId: to, chatId: to, ts: "1.000" };
  };
  await adapter.sendPayload({ ...ctx, payload: rendered, deps: { [channel]: capture } });
  assert.ok(calls.every(call => call.to === target));
  if (channel === "telegram") {
    assert.equal(calls.length, 1);
    const [call] = calls;
    assert.equal(call.text, card.message);
    assert.equal(call.options.mediaUrl, card.media);
    assert.ok(call.options.buttons.flat().some(button => button.text === label && button.url === action.url));
    for (const expected of callbacks) assert.ok(call.options.buttons.flat().some(b => b.text === expected.label && b.callback_data), expected.label);
    results.telegram = { checked: "provider transport input", control: "inline URL button", photoAndCaptionTogether: true };
  } else {
    assert.ok(calls.some(call => call.options.mediaUrl === card.media));
    const blocks = calls.flatMap(call => call.options.blocks ?? []);
    assert.ok(blocks.some(block => block.type === "section" && block.text?.text === card.message));
    const controls = blocks.filter(block => block.type === "actions").flatMap(block => block.elements);
    assert.ok(controls.some(button => button.type === "button" && button.text.text === label && button.url === action.url));
    for (const expected of callbacks) assert.ok(controls.some(b => b.text?.text === expected.label && b.action_id && !b.url), expected.label);
    results.slack = { checked: "provider transport input", control: "Block Kit URL button", sendUnits: calls.length };
  }
}

results.checkedActionLabels = callbacks.map(b => b.label);
const plain = await renderPresentationForDelivery({}, payload);
assert.ok(plain.text.includes(card.message) && plain.text.includes(label) && plain.text.includes(action.url));
assert.equal(plain.mediaUrl, card.media);
results.plain = { checked: "core text fallback", captionAndRetailerLink: true };
if (file !== undefined) {
  try { results.telegramClient = verifyTelegramProductCards(file, botId, since, historicalCard); }
  catch (error) { console.error(error.message); process.exit(1); }
}
console.log(JSON.stringify({ openclaw: version, results }, null, 2));
