import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import path from "node:path";
import test from "node:test";
import { BIN, makeTempDir, runCli, runSqliteChild } from "./helpers.mjs";
import {
  addMoney, catalogMinorText, compareMoney, currencyExponent,
  decimalToPurchaseMinor, deliveredTotal, exponentMinorText,
  fromMinor, toMinor, validateCurrencyMoney2dp, validateExponentMoney,
} from "../src/money.mjs";
import { compareItems, PRIORITY_ORDER } from "../src/resolve.mjs";
import {
  addMoneyMinor, canonicalTimestamp, compareMoneyMinor, FREQUENCY_SECONDS,
  isValidDate, isValidMoney, minorToMoney, moneyToMinor, optionalText,
  validateCurrency, validateDate, validateEnum, validateHttpUrl,
  validateMoney, validateName, validateNonNegativeInt, validateQuantity,
  validateTimestamp,
} from "../src/validate.mjs";

function freshDb() {
  return path.join(makeTempDir(), "s.sqlite3");
}

function runCliAsync(args, db) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [BIN, "--db", db, ...args], { encoding: "utf8" });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.on("data", (d) => { stderr += d; });
    child.on("close", (status) => {
      let json = null;
      try { json = JSON.parse(stdout); } catch { /* ignore */ }
      resolve({ status, json, stdout: stdout.trim(), stderr: stderr.trim() });
    });
  });
}

test("QA03-S02-01: validateQuantity & validateNonNegativeInt enforce safe integer bounds and never brick SQLite", () => {
  assert.equal(validateQuantity(1), 1);
  assert.equal(validateQuantity("01"), 1);
  assert.equal(validateQuantity(" 42 "), 42);
  assert.equal(validateQuantity(Number.MAX_SAFE_INTEGER), Number.MAX_SAFE_INTEGER);
  assert.equal(validateQuantity(String(Number.MAX_SAFE_INTEGER)), Number.MAX_SAFE_INTEGER);
  for (const bad of [0, -1, -0, 1.5, 1e30, NaN, Infinity, -Infinity, Number.MAX_SAFE_INTEGER + 1, "0", "00", "9007199254740992", "9007199254740993", "99999999999999999999", "12abc", "1e2", "", " ", null, {}]) {
    assert.throws(() => validateQuantity(bad), { code: "invalid_input" }, `quantity ${String(bad)}`);
  }

  assert.equal(validateNonNegativeInt(0), 0);
  assert.equal(Object.is(validateNonNegativeInt(-0), 0), true);
  assert.equal(validateNonNegativeInt("00"), 0);
  assert.equal(validateNonNegativeInt(Number.MAX_SAFE_INTEGER), Number.MAX_SAFE_INTEGER);
  for (const bad of [-1, 1.5, 1e30, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, "9007199254740992", "9007199254740993", "12abc", null]) {
    assert.throws(() => validateNonNegativeInt(bad), { code: "invalid_input" }, `non-neg int ${String(bad)}`);
  }

  // CLI end-to-end: unsafe quantity on item add / item edit is rejected and store stays readable/exportable.
  const db = freshDb();
  const item = runCli(["item", "add", "Widget"], { db }).json.data.item;
  for (const q of ["9007199254740992", "9007199254740993", "99999999999999999999999"]) {
    const addBad = runCli(["item", "add", "BadQty", "--quantity", q], { db });
    assert.equal(addBad.status, 2, addBad.stdout);
    assert.equal(addBad.json.error.code, "invalid_input");
    const editBad = runCli(["item", "edit", item.id, "--quantity", q], { db });
    assert.equal(editBad.status, 2, editBad.stdout);
    assert.equal(editBad.json.error.code, "invalid_input");
  }
  assert.equal(runCli(["item", "list"], { db }).status, 0);
  assert.equal(runCli(["export"], { db }).status, 0);
});

test("QA03-S02-02: deterministic TOCTOU races return typed errors or commit atomically (never internal/TypeError)", () => {
  const db = freshDb();
  const r = runSqliteChild("slice02-toctou-races", { db });
  assert.equal(r.json?.ok, true, `${r.stdout} ${r.stderr}`);
  assert.equal(r.json.deleteNonEmpty.ok, false);
  assert.equal(r.json.deleteNonEmpty.code, "list_not_empty");
  assert.equal(r.json.deleteArchive.ok, true);
  assert.equal(r.json.sneaky2Status, "archived");
  assert.equal(r.json.renameDeleted.code, "not_found");
  assert.equal(r.json.editNotesDeleted.code, "not_found");
  assert.equal(r.json.editMustDeleted.code, "not_found");
  assert.equal(r.json.archiveDeleted.code, "not_found");
  assert.equal(r.json.reopenDeleted.code, "not_found");
  assert.equal(r.json.moveDeletedDest.code, "not_found");
  assert.equal(r.json.removeDeleted.code, "not_found");
});

