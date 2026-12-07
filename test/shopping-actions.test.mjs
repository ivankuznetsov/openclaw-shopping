import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fs from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { makeTempDir, runCli } from "./helpers.mjs";
import { renderCard, readTap, webReference } from "../src/shopping-card.mjs";

import { buildRecommendation } from "../scripts/recommendation-card.mjs";

const url = "https://pens.example/products/pad?variant=100&utm_source=shopify";
const offer = { id: "gid://shopify/ProductVariant/100", title: "A6 dotted pad",
  seller: { name: "Pen Shop", domain: "pens.example" }, url,
  checkout_url: "https://pens.example/buy/100:1?attribution=keep", availability: { available: true },
  media: [{type: "image", url: "https://pens.example/100.jpg"}], price: {amount: 325, currency: "GBP"} };
const buttons = card => card.presentation.blocks.flatMap(row => row.buttons);
test("a Shop card binds the actions to the exact available variant and one cart intent", () => {
  for (const wrong of [{url:url.replace("variant=100","variant=101")},{checkout_url:"https://pens.example/buy/101:1"},{checkout_url:"https://pens.example/cart/100:2"}]) {
    assert.throws(() => renderCard({offer:{...offer,...wrong}}), /different variant/);
  }
  const card = renderCard({offer, detail: "UK postage calculated at checkout."});
  const [buy, cart, wish, list] = buttons(card);
  assert.equal(buy.action.url, offer.checkout_url);
  assert.equal(cart.label, "Add to cart");
  const tap = readTap(cart.action.value);
  assert.equal(tap.variant, offer.id);
  assert.match(tap.idempotencyKey, /^[\da-f-]{36}$/);
  assert.equal(readTap(wish.action.value).list, "Wishlist");
  assert.equal(readTap(list.action.value).list, "Shopping list");
  assert.notEqual(buttons(renderCard({offer}))[1].action.value, cart.action.value);
  for (const b of [cart,wish,list]) assert.ok(Buffer.byteLength("::" + b.action.value) <= 64);
  assert.ok(card.message.includes("£3.25") && !card.message.includes("https:"));
  assert.equal(buttons(card).at(-1).action.url, url);
  assert.equal(card.media, offer.media[0].url);
  const sharedButtons = buttons(renderCard({offer}, {shared:true}));
  assert.deepEqual(sharedButtons.map(b=>b.action.type), ["url"]);
  assert.equal(sharedButtons[0].action.url, url);
  assert.notEqual(sharedButtons[0].action.url, offer.checkout_url);
  assert.deepEqual(buttons(renderCard({offer:{...offer, availability:{available:false}}})).map(b=>b.label), ["View at Pen Shop","Add to wishlist","Add to shopping list"]);
});
test("web offers retain their exact link and only offer supported actions", () => {
  const card = renderCard({title:"A6 pad",seller:"Pen Shop",url,detail:"Stock unconfirmed."});
  const [view, wish,list] = buttons(card);
  assert.equal(view.action.url,url);
  assert.equal(readTap(wish.action.value).reference,webReference(url));
  assert.equal(list.action.type,"callback");
  assert.throws(()=>readTap("shop:cart:garbage"));
  assert.throws(()=>renderCard({title:"pad",url:"javascript:void(0)",seller:"Shop"}));
});
test("tapping a list action twice saves one active item per named list", () => {
  const db = path.join(makeTempDir(), "shopping.sqlite");
  const save=(list,link)=>runCli(["card","save","A6 dotted pad","--link",link,"--list",list],{db}).json;
  const first = save("wishlist",url).data;
  assert.equal(first.created,true);
  assert.equal(first.reply.message,"Added to your wishlist.");
  const repeated = save("wishlist",url.replace("utm_source=shopify","_gsid=abc")).data;
  assert.equal(repeated.created,false);
  assert.equal(repeated.reply.message,"Already on your wishlist.");
  assert.equal(save("shopping",url).data.created,true);
  assert.equal(save("shopping",url.replace("variant=100","variant=101")).data.created,true);
});

