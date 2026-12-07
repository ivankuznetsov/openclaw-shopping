import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCli } from "./helpers.mjs";
import { readTap } from "../src/shopping-card.mjs";
import { listMessages, saveConfirmation } from "../src/shopping-list.mjs";

const buttons = message => message.presentation.blocks.flatMap(block => block.buttons);
const button = message => buttons(message)[0];
test("save confirmations only acknowledge the selected list and let the shopper open it", () => {
  for (const list of ["Wishlist","Shopping list"]) {
    for (const created of [true,false]) {
      const receipt = saveConfirmation(list, created);
      assert.equal(receipt.message,(created ? "Added to your " : "Already on your ") + list.toLowerCase() + ".");
      assert.equal(button(receipt).label, "View " + list.toLowerCase());
      assert.deepEqual(readTap(button(receipt).action.value), {action:"view",list});
    }
  }
  assert.throws(() => saveConfirmation("Wishlist", undefined));
});

test("view and share read one active list, and forwarding only includes its item titles", t => {
  const dir = mkdtempSync(join(tmpdir(),"shopping-forward-"));
  t.after(()=>rmSync(dir,{recursive:true}));
  const db = join(dir,"list.sqlite");
  const cli = fileURLToPath(new URL("../scripts/shopping-list.mjs",import.meta.url));
  const messages = (mode, key, ...route) => {
    const result = spawnSync(process.execPath,[cli,mode,key,...route],{encoding:"utf8",env:{...process.env,PATH:dir,OPENCLAW_SHOPPING_DB:db}});
    assert.equal(result.status,0,result.stderr);
    return JSON.parse(result.stdout).messages;
  };
  assert.deepEqual(messages("view","wishlist"),[{message:"Your wishlist is empty."}]);
  assert.equal(runCli(["list","create","Wishlist"],{db}).status,0);
  assert.equal(runCli(["item","add","Pocket notebook","--list","Wishlist","--notes","Private gift","--link","https://example.com/cart/private"],{db}).status,0);
  assert.equal(runCli(["item","add","Milk"],{db}).status,0);
  assert.equal(runCli(["item","add","Old pen","--list","Wishlist"],{db}).status,0);
  assert.equal(runCli(["item","archive","Old pen"],{db}).status,0);
  const [view] = messages("view","wishlist");
  assert.equal(view.message,"Your wishlist\n• Pocket notebook");
  assert.deepEqual(buttons(view).map(button => button.label), ["Share", "Share to Todero"]);
  assert.deepEqual(readTap(buttons(view)[1].action.value), {action:"todero", list:"Wishlist"});
  assert.deepEqual(readTap(button(view).action.value),{action:"share",list:"Wishlist"});
  const preview = [{message:"My wishlist\n• Pocket notebook"}];
  assert.deepEqual(messages("share","wishlist"),preview);
  assert.deepEqual(messages("share","wishlist","--telegram-private","1234","--account","default"),preview);
});

test("long lists stay within the client limit and the Share button only appears once", () => {
  const titles = Array(20).fill("A".repeat(500));
  const view = listMessages("Shopping list", titles, false);
  assert.ok(view.length > 1);
  assert.ok(view.every(page=>page.message.length <= 4096));
  assert.equal(view.filter(page=>page.presentation).length,1);
  assert.deepEqual(buttons(view.at(-1)).map(button => button.label), ["Share", "Save to Todero"]);
  assert.deepEqual(readTap(buttons(view.at(-1))[1].action.value), {action:"todero", list:"Shopping list"});
  assert.deepEqual(readTap(button(view.at(-1)).action.value),{action:"share",list:"Shopping list"});
  for (const link of ["https://example.com/c/secret", "www.example.com/c/secret", "example.com/c/secret"]) {
    assert.deepEqual(listMessages("Wishlist", ["Gift\n " + link],true),[{message:"My wishlist\n• Gift [link omitted]"}]);
  }
});

