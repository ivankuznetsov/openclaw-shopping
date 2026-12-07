import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { privateTelegramTarget, sendPrivateTelegram } from "../scripts/private-telegram.mjs";

test("privateTelegramTarget validates private user IDs and blocks whitespace/flag injection in account", () => {
  assert.equal(privateTelegramTarget({}), undefined);
  assert.equal(privateTelegramTarget({ "telegram-private": "123456", account: "default" }), "123456");
  assert.equal(privateTelegramTarget({ "telegram-private": "123456", account: "bot_1.main" }), "123456");

  for (const invalid of [
    { "telegram-private": "123456" },
    { account: "default" },
    { "telegram-private": "123456", account: "default", shared: true },
    { "telegram-private": "-42", account: "default" },
    { "telegram-private": "0", account: "default" },
    { "telegram-private": "9999999999999999999999999999", account: "default" },
    { "telegram-private": "123456", account: "" },
    { "telegram-private": "123456", account: "   " },
    { "telegram-private": "123456", account: " default " },
    { "telegram-private": "123456", account: "--dry-run" },
    { "telegram-private": "123456", account: "-v" },
    { "telegram-private": "123456", account: "default\n--channel" },
  ]) {
    assert.throws(() => privateTelegramTarget(invalid), /private chat and account/);
  }
});

test("sendPrivateTelegram validates inputs, redacts malformed JSON stdout, and extracts valid messageId", t => {
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), "shopping-private-tg-"));
  t.after(() => fs.rmSync(binDir, { recursive: true, force: true }));
  const fakeOpenclaw = path.join(binDir, "openclaw");
  const prevPath = process.env.PATH;
  t.after(() => { process.env.PATH = prevPath; });

  assert.throws(() => sendPrivateTelegram({ message: "hi" }, "-100", "default"), /private chat and account/);
  assert.throws(() => sendPrivateTelegram({ message: "hi" }, "1234", "--dry-run"), /private chat and account/);
  assert.throws(() => sendPrivateTelegram({ message: "   " }, "1234", "default"), /non-empty message/);

  const withFakeOutput = (stdout, exitCode = 0) => {
    fs.writeFileSync(
      fakeOpenclaw,
      `#!${process.execPath}\nprocess.stdout.write(${JSON.stringify(stdout)});\nprocess.exit(${exitCode});\n`,
      { mode: 0o700 },
    );
    process.env.PATH = binDir;
    return sendPrivateTelegram({ message: "Hello" }, "1234", "default");
  };

  // Malformed stdout must not leak raw tokens or output snippets.
  assert.throws(
    () => withFakeOutput("BOT_TOKEN_SECRET_9999 not json"),
    err => /Delivery is unconfirmed/.test(err.message) && !err.message.includes("BOT_TOKEN_SECRET_9999"),
  );

  // Non-object JSON receipts fail cleanly instead of throwing TypeError.
  for (const nonObject of ["null", "true", "123", "[]"]) {
    assert.throws(() => withFakeOutput(nonObject), /Delivery is unconfirmed/);
  }

  // Empty string messageId falls through to nested payload.messageId.
  assert.deepEqual(
    withFakeOutput(JSON.stringify({ messageId: "", payload: { messageId: "42" } })),
    { delivery: "sent", messageId: "42" },
  );

  // Numeric positive safe integer messageId is accepted.
  assert.deepEqual(
    withFakeOutput(JSON.stringify({ payload: { result: { messageId: 77 } } })),
    { delivery: "sent", messageId: 77 },
  );

  // Truthy non-ID objects/booleans/whitespace do not claim confirmed delivery.
  assert.deepEqual(
    withFakeOutput(JSON.stringify({ messageId: {}, dryRun: false })),
    { delivery: "check-chat", messageId: undefined },
  );
  assert.deepEqual(
    withFakeOutput(JSON.stringify({ messageId: "   ", dryRun: false })),
    { delivery: "check-chat", messageId: undefined },
  );

  // Explicit ok:false or dryRun:true is rejected.
  assert.throws(() => withFakeOutput(JSON.stringify({ ok: false })), /No confirmed send/);
  assert.throws(() => withFakeOutput(JSON.stringify({ dryRun: true, messageId: "1" })), /No confirmed send/);
});
