import { orderCollectionCounts } from "./order-transfer.mjs";
import { purchaseCollectionCounts } from "./purchase-transfer.mjs";
import fs from "node:fs";
import * as commands from "./commands.mjs";
import { CliError, EXIT_CODES } from "./errors.mjs";
import { createIdGenerator } from "./ids.mjs";
import { acquireLifecycleLease } from "./lifecycle-lock.mjs";
import { canonicalizeDbPath, resolveDbPath } from "./paths.mjs";
import { CURRENT_SCHEMA_VERSION } from "./schema.mjs";
import { ensureSqliteOrReexec, UNAVAILABLE_MESSAGE } from "./sqlite.mjs";
import { openStore } from "./store.mjs";
import { deleteAll, exportStore, importStore, readImportText, writeExportFile } from "./transfer.mjs";
import * as orders from "./orders.mjs";
import * as watches from "./watches.mjs";

export const VERSION = "0.1.0";

const V = "value";
const B = "bool";
const M = "multi";

const ITEM_VALUE_FLAGS = {
  list: V, kind: V, link: V, model: V, variant: V, condition: V, category: V,
  recipient: V, quantity: V, notes: V, priority: V,
  "budget-amount": V, "budget-currency": V, "budget-kind": V,
};
const REQ_FLAGS = { must: M, prefer: M, avoid: M };