test("QA03-S02-02b: 15 parallel item edit processes updating distinct fields preserve every edit", async () => {
  const db = freshDb();
  const item = runCli(["item", "add", "ParallelTarget", "--budget-amount", "100", "--budget-currency", "GBP", "--budget-kind", "target"], { db }).json.data.item;
  const edits = [
    ["--title", "ParallelEdited"],
    ["--kind", "specific"],
    ["--priority", "high"],
    ["--quantity", "3"],
    ["--link", "https://example.invalid/p"],
    ["--model", "M-900"],
    ["--variant", "silver"],
    ["--condition", "new"],
    ["--category", "audio"],
    ["--recipient", "Sam"],
    ["--notes", "concurrent note"],
    ["--shortlist"],
    ["--budget-kind", "firm_max"],
    ["--must", "usb-c"],
    ["--prefer", "lightweight"],
  ];
  const results = await Promise.all(edits.map((e) => runCliAsync(["item", "edit", item.id, ...e], db)));
  for (const res of results) assert.equal(res.status, 0, res.stdout);
  const shown = runCli(["item", "show", item.id], { db }).json.data.item;
  assert.equal(shown.title, "ParallelEdited");
  assert.equal(shown.kind, "specific");
  assert.equal(shown.priority, "high");
  assert.equal(shown.quantity, 3);
  assert.equal(shown.link, "https://example.invalid/p");
  assert.equal(shown.model, "M-900");
  assert.equal(shown.variant, "silver");
  assert.equal(shown.condition, "new");
  assert.equal(shown.category, "audio");
  assert.equal(shown.recipient, "Sam");
  assert.equal(shown.notes, "concurrent note");
  assert.equal(shown.shortlisted, true);
  assert.deepEqual(shown.budget, { amount: "100.00", currency: "GBP", kind: "firm_max" });
  assert.deepEqual(shown.requirements, { must: ["usb-c"], prefer: ["lightweight"], avoid: [] });
});

test("QA03-S02-03: money validation bounds, BigInt minor arithmetic, and toMinor/fromMinor guards", () => {
  assert.equal(validateMoney("90071992547409.91"), "90071992547409.91");
  assert.equal(isValidMoney("90071992547409.91"), true);
  assert.equal(isValidMoney("90071992547409.92"), false);
  for (const bad of ["-0.00", -0, "1e2", "+10.00", ".50", "10.", "10.005", "", "   ", "90071992547409.92", "9".repeat(320), "0".repeat(120) + "1", null, undefined, NaN, Infinity, {}]) {
    assert.throws(() => validateMoney(bad), { code: "invalid_input" }, `validateMoney(${String(bad).slice(0, 20)})`);
  }
  assert.throws(() => moneyToMinor("90071992547409.92"), { code: "invalid_input" });
  assert.throws(() => moneyToMinor("10.005"), { code: "invalid_input" });
  assert.throws(() => moneyToMinor("-1.50"), { code: "invalid_input" });
  assert.throws(() => minorToMoney(-1), { code: "invalid_input" });
  assert.throws(() => minorToMoney(1.5), { code: "invalid_input" });
  assert.throws(() => minorToMoney(Infinity), { code: "invalid_input" });
  assert.throws(() => minorToMoney(Number.MAX_SAFE_INTEGER + 1), { code: "invalid_input" });
  assert.equal(compareMoneyMinor("90071992547409.92", "90071992547409.93"), -1);
  assert.equal(addMoneyMinor("90071992547409.92", "0.01"), "90071992547409.93");

  // src/money.mjs BigInt helpers reject malformed input instead of silently truncating or throwing SyntaxError
  for (const bad of ["-0.00", -0, "-1.50", "1e2", "+10.00", ".50", "10.", "10.005", "", "   ", null, NaN, Infinity]) {
    assert.throws(() => toMinor(bad), { code: "invalid_input" }, `toMinor(${String(bad)})`);
  }
  assert.throws(() => fromMinor(-50n), { code: "invalid_input" });
  assert.throws(() => fromMinor(100), { code: "invalid_input" });
  assert.equal(compareMoney("90071992547409.92", "90071992547409.93"), -1);
  assert.equal(addMoney("90071992547409.92", "0.01"), "90071992547409.93");
  assert.equal(deliveredTotal({ amount: "10.00", currency: "GBP" }, { amount: "5.00", currency: "USD" }), null);
});

