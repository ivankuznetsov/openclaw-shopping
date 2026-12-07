import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { makeTempDir, REPO, runCli } from "./helpers.mjs";

const script = path.join(REPO, "scripts", "verify-local-telegram.mjs");
const run = "dcba98765432";
const seen = ["--observed-save", "--observed-recall", "--observed-reminders", "1"];

function invoke(args) {
  const result = spawnSync(process.execPath, [script, ...args], { encoding: "utf8", timeout: 15000 });
  assert.ifError(result.error);
  return { code: result.status, data: result.stdout && JSON.parse(result.stdout), raw: result.stdout + result.stderr };
}

test("a dry plan provides a unique and reusable run, and checking absent data creates no store", () => {
  const first = invoke(["--dry-plan"]);
  assert.equal(first.code, 0);
  assert.match(first.data.run, /^[0-9a-f]{12}$/);
  assert.notEqual(first.data.run, invoke(["plan"]).data.run);
  assert.deepEqual(invoke(["plan", "--run", first.data.run]).data, first.data);
  const d = path.join(makeTempDir(), "missing", "shopping.sqlite3");
  const check = invoke(["check", "--run", run, "--db", d, ...seen]);
  assert.equal(check.code, 3);
  assert.equal(check.data.store.status, "incomplete");
  assert.equal(fs.existsSync(path.dirname(d)), false);
  assert.equal(invoke(["check", "--run", "not-valid", "--db", d]).code, 2);
});

test("local data and Telegram observations independently gate success and duplicate reminders fail", () => {
  const db = path.join(makeTempDir(), "shopping.sqlite3");
  const fixture = invoke(["plan", "--protocol", "tagged", "--run", run]).data;
  const created = "2026-01-03T09:00:00.000Z";
  const due = "2026-01-03T09:05:00.000Z";
  const secretDestination = "private-fixture-destination";
  const wants = (args, now = created) => {
    const r = runCli(args, { db, env: { OPENCLAW_SHOPPING_NOW: now } });
    assert.equal(r.status, 0, r.stderr + r.stdout);
    return r.json.data;
  };
  const check = (...args) => {
    const result = invoke(["check", "--protocol", "tagged", "--run", run, "--db", db, ...args]);
    assert.ok(!result.raw.includes(secretDestination));
    return result;
  };
  const item = wants(["item", "add", fixture.itemTitle, "--notes", "blue notebook"]).item;
  const order = wants(["order", "add", "--retailer", "Shopping QA", "--order-ref", fixture.orderRef, "--item-ref", item.id]).order;
  const reminder = wants(["order", "reminder-add", order.id, "--destination", secretDestination, "--at", due]).reminder;
  assert.equal(check(...seen).code, 3);
  assert.equal(check().data.store.scheduleName, `openclaw-shopping return reminder ${reminder.id}`);
  wants(["order", "reminder-claim", reminder.id], due);
  assert.equal(check(...seen).code, 3, "a claim is not a send");
  wants(["order", "reminder-sent", reminder.id], due);
  assert.equal(check().code, 3, "a send acknowledgment is not client evidence");
  assert.equal(check("--observed-reminders", "2").code, 1, "a duplicate client message fails even with one recorded send");
  assert.equal(check(...seen).data.status, "passed");
  wants(["item", "edit", item.id, "--notes", "wrong"]);
  assert.equal(check(...seen).code, 1, "a mismatched recall record cannot pass");
});

const botId = "6512049871";
const ownerId = "3216789054";
const privateLabel = "synthetic private display name";
const created = "2026-02-03T08:00:00.000Z";
const due = "2026-02-03T08:05:00.000Z";

// Telegram Desktop's single-conversation JSON shape. All fields below are invented.
function chatExport(fixture) {
  const start = Date.parse(created) / 1000;
  const message = (id, sender, seconds, text, fields = {}) => ({
    id, type: "message", date: new Date((start + seconds) * 1000).toISOString().slice(0, 19),
    date_unixtime: String(start + seconds), from: privateLabel, from_id: "user" + sender, text, ...fields,
  });
  const [save, recall, schedule] = fixture.prompts;
  const reminder = `Return deadline reminder: ${fixture.itemTitle} from Shopping QA (order ${fixture.orderRef})`;
  return {
    id: Number(botId), name: privateLabel, type: "bot_chat",
    messages: [
      message(101, ownerId, 0, save),
      message(102, botId, 2, [{ type: "bold", text: fixture.replies.save }], { reply_to_message_id: 101 }),
      message(103, ownerId, 5, recall),
      message(104, botId, 7, ["blue ", { type: "plain", text: "notebook" }], { edited_unixtime: String(start + 8) }),
      message(105, ownerId, 14, schedule),
      message(106, botId, 16, fixture.replies.schedule),
      message(107, botId, 304, reminder),
      message(108, ownerId, 366, fixture.windowMarker, { reply_to_message_id: 107 }),
    ],
  };
}

