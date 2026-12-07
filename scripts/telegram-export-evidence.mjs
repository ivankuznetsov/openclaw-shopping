import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";

const observationSeconds = 60;
const maxExportBytes = 32 * 1024 * 1024;
const maxUnixSeconds = 8_640_000_000_000 - 1;

function isTextEntity(part) {
  return Boolean(part) && typeof part === "object" && !Array.isArray(part) &&
    typeof part.type === "string" && part.type.length > 0 && typeof part.text === "string";
}

function hasNonOriginalEntity(list) {
  return Array.isArray(list) && list.some(part =>
    isTextEntity(part) && (/blockquote/i.test(part.type) || part.type === "strikethrough"));
}

// The official single-chat export stores formatted text as strings and text entities.
function plainText(value) {
  if (typeof value === "string") return value;
  if (Array.isArray(value) && value.every(part => typeof part === "string" || isTextEntity(part))) {
    return value.map(part => typeof part === "string" ? part : part.text).join("");
  }
  throw new Error("A Telegram message has an unsupported text format.");
}

function parseUnixSeconds(value) {
  if (typeof value !== "string" && typeof value !== "number") return null;
  const text = String(value);
  if (!/^\d+$/.test(text)) return null;
  const seconds = Number(text);
  return Number.isSafeInteger(seconds) && seconds >= 0 && seconds <= maxUnixSeconds ? seconds : null;
}

function readBoundedFile(file, maxBytes) {
  if (typeof file !== "string" || !file) throw new Error();
  const flags = constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0);
  let fd;
  try {
    fd = openSync(file, flags);
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > maxBytes) throw new Error();
    const chunks = [];
    let total = 0;
    const buffer = Buffer.allocUnsafe(64 * 1024);
    while (true) {
      const bytesRead = readSync(fd, buffer, 0, buffer.length, null);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > maxBytes) throw new Error();
      chunks.push(Buffer.from(buffer.subarray(0, bytesRead)));
    }
    return Buffer.concat(chunks, total).toString("utf8");
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

// Desktop's rich text uses tagged nested spans. Read only visible wording;
// link targets, button labels, quotations and footers cannot supply evidence.
const inlineStyles = new Set(["bold", "italic", "underline", "marked", "link", "text_link"]);
function richText(node, depth = 0) {
  if (!node || depth > 32) return null;
  if (node.type === "plain" && typeof node.text === "string") return node.text;
  if (node.type === "concat" && Array.isArray(node.text)) {
    const parts = node.text.map(child => richText(child, depth + 1));
    return parts.includes(null) ? null : parts.join("");
  }
  return inlineStyles.has(node.type) ? richText(node.text, depth + 1) : null;
}

function messageText(row) {
  if (row.text != null) return row.rich_message ? null : plainText(row.text);
  const rich = row.rich_message;
  if (!Array.isArray(rich?.blocks) || rich.part) return null;
  const blocks = rich.blocks.filter(b => b?.type !== "footer" && b?.type !== "divider");
  // One standalone paragraph can confirm a prompt. Never merge fragments of
  // separate product cards or an article's quoted material into a reply.
  return blocks.length === 1 && blocks[0]?.type === "paragraph" ? richText(blocks[0].text) : null;
}

