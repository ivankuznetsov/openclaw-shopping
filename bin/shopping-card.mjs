#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { readTap, renderCard, webReference } from "../src/shopping-card.mjs";

try {
  const [mode,...args] = process.argv.slice(2);
  let result;
  if (mode === "render" && (args.length === 0 || (args.length === 1 && args[0] === "--shared"))) {
    result = renderCard(JSON.parse(readFileSync(0, "utf8")), {shared:args[0] === "--shared"});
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
