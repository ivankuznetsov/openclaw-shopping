import assert from "node:assert/strict";
import { readTelegramExport } from "./telegram-export-evidence.mjs";

export const comparisonPrompt = "I saw two Rhodia A6 pads at Cult Pens, a wirebound one and a stapled one. Can you show me both with pictures? Which would you get?";
const stapledPath = "/products/rhodia-head-stapled-notepad-no-13-a6-105-x-148-orange";
const windowSeconds = 30 * 60;
const positive = value => Number.isSafeInteger(value) && value > 0;
const priced = /(?:(?:£\s*|\bGBP\s*)\d+(?:,\d{3})*(?:\.\d{2})?(?!\d|[.,]\d)|(?<![\d.,])\d+(?:,\d{3})*(?:\.\d{2})?\s*GBP\b)/i;

function photoKey(row) {
  if (!row || !positive(row.width) || !positive(row.height) || !positive(row.photo_file_size)) return null;
  if ((typeof row.photo_id === "string" || Number.isSafeInteger(row.photo_id)) && /^[1-9]\d*$/.test(String(row.photo_id))) {
    return "id:" + row.photo_id;
  }
  if (typeof row.photo !== "string" || !row.photo) return null;
  // Desktop can omit the bytes and replace both export paths with the same placeholder.
  return JSON.stringify([row.photo, row.width, row.height, row.photo_file_size]);
}

function offerLink(values, wireboundUrl) {
  const identities = new Set();
  for (const value of values) {
    if (typeof value !== "string") continue;
    const url = URL.parse(value);
    if (!url || url.origin !== wireboundUrl.origin || url.username || url.password || url.hash) continue;
    // A live product page may change its default variant. Accept the product
    // permalink or a Shopify variant on that page, including other cover colours.
    if (url.search && !/^\?variant=[1-9]\d*$/.test(url.search)) continue;
    if (url.pathname === wireboundUrl.pathname) identities.add("wirebound");
    else if (url.pathname === stapledPath || url.pathname === stapledPath.replace(/orange$/, "black")) identities.add("stapled");
  }
  return identities.size === 1 ? [...identities][0] : null;
}

function richText(span, links, depth = 0) {
  if (!span || depth > 32) return "";
  switch (span.type) {
    case "plain": return typeof span.text === "string" ? span.text : "";
    case "concat": return Array.isArray(span.text) ? span.text.map(s => richText(s, links, depth + 1)).join("") : "";
    case "text_link":
    case "link":
      links.push(span.href);
      return richText(span.text, links, depth + 1);
    case "bold": case "italic": case "underline": case "marked":
      return richText(span.text, links, depth + 1);
    default: return "";
  }
}

function richComparison(row, wireboundUrl) {
  const rich = row.rich_message;
  if (rich?.part || !Array.isArray(rich?.blocks)) return null;
  const pieces = [];
  for (const block of rich.blocks) {
    if (block?.type === "photo") {
      const photo = photoKey(block);
      if (!photo) return null;
      pieces.push({ photo });
    } else if (block?.type === "paragraph" || block?.type === "subheader" || block?.type === "header") {
      const links = [];
      const text = richText(block.text, links);
      // With a photo, title, separate linked label and price paragraph, the
      // contiguous text run is still the caption for that photo.
      if (pieces.at(-1)?.lines) pieces.at(-1).lines.push({ links, text });
      else pieces.push({ lines: [{ links, text }] });
    }
  }
  const layout = pieces.flatMap(piece => {
    if (piece.photo) return [piece];
    const offer = offerLink(piece.lines.flatMap(line => line.links), wireboundUrl);
    return offer && piece.lines.some(line => priced.test(line.text)) ? [{ offer }] : [];
  });
  if (layout.length !== 4) return null;
  const offers = [];
  for (let i = 0; i < 4; i += 2) {
    const a = layout[i], b = layout[i + 1];
    const offer = a.offer ?? b.offer, photo = a.photo ?? b.photo;
    if (!offer || !photo) return null;
    offers.push({ offer, photo });
  }
  return offers;
}

