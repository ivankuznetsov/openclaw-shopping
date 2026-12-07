#!/usr/bin/env node
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { parseArgs } from "node:util";
import { readTap, renderCard } from "../src/shopping-card.mjs";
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
if (
  help ||
  args.positionals.length !== 1 ||
  !args.positionals[0].trim() ||
  (privateOptions.length !== 0 && (privateOptions.length !== 3 || privateOptions.some(v => !v.trim())))
) {
  console.error(usage);
  process.exit(help ? 0 : 2);
}
const [root] = args.positionals;

const built = pathToFileURL(resolve(root, "dist") + "/");
let renderPresentationForDelivery;
let version;
let historicalCard;
try {
  ({ renderPresentationForDelivery } = await import(new URL("plugin-sdk/interactive-runtime.js", built)));
  ({ version } = JSON.parse(await readFile(new URL("../package.json", built), "utf8")));
  historicalCard = JSON.parse(await readFile(new URL("../examples/product-card.json", import.meta.url), "utf8"));
} catch (error) {
  console.error(`Could not load built OpenClaw package at ${root}: ${error.message}`);
  process.exit(1);
}

function unwrapTelegramCallback(data) {
  const match = /^tg(?:cb|ac)1:[0-9a-z]{5}:(.+)$/.exec(data);
  return match ? match[1] : data;
}

const maxVariantId = "99999999999999999999";
const cardOffer = {
  id: `gid://shopify/ProductVariant/${maxVariantId}`,
  title: "Pocket notebook",
  url: `https://stationery.example/products/pocket?variant=${maxVariantId}`,
  checkout_url: `https://stationery.example/buy/${maxVariantId}:1`,
  seller: { name: "Stationery", domain: "stationery.example" },
  availability: { available: true },
  price: { amount: 350, currency: "GBP" },
  media: [{ type: "image", url: historicalCard.media }],
};
const card = renderCard({ offer: cardOffer });
const sharedCard = renderCard({ offer: cardOffer }, { shared: true });
const longSellerCard = renderCard({
  offer: { ...cardOffer, seller: { name: "Stationery " + "Emporium ".repeat(10), domain: "stationery.example" } },
  detail: "UK postage calculated at checkout. " + "Notes. ".repeat(180),
});
const callbacks = card.presentation.blocks.flatMap(block => block.buttons).filter(button => button.action.type === "callback");
const { label, action } = card.presentation.blocks[0].buttons[0];
assert.equal(card.action, "send");
assert.equal(action.type, "url");
assert.ok(label && card.message && card.media);
assert.ok(card.message.length <= 1024 && longSellerCard.message.length <= 1024);
assert.equal(new URL(action.url).protocol, "https:");
assert.equal(new URL(card.media).protocol, "https:");
assert.deepEqual(
  sharedCard.presentation.blocks.flatMap(block => block.buttons).map(b => ({ type: b.action.type, url: b.action.url })),
  [{ type: "url", url: cardOffer.url }],
);

async function renderAcrossChannel(channel, target, targetCard) {
  const module = await import(new URL(`extensions/${channel}/channel-plugin-api.js`, built));
  const adapter = module[`${channel}Plugin`].outbound;
  const payload = { text: targetCard.message, ...(targetCard.media ? { mediaUrl: targetCard.media } : {}), presentation: targetCard.presentation };
  const ctx = { cfg: {}, to: target, text: targetCard.message, payload };
  const capabilities = await adapter.resolvePresentationCapabilities?.(ctx) ?? adapter.presentationCapabilities;
  const rendered = await renderPresentationForDelivery({
    presentationCapabilities: capabilities,
    renderPresentation: (adapted, sourcePresentation) => adapter.renderPresentation({
      ctx: { ...ctx, payload: adapted }, payload: adapted, presentation: adapted.presentation,
      sourcePresentation, capabilities,
    }),
  }, payload);
  return { adapter, ctx, rendered };
}

