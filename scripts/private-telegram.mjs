import { spawnSync } from "node:child_process";

export function privateTelegramTarget(values) {
  const target = values["telegram-private"];
  if (target === undefined && values.account === undefined) return;
  if (values.shared || !/^[1-9]\d*$/.test(target ?? "") || !values.account?.trim()) {
    throw new Error("Telegram delivery requires the current private chat and account.");
  }
  return target;
}

export function sendPrivateTelegram(payload, target, account) {
  const args = ["message", "send", "--channel", "telegram", "--account", account,
    "--target", target, "--message", payload.message, "--json"];
  if (payload.presentation) args.push("--presentation", JSON.stringify(payload.presentation));
  if (payload.media) args.push("--media", payload.media);
  const send = spawnSync("openclaw", args, {encoding:"utf8", timeout:60_000, maxBuffer:1024*1024});
  if (send.error || send.status !== 0) throw new Error("Delivery is unconfirmed. Check the chat before sending again.");
  const receipt = JSON.parse(send.stdout);
  if (receipt.ok === false || receipt.dryRun === true) throw new Error("No confirmed send; check the chat.");
  const messageId = receipt.messageId ?? receipt.payload?.messageId ?? receipt.payload?.result?.messageId;
  return {delivery: messageId ? "sent" : "check-chat", messageId};
}