export const COMMANDS = [
  { name: "list create", mode: "store", handler: commands.listCreate, summary: "Create a named list", positionals: ["name"], flags: {} },
  { name: "list titles", mode: "store", handler: commands.listTitles, summary: "Read active item titles from one list", positionals: ["list-ref"], flags: {} },
  { name: "list list", mode: "store", handler: commands.listList, summary: "List all lists with item counts", positionals: [], flags: {} },
  { name: "list rename", mode: "store", handler: commands.listRename, summary: "Rename a list", positionals: ["list-ref"], flags: { name: V }, requiredFlags: ["name"] },
  { name: "list delete", mode: "store", handler: commands.listDelete, summary: "Delete a list (non-empty needs --move-items-to or --archive-items)", positionals: ["list-ref"], flags: { "move-items-to": V, "archive-items": B } },
  { name: "item add", mode: "store", handler: commands.itemAdd, summary: "Add an item (title only is enough)", positionals: ["title"], flags: { ...ITEM_VALUE_FLAGS, shortlisted: B, ...REQ_FLAGS } },
  { name: "item list", mode: "store", handler: commands.itemList, summary: "List items (default: active only)", positionals: [], flags: { list: V, status: V, shortlisted: B, priority: V, kind: V } },
  { name: "card save", mode: "store", handler: commands.cardSave, summary: "Save an exact product once per list", positionals: ["title"], flags: { list: V, link: V }, requiredFlags: ["list", "link"] },
  { name: "item show", mode: "store", handler: commands.itemShow, summary: "Show one item", positionals: ["item-ref"], flags: {} },
  { name: "item find", mode: "store", handler: commands.itemFind, summary: "Find items by text", positionals: ["text"], flags: { status: V, list: V } },
  {
    name: "item edit", mode: "store", handler: commands.itemEdit, summary: "Edit an item", positionals: ["item-ref"],
    flags: {
      ...ITEM_VALUE_FLAGS, title: V, shortlist: B, unshortlist: B,
      "clear-link": B, "clear-model": B, "clear-variant": B, "clear-condition": B,
      "clear-category": B, "clear-recipient": B, "clear-notes": B, "clear-budget": B,
      "clear-requirements": V, ...REQ_FLAGS,
    },
  },
  { name: "item move", mode: "store", handler: commands.itemMove, summary: "Move an item to another list", positionals: ["item-ref"], flags: { to: V }, requiredFlags: ["to"] },
  { name: "item archive", mode: "store", handler: commands.itemArchive, summary: "Archive an item", positionals: ["item-ref"], flags: {} },
  { name: "item reopen", mode: "store", handler: commands.itemReopen, summary: "Reopen an archived or purchased item (clears purchase fields)", positionals: ["item-ref"], flags: {} },
  { name: "item purchase", mode: "store", handler: commands.itemPurchase, summary: "Record a purchase made elsewhere", positionals: ["item-ref"], flags: { date: V, price: V, currency: V, where: V, "order-ref": V } },
  { name: "item remove", mode: "store", handler: commands.itemRemove, summary: "Permanently delete one item", positionals: ["item-ref"], flags: {} },
  {
    name: "candidate add", mode: "store", handler: commands.candidateAdd, summary: "Record a candidate offer for an item (re-recording the same seller, link, variant and condition updates it)", positionals: ["item-ref"],
    flags: {
      seller: V, link: V, "checked-at": V, evidence: M, title: V, model: V, variant: V, condition: V,
      "price-amount": V, "price-currency": V, "delivery-amount": V, "delivery-currency": V,
      availability: V, notes: V, pro: M, con: M, unknown: M,
    },
    requiredFlags: ["seller", "link", "checked-at"],
  },
  { name: "candidate list", mode: "store", handler: commands.candidateList, summary: "List candidates for an item (archived hidden unless --include-archived)", positionals: ["item-ref"], flags: { "include-archived": B } },
  { name: "candidate show", mode: "store", handler: commands.candidateShow, summary: "Show one candidate by ID", positionals: ["candidate-ref"], flags: {} },
  {
    name: "candidate edit", mode: "store", handler: commands.candidateEdit, summary: "Edit a candidate (patch semantics; does not record a new observation)", positionals: ["candidate-ref"],
    flags: {
      seller: V, link: V, "checked-at": V, evidence: M, title: V, model: V, variant: V, condition: V,
      "price-amount": V, "price-currency": V, "delivery-amount": V, "delivery-currency": V,
      availability: V, notes: V, pro: M, con: M, unknown: M,
      "clear-title": B, "clear-model": B, "clear-variant": B, "clear-notes": B, "clear-price": B, "clear-delivery": B,
      "clear-points": V,
    },
  },
  { name: "candidate archive", mode: "store", handler: commands.candidateArchive, summary: "Archive a candidate (keeps decisions and history)", positionals: ["candidate-ref"], flags: {} },
  { name: "candidate unarchive", mode: "store", handler: commands.candidateUnarchive, summary: "Unarchive a candidate", positionals: ["candidate-ref"], flags: {} },
  {
    name: "decision add", mode: "store", handler: commands.decisionAdd, summary: "Record an accepted/rejected decision for an offer or a product", positionals: ["item-ref"],
    flags: { decision: V, candidate: V, scope: V, model: V, variant: V, reason: V },
    requiredFlags: ["decision"],
  },
  { name: "decision list", mode: "store", handler: commands.decisionList, summary: "List decisions for an item, newest first", positionals: ["item-ref"], flags: { candidate: V } },
  { name: "candidate compare", mode: "store", handler: commands.candidateCompare, summary: "Compare live candidates for an item, grouped by price currency", positionals: ["item-ref"], flags: {} },
  { name: "item resume", mode: "store", handler: commands.itemResume, summary: "Resume research on an item: requirements, live candidates, rejections", positionals: ["item-ref"], flags: {} },
  {
    name: "watch add", mode: "store", handler: watches.watchAdd, summary: "Create an active price watch for an item", positionals: ["item-ref"],
    flags: {
      "target-amount": V, "target-currency": V, "include-shipping": B, model: V, variant: V,
      condition: M, source: M, "exclude-source": M, "exclude-seller": M,
      frequency: V, "expires-at": V, destination: V,
    },
  },
  { name: "watch list", mode: "store", handler: watches.watchList, summary: "List price watches (default: active and paused)", positionals: [], flags: { status: V, item: V } },
  { name: "watch show", mode: "store", handler: watches.watchShow, summary: "Show one price watch", positionals: ["watch-ref"], flags: {} },
  {
    name: "watch edit", mode: "store", handler: watches.watchEdit, summary: "Edit an active or paused price watch", positionals: ["watch-ref"],
    flags: {
      "target-amount": V, "target-currency": V, "include-shipping": B, "exclude-shipping": B,
      condition: M, source: M, "exclude-source": M, "exclude-seller": M, "clear-sources": B,
      frequency: V, "expires-at": V, "clear-expires-at": B, destination: V, "clear-destination": B,
    },
  },
  { name: "watch pause", mode: "store", handler: watches.watchPause, summary: "Pause a price watch", positionals: ["watch-ref"], flags: {} },
  { name: "watch resume", mode: "store", handler: watches.watchResume, summary: "Resume a paused price watch", positionals: ["watch-ref"], flags: {} },
  { name: "watch stop", mode: "store", handler: watches.watchStop, summary: "Stop a price watch (terminal)", positionals: ["watch-ref"], flags: {} },
  { name: "watch due", mode: "store", handler: watches.watchDue, summary: "List watches due for a check (also expires overdue watches)", positionals: [], flags: {} },
  { name: "watch record-check", mode: "store", handler: watches.watchRecordCheck, summary: "Record one agent-conducted check for a watch", positionals: ["watch-ref"], flags: { input: V, "input-json": V } },
  { name: "watch notifications", mode: "store", handler: watches.watchNotifications, summary: "List watch notifications (default: the delivery queue)", positionals: [], flags: { status: V, watch: V } },
  { name: "watch confirm-delivery", mode: "store", handler: watches.watchConfirmDelivery, summary: "Confirm a notification was delivered", positionals: ["notification-id"], flags: {} },
  { name: "watch fail-delivery", mode: "store", handler: watches.watchFailDelivery, summary: "Record that a notification delivery failed", positionals: ["notification-id"], flags: {} },
  {"name": "purchase prepare", "mode": "store", "handler": commands.purchasePrepare, "summary": "Record purchase prepare locally", "positionals": ["item-ref"], "flags": {"candidate": "value", "shop": "value", "product-id": "value", "variant-id": "value", "option": "multi", "quantity": "value", "price-minor": "value", "delivery-minor": "value", "total-minor": "value", "currency": "value", "country": "value", "checked-at": "value", "observation-id": "value", "idempotency-key": "value", "line": "multi", "checkout-id": "value", "continue-url": "value", "mode": "value"}, "requiredFlags": ["candidate", "shop", "product-id", "variant-id", "price-minor", "currency", "country", "checked-at"]},
  {"name": "purchase show", "mode": "store", "handler": commands.purchaseShow, "summary": "Record purchase show locally", "positionals": ["attempt-ref"], "flags": {}, "requiredFlags": []},
  {"name": "purchase list", "mode": "store", "handler": commands.purchaseList, "summary": "Record purchase list locally", "positionals": ["item-ref"], "flags": {"state": "value"}, "requiredFlags": []},
  {"name": "purchase update", "mode": "store", "handler": commands.purchaseUpdate, "summary": "Record purchase update locally", "positionals": ["attempt-ref"], "flags": {"checkout-id": "value", "continue-url": "value", "provider-status": "value", "mode": "value", "price-minor": "value", "delivery-minor": "value", "total-minor": "value", "currency": "value", "address-id": "value", "address-label": "value", "delivery-option-id": "value", "delivery-option-label": "value", "delivery-date": "value", "private-terms-digest": "value", "idempotency-key": "value", "clear-delivery": "bool", "clear-address": "bool", "line-update": "multi"}, "requiredFlags": []},
  {"name": "purchase preflight", "mode": "store", "handler": commands.purchasePreflight, "summary": "Record purchase preflight locally", "positionals": ["item-ref"], "flags": {"candidate": "value", "status": "value", "reason": "value", "checked-at": "value"}, "requiredFlags": ["candidate", "status", "checked-at"]},
  {"name": "purchase note", "mode": "store", "handler": commands.purchaseNote, "summary": "Record purchase note locally", "positionals": ["attempt-ref"], "flags": {"note": "value", "checked-at": "value", "provider-status": "value", "error-category": "value", "user-requested": "bool"}, "requiredFlags": ["note"]},
  {"name": "purchase abandon", "mode": "store", "handler": commands.purchaseAbandon, "summary": "Record purchase abandon locally", "positionals": ["attempt-ref"], "flags": {"reason": "value"}, "requiredFlags": ["reason"]},
  {"name": "purchase expire", "mode": "store", "handler": commands.purchaseExpire, "summary": "Record purchase expire locally", "positionals": ["attempt-ref"], "flags": {"reason": "value", "evidence-category": "value", "provider-error-code": "value"}, "requiredFlags": ["reason"]},
  {"name": "purchase fail", "mode": "store", "handler": commands.purchaseFail, "summary": "Record purchase fail locally", "positionals": ["attempt-ref"], "flags": {"reason": "value", "evidence-category": "value", "provider-error-code": "value"}, "requiredFlags": ["reason"]},
  {"name": "purchase approve", "mode": "store", "handler": commands.purchaseApprove, "summary": "Record purchase approve locally", "positionals": ["attempt-ref"], "flags": {"utterance": "value", "instrument-brand": "value", "instrument-last-digits": "value", "instrument-description": "value", "acknowledge-currency-mismatch": "bool"}, "requiredFlags": ["utterance"]},
  {"name": "purchase void-approval", "mode": "store", "handler": commands.purchaseVoidApproval, "summary": "Record purchase void-approval locally", "positionals": ["attempt-ref"], "flags": {"reason": "value"}, "requiredFlags": ["reason"]},
  {"name": "purchase begin-completion", "mode": "store", "handler": commands.purchaseBeginCompletion, "summary": "Record purchase begin-completion locally", "positionals": ["attempt-ref"], "flags": {"checkout-id": "value", "provider-status": "value", "terms-digest": "value", "idempotency-key": "value"}, "requiredFlags": ["checkout-id", "provider-status", "terms-digest"]},
  {"name": "purchase confirm", "mode": "store", "handler": commands.purchaseConfirm, "summary": "Record purchase confirm locally", "positionals": ["attempt-ref"], "flags": {"checkout-id": "value", "provider-status": "value", "order-id": "value", "source": "value", "paid-total-minor": "value", "currency": "value", "permalink-url": "value", "user-requested": "bool"}, "requiredFlags": ["checkout-id", "provider-status", "order-id", "source"]},
  {"name": "purchase mark-unresolved", "mode": "store", "handler": commands.purchaseMarkUnresolved, "summary": "Record purchase mark-unresolved locally", "positionals": ["attempt-ref"], "flags": {"reason": "value"}, "requiredFlags": ["reason"]},
  {"name": "purchase close-unresolved", "mode": "store", "handler": commands.purchaseCloseUnresolved, "summary": "Record purchase close-unresolved locally", "positionals": ["attempt-ref"], "flags": {"reason": "value", "utterance": "value", "accept-duplicate-risk": "bool"}, "requiredFlags": ["reason", "utterance"]},
  {
    name: "order add", mode: "store", handler: orders.orderAdd, summary: "Record a manually tracked order (retailer plus order ref, tracking number or item text)", positionals: [],
    flags: { retailer: V, provider: V, "order-ref": V, carrier: V, "tracking-number": V, "tracking-link": V, item: M, "items-text": V, "ordered-at": V, status: V, amount: V, currency: V, "return-deadline": V, "delivery-estimate": V, "item-ref": V, link: M, "link-source": V },
    requiredFlags: ["retailer"],
  },
  { name: "order list", mode: "store", handler: orders.orderList, summary: "List tracked orders (default: open only)", positionals: [], flags: { status: V, item: V } },
  { name: "order show", mode: "store", handler: orders.orderShow, summary: "Show one tracked order", positionals: ["order-ref"], flags: {} },
  {
    name: "order edit", mode: "store", handler: orders.orderEdit, summary: "Edit a tracked order (patch semantics)", positionals: ["order-ref"],
    flags: { retailer: V, carrier: V, "clear-carrier": B, "tracking-number": V, "clear-tracking-number": B, "tracking-link": V, "clear-tracking-link": B, "order-ref": V, "ordered-at": V, amount: V, currency: V, "clear-amount": B, "return-deadline": V, "clear-return-deadline": B, "delivery-estimate": V, "clear-delivery-estimate": B, item: M, "items-text": V, "clear-items": B, link: M, "link-source": V, "clear-links": M, "item-ref": V, "clear-item": B, status: V },
  },
  { name: "order mark-returned", mode: "store", handler: orders.orderMarkReturned, summary: "Mark an order returned (record-keeping only)", positionals: ["order-ref"], flags: {} },
  { name: "order mark-kept", mode: "store", handler: orders.orderMarkKept, summary: "Mark an order kept (record-keeping only)", positionals: ["order-ref"], flags: {} },
  { name: "order remove", mode: "store", handler: orders.orderRemove, summary: "Permanently delete one tracked order", positionals: ["order-ref"], flags: {} },
  { name: "order record-check", mode: "store", handler: orders.orderRecordCheck, summary: "Record one agent-conducted delivery check for an order", positionals: ["order-ref"], flags: { input: V, "input-json": V, scheduled: B } },
  { name: "order start-polling", mode: "store", handler: orders.orderStartPolling, summary: "Opt an order in to scheduled delivery polling", positionals: ["order-ref"], flags: { destination: V } },
  { name: "order stop-polling", mode: "store", handler: orders.orderStopPolling, summary: "Stop scheduled delivery polling for an order", positionals: ["order-ref"], flags: {} },
  { name: "order due", mode: "store", handler: orders.orderDue, summary: "List orders due for a poll and overdue reminders (also applies poll stop rules)", positionals: [], flags: {} },
  { name: "order notifications", mode: "store", handler: orders.orderNotifications, summary: "List order notifications (default: the delivery queue)", positionals: [], flags: { status: V, order: V } },
  { name: "order confirm-delivery", mode: "store", handler: orders.orderConfirmDelivery, summary: "Confirm an order notification was delivered", positionals: ["notification-id"], flags: {} },
  { name: "order fail-delivery", mode: "store", handler: orders.orderFailDelivery, summary: "Record that an order notification delivery failed", positionals: ["notification-id"], flags: {} },
  { name: "order reminder-add", mode: "store", handler: orders.orderReminderAdd, summary: "Create the single return-deadline reminder for an order (only on explicit request)", positionals: ["order-ref"], flags: { "offset-days": V, at: V, destination: V } },
  { name: "order reminder-list", mode: "store", handler: orders.orderReminderList, summary: "List return-deadline reminders (default: pending)", positionals: [], flags: { status: V, order: V } },
  { name: "order reminder-show", mode: "store", handler: orders.orderReminderShow, summary: "Show one return-deadline reminder", positionals: ["reminder-id"], flags: {} },
  { name: "order reminder-cancel", mode: "store", handler: orders.orderReminderCancel, summary: "Cancel a pending return-deadline reminder", positionals: ["reminder-id"], flags: {} },
  { name: "order reminder-claim", mode: "store", handler: orders.orderReminderClaim, summary: "Atomically claim a due reminder for delivery", positionals: ["reminder-id"], flags: {} },
  { name: "order reminder-sent", mode: "store", handler: orders.orderReminderSent, summary: "Acknowledge a claimed reminder was sent", positionals: ["reminder-id"], flags: {} },
  { name: "order reminder-reclaim", mode: "store", handler: orders.orderReminderReclaim, summary: "Return a stale claimed reminder to pending when no send landed", positionals: ["reminder-id"], flags: {} },
  { name: "export", mode: "store", handler: exportCommand, summary: "Export the whole store as versioned JSON", positionals: [], flags: { out: V } },
  { name: "import", mode: "store", handler: importCommand, summary: "Import an export into an empty store (path or - for stdin)", positionals: ["path"], flags: {} },
  { name: "delete-all", mode: "delete-all", handler: deleteAll, summary: "Delete the whole store (requires --confirm-delete-all)", positionals: [], flags: { "confirm-delete-all": B } },
  { name: "info", mode: "store", handler: commands.info, summary: "Store path, schema version and counts", positionals: [], flags: {} },
  { name: "help", mode: "no-store", handler: helpCommand, summary: "List commands or show one command", positionals: [], optionalPositionals: 2, flags: {} },
  { name: "--version", mode: "no-store", handler: versionCommand, summary: "Print version and schema version", positionals: [], flags: {} },
];

