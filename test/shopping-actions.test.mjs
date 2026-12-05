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