test("a product found on the web gains the Shop cart for the same merchant and exact variant", () => {
  const web = {url, title:"Pad", seller:"Pen Shop", country:"GB", currency:"GBP"};
  const lookup = () => [{variants:[{...offer,inputs:[{id:url,match:"exact"}]}]}];
  assert.ok(buttons(buildRecommendation(web,{lookup})).some(b => b.label === "Add to cart"));
  const soldOut = buildRecommendation({...web, available:false}, {lookup});
  assert.deepEqual(buttons(soldOut).map(b=>b.label), ["View at Pen Shop","Add to wishlist","Add to shopping list"]);
  const bare = "https://pens.example/products/pad";
  const featured = () => [{variants:[{...offer, inputs:[{id:bare,match:"featured"}]}]}];
  assert.throws(() => buildRecommendation({...web,url:bare},{lookup:featured}), /Confirm the Shop selection/);
  assert.throws(() => buildRecommendation({...web,url:bare,selectedShopVariant:"gid://shopify/ProductVariant/555"}, {lookup:featured}), /no longer matches/);
  const confirmed = buildRecommendation({...web,url:bare,selectedShopVariant:offer.id},{lookup:featured});
  assert.equal(buttons(confirmed)[1].label,"Add to cart");
  const wrong = () => [{variants:[{...offer,id:"gid://shopify/ProductVariant/101", inputs:[{id:url,match:"exact"}]}]}];
  assert.ok(buttons(buildRecommendation(web,{lookup:wrong})).every(b=>b.label !== "Add to cart"));
});

test("private Telegram delivery keeps callback buttons on the same message and checks its receipt", () => {
  const dir = makeTempDir();
  const log = path.join(dir, "arguments.json");
  const program = path.join(dir, "openclaw");
  fs.writeFileSync(program, "#!" + process.execPath + "\n" +
    'require("node:fs").writeFileSync(process.env.CARD_ARGS, JSON.stringify(process.argv.slice(2)));' +
    'console.log(JSON.stringify({messageId:"123",dryRun:false}));', {mode:0o700});
  const cli = fileURLToPath(new URL("../scripts/recommendation-card.mjs", import.meta.url));
  const send = target => spawnSync(process.execPath,[cli,"--telegram-private",target,"--account","default"],{
    input:JSON.stringify({offer}), encoding:"utf8", env:{...process.env,PATH:dir,CARD_ARGS:log},
  });
  assert.notEqual(send("-42").status, 0);
  assert.equal(fs.existsSync(log),false);
  const res = send("1234");
  assert.equal(res.status,0,res.stderr);
  assert.equal(JSON.parse(res.stdout).delivery,"sent");
  const args = JSON.parse(fs.readFileSync(log,"utf8"));
  assert.equal(args[args.indexOf("--target")+1],"1234");
  assert.equal(args[args.indexOf("--media")+1],offer.media[0].url);
  const presentation = JSON.parse(args[args.indexOf("--presentation")+1]);
  assert.deepEqual(presentation.blocks.flatMap(b=>b.buttons).map(b=>b.label),
    ["Buy at Pen Shop","Add to cart","Add to wishlist","Add to shopping list","Product details"]);
  fs.rmSync(dir,{recursive:true});
});

test("long Shopify variant IDs (15-20 digits) stay within Telegram's 64-byte callback_data limit including OpenClaw envelope", () => {
  const cli = fileURLToPath(new URL("../bin/shopping-card.mjs", import.meta.url));
  for (const digits of ["100000000000000", "5648236770137199", "99999999999999999999"]) {
    const longOffer = {
      ...offer,
      id: `gid://shopify/ProductVariant/${digits}`,
      url: `https://pens.example/products/pad?variant=${digits}`,
      checkout_url: `https://pens.example/buy/${digits}:1`,
    };
    const card = renderCard({ offer: longOffer });
    const cbs = buttons(card).filter(b => b.action.type === "callback");
    assert.equal(cbs.length, 3);
    for (const b of cbs) {
      assert.ok(Buffer.byteLength("tgcb1:00000:" + b.action.value, "utf8") <= 64, `${b.label}: ${b.action.value}`);
      const tap = readTap(b.action.value);
      assert.equal(tap.variant, longOffer.id);
      const cliTap = spawnSync(process.execPath, [cli, "tap", b.action.value], { encoding: "utf8" });
      assert.equal(cliTap.status, 0, cliTap.stderr);
      assert.equal(JSON.parse(cliTap.stdout).variant, longOffer.id);
    }
  }
  for (const bad of [
    "shopping cart b0 AAAAAAAAAAAAAAAAAAAAAA",
    "shopping cart b01 AAAAAAAAAAAAAAAAAAAAAA",
    "shopping cart bl3r41ifs0q5ts AAAAAAAAAAAAAAAAAAAAAA",
    "shopping cart bl3r41ifs0q5tr AAAAAAAAAAAAAAAAAAAAAZ",
    { toString: () => "shopping view wish" },
    "__proto__",
    "constructor",
    "toString",
  ]) {
    assert.throws(() => readTap(bad), /unrecognized|invalid/);
  }
});