function saveExport(folder, chat) {
  const file = path.join(folder, "result.json");
  fs.writeFileSync(file, JSON.stringify(chat));
  return ["--telegram-export", file, "--bot-id", botId];
}

test("Desktop export, bot identity, store and observed window independently gate a passing local run", () => {
  const folder = makeTempDir();
  const db = path.join(folder, "shopping.sqlite3");
  const fixture = invoke(["plan", "--protocol", "tagged", "--run", run]).data;
  const check = (args, extra = []) => {
    const result = invoke(["check", "--protocol", "tagged", "--run", run, "--db", db, ...args, ...extra]);
    for (const secret of [privateLabel, botId, ownerId, "blue notebook", "private-route", "Return deadline reminder", folder]) {
      assert.ok(!result.raw.includes(secret), "the verifier must not print chat, destination, or export metadata");
    }
    return result;
  };
  const chat = chatExport(fixture);
  const file = saveExport(folder, chat);
  const dry = check(file);
  assert.equal(dry.code, 3);
  assert.equal(dry.data.client.method, "telegram-desktop-export");
  const wants = (args, now = created) => {
    const result = runCli(args, { db, env: { OPENCLAW_SHOPPING_NOW: now } });
    assert.equal(result.status, 0, result.stderr + result.stdout);
    return result.json.data;
  };
  const item = wants(["item", "add", fixture.itemTitle, "--notes", "blue notebook"]).item;
  const order = wants(["order", "add", "--order-ref", fixture.orderRef, "--retailer", "Shopping QA", "--item-ref", item.id]).order;
  const reminder = wants(["order", "reminder-add", order.id, "--destination", "private-route", "--at", due]).reminder;
  wants(["order", "reminder-claim", reminder.id], due);
  wants(["order", "reminder-sent", reminder.id], due);
  const passed = check(file);
  assert.equal(passed.code, 0);
  assert.deepEqual(
    [passed.data.client.saveReplySeen, passed.data.client.recallReplyCorrect, passed.data.client.scheduleReplySeen,
      passed.data.client.visibleReminders, passed.data.client.windowObserved],
    [true, true, true, 1, true]);
  assert.equal(check(file, seen).code, 2);
  assert.equal(check(["--telegram-export", file[1]]).code, 2);
  assert.equal(check(["--bot-id", botId]).code, 2);
  assert.equal(check(["--telegram-export", file[1], "--bot-id", ownerId]).code, 2);
  for (const broken of [{ chats: { list: [chat] } }, { ...chat, type: "private_group" }]) {
    assert.equal(check(saveExport(folder, broken)).code, 2);
  }
  fs.writeFileSync(file[1], privateLabel);
  assert.equal(check(file).code, 2, "raw JSON parse errors stay private");
});