const COMMAND_MAP = new Map(COMMANDS.map((c) => [c.name, c]));

function emit(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

function success(result) {
  const obj = { ok: true, data: result.data };
  if (result.warnings) obj.warnings = result.warnings;
  return obj;
}

function errorObj(err) {
  if (err instanceof CliError) {
    const error = { code: err.code, message: err.message };
    if (err.details !== undefined) error.details = err.details;
    return { status: err.exitCode, obj: { ok: false, error } };
  }
  const message = err && err.message && String(err.message).includes(UNAVAILABLE_MESSAGE)
    ? err.message
    : `internal error: ${err && err.message ? err.message : String(err)}`;
  return { status: 1, obj: { ok: false, error: { code: "internal", message } } };
}

function specForArgv(argv) {
  let i = 0;
  while (i < argv.length && (argv[i] === "--db" || argv[i].startsWith("--db="))) {
    i += argv[i] === "--db" ? 2 : 1;
  }
  const found = findCommand(argv.slice(i));
  return found ? found.spec : null;
}

// Arity-aware: a `--db` token that is the value of a preceding value flag
// (e.g. `--notes --db`) is that flag's literal value, not the global flag.
function extractGlobalDb(argv) {
  const spec = specForArgv(argv);
  const valueFlags = Object.create(null);
  if (spec) Object.assign(valueFlags, spec.flags);
  else for (const c of COMMANDS) Object.assign(valueFlags, c.flags);
  const out = [];
  let db;
  let seenDb = false;
  let expectValue = false;
  let afterDoubleDash = false;
  const takeDb = (value) => {
    if (seenDb) throw new CliError("invalid_input", "--db may only be given once");
    if (typeof value !== "string" || value.trim() === "") {
      throw new CliError("invalid_input", "--db requires a non-empty value");
    }
    if (value.includes("\0")) {
      throw new CliError("invalid_input", "--db must not contain NUL bytes");
    }
    db = value;
    seenDb = true;
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (afterDoubleDash) {
      out.push(a);
      continue;
    }
    if (expectValue) {
      out.push(a);
      expectValue = false;
      continue;
    }
    if (a === "--") {
      afterDoubleDash = true;
      out.push(a);
      continue;
    }
    if (a === "--db") {
      if (i + 1 >= argv.length) throw new CliError("invalid_input", "--db requires a value");
      takeDb(argv[++i]);
    } else if (a.startsWith("--db=")) {
      takeDb(a.slice("--db=".length));
    } else {
      out.push(a);
      if (a.startsWith("--") && !a.includes("=")) {
        const flagName = a.slice(2);
        const type = Object.hasOwn(valueFlags, flagName) ? valueFlags[flagName] : undefined;
        if (type === V || type === M) expectValue = true;
      }
    }
  }
  return { argv: out, db };
}

function parseFlags(spec, args) {
  const flags = Object.create(null);
  const positionals = [];
  let afterDoubleDash = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (afterDoubleDash) { positionals.push(a); continue; }
    if (a === "--") { afterDoubleDash = true; continue; }
    if (a === "-") { positionals.push(a); continue; }
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      const name = eq === -1 ? a.slice(2) : a.slice(2, eq);
      if (!Object.hasOwn(spec.flags, name)) throw new CliError("invalid_input", `unknown flag --${name}`);
      const type = spec.flags[name];
      if (type === B) {
        if (eq !== -1) throw new CliError("invalid_input", `flag --${name} takes no value`);
        flags[name] = true;
      } else {
        let value;
        if (eq !== -1) value = a.slice(eq + 1);
        else {
          if (i + 1 >= args.length) throw new CliError("invalid_input", `flag --${name} requires a value`);
          value = args[++i];
        }
        if (type === M) {
          if (!flags[name]) flags[name] = [];
          flags[name].push(value);
        } else {
          flags[name] = value;
        }
      }
    } else {
      positionals.push(a);
    }
  }
  return { flags, positionals };
}

