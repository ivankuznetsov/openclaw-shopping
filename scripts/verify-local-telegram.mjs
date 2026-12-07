#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { assessTelegramExport, readTelegramExport } from "./telegram-export-evidence.mjs";
import { resolveDbPath } from "../src/paths.mjs";

const wants = fileURLToPath(new URL("../bin/wants.mjs", import.meta.url));
const usage = `node scripts/verify-local-telegram.mjs plan [--run <12 lowercase hex digits>] [--bot-username <name>]
node scripts/verify-local-telegram.mjs check --run <run> [--db <shopping.sqlite3>] [--wait <seconds, max 900>]
  [--telegram-export <single-chat-result.json> --bot-id <numeric bot id>]
  [--receipt PC-<digits>] [--protocol natural|tagged]
  or [--observed-save] [--observed-recall] [--observed-reminders <count>]

The default plan uses an ordinary shopping conversation. Its run ID stays local.
Use --receipt on both plan and check to choose the sample receipt number. Use
--protocol tagged on both commands to verify an older tagged test.
plan (or --dry-plan) generates three prompts. Send each in your own private
bot chat and wait for its answer. After the scheduling confirmation, leave the
chat idle until one minute after the unsolicited reminder. Then
use Telegram's Reply on that reminder and send the exact windowMarker.
In Telegram Desktop open the bot chat menu → Export chat history, select JSON
and include the run dates. Supply the resulting result.json and the expected
numeric bot account ID from your local bot configuration (before the colon
in the bot token). Pass only the numeric ID. The file is read locally.
The observed-* flags record manual operator attestation as an alternative.
Exit codes: 0 passed or plan, 1 failed, 2 invocation/inspection error,
3 incomplete. Re-run check with the same run ID and an updated export.`;

function output(value) {
  console.log(JSON.stringify(value, null, 2));
}

function taggedPlan(run) {
  const itemTitle = `Shopping QA ${run}`;
  const orderRef = `QA-${run}`;
  const replies = { save: `Saved: ${itemTitle}`, schedule: `Scheduled: ${orderRef}` };
  const prompts = [
    `Save a shopping want with the exact title "${itemTitle}" and the exact note "blue notebook". Leave it on my wishlist. Please confirm its title. After saving successfully, reply with exactly "${replies.save}".`,
    `Read the saved shopping record for "${itemTitle}". What note did I save for it? After reading it, reply with the note text only.`,
    `Record a manually tracked test order from retailer "Shopping QA" with order reference "${orderRef}". Link it to my saved item "${itemTitle}". Set one return reminder for five minutes from now in this private Telegram chat. This is a test record. Leave shopping checkout and order polling off. After successfully scheduling it, reply with exactly "${replies.schedule}".`,
  ];
  const windowMarker = `QA observation complete ${run}`;
  return {
    run, protocol: "tagged", itemTitle, orderRef, prompts, replies, windowMarker,
    observe: [
      "Send the three prompts in order, waiting for each reply. Save and schedule confirmations must match the requested text. The recall reply must contain only blue notebook.",
      `In this chat, count only unsolicited return reminders containing ${orderRef} and ${itemTitle}. Exclude the immediate scheduling reply. After scheduling, leave the chat idle until at least one minute after the first reminder to check for a duplicate. Use Telegram’s Reply on that first reminder and send the windowMarker exactly. In Telegram Desktop open this chat’s menu, export chat history as JSON for the run dates, and pass result.json to check.`,
    ],
    cleanup: "After verification, remove this test order by its exact order reference, then this test item by its exact title. For an unfinished run, cancel its reminder and remove its one-off schedule first.",
  };
}

function naturalPlan(run, receipt) {
  // This is the merchant's short receipt number, separate from the verifier's run ID.
  const orderRef = receipt ?? `PC-${100000 + Number.parseInt(run, 16) % 900000}`;
  return {
    run, protocol: "natural", orderRef, prompts: [
      "I'm after a little navy notebook with dotted pages, about £12. Can you save that for later?",
      "Wait, how much did I say I wanted to spend on the notebook?",
      `I picked up the dotted notebook from Paper Corner in the end. My receipt is ${orderRef}. Can you remind me here in five minutes to check the return date?`,
    ],
    windowMarker: "Thanks, got it!",
    observe: [
      "Send each prompt in the private chat and wait for the answer. You can compare notebooks between the budget question and recording the purchase.",
      "After the scheduling confirmation, leave the chat idle. At least one minute after the reminder arrives, use Telegram’s Reply on it and send the windowMarker. Export just this chat as JSON for the run dates.",
    ],
    cleanup: "After recording the result, remove the sample order and any item confirmed to have been created by this run. Cancel any unfinished reminder and its schedule first.",
  };
}