test("export rejects copied, forwarded, misattributed, mistimed and duplicate evidence", async () => {
  const { assessTelegramExport, readTelegramExport } = await import("../scripts/telegram-export-evidence.mjs");
  const fixture = invoke(["plan", "--protocol", "tagged", "--run", run]).data;
  const folder = makeTempDir();
  function assess(change, fireAt = due) {
    const chat = chatExport(fixture);
    const expectedText = chat.messages[6].text;
    change(chat.messages);
    const [, file] = saveExport(folder, chat);
    return assessTelegramExport(readTelegramExport(file, botId), botId, fixture, fireAt, expectedText);
  }
  const noReminder = [
    m => { m[6].from_id = "user" + ownerId; },
    m => { m[6].forwarded_from = privateLabel; },
    m => { m[6].text = [{ type: "blockquote", text: m[6].text }]; },
    m => { m[6].text += "\nThis is an example"; },
    m => { m[6].reply_to_message_id = 105; },
    m => { m[6].text = "You asked: " + m[6].text; },
    m => { m[6].text = m[6].text.replace(fixture.orderRef, "unrelated order"); },
  ];
  for (const change of noReminder) {
    const r = assess(change);
    assert.equal(r.visibleReminders, 0);
    assert.equal(r.status, "incomplete");
  }
  for (const change of [
    m => { m[0].from_id = "user" + botId; },
    m => { m[1].text = fixture.prompts[0]; },
    m => { m[1].reply_to_message_id = 99; },
    m => { m[3].from_id = "user" + ownerId; },
    m => { m[3].text = "Your note was not blue notebook"; },
    m => { m[3].edited_unixtime = m[4].date_unixtime + "0"; },
    m => { m[5].text = "Could not schedule " + fixture.orderRef; },
    m => { m[7].from_id = "user" + botId; },
    m => { m[7].text = "Observation complete"; },
    m => { m[7].reply_to_message_id = 106; },
    m => { m[7].reply_to_peer_id = "user" + ownerId; },
    m => { m[7].date_unixtime = String(Number(m[6].date_unixtime) + 59); },
  ]) assert.equal(assess(change).status, "incomplete");
  assert.equal(assess(m => { m[2].from_id = "user123"; }).status, "failed");
  assert.equal(assess(m => { [m[0].text, m[2].text] = [m[2].text, m[0].text]; }).status, "failed");
  assert.equal(assess(m => { m[6].date_unixtime = String(Date.parse(due) / 1000 - 1); }).status, "failed");
  assert.equal(assess(() => {}, "2026-02-03T08:05:04.950Z").status, "incomplete");
  const duplicate = assess(m => {
    m[7].id = 109;
    m.splice(7, 0, { ...m[6], id: 108, date_unixtime: m[7].date_unixtime });
  });
  assert.equal(duplicate.visibleReminders, 2);
  assert.equal(duplicate.status, "failed");
  const copiedAfterMarker = assess(m => { m.push({ ...m[6], id: 109, date_unixtime: m[7].date_unixtime }); });
  assert.equal(copiedAfterMarker.status, "passed", "a response to the marker falls outside the observation window");
  const solicited = assess(m => {
    m[6].id++;
    m[7].id++;
    m[7].reply_to_message_id++;
    m.splice(6, 0, { ...m[5], id: 107, from_id: "user" + ownerId, text: "Repeat the tagged notification" });
  });
  assert.equal(solicited.visibleReminders, 0);
  assert.equal(solicited.status, "incomplete");
});

test("optional draft links encode each prompt for the requested bot", () => {
  const { code, data } = invoke(["plan", "--run", run, "--bot-username", "@NotebookQABot"]);
  assert.equal(code, 0);
  assert.deepEqual(data.draftLinks.map(link => new URL(link).searchParams.get("text")), data.prompts);
  assert.ok(data.draftLinks.every(link => new URL(link).pathname === "/NotebookQABot"));
  assert.equal(invoke(["plan", "--bot-username", "bad/name"]).code, 2);
});


