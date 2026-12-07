import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { comparisonPrompt, verifyTelegramProductCards } from "../scripts/telegram-product-card-evidence.mjs";

const card = JSON.parse(readFileSync(new URL("../examples/product-card.json", import.meta.url)));
const botId = "131415", buyer = "user212223", bot = "user" + botId;
const since = "2026-11-29T12:00:00Z", start = Date.parse(since) / 1000;
const wirebound = card.presentation.blocks[0].buttons[0].action.url;
const stapled = "https://cultpens.com/products/rhodia-head-stapled-notepad-no-13-a6-105-x-148-orange?variant=43185207738611";
const message = (id, actor, extra) => ({ type: "message", id, from_id: actor, date_unixtime: String(start + id - 1), ...extra });
const photo = size => ({ width: 500, height: 500, photo_file_size: size });
const buttons = (url, text = "View at Cult Pens") => [[{ type: "url", text, data: url }]];
const link = (href, text) => ({ type: "paragraph", text: { type: "text_link", href, text: { type: "plain", text } } });
function receipt() {
  return {
    type: "bot_chat", id: Number(botId), messages: [
      message(1, buyer, { text: comparisonPrompt }),
      message(2, bot, { rich_message: { blocks: [
        link(wirebound, "Wirebound A6 · £3.89"), { type: "photo", ...photo(2100), photo_id: "22" },
        link(stapled, "Stapled A6 · £2.05"), { type: "photo", ...photo(2900), photo_id: "33" },
      ] } }),
      message(3, buyer, { text: "Thanks for showing me!" }),
      message(4, bot, { photo: "photos/example.jpg", ...photo(2100), text: card.message, inline_bot_buttons: buttons(wirebound) }),
    ],
  };
}

test("single-chat receipt checks the real card independently of its transport rendering", t => {
  const dir = mkdtempSync(join(tmpdir(), "claw-shopping-cards-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "result.json");
  const check = (chat, from = since) => {
    writeFileSync(file, JSON.stringify(chat));
    return verifyTelegramProductCards(file, botId, from, card);
  };
  assert.equal(check(receipt()).comparison.linkedOffersWithPrices, 2);

  const inverted = receipt();
  const blocks = inverted.messages[1].rich_message.blocks;
  inverted.messages[1].rich_message.blocks = [blocks[1], blocks[0], blocks[3], blocks[2]];
  assert.equal(check(inverted).comparison.distinctProductPhotos, 2);

  const pair = receipt();
  pair.messages = [
    pair.messages[0],
    message(2, bot, { text: "Black dot grid · GBP 4.10", photo: "photos/black.jpg", ...photo(2700), inline_bot_buttons: buttons(wirebound, "See notebook") }),
    message(3, bot, { text: "Head-stapled · £2.50", photo: "photos/orange.jpg", ...photo(2750), inline_bot_buttons: buttons(stapled, "Visit Cult Pens") }),
    message(4, buyer, { text: "Thanks!" }), { ...pair.messages[3], id: 5, date_unixtime: String(start + 4) },
  ];
  assert.equal(check(pair).standaloneCard.exactRetailerButton, true);

  for (const corrupt of [
    chat => { chat.id++; },
    chat => { chat.messages[0].forwarded_from = "someone else"; },
    chat => { chat.messages[1].from_id = buyer; },
    chat => { chat.messages[1].forwarded_from = "unrelated store"; },
    chat => { chat.messages[1].rich_message.blocks[2].text.href = wirebound; },
    chat => { chat.messages[1].rich_message.blocks[3].photo_id = "22"; },
    chat => { chat.messages[1].rich_message.blocks[3].width = 0; },
    chat => { chat.messages[1].rich_message.blocks[0].text.text.text = "See it here"; },
    chat => { chat.messages[3].from_id = buyer; },
    chat => { chat.messages[3].via_bot = "other bot"; },
    chat => { chat.messages[3].inline_bot_buttons[0][0].data = wirebound + "&different=true"; },
    chat => { chat.messages[3].inline_bot_buttons[0][0].text = "Go to a different store"; },
    chat => { chat.messages[3].text = card.message + " Already purchased."; },
    chat => { chat.messages[3].photo_file_size = 0; },
    chat => { chat.messages[3].date_unixtime = String(start + 1850); },
    // Third sender outside the 30-minute window must still fail single-chat exclusivity.
    chat => { chat.messages.unshift({ type: "message", id: 0, from_id: "user999999", date_unixtime: String(start - 60), text: "intruder" }); chat.messages.forEach((m, i) => { m.id = i + 1; }); },
    chat => { chat.messages.push({ type: "message", id: 99, from_id: "user999999", date_unixtime: String(start + 3600), text: "intruder later" }); },
    // Coerced array photo_id and malformed 1D inline_bot_buttons must be rejected.
    chat => { chat.messages[1].rich_message.blocks[1].photo_id = ["22"]; },
    chat => { chat.messages[3].inline_bot_buttons = chat.messages[3].inline_bot_buttons[0]; },
    // Invalid 1-decimal GBP price cannot pass as priced.
    chat => { chat.messages[1].rich_message.blocks[0].text.text.text = "Wirebound A6 · £3.5"; },
  ]) {
    const chat = receipt();
    corrupt(chat);
    assert.throws(() => check(chat));
  }
  assert.throws(() => check(receipt(), "2026-11-29T12:00:01Z"), /request/);
  assert.throws(() => check(receipt(), "2026-11-29"), /inclusive UTC/);
  assert.throws(() => check(receipt(), "1969-12-31T23:59:59Z"), /inclusive UTC/);
});

test("verify-product-cards CLI handles missing build dir and blank option values without stack traces", t => {
  const dir = mkdtempSync(join(tmpdir(), "claw-verify-cards-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cli = fileURLToPath(new URL("../scripts/verify-product-cards.mjs", import.meta.url));
  const help = spawnSync(process.execPath, [cli, "--help"], { encoding: "utf8" });
  assert.equal(help.status, 0);
  const missing = spawnSync(process.execPath, [cli, join(dir, "no-such-openclaw")], { encoding: "utf8" });
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /Could not load built OpenClaw package/);
  assert.ok(!missing.stderr.includes("ERR_MODULE_NOT_FOUND"));
  const blankOpt = spawnSync(process.execPath, [cli, dir, "--telegram-export", "", "--bot-id", "123", "--since", "2026-11-29T12:00:00Z"], { encoding: "utf8" });
  assert.equal(blankOpt.status, 2);
});