const payload = { text: card.message, mediaUrl: card.media, presentation: card.presentation };
const surfaces = { telegram: "1234567", discord: "channel:234567891234567890", slack: "C12345" };
const results = {};
for (const [channel, target] of Object.entries(surfaces)) {
  const { adapter, ctx, rendered } = await renderAcrossChannel(channel, target, card);
  assert.equal(rendered.text, card.message, channel + " caption");
  assert.equal(rendered.mediaUrl, card.media, channel + " photo");

  const { rendered: renderedShared } = await renderAcrossChannel(channel, target, sharedCard);
  const { rendered: renderedLong } = await renderAcrossChannel(channel, target, longSellerCard);

  if (channel === "discord") {
    const blocks = rendered.channelData.discord.presentationComponents.blocks;
    const buttons = blocks.filter(block => block.type === "actions").flatMap(block => block.buttons);
    assert.ok(buttons.some(button => button.style === "link" && button.label === label && button.url === action.url));
    for (const expected of callbacks) assert.ok(buttons.some(b => b.label === expected.label && b.style !== "link"), expected.label);
    const sharedButtons = renderedShared.channelData.discord.presentationComponents.blocks
      .filter(block => block.type === "actions").flatMap(block => block.buttons);
    assert.deepEqual(sharedButtons.map(b => ({ style: b.style, url: b.url })), [{ style: "link", url: cardOffer.url }]);
    assert.ok(renderedLong.channelData?.discord?.presentationComponents, "discord long card retains components");
    results.discord = { checked: "outbound renderer", control: "link button", photoUrlRetained: true };
    continue;
  }

  // These adapters accept an injected provider transport. Inspect their final
  // send units without bot credentials, network access or a real destination.
  const captureFor = async renderedPayload => {
    const calls = [];
    const capture = async (to, text, options) => {
      calls.push({ to, text, options });
      return { messageId: String(calls.length), channelId: to, chatId: to, ts: "1.000" };
    };
    await adapter.sendPayload({ ...ctx, payload: renderedPayload, deps: { [channel]: capture } });
    assert.ok(calls.every(call => call.to === target));
    return calls;
  };

  const calls = await captureFor(rendered);
  const sharedCalls = await captureFor(renderedShared);
  const longCalls = await captureFor(renderedLong);

  if (channel === "telegram") {
    assert.equal(calls.length, 1);
    const [call] = calls;
    assert.equal(call.text, card.message);
    assert.equal(call.options.mediaUrl, card.media);
    const tgButtons = call.options.buttons.flat();
    assert.ok(tgButtons.some(button => button.text === label && button.url === action.url));
    for (const expected of callbacks) {
      const renderedBtn = tgButtons.find(b => b.text === expected.label && b.callback_data);
      assert.ok(renderedBtn, expected.label);
      assert.ok(Buffer.byteLength(renderedBtn.callback_data, "utf8") <= 64, `${expected.label} callback_data <= 64 bytes`);
      const decoded = readTap(unwrapTelegramCallback(renderedBtn.callback_data));
      assert.equal(decoded.variant, cardOffer.id, `${expected.label} round-trip variant`);
    }
    const sharedBtns = sharedCalls.flatMap(c => (c.options.buttons ?? []).flat());
    assert.deepEqual(sharedBtns.map(b => ({ url: b.url, cb: b.callback_data })), [{ url: cardOffer.url, cb: undefined }]);
    assert.equal(longCalls.length, 1);
    assert.ok(longCalls[0].text.length <= 1024, "telegram long caption <= 1024");
    results.telegram = { checked: "provider transport input", control: "inline URL button", photoAndCaptionTogether: true };
  } else {
    assert.ok(calls.some(call => call.options.mediaUrl === card.media));
    const blocks = calls.flatMap(call => call.options.blocks ?? []);
    assert.ok(blocks.some(block => block.type === "section" && block.text?.text === card.message));
    const controls = blocks.filter(block => block.type === "actions").flatMap(block => block.elements);
    assert.ok(controls.some(button => button.type === "button" && button.text.text === label && button.url === action.url));
    for (const expected of callbacks) assert.ok(controls.some(b => b.text?.text === expected.label && b.action_id && !b.url), expected.label);
    const sharedControls = sharedCalls.flatMap(call => call.options.blocks ?? [])
      .filter(block => block.type === "actions").flatMap(block => block.elements);
    assert.deepEqual(sharedControls.map(b => b.url), [cardOffer.url]);
    const longControls = longCalls.flatMap(call => call.options.blocks ?? [])
      .filter(block => block.type === "actions").flatMap(block => block.elements);
    assert.ok(longControls.some(b => b.text?.text === "Add to cart"), "slack long seller retains Add to cart button");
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