function nativeCard(row, wireboundUrl, expectedButton) {
  const photo = photoKey(row);
  if (!photo || !Array.isArray(row.inline_bot_buttons) || !row.inline_bot_buttons.every(Array.isArray)) return {};
  const allButtons = row.inline_bot_buttons.flat();
  const buttons = allButtons.filter(b => b?.type === "url" && typeof b.text === "string" && b.text.trim());
  const offer = offerLink(buttons.map(button => button.data), wireboundUrl);
  const exactButton = buttons.length === 1 && allButtons.length === 1 &&
    buttons[0].text === expectedButton.label && buttons[0].data === expectedButton.action.url;
  return { offer, photo, exactButton };
}

export function verifyTelegramProductCards(file, botId, since, card) {
  const start = typeof since === "string" ? Date.parse(since) / 1000 : NaN;
  assert.ok(typeof since === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(since) &&
    Number.isSafeInteger(start) && start >= 0 &&
    new Date(start * 1000).toISOString().replace(".000Z", "Z") === since,
    "Use an inclusive UTC start time such as 2026-11-29T12:38:55Z.");
  const bot = "user" + botId;
  const button = card.presentation.blocks[0].buttons[0];
  const wireboundUrl = new URL(button.action.url);
  const allMessages = readTelegramExport(file, botId, row => ({
    comparison: richComparison(row, wireboundUrl),
    native: nativeCard(row, wireboundUrl, button),
  }));
  const nonBotActors = new Set(allMessages.filter(m => m.actor !== bot).map(m => m.actor));
  assert.ok(nonBotActors.size <= 1, "The private chat contains an unexpected sender.");
  const messages = allMessages.filter(m => m.time >= start && m.time < start + windowSeconds);
  const prompts = messages.filter(m => m.actor !== bot && m.original && !m.edited && m.text === comparisonPrompt);
  assert.ok(prompts.length === 1, "Expected one original shopper comparison request in the supplied 30-minute window.");
  const [prompt] = prompts;
  assert.ok(allMessages.every(m => m.actor === prompt.actor || m.actor === bot), "The private chat contains an unexpected sender.");
  const following = messages.filter(m => m.id > prompt.id);
  const nextOwner = following.find(m => m.actor === prompt.actor);
  const responses = following.filter(m => m.actor === bot && (!nextOwner || m.id < nextOwner.id) &&
    (m.replyTo == null || m.replyTo === prompt.id));
  const delivered = responses.flatMap(m => {
    if (m.attachment?.comparison) return m.attachment.comparison.map(value => ({ ...value, id: m.id }));
    const native = m.attachment?.native;
    return m.original && native?.offer && priced.test(m.text) ? [{ offer: native.offer, photo: native.photo, id: m.id }] : [];
  });
  assert.ok(delivered.length === 2 && new Set(delivered.map(d => d.offer)).size === 2 &&
    new Set(delivered.map(d => d.photo)).size === 2,
    "Expected two distinct Rhodia product photos, each paired with its retailer link and GBP price.");
  // This separately sent reference card is a later delivery, distinct from the comparison.
  const reference = following.filter(m => m.actor === bot && m.id > delivered.at(-1).id &&
    (m.replyTo == null || m.replyTo === prompt.id) && m.original && m.text === card.message && m.attachment?.native.exactButton);
  assert.ok(reference.length === 1, "Expected one later bot photo with the canonical caption and exact retailer URL button.");
  return {
    method: "telegram-desktop-single-chat-export",
    comparison: { requestedByShopper: true, distinctProductPhotos: 2, linkedOffersWithPrices: 2 },
    standaloneCard: { nativePhoto: true, exactCaption: true, exactRetailerButton: true },
  };
}
