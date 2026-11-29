import { closeSync, fstatSync, openSync, readFileSync } from "node:fs";

const observationSeconds = 60;
const maxExportBytes = 32 * 1024 * 1024;

// The official single-chat export stores formatted text as strings and text entities.
function plainText(value) {
  if (typeof value === "string") return value;
  if (Array.isArray(value) && value.every(part => typeof part === "string" || typeof part?.text === "string")) {
    return value.map(part => typeof part === "string" ? part : part.text).join("");
  }
  throw new Error("A Telegram message has an unsupported text format.");
}

export function readTelegramExport(file, botId) {
  if (!/^[1-9]\d*$/.test(botId) || !Number.isSafeInteger(Number(botId))) throw new Error("Expected a numeric Telegram bot ID.");
  let fd, chat;
  try {
    fd = openSync(file, "r");
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > maxExportBytes) throw new Error();
    chat = JSON.parse(readFileSync(fd, "utf8"));
  } catch {
    throw new Error("Cannot read this Telegram JSON file. Export one chat for the run dates (32 MiB maximum).");
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
  if (!chat || !["bot_chat", "personal_chat"].includes(chat.type) || chat.chats !== undefined ||
      typeof chat.id !== "number" || String(chat.id) !== botId || !Array.isArray(chat.messages)) {
    throw new Error("Expected the single private Telegram chat export for the supplied bot ID.");
  }
  const messages = [];
  for (const row of chat.messages) {
    if (row?.type === "service") continue;
    if (row?.type !== "message" || !Number.isSafeInteger(row.id) || row.id < 1 ||
        !/^user[1-9]\d*$/.test(row.from_id) || !/^\d+$/.test(String(row.date_unixtime)) ||
        !Number.isSafeInteger(Number(row.date_unixtime))) {
      throw new Error("Unsupported Telegram message metadata.");
    }
    const previous = messages.at(-1);
    const time = Number(row.date_unixtime);
    if (previous && (row.id <= previous.id || time < previous.time)) throw new Error("Telegram message order is inconsistent.");
    const edited = row.edited !== undefined || row.edited_unixtime !== undefined;
    const finalAt = edited ? Number(row.edited_unixtime) : time;
    if (!Number.isSafeInteger(finalAt) || finalAt < time) throw new Error("Unsupported Telegram edit metadata.");
    messages.push({
      id: row.id, actor: row.from_id, time, finalAt, edited, text: plainText(row.text).trim(),
      replyTo: row.reply_to_peer_id == null || row.reply_to_peer_id === "user" + botId
        ? row.reply_to_message_id : "external",
      original: !(Array.isArray(row.text) && row.text.some(part => /blockquote/.test(part?.type))) &&
        !Object.keys(row).some(key => key.startsWith("forwarded_") || key.startsWith("via_bot") || key.startsWith("saved_from")),
    });
  }
  return messages;
}

export function assessTelegramExport(messages, botId, fixture, fireAt, reminderText) {
  const bot = "user" + botId;
  const client = {
    method: "telegram-desktop-export", saveReplySeen: false, recallReplyCorrect: false,
    scheduleReplySeen: false, visibleReminders: 0, windowObserved: false,
  };
  const result = (status, detail) => ({ ...client, status, detail });
  const originals = messages.filter(m => m.original);
  // Accept the first revision of the prompts as well as the structured-reply version.
  const variants = fixture.prompts.map(prompt => [prompt, prompt.split(" After ")[0]]);
  const matching = variants.map(choices => originals.filter(m => m.actor !== bot && !m.edited && choices.includes(m.text)));
  if (matching.some(rows => rows.length > 1)) return result("failed", "A tagged prompt occurred more than once.");
  const [save, recall, schedule] = matching.map(rows => rows[0]);
  if (!save) return result("incomplete", "Missing the owner's save prompt.");
  const owner = save.actor;
  if (messages.some(m => m.actor !== bot && m.actor !== owner)) return result("failed", "The conversation has unexpected senders.");
  if ((recall && recall.id <= save.id) || (schedule && (!recall || schedule.id <= recall.id))) {
    return result("failed", "The tagged prompts are out of order.");
  }
  // A standalone bot message can acknowledge only the immediately preceding owner turn.
  function reply(prompt, expected) {
    if (!prompt) return undefined;
    const nextOwner = messages.find(m => m.actor === owner && m.id > prompt.id);
    return originals.find(m => m.actor === bot && m.id > prompt.id && (!nextOwner || (m.id < nextOwner.id && m.finalAt <= nextOwner.time)) &&
      (m.replyTo == null || m.replyTo === prompt.id) && m.text.toLowerCase() === expected.toLowerCase());
  }
  client.saveReplySeen = !!reply(save, fixture.replies.save);
  client.recallReplyCorrect = !!reply(recall, "blue notebook");
  const scheduled = reply(schedule, fixture.replies.schedule);
  client.scheduleReplySeen = !!scheduled;
  if (!scheduled) return result("incomplete", "Missing the owner's scheduling prompt or its bot confirmation.");
  // Use the plugin's complete notification text. Text repeated in prompts, native replies,
  // forwarded messages, and conversational quotations are not unsolicited notifications.
  const nextOwner = messages.find(m => m.actor === owner && m.id > schedule.id);
  if (typeof reminderText !== "string" || !reminderText.includes(fixture.orderRef) || !reminderText.includes(fixture.itemTitle)) {
    return result("incomplete", "The store has no notification text containing the run's item and order tags.");
  }
  const notifications = originals.filter(m => m.actor === bot && m.id > schedule.id && (!nextOwner || m.id < nextOwner.id) && m.replyTo == null &&
    m.text === reminderText);
  client.visibleReminders = notifications.length;
  if (notifications.length > 1) return result("failed", "The client received duplicate tagged reminders.");
  const [notification] = notifications;
  if (!notification) return result("incomplete", "Missing the unsolicited tagged reminder.");
  if (notification.id <= scheduled.id || notification.time < scheduled.finalAt) return result("failed", "The reminder preceded the scheduling confirmation.");
  const dueMs = Date.parse(fireAt);
  if (!Number.isFinite(dueMs)) return result("incomplete", "The store has no due time to compare with the client.");
  if ((notification.time + 1) * 1000 <= dueMs) return result("failed", "The client received the reminder before it was due.");
  if (notification.time * 1000 < dueMs) return result("incomplete", "The exported timestamp cannot establish delivery after the due time.");
  // The first owner turn after scheduling closes the undisturbed observation window.
  // Later messages can be a response to the marker, or to a request to repeat the text.
  client.windowObserved = !!nextOwner && nextOwner.original && !nextOwner.edited &&
    nextOwner.replyTo === notification.id && nextOwner.text === fixture.windowMarker &&
    nextOwner.time >= notification.finalAt + observationSeconds;
  if (!client.windowObserved) return result("incomplete", "Missing the owner's timed Telegram reply to the reminder.");
  if (!client.saveReplySeen || !client.recallReplyCorrect) return result("incomplete", "Missing the expected save or recall reply.");
  return result("passed", "The private chat records the prompts, replies, delivery, and duplicate observation window.");
}
