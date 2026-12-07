#!/usr/bin/env node
import { readSync } from "node:fs";
import { readTap, renderCard, webReference } from "../src/shopping-card.mjs";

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
    if (total > MAX_STDIN_BYTES) throw new Error("Card input exceeds the 4 MiB limit.");
    chunks.push(Buffer.from(buf.subarray(0, n)));
  }
  return Buffer.concat(chunks, total).toString("utf8");
}

try {
  const [mode, ...args] = process.argv.slice(2);
  let result;
  if (mode === "render" && (args.length === 0 || (args.length === 1 && args[0] === "--shared"))) {
    const raw = readStdinBounded();
    let parsed;
    try { parsed = JSON.parse(raw); } catch { throw new Error("Card input must be valid JSON."); }
    result = renderCard(parsed, { shared: args[0] === "--shared" });
  } else if (mode === "tap" && args.length === 1) {
    result = readTap(args[0]);
  } else if (mode === "reference" && args.length === 1) {
    result = webReference(args[0]);
  } else throw new Error("Usage: shopping-card.mjs render [--shared] < offer.json | tap 'button value' | reference <exact-url>");
  console.log(JSON.stringify(result));
} catch (error) {
  console.error(error.message);
  process.exitCode = 2;
}
