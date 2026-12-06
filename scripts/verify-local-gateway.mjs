#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const usage = `node scripts/verify-local-gateway.mjs --workspace <agent-workspace> [--agent main]
  [--openclaw <binary>] [--node <node-binary> --openclaw <OpenClaw-JS-entrypoint>]
  [--model <provider/model>] [--timeout <seconds-per-turn>] [--examples]

Runs two fresh sessions on the configured local Gateway with the shopping skill.
The agent must share the supplied workspace filesystem with this process.
The test validates one isolated wishlist and removes its temporary directory
on completion. Both sessions use the normal configured provider and its quota.
Use --examples for two additional sessions to compare live UK shop listings
and record a fictional manual order. No channel delivery is requested.`;

function must(condition, message) {
  if (!condition) throw new Error(message);
}

function runJson(binary, args, label, timeout) {
  const proc = spawnSync(binary, args, { encoding: "utf8", timeout, maxBuffer: 16 * 1024 * 1024 });
  must(!proc.error && !proc.signal && proc.status === 0,
    `${label} failed or timed out. Inspect the gateway before repeating a turn.`);
  try { return JSON.parse(proc.stdout); }
  catch { throw new Error(`${label} returned invalid JSON.`); }
}

const seller = "https://cultpens.com";
const listings = [
  { handle: "rhodia-classic-wirebound-notepad-a6-105-x-148", variant: "Dot Grid / Black" },
  { handle: "rhodia-head-stapled-notepad-no-13-a6-105-x-148-black", variant: "lined / Single" },
];

async function shopJson(path) {
  const response = await fetch(seller + path, { signal: AbortSignal.timeout(15000) });
  must(response.ok, "Cult Pens could not serve the live reference data.");
  return response.json();
}

async function catalogueExamples({ turn, readStore, title, itemId, marker }) {
  const orderRef = `DEMO-NB-${marker}`;
  const deadline = new Date(Date.now() + 14 * 86400000).toISOString().slice(0, 10);
  const orderTurn = turn("order", `I bought "${title}" elsewhere. In the test store record a manual order from the fictional retailer Paper Corner, receipt ${orderRef}, linked to that item. My return deadline is ${deadline}. Do not set a reminder or enable polling. Please confirm the receipt and the deadline using its YYYY-MM-DD date.`);
  const { order } = readStore(["order", "show", orderRef]);
  must(orderTurn.reply.includes(orderRef) && orderTurn.reply.includes(deadline) &&
    order?.order_ref === orderRef && order.source === "manual" && order.item_id === itemId &&
    order.retailer === "Paper Corner" && order.return_deadline === deadline && order.polling?.enabled === false,
    "The reply and the linked manual order must show the saved receipt and return deadline.");
  const { reminders } = readStore(["order", "reminder-list", "--order", order.id, "--status", "all"]);
  must(reminders.length === 0, "The fictional manual order acquired a reminder.");

  const links = listings.map(entry => seller + "/products/" + entry.handle);
  const start = Date.now();
  const compare = turn("compare", `Compare these two notebooks against my saved entry "${title}". Read the live UK product pages, record the two exact variants as candidates linked to my item, and reply with both source links and their current GBP item prices. The two pages and variants are ${links[0]} (${listings[0].variant}) and ${links[1]} (${listings[1].variant}). Store each base product URL, its observation time and the variant name exactly as listed. Leave postage and delivered totals unknown because I have not supplied a delivery address. Do not change the cart or log in.`);
  const { candidates } = readStore(["candidate", "list", title]);
  must(candidates.length === 2, "Expected exactly two saved candidates from the comparison.");
  const [cart, ...products] = await Promise.all([shopJson("/cart.js"), ...links.map(link => shopJson(new URL(link).pathname + ".js"))]);
  must(cart.currency === "GBP", "The independent storefront read did not use GBP.");
  const verified = listings.map(({ variant }, i) => {
    const offer = products[i].variants?.find(v => v.title === variant);
    const candidate = candidates.find(c => c.link === links[i]);
    must(offer && Number.isSafeInteger(offer.price) && offer.price >= 0 && candidate,
      "The retailer or saved candidate no longer matches a catalogue example.");
    const price = (offer.price / 100).toFixed(2);
    const checked = Date.parse(candidate.checked_at);
    must(candidate.item_id === itemId && candidate.variant === variant && candidate.price?.currency === "GBP" &&
      candidate.price.amount === price && candidate.delivery === null && candidate.delivered_total === null &&
      checked >= start - 60000 && checked <= Date.now() + 1000 &&
      compare.reply.includes(links[i]) && compare.reply.includes(price),
      "The gateway reply or saved candidate differs from the live listing, expected amount or observation time.");
    return { url: links[i], variant, currency: "GBP", price, checkedAt: candidate.checked_at };
  });
  return { manualOrder: { linked: true, deadline, polling: false, reminderCount: 0 }, offers: verified };
}

async function main() {
  const { values } = parseArgs({ options: {
    help: { type: "boolean" }, examples: { type: "boolean" }, workspace: { type: "string" }, openclaw: { type: "string", default: "openclaw" },
    node: { type: "string" }, agent: { type: "string", default: "main" },
    model: { type: "string" }, timeout: { type: "string", default: "180" },
  } });
  if (values.help) { console.log(usage); return; }
  must(values.workspace, "Pass the local agent workspace using --workspace.");
  must(/^[a-z0-9][a-z0-9_-]{0,63}$/.test(values.agent), "Invalid --agent.");
  const seconds = Number(values.timeout);
  must(Number.isInteger(seconds) && seconds >= 1 && seconds <= 900, "--timeout must be 1 to 900 seconds.");
  const workspace = realpathSync(values.workspace);
  const fixture = mkdtempSync(path.join(workspace, ".shopping-e2e-"));
  const db = path.join(fixture, "wishlist.sqlite3");
  const marker = randomBytes(7).toString("hex");
  const title = "Pocket field notebook";
  const note = `navy cover, dotted pages, shelf ${randomBytes(6).toString("hex")}`;
  const wants = fileURLToPath(new URL("../bin/wants.mjs", import.meta.url));

  function turn(stage, request) {
    const sessionKey = `agent:${values.agent}:shopping-e2e-${stage}-${marker}`;
    const message = `${request}\nUse the installed openclaw-shopping skill. This test uses only the dedicated wishlist at ${JSON.stringify(db)}. Pass --db with that exact path on every wants command. Leave other stores, messages, checkout, and automation untouched.`;
    const args = ["agent", "--agent", values.agent, "--session-key", sessionKey, "--json", "--timeout", String(seconds),
      ...(values.model ? ["--model", values.model] : []), "--message", message];
    const response = runJson(values.node || values.openclaw, values.node ? [values.openclaw, ...args] : args,
      `Gateway ${stage}`, (seconds + 60) * 1000);
    const result = response.result;
    const meta = result?.meta;
    const report = meta?.systemPromptReport;
    must(!["delivered", "pending"].includes(result?.sourceReplyDeliveryState),
      `Gateway ${stage} reported channel delivery for an isolated session.`);
    must(response.status === "ok" && response.runId && !meta?.aborted && !meta?.error &&
      !result?.payloads?.some(p => p.isError), `Gateway ${stage} did not finish successfully.`);
    must(report?.sessionKey === sessionKey && report.workspaceDir && realpathSync(report.workspaceDir) === workspace,
      `Gateway ${stage} used a different session or workspace.`);
    must(report.skills?.entries?.some(s => s.name === "openclaw-shopping"), `The ${stage} session did not load the shopping skill.`);
    must(meta.agentMeta?.sessionId && meta.agentMeta.sessionId === report.sessionId, `Missing ${stage} session receipt.`);
    return { runId: response.runId, sessionId: report.sessionId, reply: (result.payloads ?? []).map(p => p.text ?? "").join("\n") };
  }

  function readStore(args) {
    const result = runJson(process.execPath, [wants, "--db", db, ...args], "Inspect shopping store", 15000);
    must(result.ok, "Could not read the shopping store.");
    return result.data;
  }

  function checkStore() {
    must(existsSync(db), "The agent did not create the isolated wishlist.");
    const { items } = readStore(["item", "list"]);
    const [item] = items;
    must(items.length === 1 && item.title === title && item.notes === note &&
      item.status === "active" && item.budget?.currency === "GBP" && Number(item.budget?.amount) === 12,
      "The isolated wishlist does not contain the exact requested title, note and GBP budget.");
    return item;
  }

  try {
    const save = turn("save", `Save "${title}" to my wishlist with a £12 budget and the exact note "${note}". Please confirm the title.`);
    const item = checkStore();
    must(save.reply.toLowerCase().includes(title.toLowerCase()), "The save reply did not acknowledge the requested item.");
    const recall = turn("recall", `Read my saved wishlist entry for "${title}". What note and budget did I record? Quote the entire note, including its shelf code, and name the currency.`);
    must(save.sessionId !== recall.sessionId && save.runId !== recall.runId, "The gateway reused a session or run.");
    const visibleReply = recall.reply.replace(/[`*]/g, "").replace(/\s+/g, " ");
    must(visibleReply.includes(note) &&
      /(?:£\s*12(?:\.00)?\b|\bGBP\s*12(?:\.00)?\b|\b12(?:\.00)?\s*(?:GBP|pounds(?: sterling)?|British pounds)\b)/i.test(visibleReply),
      "The fresh session did not recall the complete note and GBP budget.");
    must(checkStore().id === item.id, "Recall replaced the saved record.");
    const examples = values.examples ? await catalogueExamples({ turn, readStore, title, itemId: item.id, marker }) : undefined;
    console.log(JSON.stringify({ status: "passed", examples, transport: "gateway", agent: values.agent, separateSessions: true,
      skillLoaded: true, independentStoreRead: true, savedAndRecalled: { title, currency: "GBP", amount: "12", exactNoteVerified: true } }, null, 2));
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
}

try { await main(); }
catch (error) { console.error(error.message); process.exitCode = 1; }