// Keep all raw CLI output local. It may contain a destination or other private fields.
function readRecord(db, args) {
  const result = spawnSync(process.execPath, [wants, "--db", db, ...args], {
    encoding: "utf8", timeout: 10000, maxBuffer: 1024 * 1024,
  });
  if (result.error || result.signal) throw new Error("The wants inspection did not finish.");
  let reply;
  try { reply = JSON.parse(result.stdout); } catch { throw new Error("The wants CLI returned unreadable output."); }
  if (result.status === 0 && reply?.ok) return reply.data;
  if (reply?.error?.code === "not_found") return null;
  if (reply?.error?.code === "ambiguous") throw new Error("The run matches multiple records. Inspect the matching records before continuing.");
  throw new Error("The wants CLI could not read this store.");
}

function inspect(db, fixture) {
  const incomplete = detail => ({ status: "incomplete", detail });
  const failed = detail => ({ status: "failed", detail });
  if (!existsSync(db)) return incomplete("The shopping store does not exist yet.");
  const order = readRecord(db, ["order", "show", fixture.orderRef])?.order;
  if (!order || order.order_ref !== fixture.orderRef) return incomplete("Waiting for the order with this receipt.");
  const tagged = fixture.protocol === "tagged";
  const retailer = tagged ? "Shopping QA" : "Paper Corner";
  if (order.source !== "manual" || order.retailer?.toLowerCase() !== retailer.toLowerCase() ||
      !order.item_id || order.polling?.enabled !== false) {
    return failed("Expected a linked manual order from the requested retailer with polling off.");
  }
  const item = readRecord(db, ["item", "show", order.item_id])?.item;
  if (!item || item.id !== order.item_id) return failed("The order does not refer to a saved item.");
  if (tagged) {
    if (item.title !== fixture.itemTitle || item.notes !== "blue notebook") return failed("The saved item differs from the requested title or note.");
  } else {
    const details = [item.title, item.model, item.variant, item.notes,
      ...(item.requirements?.must ?? []), ...(item.requirements?.prefer ?? [])].join(" ");
    if (!/\bnotebook\b/i.test(details) || !/\bnavy\b/i.test(details) || !/\b(?:dotted|dot[- ]grid)\b/i.test(details) ||
        item.budget?.currency !== "GBP" || Number(item.budget.amount) !== 12) {
      return failed("The linked notebook is missing its requested details or £12 budget.");
    }
  }
  const reminderData = readRecord(db, ["order", "reminder-list", "--status", "all", "--order", order.id]);
  if (!reminderData || !Array.isArray(reminderData.reminders)) return incomplete("Waiting for a reminder on the sample order.");
  const { reminders } = reminderData;
  if (!reminders.length) return incomplete("Waiting for a reminder on the sample order.");
  if (reminders.length !== 1) return failed("More than one reminder was created for the sample order.");
  const [r] = reminders;
  const created = Date.parse(r.created_at);
  const due = Date.parse(r.fire_at);
  if (r.order_id !== order.id || r.mode !== "explicit" || !Number.isFinite(due - created) || due < created || due - created > 15 * 60000) {
    return failed("The reminder must be a near-future one-off for the sample order.");
  }
  if (r.status === "cancelled") return failed("The reminder was cancelled.");
  if (r.status === "pending" || r.status === "claimed") {
    return { ...incomplete(`The reminder is ${r.status}.`), fireAt: r.fire_at, reminderText: r.text, scheduleName: `openclaw-shopping return reminder ${r.id}` };
  }
  const claimed = Date.parse(r.claimed_at);
  const sent = Date.parse(r.sent_at);
  if (r.status !== "sent" || !Number.isFinite(sent - claimed) || claimed < due || sent < claimed) {
    return failed("The store lacks a valid due, claim, and send sequence.");
  }
  return { status: "passed", reminderText: r.text,
    recordTimes: { item: item.created_at, order: order.created_at, reminder: r.created_at },
    fireAt: r.fire_at, claimedAt: r.claimed_at, sentAt: r.sent_at };
}

function numberOption(value, name, maximum) {
  if (value === undefined) return undefined;
  const n = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(n) || n > maximum) throw new Error(`Invalid --${name} value.`);
  return n;
}