function findCommand(argv) {
  // Two-word commands first, then one-word.
  if (argv.length >= 2) {
    const two = `${argv[0]} ${argv[1]}`;
    if (COMMAND_MAP.has(two)) return { spec: COMMAND_MAP.get(two), rest: argv.slice(2) };
  }
  if (argv.length >= 1 && COMMAND_MAP.has(argv[0])) return { spec: COMMAND_MAP.get(argv[0]), rest: argv.slice(1) };
  return null;
}

function commandCatalogueEntry(c) {
  return {
    name: c.name,
    summary: c.summary,
    positionals: c.positionals,
    flags: Object.keys(c.flags).sort(),
  };
}

function versionCommand(args) {
  if (args.length) throw new CliError("invalid_input", "--version takes no arguments");
  return { data: { version: VERSION, schema_version: CURRENT_SCHEMA_VERSION } };
}

function helpCommand(args) {
  if (!args.length) {
    return { data: { commands: COMMANDS.map(commandCatalogueEntry) } };
  }
  const topicRaw = args.join(" ");
  const candidates = [topicRaw, topicRaw.replace("-", " ")];
  if (args.length === 1 && args[0].includes("-")) {
    candidates.push(args[0].replace("-", " "));
    candidates.push(args[0]);
  }
  for (const cand of candidates) {
    const found = COMMANDS.find((c) => c.name === cand);
    if (found) return { data: { command: commandCatalogueEntry(found) } };
  }
  throw new CliError("invalid_input", `unknown help topic: ${topicRaw}`);
}

