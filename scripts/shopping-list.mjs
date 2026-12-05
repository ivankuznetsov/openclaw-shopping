#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { listMessages, listName, saveConfirmation } from "../src/shopping-list.mjs";
import { privateTelegramTarget, sendPrivateTelegram } from "./private-telegram.mjs";

try {
  const {values, positionals} = parseArgs({allowPositionals:true, options:{
    "telegram-private":{type:"string"}, account:{type:"string"},
  }});
  const target = privateTelegramTarget(values);
  const [action, key] = positionals;
  let messages;
  if (action === "saved" && positionals.length === 1) {
    const result = JSON.parse(readFileSync(0, "utf8"));
    if (result?.ok !== true) throw new Error("A successful card save is required.");
    messages = [saveConfirmation(result.data?.item?.list_name, result.data?.created)];
  } else if (["view","share"].includes(action) && positionals.length === 2) {
    const name = listName(key);
    const wants = fileURLToPath(new URL("../bin/wants.mjs", import.meta.url));
    const read = spawnSync(process.execPath, [wants, "list", "titles", name], {encoding:"utf8", maxBuffer:32*1024*1024});
    if (read.error || !read.stdout) throw new Error("Could not read the shopping list.");
    const result = JSON.parse(read.stdout);
    if (!result.ok && result.error?.code !== "not_found") throw new Error("Could not read the shopping list.");
    messages = listMessages(name, result.ok ? result.data.titles : [], action === "share");
  } else {
    throw new Error("Usage: shopping-list.mjs saved | view|share wishlist|shopping [--telegram-private <chat> --account <account>]");
  }
  // Sharing returns the snapshot to the calling conversation. It never chooses
  // a recipient or invokes a channel sender, even when route flags were supplied.
  if (action === "share") {
    console.log(JSON.stringify({delivery:"reply-in-current-chat", messages}));
  } else if (target) {
    const receipts = [];
    let confirmed = 0;
    let partial = false;
    for (let idx = 0; idx < messages.length; idx += 1) {
      let receipt;
      try {
        receipt = sendPrivateTelegram(messages[idx], target, values.account);
      } catch (sendError) {
        if (confirmed > 0 || messages.length > 1) {
          console.log(JSON.stringify({
            delivery: confirmed > 0 ? "partial" : "failed",
            confirmed,
            unsent: messages.length - confirmed,
            receipts,
            error: sendError.message,
          }));
          process.exitCode = 1;
          partial = true;
          break;
        }
        throw sendError;
      }
      receipts.push(receipt);
      if (receipt.delivery !== "sent") {
        console.log(JSON.stringify({
          delivery: confirmed > 0 ? "partial" : receipt.delivery,
          last_delivery: receipt.delivery,
          messageId: receipt.messageId,
          confirmed,
          unsent: messages.length - confirmed - 1,
          receipts,
        }));
        process.exitCode = 1;
        partial = true;
        break;
      }
      confirmed += 1;
    }
    if (!partial) {
      if (receipts.length === 1) {
        console.log(JSON.stringify(receipts[0]));
      } else {
        console.log(JSON.stringify({ delivery: "sent", confirmed, unsent: 0, receipts }));
      }
    }
  } else console.log(JSON.stringify({messages}));
} catch (error) {
  console.error(error.message);
  process.exitCode = 2;
}