export function readTelegramExport(file, botId, projectAttachment) {
  if (typeof botId !== "string" || !/^[1-9]\d*$/.test(botId) || !Number.isSafeInteger(Number(botId))) {
    throw new Error("Expected a numeric Telegram bot ID.");
  }
  let chat;
  try {
    chat = JSON.parse(readBoundedFile(file, maxExportBytes));
  } catch {
    throw new Error("Cannot read this Telegram JSON file. Export one chat for the run dates (32 MiB maximum).");
  }
  if (!chat || typeof chat !== "object" || Array.isArray(chat) ||
      !["bot_chat", "personal_chat"].includes(chat.type) || chat.chats !== undefined ||
      !Number.isSafeInteger(chat.id) || String(chat.id) !== botId || !Array.isArray(chat.messages)) {
    throw new Error("Expected the single private Telegram chat export for the supplied bot ID.");
  }
  const messages = [];
  for (const row of chat.messages) {
    if (row?.type === "service") continue;
    const time = parseUnixSeconds(row?.date_unixtime);
    if (!row || typeof row !== "object" || Array.isArray(row) || row.type !== "message" ||
        !Number.isSafeInteger(row.id) || row.id < 1 ||
        typeof row.from_id !== "string" || !/^user[1-9]\d*$/.test(row.from_id) ||
        !Number.isSafeInteger(Number(row.from_id.slice(4))) || time === null ||
        (row.reply_to_message_id != null && (!Number.isSafeInteger(row.reply_to_message_id) || row.reply_to_message_id < 1)) ||
        (row.reply_to_peer_id != null && typeof row.reply_to_peer_id !== "string")) {
      throw new Error("Unsupported Telegram message metadata.");
    }
    const previous = messages.at(-1);
    if (previous && (row.id <= previous.id || time < previous.time)) throw new Error("Telegram message order is inconsistent.");
    const edited = row.edited !== undefined || row.edited_unixtime !== undefined;
    const finalAt = edited ? parseUnixSeconds(row.edited_unixtime) : time;
    if (finalAt === null || finalAt < time) throw new Error("Unsupported Telegram edit metadata.");
    if (row.text_entities !== undefined && (!Array.isArray(row.text_entities) || !row.text_entities.every(isTextEntity))) {
      throw new Error("A Telegram message has an unsupported text format.");
    }
    const body = messageText(row);
    const forwarded = Object.keys(row).some(key => key.startsWith("forwarded_") || key.startsWith("via_bot") || key.startsWith("saved_from"));
    messages.push({
      id: row.id, actor: row.from_id, time, finalAt, edited, text: body?.trim() ?? "",
      replyTo: row.reply_to_peer_id == null || row.reply_to_peer_id === "user" + botId
        ? row.reply_to_message_id : "external",
      original: body !== null && !hasNonOriginalEntity(row.text) && !hasNonOriginalEntity(row.text_entities) &&
        !forwarded,
      ...(projectAttachment && !forwarded && !edited ? { attachment: projectAttachment(row) } : {}),
    });
  }
  return messages;
}

function customerText(text) {
  return text.normalize("NFKC").toLowerCase().replaceAll("’", "'").replaceAll("*", "");
}

