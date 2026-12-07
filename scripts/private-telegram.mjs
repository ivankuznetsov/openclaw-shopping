import { spawnSync } from "node:child_process";

function isValidPrivateTarget(target) {
  return typeof target === "string" && /^[1-9]\d*$/.test(target) && Number.isSafeInteger(Number(target));
}

function isValidAccount(account) {
  return typeof account === "string" && account.length > 0 && account === account.trim() &&
    !account.startsWith("-") && !/[\s\x00-\x1f\x7f]/.test(account);
}

function extractMessageId(receipt) {
  for (const candidate of [receipt.messageId, receipt.payload?.messageId, receipt.payload?.result?.messageId]) {
    if (typeof candidate === "string") {
      const trimmed = candidate.trim();
      if (trimmed.length > 0) return trimmed;
    } else if (Number.isSafeInteger(candidate) && candidate > 0) {
      return candidate;
    }
  }
  return undefined;
}

export function privateTelegramTarget(values) {
  const target = values?.["telegram-private"];
  const account = values?.account;
  if (target === undefined && account === undefined) return;
  if (values?.shared || !isValidPrivateTarget(target) || !isValidAccount(account)) {
    throw new Error("Telegram delivery requires the current private chat and account.");
  }
  return target;
}

export function sendPrivateTelegram(payload, target, account) {
  if (!isValidPrivateTarget(target) || !isValidAccount(account)) {
    throw new Error("Telegram delivery requires the current private chat and account.");
  }
  if (!payload || typeof payload !== "object" || typeof payload.message !== "string" || !payload.message.trim()) {
    throw new Error("Telegram delivery requires a non-empty message payload.");
  }
  const args = ["message", "send", "--channel", "telegram", "--account", account,
    "--target", target, "--message", payload.message, "--json"];
  if (payload.presentation) args.push("--presentation", JSON.stringify(payload.presentation));
  if (payload.media) args.push("--media", payload.media);
  const send = spawnSync("openclaw", args, {encoding:"utf8", timeout:60_000, maxBuffer:1024*1024});
  if (send.error || send.signal || send.status !== 0) {
    throw new Error("Delivery is unconfirmed. Check the chat before sending again.");
  }
  let receipt;
  try {
    receipt = JSON.parse(send.stdout);
  } catch {
    throw new Error("Delivery is unconfirmed. Check the chat before sending again.");
  }
  if (!receipt || typeof receipt !== "object" || Array.isArray(receipt)) {
    throw new Error("Delivery is unconfirmed. Check the chat before sending again.");
  }
  if (receipt.ok === false || receipt.dryRun === true) throw new Error("No confirmed send; check the chat.");
  const messageId = extractMessageId(receipt);
  return {delivery: messageId !== undefined ? "sent" : "check-chat", messageId};
}