test("a normal shopping conversation correlates the receipt, linked notebook and local write times", () => {
  const folder = makeTempDir();
  const db = path.join(folder, "shopping.sqlite3");
  const args = ["--run", run, "--receipt", "PC-48271"];
  const fixture = invoke(["plan", ...args]).data;
  assert.equal(fixture.protocol, "natural");
  assert.ok(fixture.prompts.every(p => !p.includes(run) && !/QA|exact|test|record|stored|checkout/i.test(p)));
  assert.equal(fixture.prompts[1], "Wait, how much did I say I wanted to spend on the notebook?");
  assert.equal(fixture.windowMarker, "Thanks, got it!");
  const start = Date.parse(created) / 1000;
  const at = sec => new Date((start + sec) * 1000).toISOString();
  const command = (sec, args) => {
    const result = runCli(args, { db, env: { OPENCLAW_SHOPPING_NOW: at(sec) } });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    return result.json.data;
  };
  const item = command(1, ["item", "add", "Little notebook", "--must", "navy cover", "--prefer", "dotted pages",
    "--budget-amount", "12", "--budget-currency", "GBP"]).item;
  const order = command(15, ["order", "add", "--order-ref", fixture.orderRef, "--retailer", "Paper Corner", "--item-ref", item.id]).order;
  const reminder = command(15, ["order", "reminder-add", order.id, "--destination", "private-route", "--at", at(314)]).reminder;
  command(315, ["order", "reminder-claim", reminder.id]);
  command(316, ["order", "reminder-sent", reminder.id]);

  const row = (id, actor, time, text, fields) => ({ id, type: "message", from_id: "user" + actor,
    date_unixtime: String(start + time), text, ...fields });
  const [save, recall, schedule] = fixture.prompts;
  const sample = {
    id: Number(botId), name: privateLabel, type: "bot_chat",
    messages: [
      row(1, ownerId, -600, save),
      row(2, ownerId, -500, recall),
      row(3, ownerId, -400, schedule.replace(fixture.orderRef, "PC-10001")),
      row(10, ownerId, 0, save),
      row(11, botId, 2, "Saved to your wishlist: a small navy notebook with dotted pages, around £12."),
      row(12, ownerId, 5, recall),
      row(13, botId, 7, "You said about £12."),
      row(14, ownerId, 8, "Can you show me both?"),
      row(15, botId, 9, "The dotted one is £3.60."),
      row(16, ownerId, 14, schedule),
      row(17, botId, 17, `I’ll remind you here at 08:05 GMT to check the notebook’s return date on your Paper Corner receipt, ${fixture.orderRef}.`),
      row(18, botId, 316, reminder.text),
      row(19, ownerId, 378, "Thanks, got it!", { reply_to_message_id: 18 }),
    ],
  };
  function check(change = () => {}) {
    const chat = structuredClone(sample);
    change(id => chat.messages.find(m => m.id === id), chat.messages);
    return invoke(["check", ...args, "--db", db, ...saveExport(folder, chat)]);
  }
  const span = text => ({ type: "plain", text });
  const paragraph = text => ({ type: "paragraph", text });
  const rich = (get, id, blocks) => {
    const row = get(id);
    delete row.text;
    row.rich_message = { rtl: false, part: false, blocks };
  };
  const naturalReminder = `Check the return date for your dotted notebook on Paper Corner receipt ${fixture.orderRef}.`;
  const rendered = (get) => {
    for (const id of [11, 13, 17]) rich(get, id, [paragraph(span(get(id).text))]);
    rich(get, 13, [paragraph({ type: "concat", text: [
      span("You said about "), { type: "bold", text: { type: "text_link", href: "https://example.test", text: span("£12") } }, span("."),
    ] }), { type: "footer", text: span("Details") }]);
    rich(get, 18, [paragraph(span(naturalReminder))]);
  };
  const richResult = check(get => {
    rendered(get);
    get(19).edited_unixtime = String(start + 387); // a later reaction on the timed acknowledgement
  });
  assert.equal(richResult.code, 0, richResult.raw);
  for (const blocks of [
    [{ type: "blockquote", text: span(naturalReminder) }],
    [paragraph({ type: "strikethrough", text: span(naturalReminder) })],
    [paragraph(span("Message status")), { type: "footer", text: span(naturalReminder) }],
    [paragraph(span(naturalReminder)), { type: "buttons" }],
    [paragraph(span(naturalReminder.split(" on ")[0])), paragraph(span("on Paper Corner receipt " + fixture.orderRef))],
    [paragraph(span(naturalReminder.replace("PC-", "PC-0")))],
    [paragraph(span(naturalReminder.replace("Paper Corner", "another shop")))],
    [paragraph(span(naturalReminder.replace("dotted notebook", "lined journal")))],
    [paragraph(span("Don't " + naturalReminder))],
    [paragraph(span("For example, " + naturalReminder))],
  ]) assert.equal(check(get => { rendered(get); rich(get, 18, blocks); }).code, 3);
  assert.equal(check((get, rows) => {
    rendered(get);
    get(19).id = 20;
    rows.splice(-1, 0, row(19, botId, 330, reminder.text));
  }).code, 1, "both the canonical and natural reminder count toward duplicate delivery");
  const accepted = check();
  assert.equal(accepted.code, 0, accepted.raw);
  for (const change of [
    get => { get(11).text = "I haven't saved a notebook."; },
    get => { get(13).text = "You said £120."; },
    get => { get(13).text = "Maybe £12?"; },
    get => { get(13).text = "Not £12. Your budget was £23."; },
    get => { get(13).forwarded_from = "other"; },
    get => { get(17).text = "I couldn't set the reminder."; },
    get => { get(18).text = "Please check something unrelated."; },
    get => { get(19).reply_to_message_id = 17; },
    get => { get(19).date_unixtime = String(start + 336); get(19).edited_unixtime = String(start + 390); },
    get => { get(16).date_unixtime = String(start + 16); },
    get => { get(10).date_unixtime = String(start + 2); },
  ]) assert.equal(check(change).code, 3);
  assert.equal(check((get, rows) => {
    get(19).id = 20;
    rows.splice(-1, 0, { ...get(18), id: 19, date_unixtime: String(start + 320) });
  }).code, 1);
  command(380, ["item", "edit", item.id, "--budget-amount", "5"]);
  assert.equal(check().code, 1);
});