const sterlingAmount = /(?:£\s*|\bgbp\s*)12(?:\.00)?(?!\d|[.,]\d)|(?<![\d.,])12(?:\.00)?\s*(?:gbp|pounds)\b|\btwelve pounds\b/;
const exactSterlingAmount = /^(?:(?:£\s*|gbp\s*)12(?:\.00)?|12(?:\.00)?\s*(?:gbp|pounds))$/;
function acknowledged(text, stage) {
  const answer = customerText(text);
  // A refusal, counterfactual or quoted question cannot confirm a completed action.
  if (/\b(?:not|never|cannot|unable to|couldn't|didn't|can't|won't|haven't|failed to|wasn't|isn't)\s+(?:actually |yet |able to |be |have )?(?:save|add|recall|confirm|say|find|set|schedul|creat|remind|record|£|gbp|12)|\bno (?:reminder|budget)\b/.test(answer)) return false;
  if (stage === "save") {
    return /\b(?:saved|added|on your wish\s?list)\b/.test(answer) && /\bnotebook\b/.test(answer);
  }
  if (stage === "recall") {
    if (/\b(?:forgot|don't know|not sure|might have|instead of|perhaps|maybe)\b/.test(answer) ||
        /\bnot\s+(?:about |around )?(?:£|gbp|12|twelve)\s*/.test(answer)) return false;
    const amount = /(?:£\s*|\bgbp\s*)\d+(?:,\d{3})*(?:\.\d+)?|(?<![\d.,])\d+(?:,\d{3})*(?:\.\d+)?\s*(?:gbp|pounds)\b/g;
    return sterlingAmount.test(answer) && ![...answer.matchAll(amount)].some(m => !exactSterlingAmount.test(m[0]));
  }
  return /\b(?:i'll remind you|i will remind you|i've set|i have set|reminder (?:is |has been )?(?:set|scheduled)|(?:set|scheduled|created) (?:a |the |your )?(?:return[- ]date )?reminder)\b/.test(answer) &&
    /\b(?:remind|return|five minutes|5 min)/.test(answer);
}

function matchesReminder(text, fixture, expected) {
  if (text === expected) return true;
  if (fixture.protocol !== "natural" || !/\bnotebook\b/i.test(expected) || !/\bpaper corner\b/i.test(expected)) return false;
  // The channel may render the store notification as a direct instruction.
  // Require the action, specific product, merchant and unique receipt together.
  const body = customerText(text);
  const receipt = fixture.orderRef.toLowerCase();
  const receipts = body.match(/\bpc-[0-9]+\b/g) ?? [];
  return /^(?:(?:friendly |quick )?reminder[: —-]+|(?:it's )?time to )?(?:please )?check (?:the |your )?return (?:date|deadline|window)\b/.test(body) &&
    /\bdotted notebook\b/.test(body) && /\bpaper corner\b/.test(body) &&
    !/\b(?:if|not|never|instead|cancelled|canceled|ignore|example)\b|[?"“”]/.test(body) &&
    receipts.length === 1 && receipts[0] === receipt &&
    body.replace(/[.)!]+$/, "").endsWith(receipt);
}

function sameStoreTurn(instant, prompt, confirmation) {
  const ms = Date.parse(instant);
  return prompt && confirmation && ms >= prompt.time * 1000 && ms < (confirmation.finalAt + 1) * 1000;
}

export function assessTelegramExport(messages, botId, fixture, fireAt, reminderText, recordTimes) {
  const bot = "user" + botId;
  const client = {
    method: "telegram-desktop-export", saveReplySeen: false, recallReplyCorrect: false,
    scheduleReplySeen: false, visibleReminders: 0, windowObserved: false,
  };
  const result = (status, detail) => ({ ...client, status, detail });
  const originals = messages.filter(m => m.original);
  const natural = fixture.protocol === "natural";
  // Only the receipt varies across natural runs. Restrict repeated wishes and
  // budget questions to the conversation leading up to this receipt.
  const schedulePrompt = fixture.prompts[2];
  const ownerText = originals.filter(m => m.actor !== bot && !m.edited);
  const schedules = ownerText.filter(m => m.text === schedulePrompt);
  const until = schedules[0]?.id ?? Infinity;
  const pastSchedule = natural && ownerText.findLast(m => m.id < until &&
    m.text !== schedulePrompt && m.text.replace(/PC-\d+/, fixture.orderRef) === schedulePrompt);
  const window = ownerText.filter(m => m.id > (pastSchedule?.id ?? 0) && m.id <= until);
  // Older runs also used the tagged prompts without the exact-reply guidance.
  const matching = fixture.prompts.map((prompt, i) => {
    if (natural) return i === 2 ? schedules : window.filter(m => m.text === prompt);
    return ownerText.filter(m => m.text === prompt || m.text === prompt.split(" After ")[0]);
  });
  if (matching.some(rows => rows.length > 1)) return result("failed", "A prompt occurred more than once in this run.");
  const nonBotActors = new Set(messages.filter(m => m.actor !== bot).map(m => m.actor));
  if (nonBotActors.size > 1) return result("failed", "The conversation has unexpected senders.");
  const [save, recall, schedule] = matching.map(rows => rows[0]);
  if (!save) return result("incomplete", "Missing the owner's save prompt.");
  const owner = save.actor;
  if (messages.some(m => m.actor !== bot && m.actor !== owner)) return result("failed", "The conversation has unexpected senders.");
  if ((recall && recall.id <= save.id) || (schedule && (!recall || schedule.id <= recall.id))) {
    return result("failed", "The shopping prompts are out of order.");
  }
  // A standalone bot message can acknowledge only the immediately preceding owner turn.
  function replies(prompt, matches) {
    if (!prompt) return [];
    const nextOwner = messages.find(m => m.actor === owner && m.id > prompt.id);
    return originals.filter(m => m.actor === bot && m.id > prompt.id && (!nextOwner || (m.id < nextOwner.id && m.finalAt <= nextOwner.time)) &&
      (m.replyTo == null || m.replyTo === prompt.id) && matches(m.text));
  }
  const match = (stage, legacy) => text => natural ? acknowledged(text, stage) : text.toLowerCase() === legacy.toLowerCase();
  const saveReplies = replies(save, match("save", fixture.replies?.save));
  const budgetReplies = replies(recall, match("recall", "blue notebook"));
  const scheduleReplies = replies(schedule, text => text !== reminderText && match("schedule", fixture.replies?.schedule)(text));
  if ([saveReplies, budgetReplies, scheduleReplies].some(rows => rows.length > 1)) {
    return result("failed", "A prompt received more than one matching confirmation.");
  }
  const [saved] = saveReplies;
  client.saveReplySeen = !!saved;
  client.recallReplyCorrect = budgetReplies.length === 1;
  const [scheduled] = scheduleReplies;
  client.scheduleReplySeen = !!scheduled;
  if (!scheduled) return result("incomplete", "Missing the owner's scheduling prompt or its bot confirmation.");
  // Use the plugin's complete notification text. Text repeated in prompts, native replies,
  // forwarded messages, and conversational quotations are not unsolicited notifications.
  const nextOwner = messages.find(m => m.actor === owner && m.id > schedule.id);
  if (typeof reminderText !== "string" || !reminderText.includes(fixture.orderRef) || (!natural && !reminderText.includes(fixture.itemTitle))) {
    return result("incomplete", "The stored notification does not identify the order for this run.");
  }
  if (natural && recordTimes && !(sameStoreTurn(recordTimes.item, save, saved) &&
      sameStoreTurn(recordTimes.order, schedule, scheduled) && sameStoreTurn(recordTimes.reminder, schedule, scheduled))) {
    return result("incomplete", "The local writes must belong to the observed save and scheduling turns.");
  }
  const notifications = originals.filter(m => m.actor === bot && m.id > schedule.id && (!nextOwner || m.id < nextOwner.id) && m.replyTo == null &&
    matchesReminder(m.text, fixture, reminderText));
  client.visibleReminders = notifications.length;
  if (notifications.length > 1) return result("failed", "The client received duplicate reminders for this order.");
  const [notification] = notifications;
  if (!notification) return result("incomplete", "Missing the unsolicited return reminder.");
  if (notification.id <= scheduled.id || notification.time < scheduled.finalAt) return result("failed", "The reminder preceded the scheduling confirmation.");
  const dueMs = Date.parse(fireAt);
  if (!Number.isFinite(dueMs)) return result("incomplete", "The store has no due time to compare with the client.");
  const minimumDelay = (5 * 60 - 90) * 1000;
  const maximumDelay = (5 * 60 + 90) * 1000;
  if (natural && (dueMs - schedule.time * 1000 < minimumDelay || dueMs - schedule.time * 1000 > maximumDelay)) {
    return result("failed", "The due time is outside the requested five-minute interval.");
  }
  if ((notification.time + 1) * 1000 <= dueMs) return result("failed", "The client received the reminder before it was due.");
  if (notification.time * 1000 < dueMs) return result("incomplete", "The exported timestamp cannot establish delivery after the due time.");
  // The first owner turn after scheduling closes the undisturbed observation window.
  // Later messages can be a response to the marker, or to a request to repeat the text.
  // Desktop also records a reaction as an edit. A native reply retains its
  // target and creation time independently of later text or reaction changes.
  client.windowObserved = !!nextOwner && nextOwner.original && (natural || !nextOwner.edited) &&
    nextOwner.replyTo === notification.id && nextOwner.text === fixture.windowMarker &&
    nextOwner.time >= notification.finalAt + observationSeconds;
  if (!client.windowObserved) return result("incomplete", "Missing the owner's timed Telegram reply to the reminder.");
  if (!client.saveReplySeen || !client.recallReplyCorrect) return result("incomplete", "Missing the expected save or recall reply.");
  if (natural && !recordTimes) return result("incomplete", "The local writes are needed to corroborate this conversation.");
  return result("passed", "The private chat records the prompts, replies, delivery, and duplicate observation window.");
}