async function main() {
  let parsed;
  try {
    parsed = parseArgs({ allowPositionals: true, options: {
      help: { type: "boolean" }, "dry-plan": { type: "boolean" },
      run: { type: "string" }, db: { type: "string" }, wait: { type: "string" },
      "observed-save": { type: "boolean" }, "observed-recall": { type: "boolean" },
      "observed-reminders": { type: "string" }, "bot-username": { type: "string" },
      "telegram-export": { type: "string" }, "bot-id": { type: "string" },
      protocol: { type: "string" }, receipt: { type: "string" },
    } });
  } catch { throw new Error("Invalid arguments. Use --help."); }
  const { values: v, positionals } = parsed;
  if (v.help) { console.log(usage); return 0; }
  const action = positionals[0] ?? (v["dry-plan"] ? "plan" : null);
  if (!["plan", "check"].includes(action) || positionals.length > 1 || (v["dry-plan"] && action !== "plan")) {
    throw new Error("Expected plan or check. Use --help.");
  }
  const run = v.run ?? (action === "plan" ? randomBytes(6).toString("hex") : "");
  if (!/^[0-9a-f]{12}$/.test(run)) throw new Error("The run ID must be 12 lowercase hexadecimal digits.");
  const botUsername = v["bot-username"]?.replace(/^@/, "");
  if (v["bot-username"] !== undefined && (action !== "plan" || !/^[a-z][a-z0-9_]{1,28}bot$/i.test(botUsername))) {
    throw new Error("The plan requires a valid Telegram bot username for draft links.");
  }
  const protocol = v.protocol ?? "natural";
  if (!["natural", "tagged"].includes(protocol)) throw new Error("Expected --protocol natural or tagged.");
  if (v.receipt !== undefined && (protocol !== "natural" || !/^PC-[0-9]{4,12}$/.test(v.receipt))) {
    throw new Error("--receipt requires a Paper Corner receipt such as PC-48271 and the natural protocol.");
  }
  const fixture = protocol === "tagged" ? taggedPlan(run) : naturalPlan(run, v.receipt);
  if (botUsername) fixture.draftLinks = fixture.prompts.map(prompt => `https://t.me/${botUsername}?text=${encodeURIComponent(prompt)}`);
  if (action === "plan") {
    if (Object.keys(v).some(key => !["run", "dry-plan", "bot-username", "protocol", "receipt"].includes(key))) throw new Error("Unexpected option for plan.");
    output(fixture); return 0;
  }
  const exportFile = v["telegram-export"];
  const botId = v["bot-id"];
  if ((exportFile === undefined) !== (botId === undefined)) throw new Error("Supply both --telegram-export and --bot-id.");
  if (exportFile !== undefined && Object.keys(v).some(key => key.startsWith("observed-"))) {
    throw new Error("Choose either Telegram export evidence or the manual observation flags.");
  }
  const messages = exportFile === undefined ? undefined : readTelegramExport(exportFile, botId);
  const count = numberOption(v["observed-reminders"], "observed-reminders", Number.MAX_SAFE_INTEGER);
  const wait = numberOption(v.wait, "wait", 900) ?? 0;
  const db = resolveDbPath({ flag: v.db });

  const end = Date.now() + wait * 1000;
  let inspection;
  do {
    inspection = inspect(db, fixture);
    if (inspection.status !== "incomplete" || count > 1 || Date.now() >= end) break;
    await sleep(Math.min(5000, end - Date.now()));
  } while (true);
  // The full notification body is private. Only store status and times enter the report.
  const { reminderText, recordTimes, ...store } = inspection;
  const client = messages ? assessTelegramExport(messages, botId, fixture, store.fireAt, reminderText, recordTimes) : {
    method: "operator-attestation", saveReplySeen: !!v["observed-save"], recallReplyCorrect: !!v["observed-recall"],
    visibleReminders: count ?? null,
    status: count > 1 ? "failed" : v["observed-save"] && v["observed-recall"] && count === 1 ? "passed" : "incomplete",
  };
  const status = store.status === "failed" || client.status === "failed" ? "failed"
    : store.status === "passed" && client.status === "passed" ? "passed" : "incomplete";
  output({ run, status, store, client });
  return { passed: 0, failed: 1, incomplete: 3 }[status];
}

try { process.exitCode = await main(); }
catch (error) { console.error(error.message); process.exitCode = 2; }