test("export reader blocks symlinks, FIFOs, type-coercion, overflow timestamps, and formatting bypasses", async () => {
  const { assessTelegramExport, readTelegramExport } = await import("../scripts/telegram-export-evidence.mjs");
  const folder = makeTempDir();
  const baseTime = Date.parse(created) / 1000;
  const realFile = path.join(folder, "real.json");
  const validChat = {
    id: Number(botId), name: privateLabel, type: "bot_chat",
    messages: [{ id: 1, type: "message", from_id: "user" + botId, date_unixtime: String(baseTime), text: "ok" }],
  };
  fs.writeFileSync(realFile, JSON.stringify(validChat));

  // Symlink must be refused without leaking target path.
  const linkFile = path.join(folder, "symlink.json");
  fs.symlinkSync(realFile, linkFile);
  assert.throws(() => readTelegramExport(linkFile, botId), /Cannot read this Telegram JSON file/);

  // FIFO (named pipe) must fail immediately rather than hanging openSync().
  if (process.platform !== "win32") {
    const fifo = path.join(folder, "export.fifo");
    const mk = spawnSync("mkfifo", [fifo], { encoding: "utf8" });
    if (mk.status === 0) {
      assert.throws(() => readTelegramExport(fifo, botId), /Cannot read this Telegram JSON file/);
    }
  }

  // Non-string botId is rejected.
  assert.throws(() => readTelegramExport(realFile, Number(botId)), /numeric Telegram bot ID/);

  // Malformed metadata and JS type-coercion payloads must be rejected.
  const badChats = [
    { ...validChat, messages: [{ id: 1, type: "message", from_id: ["user" + botId], date_unixtime: String(baseTime), text: "x" }] },
    { ...validChat, messages: [{ id: 1, type: "message", from_id: "user" + botId, date_unixtime: [String(baseTime)], text: "x" }] },
    { ...validChat, messages: [{ id: 1, type: "message", from_id: "user" + botId, date_unixtime: String(Number.MAX_SAFE_INTEGER), text: "x" }] },
    { ...validChat, messages: [{ id: 1, type: "message", from_id: "user" + botId, date_unixtime: String(baseTime), edited_unixtime: "0x" + (baseTime + 5).toString(16), text: "x" }] },
    { ...validChat, messages: [{ id: 1, type: "message", from_id: "user" + botId, date_unixtime: String(baseTime), edited_unixtime: ` ${baseTime + 5} `, text: "x" }] },
    { ...validChat, messages: [{ id: 1, type: "message", from_id: "user" + botId, date_unixtime: String(baseTime), text: "x", reply_to_message_id: "1" }] },
    { ...validChat, messages: [{ id: 1, type: "message", from_id: "user" + botId, date_unixtime: String(baseTime), text: "x", reply_to_message_id: -5 }] },
    { ...validChat, messages: [{ id: 1, type: "message", from_id: "user" + botId, date_unixtime: String(baseTime), text: "x", reply_to_peer_id: 123 }] },
    { ...validChat, messages: [{ id: 1, type: "message", from_id: "user" + botId, date_unixtime: String(baseTime), text: [{ text: "missing type" }] }] },
    { ...validChat, messages: [{ id: 1, type: "message", from_id: "user" + botId, date_unixtime: String(baseTime), text: "ok", text_entities: "not-an-array" }] },
  ];
  for (const chat of badChats) {
    const f = path.join(folder, "bad.json");
    fs.writeFileSync(f, JSON.stringify(chat));
    assert.throws(() => readTelegramExport(f, botId));
  }

  // Strikethrough in text array and blockquote/strikethrough in text_entities mark messages non-original.
  const formattedChat = {
    ...validChat,
    messages: [
      { id: 1, type: "message", from_id: "user" + botId, date_unixtime: String(baseTime), text: [{ type: "strikethrough", text: "Saved notebook" }] },
      { id: 2, type: "message", from_id: "user" + botId, date_unixtime: String(baseTime + 1), text: "Saved notebook", text_entities: [{ type: "blockquote", text: "Saved notebook" }] },
      { id: 3, type: "message", from_id: "user" + botId, date_unixtime: String(baseTime + 2), text: "Saved notebook", text_entities: [{ type: "strikethrough", text: "Saved notebook" }] },
    ],
  };
  const fmtFile = path.join(folder, "formatted.json");
  fs.writeFileSync(fmtFile, JSON.stringify(formattedChat));
  assert.deepEqual(readTelegramExport(fmtFile, botId).map(m => m.original), [false, false, false]);

  // Multi-sender export fails immediately even when the save prompt is absent.
  const fixture = invoke(["plan", "--run", run, "--receipt", "PC-48271"]).data;
  const multiChat = {
    ...validChat,
    messages: [
      { id: 1, type: "message", from_id: "user11111", date_unixtime: String(baseTime), text: "hello" },
      { id: 2, type: "message", from_id: "user22222", date_unixtime: String(baseTime + 1), text: "world" },
    ],
  };
  const multiFile = path.join(folder, "multi.json");
  fs.writeFileSync(multiFile, JSON.stringify(multiChat));
  assert.equal(assessTelegramExport(readTelegramExport(multiFile, botId), botId, fixture).status, "failed");

  // Natural recall rejects decimal-prefix and comma-grouped wrong amounts, while DST wall-clock shifts stay valid via date_unixtime.
  const dstStart = Date.parse("2026-10-25T00:58:00.000Z") / 1000; // UK autumn DST fallback boundary
  const atDst = sec => new Date((dstStart + sec) * 1000).toISOString();
  const row = (id, actor, sec, text, fields) => ({
    id, type: "message", from_id: "user" + actor,
    date: sec >= 120 ? "2026-10-25T01:00:00" : "2026-10-25T01:59:00", // local wall-clock jumps backward across DST!
    date_unixtime: String(dstStart + sec), text, ...fields,
  });
  const reminder = `Return deadline reminder: Little notebook from Paper Corner (order ${fixture.orderRef})`;
  const buildNatural = recallText => {
    const f = path.join(folder, "dst.json");
    fs.writeFileSync(f, JSON.stringify({
      id: Number(botId), name: privateLabel, type: "personal_chat",
      messages: [
        row(10, ownerId, 0, fixture.prompts[0]),
        row(11, botId, 2, "Saved to your wishlist: a navy dotted notebook, £12."),
        row(12, ownerId, 5, fixture.prompts[1]),
        row(13, botId, 7, recallText),
        row(16, ownerId, 14, fixture.prompts[2]),
        row(17, botId, 17, `I'll remind you in five minutes for Paper Corner ${fixture.orderRef}.`),
        row(18, botId, 316, reminder),
        row(19, ownerId, 376, fixture.windowMarker, { reply_to_message_id: 18 }), // exact 60s observation boundary
      ],
    }));
    return assessTelegramExport(readTelegramExport(f, botId), botId, fixture, atDst(316), reminder, {
      item: atDst(1), order: atDst(15), reminder: atDst(15),
    });
  };
  assert.equal(buildNatural("You said £12.00.").status, "passed");
  assert.equal(buildNatural("You said twelve pounds.").status, "passed");
  for (const bogus of [
    "You said 99.12 pounds.",
    "You said 100.12 GBP.",
    "You said 1,12 pounds.",
    "You said £12 or 1,200 pounds.",
    "You said £12.50.",
  ]) {
    const res = buildNatural(bogus);
    assert.equal(res.recallReplyCorrect, false, `Expected rejection for ${bogus}`);
    assert.equal(res.status, "incomplete");
  }
});