test("productUrl blocks SSRF/private hosts, control chars, whitespace, empty userinfo, and coercion", () => {
  for (const badUrl of [
    "https://localhost/admin",
    "https://127.0.0.1/secret",
    "https://0x7f000001/secret",
    "https://[::1]/secret",
    "https://[::ffff:127.0.0.1]/secret",
    "https://169.254.169.254/latest/meta-data/",
    "https://10.0.0.1/internal",
    "https://192.168.1.1/item",
    "https://172.16.0.1/item",
    "https://100.64.0.1/item",
    "https://intranet/item",
    "https://printer.local/item",
    "https://pens.example/p\r\nb",
    "https://pens.example/p\tb",
    " https://pens.example/p ",
    "https://:@pens.example/p",
    "https://@pens.example/p",
    "https://user:pass@pens.example/p",
    "http://pens.example/p",
    "data:text/html,hi",
    "file:///etc/passwd",
    { toString: () => "https://pens.example/p" },
  ]) {
    assert.throws(() => renderCard({ title: "Pad", seller: "Shop", url: badUrl }));
  }
  // Public URL with @ in path/query remains valid.
  const atCard = renderCard({ title: "Pad", seller: "Shop", url: "https://pens.example/@rhodia/pad?contact=a@b.example" });
  assert.equal(buttons(atCard)[0].action.url, "https://pens.example/@rhodia/pad?contact=a@b.example");
});

test("checkout_url variant/quantity validation covers localized, uppercase, and multi-segment paths", () => {
  for (const badCheckout of [
    "https://pens.example/en-gb/buy/101:1",
    "https://pens.example/uk/cart/100:2",
    "https://pens.example/buy/101:1/checkout",
    "https://pens.example/BUY/101:1",
    "https://pens.example/cart/100:1/buy/101:1",
    "https://pens.example/en/cart/100:1,200:1",
  ]) {
    assert.throws(() => renderCard({ offer: { ...offer, checkout_url: badCheckout } }), /different variant/);
  }
  const okLocalized = renderCard({ offer: { ...offer, checkout_url: "https://pens.example/en-gb/buy/100:1?locale=en" } });
  assert.equal(buttons(okLocalized)[0].action.url, "https://pens.example/en-gb/buy/100:1?locale=en");
});

test("card rendering preserves exact ISO currency exponents, bounds captions/labels, and sanitizes untrusted inputs", () => {
  // Exact ISO exponents without CLDR rounding (IQD 3dp, HUF 2dp, BHD 3dp, JPY 0dp, GBP 0)
  assert.match(renderCard({ offer: { ...offer, price: { amount: 12345, currency: "IQD" } } }).message, /12\.345/);
  assert.match(renderCard({ offer: { ...offer, price: { amount: 12345, currency: "HUF" } } }).message, /123\.45/);
  assert.match(renderCard({ offer: { ...offer, price: { amount: 12345, currency: "BHD" } } }).message, /12\.345/);
  assert.match(renderCard({ offer: { ...offer, price: { amount: 5900, currency: "JPY" } } }).message, /5,900/);
  assert.match(renderCard({ offer: { ...offer, price: { amount: 0, currency: "GBP" } } }).message, /£0\.00/);

  // Long seller names cap primary button label to <=64 code points and captions to <=1024 UTF-16 units
  const longCard = renderCard({
    offer: { ...offer, title: "🎉".repeat(200), seller: { name: "Shop " + "S".repeat(95), domain: "pens.example" } },
    detail: "🔥".repeat(600),
  });
  assert.ok([...buttons(longCard)[0].label].length <= 64);
  assert.equal(buttons(longCard)[0].label.isWellFormed(), true);
  assert.ok(longCard.message.length <= 1024);
  assert.equal(longCard.message.isWellFormed(), true);

  // Control chars, ANSI escapes, bidi overrides, and Markdown phishing links are sanitized
  const cleanCard = renderCard({
    title: "Pad\r\n\x1b[31mRed [click](https://evil.example/x)",
    seller: "Pen\nShop\u202e",
    url,
    detail: "Safe\x00 line\r\nNext [phish](https://bad.example)",
  });
  assert.equal(cleanCard.message, "Pad Red click\nPen Shop\nSafe line\nNext phish");
  assert.equal(buttons(cleanCard)[0].label, "View at Pen Shop");

  // Malformed shapes fail cleanly with CliError invalid_input rather than TypeError
  for (const badInput of [
    null,
    "str",
    { offer: null },
    { offer: { ...offer, id: { toString: () => offer.id } } },
    { offer: { ...offer, media: "https://pens.example/a.jpg" } },
    { offer: { ...offer, options: "Black" } },
    { offer: { ...offer, options: [null] } },
    { offer: { ...offer, options: [{ name: "Color" }] } },
    { offer, detail: { bad: true } },
    { title: "Pad", seller: "Shop", url, price: { amount: 100 } },
    { title: "Pad", seller: "Shop", url, options: [{ name: "A", label: "B" }] },
  ]) {
    assert.throws(() => renderCard(badInput), err => err.code === "invalid_input");
  }
  // Media array skips null/non-image entries to find a valid image
  const mediaFallback = renderCard({ offer: { ...offer, media: [null, { type: "video", url: "https://pens.example/v.mp4" }, { type: "image", url: "https://pens.example/img.jpg" }] } });
  assert.equal(mediaFallback.media, "https://pens.example/img.jpg");

  // bin/shopping-card.mjs rejects empty/malformed/oversized stdin cleanly
  const cli = fileURLToPath(new URL("../bin/shopping-card.mjs", import.meta.url));
  assert.equal(spawnSync(process.execPath, [cli, "render"], { input: "", encoding: "utf8" }).status, 2);
  assert.equal(spawnSync(process.execPath, [cli, "render"], { input: "null", encoding: "utf8" }).status, 2);
  const big = spawnSync(process.execPath, [cli, "render"], { input: " ".repeat(4 * 1024 * 1024 + 16), encoding: "utf8" });
  assert.equal(big.status, 2);
  assert.match(big.stderr, /4 MiB/);
});