test("multipage Telegram delivery returns partial outcome and non-zero exit when a page is unconfirmed", t => {
  const dir = mkdtempSync(join(tmpdir(), "shopping-multipage-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const db = join(dir, "list.sqlite");
  assert.equal(runCli(["list", "create", "Shopping list"], { db }).status, 0);
  for (let i = 0; i < 12; i += 1) {
    assert.equal(runCli(["item", "add", `Item ${i} ` + "A".repeat(450), "--list", "Shopping list"], { db }).status, 0);
  }
  const countFile = join(dir, "count.txt");
  writeFileSync(countFile, "0");
  const fakeOpenclaw = join(dir, "openclaw");
  writeFileSync(
    fakeOpenclaw,
    `#!${process.execPath}\n` +
    `const fs = require("node:fs");\n` +
    `const n = Number(fs.readFileSync(${JSON.stringify(countFile)}, "utf8")) + 1;\n` +
    `fs.writeFileSync(${JSON.stringify(countFile)}, String(n));\n` +
    `if (n === 1) console.log(JSON.stringify({ messageId: "m1", dryRun: false }));\n` +
    `else console.log(JSON.stringify({ dryRun: false }));\n`,
    { mode: 0o700 },
  );
  const cli = fileURLToPath(new URL("../scripts/shopping-list.mjs", import.meta.url));
  const res = spawnSync(process.execPath, [cli, "view", "shopping", "--telegram-private", "1234", "--account", "default"], {
    encoding: "utf8",
    env: { ...process.env, PATH: dir, OPENCLAW_SHOPPING_DB: db },
  });
  assert.equal(res.status, 1, res.stdout + res.stderr);
  const out = JSON.parse(res.stdout);
  assert.equal(out.delivery, "partial");
  assert.equal(out.confirmed, 1);
  assert.equal(out.last_delivery, "check-chat");
  assert.ok(out.unsent >= 0);
  assert.equal(out.receipts.length, 2);
});

test("shopping-list validates list names, handles overlong titles without empty/overflow pages, redacts tricky URLs, and propagates --db", t => {
  // List-name canonicalization and rejection of unknown/non-string lists
  const lowerWish = listMessages("wishlist", ["Notebook"], false);
  assert.deepEqual(buttons(lowerWish[0]).map(b => b.label), ["Share", "Share to Todero"]);
  assert.deepEqual(readTap(buttons(lowerWish[0])[0].action.value), { action: "share", list: "Wishlist" });
  assert.throws(() => listMessages("Groceries", ["Milk"], false), err => err.code === "invalid_input");
  assert.throws(() => saveConfirmation(123, true), err => err.code === "invalid_input");
  assert.throws(() => saveConfirmation({}, true), err => err.code === "invalid_input");

  // Overlong single titles never produce an empty page 1 or exceed Telegram's 4096-char limit
  for (const huge of ["A".repeat(4500), "🎉".repeat(2500)]) {
    const pages = listMessages("Wishlist", [huge], false);
    assert.ok(pages.length >= 2);
    assert.ok(pages[0].message.includes("\n• "));
    assert.ok(pages.every(p => p.message.length <= 3900 && p.message.isWellFormed()));
    assert.equal(pages.filter(p => p.presentation).length, 1);
  }

  // shareTitle redacts port URLs, IPv4 URLs, protocol-relative, underscore-prefixed, mailto/tel, control/bidi chars
  for (const [raw, expected] of [
    ["Gift_https://checkout.example/secret", "My wishlist\n• Gift_[link omitted]"],
    ["Gift checkout.example.com:8443/cart/secret", "My wishlist\n• Gift [link omitted]"],
    ["Gift 127.0.0.1/cart/secret", "My wishlist\n• Gift [link omitted]"],
    ["Gift //checkout.example.com/tok", "My wishlist\n• Gift [link omitted]"],
    ["Gift mailto:secret@example.com", "My wishlist\n• Gift [link omitted]"],
    ["Gift [click](https://checkout.example.com/tok)", "My wishlist\n• Gift [click]([link omitted])"],
    ["Gift\x00\x1b[31m\u202eabc", "My wishlist\n• Gift abc"],
    ["Rhodia A6 (105 x 148) 1.8 oz Ratio 16:9", "My wishlist\n• Rhodia A6 (105 x 148) 1.8 oz Ratio 16:9"],
  ]) {
    assert.deepEqual(listMessages("Wishlist", [raw], true), [{ message: expected }]);
  }

  // CLI --db propagation and safe error handling on empty --db or bad saved stdin
  const dir = mkdtempSync(join(tmpdir(), "shopping-list-db-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const db = join(dir, "isolated.sqlite");
  assert.equal(runCli(["card", "save", "Pocket pad", "--link", "https://pens.example/p?variant=1", "--list", "wishlist"], { db }).status, 0);
  const cli = fileURLToPath(new URL("../scripts/shopping-list.mjs", import.meta.url));
  const envWithoutDb = { ...process.env };
  delete envWithoutDb.OPENCLAW_SHOPPING_DB;
  const viewRes = spawnSync(process.execPath, [cli, "view", "wishlist", "--db", db], { encoding: "utf8", env: envWithoutDb });
  assert.equal(viewRes.status, 0, viewRes.stderr);
  assert.equal(JSON.parse(viewRes.stdout).messages[0].message, "Your wishlist\n• Pocket pad");
  const shareRes = spawnSync(process.execPath, [cli, "share", "wishlist", "--db", db], { encoding: "utf8", env: envWithoutDb });
  assert.equal(shareRes.status, 0, shareRes.stderr);
  assert.equal(JSON.parse(shareRes.stdout).messages[0].message, "My wishlist\n• Pocket pad");
  const emptyDb = spawnSync(process.execPath, [cli, "view", "wishlist", "--db", ""], { encoding: "utf8", env: envWithoutDb });
  assert.equal(emptyDb.status, 2);
  const badSaved = spawnSync(process.execPath, [cli, "saved"], { input: "", encoding: "utf8", env: envWithoutDb });
  assert.equal(badSaved.status, 2);
  const badListName = spawnSync(process.execPath, [cli, "saved"], {
    input: JSON.stringify({ ok: true, data: { item: { list_name: 123 }, created: true } }),
    encoding: "utf8",
    env: envWithoutDb,
  });
  assert.equal(badListName.status, 2);
});