test("QA03-S02-04: currency exponent validation for JPY/KRW/BHD/KWD/OMR and case normalization", () => {
  // validateExponentMoney normalizes lowercase and rejects invalid/prototype currencies
  assert.throws(() => validateExponentMoney("1.50", "jpy"), { code: "invalid_input" });
  assert.equal(validateExponentMoney("1500", "jpy"), "1500.00");
  assert.equal(validateExponentMoney("1.001", "kwd"), "1.001");
  assert.equal(validateExponentMoney("1.001", "BHD"), "1.001");
  assert.equal(validateExponentMoney("1.001", "OMR"), "1.001");
  for (const badCur of ["US", "USDX", "123", "__proto__", "toString", null, undefined]) {
    assert.throws(() => validateExponentMoney("10", badCur), { code: "invalid_input" }, `cur ${String(badCur)}`);
    assert.throws(() => currencyExponent(badCur), { code: "invalid_input" });
    assert.throws(() => validateCurrency(badCur), { code: "invalid_input" });
  }
  assert.throws(() => validateExponentMoney("9".repeat(30), "USD"), { code: "invalid_input" });
  assert.equal(decimalToPurchaseMinor(" 12.34 ", "GBP"), 1234n);
  assert.equal(decimalToPurchaseMinor("1.001", "BHD"), 1001n);
  assert.equal(catalogMinorText(1500, "JPY"), "1500.00");
  assert.equal(exponentMinorText(1001, "BHD"), "1.001");
  assert.equal(validateCurrencyMoney2dp("12.500", "BHD"), "12.50");
  assert.throws(() => validateCurrencyMoney2dp("12.345", "BHD"), { code: "invalid_input" });
  assert.throws(() => validateCurrencyMoney2dp("150.50", "JPY"), { code: "invalid_input" });

  // CLI end-to-end multi-currency budgets & manual purchases
  const db = freshDb();
  assert.equal(runCli(["item", "add", "BadJPY", "--budget-amount", "150.50", "--budget-currency", "JPY"], { db }).status, 2);
  assert.equal(runCli(["item", "add", "BadKRW", "--budget-amount", "500.25", "--budget-currency", "KRW"], { db }).status, 2);
  assert.equal(runCli(["item", "add", "BadBHD", "--budget-amount", "12.345", "--budget-currency", "BHD"], { db }).status, 2);
  const jpy = runCli(["item", "add", "Ramen", "--budget-amount", "1500", "--budget-currency", "jpy"], { db });
  assert.equal(jpy.status, 0, jpy.stdout);
  assert.deepEqual(jpy.json.data.item.budget, { amount: "1500.00", currency: "JPY", kind: "target" });
  const bhd = runCli(["item", "add", "Dates", "--budget-amount", "12.500", "--budget-currency", "bhd"], { db });
  assert.equal(bhd.status, 0, bhd.stdout);
  assert.deepEqual(bhd.json.data.item.budget, { amount: "12.50", currency: "BHD", kind: "target" });
  // Editing currency to JPY when existing amount has fractional cents must be rejected
  const gbp = runCli(["item", "add", "Tea", "--budget-amount", "10.50", "--budget-currency", "GBP"], { db }).json.data.item;
  assert.equal(runCli(["item", "edit", gbp.id, "--budget-currency", "JPY"], { db }).status, 2);
  assert.equal(runCli(["item", "purchase", gbp.id, "--price", "100.50", "--currency", "JPY"], { db }).status, 2);
  assert.equal(runCli(["item", "purchase", gbp.id, "--price", "100", "--currency", "JPY"], { db }).status, 0);
  // Export stays 100% restorable
  assert.equal(runCli(["export"], { db }).status, 0);
});