function exportCommand(ctx, { flags }) {
  if (flags.out !== undefined && (flags.out.trim() === "" || flags.out.includes("\0"))) {
    throw new CliError("invalid_input", "--out requires a non-empty path without NUL bytes");
  }
  const doc = exportStore(ctx);
  if (flags.out !== undefined) {
    writeExportFile(flags.out, doc);
    const counts = { lists: doc.data.lists.length, items: doc.data.items.length };
    for (const t of ["candidate_offers", "decisions", "watches", "watch_check_runs", "watch_observations", "watch_notifications", "watch_notification_offers", "order_references", "todero_mappings"]) counts[t] = (doc.data[t] || []).length;
    Object.assign(counts,purchaseCollectionCounts(doc.data));
    Object.assign(counts,orderCollectionCounts(doc.data));
    return { data: { path: flags.out, counts } };
  }
  return { data: doc };
}

function importCommand(ctx, { positionals }) {
  const source = positionals[0];
  if (typeof source !== "string" || source.trim() === "" || source.includes("\0")) {
    throw new CliError("invalid_input", "import path must be non-empty and without NUL bytes");
  }
  const text = readImportText(source);
  let doc;
  try {
    doc = JSON.parse(text);
  } catch {
    throw new CliError("invalid_input", "import file is not valid JSON (field: document)");
  }
  const result = importStore(ctx, doc);
  const out = { data: { imported: true, counts: result.counts } };
  if (result.warnings) out.warnings = result.warnings;
  return out;
}

