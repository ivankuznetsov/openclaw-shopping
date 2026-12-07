#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { readSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { listMessages, listName, saveConfirmation } from "../src/shopping-list.mjs";
import { privateTelegramTarget, sendPrivateTelegram } from "./private-telegram.mjs";

const MAX_STDIN_BYTES = 4 * 1024 * 1024;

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
    if (total > MAX_STDIN_BYTES) throw new Error("Input exceeds the 4 MiB limit.");
    chunks.push(Buffer.from(buf.subarray(0, n)));
  }
  return Buffer.concat(chunks, total).toString("utf8");
}

try {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    db: { type: "string" }, "telegram-private": { type: "string" }, account: { type: "string" },
  } });
  if (values.db !== undefined && !values.db.trim()) {
    throw new Error("--db must be a non-empty path.");
  }
  const target = privateTelegramTarget(values);
  const [action, key] = positionals;
  let messages;
  if (action === "saved" && positionals.length === 1) {
    let result;
    try { result = JSON.parse(readStdinBounded()); } catch { throw new Error("A successful card save is required."); }
    if (result?.ok !== true) throw new Error("A successful card save is required.");
    messages = [saveConfirmation(result.data?.item?.list_name, result.data?.created)];
  } else if (["view", "share"].includes(action) && positionals.length === 2) {
    const name = listName(key);
    const wants = fileURLToPath(new URL("../bin/wants.mjs", import.meta.url));
    const wantsArgs = [wants, ...(values.db !== undefined ? ["--db", values.db] : []), "list", "titles", name];
    const read = spawnSync(process.execPath, wantsArgs, { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 });
    if (read.error || read.signal || !read.stdout) throw new Error("Could not read the shopping list.");
    let result;
    try { result = JSON.parse(read.stdout); } catch { throw new Error("Could not read the shopping list."); }
    if (!result || (!result.ok && result.error?.code !== "not_found") || (result.ok && !Array.isArray(result.data?.titles))) {
      throw new Error("Could not read the shopping list.");
    }
    messages = listMessages(name, result.ok ? result.data.titles : [], action === "share");
  } else {
    throw new Error("Usage: shopping-list.mjs saved | view|share wishlist|shopping [--db <path>] [--telegram-private <chat> --account <account>]");
  }
  // Sharing returns the snapshot to the calling conversation. It never chooses
  // a recipient or invokes a channel sender, even when route flags were supplied.
  if (action === "share") {
    console.log(JSON.stringify({ delivery: "reply-in-current-chat", messages }));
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
  } else console.log(JSON.stringify({ messages }));
} catch (error) {
  console.error(error.message);
  process.exitCode = 2;
}