test("QA03-S02-05: validateDate & canonicalTimestamp reject impossible dates and year-boundary overflow", () => {
  for (const bad of ["2026-02-29", "2026-02-30", "2026-13-01", "2026-00-01", "2026-01-00", "0000-01-01", "99999-01-01", "2026-01-01T00:00:00Z", null, 20260101]) {
    assert.throws(() => validateDate(bad), { code: "invalid_input" }, `date ${String(bad)}`);
    assert.equal(isValidDate(bad), false);
  }
  assert.equal(validateDate("2024-02-29"), "2024-02-29");
  assert.equal(validateDate("0050-01-01"), "0050-01-01");
  assert.equal(validateDate("9999-12-31"), "9999-12-31");

  // Offset conversion crossing year 0 or year 10000 must fail closed instead of breaking export/ordering
  for (const badTs of ["9999-12-31T23:59:59-01:00", "9999-12-31T23:59:59-23:59", "0001-01-01T00:00:00+02:00", "0000-01-01T00:00:00Z", "2026-02-29T00:00:00Z"]) {
    assert.equal(canonicalTimestamp(badTs), null, badTs);
    assert.throws(() => validateTimestamp(badTs), { code: "invalid_input" });
  }
  const shifted = canonicalTimestamp("0100-01-01T00:00:00+02:00");
  assert.equal(shifted, "0099-12-31T22:00:00.000Z");
  assert.equal(canonicalTimestamp(shifted), shifted);

  const db = freshDb();
  const id = runCli(["item", "add", "ClockCheck"], { db }).json.data.item.id;
  const badCand = runCli(["candidate", "add", id, "--seller", "S", "--link", "https://example.invalid/c", "--checked-at", "9999-12-31T23:59:59-01:00", "--evidence", "https://example.invalid/c"], { db });
  assert.equal(badCand.status, 2, badCand.stdout);
  assert.equal(runCli(["export"], { db }).status, 0);
});

test("QA03-S02-06: validateHttpUrl blocks non-HTTP(S), control chars, whitespace padding, and credentials", () => {
  for (const bad of [
    "javascript:alert(1)", "data:text/html,hi", "file:///etc/passwd", "ftp://example.com/a",
    "https://user:pass@example.com", "https://user@example.com", "https://:pass@example.com",
    "https://:@example.com", "https://@example.com",
    "https://example.com/\r\nX-Inject: 1", "https://example.com/\x00foo", "\x00https://example.com",
    "https://ex\tample.com/a\nb", "  https://example.com  ", `https://example.com/${"a".repeat(8192)}`,
  ]) {
    assert.throws(() => validateHttpUrl(bad), { code: "invalid_input" }, bad.slice(0, 40));
  }
  for (const okUrl of ["https://example.com/@user/post", "https://example.com/?email=a@b.com", "http://example.com/path#a@b"]) {
    assert.equal(validateHttpUrl(okUrl), okUrl);
  }
  const db = freshDb();
  const badOrder = runCli(["order", "add", "--retailer", "S", "--order-ref", "R1", "--tracking-link", "https://example.invalid/t\r\nInject: 1"], { db });
  assert.equal(badOrder.status, 2, badOrder.stdout);
});

test("QA03-S02-07: item requirements validate blank/control/huge entries, deduplicate, and scale", () => {
  const db = freshDb();
  for (const args of [
    ["item", "add", "Coffee", "--must", ""],
    ["item", "add", "Coffee", "--avoid", "   "],
    ["item", "add", "Coffee", "--prefer", "\u200b"],
    ["item", "add", "Coffee", "--must", "bad\nreq"],
    ["item", "add", "Coffee", "--must", "x".repeat(5001)],
  ]) {
    const r = runCli(args, { db });
    assert.equal(r.status, 2, r.stdout);
  }
  assert.equal(runCli(["item", "list"], { db }).json.data.items.length, 0);

  // Deduplicates case-insensitively while preserving order
  const added = runCli(["item", "add", "Coffee", "--must", "Compact", "--must", "compact", "--must", "15 bar", "--prefer", "Steel", "--prefer", "steel"], { db });
  assert.equal(added.status, 0, added.stdout);
  assert.deepEqual(added.json.data.item.requirements, { must: ["Compact", "15 bar"], prefer: ["Steel"], avoid: [] });

  // Edit rejects blank/invalid requirements without mutating existing ones
  const id = added.json.data.item.id;
  assert.equal(runCli(["item", "edit", id, "--avoid", ""], { db }).status, 2);
  assert.deepEqual(runCli(["item", "show", id], { db }).json.data.item.requirements.must, ["Compact", "15 bar"]);

  // Massive requirement count (200 entries) succeeds cleanly
  const manyFlags = [];
  for (let i = 0; i < 200; i++) manyFlags.push("--must", `spec-${i}`);
  const many = runCli(["item", "edit", id, ...manyFlags], { db });
  assert.equal(many.status, 0, many.stdout);
  assert.equal(many.json.data.item.requirements.must.length, 200);
});