function makeNow(env) {
  if (env.OPENCLAW_SHOPPING_NOW) {
    const parsed = new Date(env.OPENCLAW_SHOPPING_NOW);
    if (!Number.isNaN(parsed.getTime())) {
      const fixed = parsed.toISOString();
      return () => fixed;
    }
  }
  const fixed = new Date().toISOString();
  return () => fixed;
}

export async function main(argv, env = process.env) {
  try {
    const { argv: args, db: dbFlag } = extractGlobalDb(argv);
    if (args.length === 0) {
      throw new CliError("unknown_command", "no command given; run wants help");
    }
    const found = findCommand(args);
    if (!found) {
      throw new CliError("unknown_command", "unknown command; use wants help");
    }
    const { spec, rest } = found;
    if (spec.mode === "no-store") {
      emit(success(await spec.handler(rest)));
      return 0;
    }
    if (spec.mode !== "delete-all" && spec.mode !== "store") {
      throw new CliError("internal", `unknown mode for command: ${spec.name}`);
    }
    // Usage parsing before any store/fs work for delete-all confirmation too.
    const { flags, positionals } = parseFlags(spec, rest);
    const maxPos = spec.positionals.length + (spec.optionalPositionals || 0);
    if (positionals.length < spec.positionals.length) {
      throw new CliError("invalid_input", `${spec.name} requires <${spec.positionals[positionals.length]}>`);
    }
    if (positionals.length > maxPos) {
      throw new CliError("invalid_input", `${spec.name} takes ${maxPos} argument(s)`);
    }
    for (const rf of spec.requiredFlags || []) {
      if (flags[rf] === undefined) throw new CliError("invalid_input", `${spec.name} requires --${rf}`);
    }
    if (spec.mode === "delete-all") {
      if (!flags["confirm-delete-all"]) {
        throw new CliError("confirmation_required", "delete-all requires --confirm-delete-all");
      }
      const result = await spec.handler({ flag: dbFlag, env, confirm: true });
      emit({ ok: true, data: result });
      return 0;
    }
    // Store commands: sqlite probe/re-exec, then lease, then open.
    const ensure = await ensureSqliteOrReexec(argv, { env });
    if (ensure.reexec) {
      if (ensure.error) {
        emit({ ok: false, error: ensure.error });
        return 1;
      }
      return ensure.exitCode;
    }
    const now = makeNow(env);
    const idgen = createIdGenerator({
      now: () => Date.parse(now()),
      seed: env.OPENCLAW_SHOPPING_ID_SEED || undefined,
    });
    const resolved = resolveDbPath({ flag: dbFlag, env });
    const canonical = canonicalizeDbPath(resolved, { createParent: true });
    const lease = await acquireLifecycleLease(canonical, { mode: "shared", timeoutMs: 2000 });
    let store = null;
    try {
      store = await openStore(canonical, { now, idgen, lifecycleLease: lease });
      const ctx = { db: store.db, dbPath: canonical, now, idgen };
      const result = await spec.handler(ctx, { positionals, flags });
      emit(success(result));
      return 0;
    } finally {
      if (store) store.close();
      lease.release();
    }
  } catch (err) {
    const { status, obj } = errorObj(err);
    try { emit(obj); } catch { /* stdout closed */ }
    return status;
  }
}

export { EXIT_CODES };