test("recommendation-card handles symlinks, bad Shop JSON, malformed lookup rows, and conflicting variants", t => {
  const dir = makeTempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  // 1. Invoking scripts/recommendation-card.mjs via a symlinked skill directory must execute (not silent exit 0)
  const linkDir = path.join(dir, "linked-skill");
  fs.symlinkSync(fileURLToPath(new URL("..", import.meta.url)), linkDir);
  const symCli = path.join(linkDir, "scripts", "recommendation-card.mjs");
  const symRes = spawnSync(process.execPath, [symCli], {
    input: JSON.stringify({ title: "Pad", seller: "Pen Shop", url, country: "GB", currency: "GBP", available: false }),
    encoding: "utf8",
  });
  assert.equal(symRes.status, 0, symRes.stderr);
  assert.equal(JSON.parse(symRes.stdout).action, "send");

  // 2. Invalid Shop CLI JSON falls back cleanly to the web card instead of crashing with SyntaxError
  const binDir = path.join(dir, "bin");
  fs.mkdirSync(binDir);
  fs.writeFileSync(path.join(binDir, "shop"), `#!${process.execPath}\nconsole.log("NOT VALID JSON");\n`, { mode: 0o700 });
  const cli = fileURLToPath(new URL("../scripts/recommendation-card.mjs", import.meta.url));
  const fallbackRes = spawnSync(process.execPath, [cli], {
    input: JSON.stringify({ title: "Pad", seller: "Pen Shop", url, country: "GB", currency: "GBP", available: true }),
    encoding: "utf8",
    env: { ...process.env, PATH: `${binDir}:${process.env.PATH}` },
  });
  assert.equal(fallbackRes.status, 0, fallbackRes.stderr);
  assert.deepEqual(buttons(JSON.parse(fallbackRes.stdout)).map(b => b.label), ["Buy at Pen Shop", "Add to wishlist", "Add to shopping list"]);

  // 3. Defensively handles malformed lookup outputs and rejects conflicting/invalid variant params
  const web = { url, title: "Pad", seller: "Pen Shop", country: "GB", currency: "GBP", available: true };
  assert.equal(buildRecommendation(web, { lookup: () => ({ notAnArray: true }) }).action, "send");
  assert.equal(buildRecommendation(web, { lookup: () => [null, { variants: [null, { id: offer.id, url: "not-a-url", inputs: [{ id: url, match: "exact" }] }] }] }).action, "send");
  assert.throws(() => buildRecommendation(null), /JSON object/);
  assert.throws(() => buildRecommendation({ ...web, country: { toString: () => "GB" } }), /country and currency/);
  assert.throws(() => buildRecommendation({ ...web, selectedShopVariant: "" }), /selectedShopVariant/);
  assert.throws(() => buildRecommendation({ ...web, url: "https://pens.example/products/pad?variant=100&variant=101" }), /conflicting or invalid variant/);
  assert.throws(() => buildRecommendation({ ...web, url: "https://pens.example/products/pad?variant=" }), /conflicting or invalid variant/);
});