test("QA03-S02-08: validateName & optionalText reject control chars, zero-width-only names, and non-strings", () => {
  for (const bad of ["\x00", "foo\x00bar", "foo\nbar", "\x1b[31mred", "\u200b", " \u200b\u200c\u200d ", "a".repeat(501), 123, null]) {
    assert.throws(() => validateName(bad), { code: "invalid_input" });
  }
  assert.equal(validateName("Family 👨‍👩‍👧‍👦 gifts"), "Family 👨‍👩‍👧‍👦 gifts");

  for (const bad of ["\x00", "hello\x00world", 123, {}, true]) {
    assert.throws(() => optionalText(bad), { code: "invalid_input" });
  }
  assert.equal(optionalText("line 1\nline 2"), "line 1\nline 2");
  assert.equal(optionalText("   "), null);

  // card save rejects blank title even if matching link already exists
  const db = freshDb();
  assert.equal(runCli(["card", "save", "Notebook", "--list", "wishlist", "--link", "https://example.invalid/nb"], { db }).status, 0);
  assert.equal(runCli(["card", "save", "   ", "--list", "wishlist", "--link", "https://example.invalid/nb"], { db }).status, 2);
});

test("QA03-S02-09: resolution handles ULID-like list names, padded refs, wildcards/regex, and prototype keys", () => {
  const db = freshDb();
  const ulidLike = "AAAAAAAAAAAAAAAAAAAAAAAAAA";
  assert.equal(runCli(["list", "create", ulidLike], { db }).status, 0);
  assert.equal(runCli(["item", "add", "Special", "--list", ulidLike], { db }).status, 0);
  assert.deepEqual(runCli(["list", "titles", ulidLike], { db }).json.data.titles, ["Special"]);
  assert.equal(runCli(["list", "rename", ulidLike, "--name", "RenamedUlidList"], { db }).status, 0);
  assert.equal(runCli(["list", "delete", "RenamedUlidList", "--archive-items"], { db }).status, 0);

  // Whitespace-padded title, ULID, and find queries resolve cleanly; unknown padded ULID stays not_found
  const mug = runCli(["item", "add", "Mug"], { db }).json.data.item;
  assert.equal(runCli(["item", "show", "  Mug  "], { db }).json.data.item.id, mug.id);
  assert.equal(runCli(["item", "show", `  ${mug.id}  `], { db }).json.data.item.id, mug.id);
  assert.equal(runCli(["item", "find", "  mug  "], { db }).json.data.items.length, 1);
  assert.equal(runCli(["item", "show", " 01ARZ3NDEKTSV4RRFFQ69G5FAV "], { db }).status, 3);

  // SQL LIKE wildcards & regex metacharacters match literally
  runCli(["item", "add", "50% off [a-z]+ (foo_bar)\\baz"], { db });
  assert.equal(runCli(["item", "find", "[a-z]+ (foo_bar)\\"], { db }).json.data.items.length, 1);
  assert.equal(runCli(["item", "find", "_bar"], { db }).json.data.items.length, 1);
  assert.equal(runCli(["item", "show", "[a-z]+"], { db }).status, 0);

  // Prototype-pollution keys are safe everywhere
  assert.equal(Object.getPrototypeOf(PRIORITY_ORDER), null);
  assert.equal(Object.getPrototypeOf(FREQUENCY_SECONDS), null);
  assert.equal(compareItems({ priority: "toString", created_at: "2026-01-01T00:00:00Z", id: "A" }, { priority: "medium", created_at: "2026-01-01T00:00:00Z", id: "B" }), -1);
  for (const key of ["__proto__", "constructor", "toString"]) {
    assert.throws(() => validateEnum(key, ["low", "medium", "high"], "priority"), { code: "invalid_input" });
    assert.equal(runCli(["list", "create", key], { db }).status, 0);
    assert.equal(runCli(["item", "add", key, "--list", key], { db }).status, 0);
    assert.equal(runCli(["item", "show", key], { db }).json.data.item.title, key);
  }
});

test("QA03-S02-10: possible_duplicate warns on canonically equivalent HTTP(S) links and padded models", () => {
  const db = freshDb();
  runCli(["item", "add", "Camera", "--link", "https://Example.COM/cam/", "--model", "M1"], { db });
  const d1 = runCli(["item", "add", "Camera 2", "--link", "https://example.com/cam"], { db });
  assert.equal(d1.json.warnings?.[0]?.code, "possible_duplicate");
  const d2 = runCli(["item", "add", "Camera 3", "--link", "https://example.com:443/cam/"], { db });
  assert.equal(d2.json.warnings?.[0]?.code, "possible_duplicate");
  const diffQuery = runCli(["item", "add", "Camera 4", "--link", "https://example.com/cam?color=silver"], { db });
  assert.equal(diffQuery.json.warnings, undefined);
  const dModel = runCli(["item", "add", "Camera", "--model", " M1 "], { db });
  assert.equal(dModel.json.warnings?.[0]?.code, "possible_duplicate");
});
