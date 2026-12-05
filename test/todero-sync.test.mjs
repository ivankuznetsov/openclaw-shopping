import assert from "node:assert/strict";
import test from "node:test";
import {
  canonicalMatchUrl,
  localToSyncFields,
  normalizeMatchTitle,
  planSync,
  syncableLink,
  syncableNotes,
  syncableTitle,
  syncableVariant,
} from "../src/todero-sync.mjs";

test("syncableLink accepts public HTTPS product URLs and omits private, insecure, or credentialed URLs", () => {
  assert.deepEqual(syncableLink("https://shop.example.com/products/rhodia-a6?variant=42"), {
    value: "https://shop.example.com/products/rhodia-a6?variant=42",
    omitted: false,
  });
  assert.deepEqual(syncableLink(null), { value: null, omitted: false });
  assert.deepEqual(syncableLink("   "), { value: null, omitted: false });

  for (const blocked of [
    "http://shop.example.com/item",
    "javascript:alert(1)",
    "https://user:pass@shop.example.com/item",
    "https://127.0.0.1:3000/item",
    "https://localhost/item",
    "https://192.168.1.5/item",
    "https://shop.example.com/checkout/abc123",
    "https://shop.example.com/orders/98765",
    "https://shop.example.com/cart/private",
    "https://shop.example.com/item?token=secret",
    "https://shop.example.com/item?access_token=abc",
  ]) {
    assert.deepEqual(syncableLink(blocked), { value: null, omitted: true }, `expected omitted for ${blocked}`);
  }
});

test("syncableNotes allows normal notes and omits payment PANs and API tokens", () => {
  assert.deepEqual(syncableNotes("Dot grid, orange cover\nA6 size"), {
    value: "Dot grid, orange cover\nA6 size",
    omitted: false,
  });
  assert.deepEqual(syncableNotes("Use card 4111 1111 1111 1111"), { value: null, omitted: true });
  assert.deepEqual(syncableNotes("Bearer supersecrettoken123456"), { value: null, omitted: true });
  assert.deepEqual(syncableNotes("sk_live_abcdefghijklmno"), { value: null, omitted: true });
});

test("syncableVariant is enabled for wishlists and suppressed for shopping lists", () => {
  assert.deepEqual(syncableVariant("Black dotted", "wishlist"), { value: "Black dotted", unsupported: false });
  assert.deepEqual(syncableVariant("Black dotted", "shopping"), { value: null, unsupported: true });
});

test("planSync performs three-way per-field merges, conflict reporting, and done/archived stability", () => {
  const baseline = { title: "Notebook", link: "https://shop.example.com/a", variant: "A6", notes: "Plain", bucket: "active" };
  const localItems = [
    {
      id: "L1",
      title: "Notebook",
      link: "https://shop.example.com/a",
      variant: "A6",
      notes: "Dotted preferred", // local changed notes
      status: "active",
      updated_at: "2026-12-04T10:05:00.000Z",
    },
    {
      id: "L2",
      title: "Local Title Newer",
      link: null,
      variant: null,
      notes: null,
      status: "active",
      updated_at: "2026-12-04T10:10:00.000Z",
    },
    {
      id: "L3",
      title: "Received Gift",
      link: null,
      variant: null,
      notes: null,
      status: "archived", // local represents remote "done" as archived
      updated_at: "2026-12-04T10:00:00.000Z",
    },
  ];
  const remoteItems = [
    {
      item_id: 101,
      external_id: "L1",
      title: "Rhodia Notebook", // remote changed title
      link: "https://shop.example.com/a",
      variant: "A6",
      notes: "Plain",
      status: "todo",
      archived: false,
      updated_at: "2026-12-04T10:04:00.000Z",
    },
    {
      item_id: 102,
      external_id: "L2",
      title: "Remote Title Older",
      link: null,
      variant: null,
      notes: null,
      status: "todo",
      archived: false,
      updated_at: "2026-12-04T10:06:00.000Z",
    },
    {
      item_id: 103,
      external_id: "L3",
      title: "Received Gift",
      link: null,
      variant: null,
      notes: null,
      status: "done",
      archived: false,
      updated_at: "2026-12-04T10:00:00.000Z",
    },
  ];
  const syncState = {
    version: 1,
    list_id: 9,
    items: {
      L1: { todero_id: 101, baseline },
      L2: { todero_id: 102, baseline: { title: "Original", link: null, variant: null, notes: null, bucket: "active" } },
      L3: { todero_id: 103, baseline: { title: "Received Gift", link: null, variant: null, notes: null, bucket: "done" } },
    },
  };

  const plan = planSync({ kind: "wishlist", localItems, remoteItems, syncState });
  assert.equal(plan.localUpdates.length, 1);
  assert.equal(plan.localUpdates[0].local_id, "L1");
  assert.deepEqual(plan.localUpdates[0].patch, { title: "Rhodia Notebook" });

  assert.equal(plan.remoteUpserts.length, 2);
  const up1 = plan.remoteUpserts.find(u => u.local_id === "L1");
  assert.equal(up1.payload.title, "Rhodia Notebook");
  assert.equal(up1.payload.notes, "Dotted preferred");

  const up2 = plan.remoteUpserts.find(u => u.local_id === "L2");
  assert.equal(up2.payload.title, "Local Title Newer");
  assert.equal(plan.conflicts.length, 1);
  assert.equal(plan.conflicts[0].field, "title");
  assert.equal(plan.conflicts[0].winner, "local");

  // L3 (local archived + done baseline + remote done) is a clean no-op!
  assert.equal(plan.unchanged.length, 1);
  assert.equal(plan.unchanged[0].local_id, "L3");
});

test("pull mode never emits remote mutations and preserves remote baseline for unpushed local edits", () => {
  const baseline = { title: "Tea", link: null, variant: null, notes: null, bucket: "active" };
  const localItems = [
    { id: "L1", title: "Green Tea", link: null, variant: null, notes: null, status: "active", updated_at: "2026-12-04T10:05:00.000Z" },
    { id: "L2", title: "Local Only", link: null, variant: null, notes: null, status: "active", updated_at: "2026-12-04T10:05:00.000Z" },
  ];
  const remoteItems = [
    { item_id: 201, external_id: "L1", title: "Tea", link: null, variant: null, notes: null, status: "todo", archived: false, updated_at: "2026-12-04T10:00:00.000Z" },
    { item_id: 202, external_id: null, title: "Coffee", link: null, variant: null, notes: "Whole bean", status: "todo", archived: false, updated_at: "2026-12-04T10:01:00.000Z" },
  ];
  const plan = planSync({
    kind: "shopping",
    localItems,
    remoteItems,
    syncState: { version: 1, list_id: 5, items: { L1: { todero_id: 201, baseline } } },
    mode: "pull",
  });
  assert.deepEqual(plan.remoteUpserts, []);
  assert.deepEqual(plan.remoteDeletes, []);
  assert.equal(plan.localCreates.length, 1);
  assert.equal(plan.localCreates[0].fields.title, "Coffee");
  assert.equal(plan.unchanged[0].local_id, "L1");
  // Baseline stays "Tea" (what remote actually has), not "Green Tea", so next sync pushes the edit!
  assert.equal(plan.unchanged[0].baseline.title, "Tea");
});

test("canonicalMatchUrl and normalizeMatchTitle normalize tracking params, host/slash, punctuation, and embedded URLs", () => {
  assert.equal(
    canonicalMatchUrl("https://WWW.Shop.Example.com/products/rhodia-a6/?utm_source=telegram&utm_medium=social&variant=42&_gsid=xyz#reviews"),
    "https://shop.example.com/products/rhodia-a6?variant=42",
  );
  assert.equal(
    canonicalMatchUrl("https://shop.example.com/products/rhodia-a6?variant=42"),
    "https://shop.example.com/products/rhodia-a6?variant=42",
  );
  assert.notEqual(
    canonicalMatchUrl("https://shop.example.com/products/rhodia-a6?variant=42"),
    canonicalMatchUrl("https://shop.example.com/products/rhodia-a6?variant=99"),
  );
  assert.equal(canonicalMatchUrl("https://shop.example.com/checkout/secret"), null);

  assert.equal(normalizeMatchTitle("Rhodia A6 — black"), "rhodia a6 black");
  assert.equal(normalizeMatchTitle("Rhodia A6 - black"), "rhodia a6 black");
  assert.equal(normalizeMatchTitle("Rhodia A6 (black)"), "rhodia a6 black");
  assert.equal(normalizeMatchTitle("Rhodia A6 https://shop.example.com/products/rhodia-a6"), "rhodia a6");
  assert.equal(normalizeMatchTitle("https://shop.example.com/products/rhodia-a6"), "");

  // Public HTTPS URLs pasted in titles are promoted to link and kept in title; private URLs are omitted.
  const embeddedPublic = localToSyncFields({
    title: "Rhodia A6 https://shop.example.com/products/rhodia-a6",
    link: null,
    status: "active",
  }, "wishlist");
  assert.equal(embeddedPublic.fields.title, "Rhodia A6 https://shop.example.com/products/rhodia-a6");
  assert.equal(embeddedPublic.fields.link, "https://shop.example.com/products/rhodia-a6");
  assert.equal(embeddedPublic.omittedLink, false);

  const embeddedPrivate = localToSyncFields({
    title: "Gift https://shop.example.com/checkout/secret",
    link: null,
    status: "active",
  }, "wishlist");
  assert.equal(embeddedPrivate.fields.title, "Gift [link omitted]");
  assert.equal(embeddedPrivate.fields.link, null);
  assert.equal(embeddedPrivate.omittedLink, true);
  assert.equal(syncableTitle("Gift https://shop.example.com/checkout/secret"), "Gift [link omitted]");
});

test("planSync additive adoption preserves existing Todero fields, deduplicates by URL/title/done/multiples, and never emits remoteDeletes", () => {
  const localItems = [
    // Matches R1 by normalized title (em-dash vs hyphen), newer local timestamp must NOT overwrite Todero title/notes,
    // but SHOULD fill missing link and variant on Todero.
    {
      id: "L1",
      title: "Rhodia A6 — black",
      link: "https://shop.example.com/products/rhodia-a6",
      variant: "A6 dotted",
      notes: "Local note should not overwrite",
      status: "active",
      updated_at: "2026-12-05T12:00:00.000Z",
    },
    // Matches R2 (different wording!) by canonical URL stripping utm_* / www / trailing slash.
    {
      id: "L2",
      title: "Coffee Tamper Tool",
      link: "https://www.shop.example.com/tamper/?utm_source=ig&utm_campaign=x",
      variant: "58mm",
      notes: null,
      status: "active",
      updated_at: "2026-12-05T12:00:00.000Z",
    },
    // Matches R3 which is already DONE/received on Todero -> must NOT re-add duplicate!
    {
      id: "L3",
      title: "Ceramic Mug",
      link: "https://shop.example.com/mug",
      variant: null,
      notes: null,
      status: "active",
      updated_at: "2026-12-05T12:00:00.000Z",
    },
    // Matches R4 when Todero itself already contains TWO duplicate copies (R4 and R5) -> must NOT push a 3rd copy!
    {
      id: "L4",
      title: "Oat Milk",
      link: null,
      variant: null,
      notes: null,
      status: "active",
      updated_at: "2026-12-05T12:00:00.000Z",
    },
    // Brand-new local item -> pushed to Todero with link, variant, notes.
    {
      id: "L5",
      title: "Fountain Pen",
      link: "https://shop.example.com/pen",
      variant: "Fine nib",
      notes: "Blue-black ink",
      status: "active",
      updated_at: "2026-12-05T12:00:00.000Z",
    },
  ];

  const remoteItems = [
    {
      item_id: 1,
      external_id: null,
      title: "Rhodia A6 - black",
      link: null,
      variant: null,
      notes: "Keep existing Todero note",
      status: "todo",
      archived: false,
      updated_at: "2026-12-01T10:00:00.000Z",
    },
    {
      item_id: 2,
      external_id: null,
      title: "Espresso Tamper https://shop.example.com/tamper",
      link: "https://shop.example.com/tamper",
      variant: "Walnut 58mm",
      notes: null,
      status: "todo",
      archived: false,
      updated_at: "2026-12-01T10:00:00.000Z",
    },
    {
      item_id: 3,
      external_id: null,
      title: "Ceramic Mug",
      link: "https://shop.example.com/mug",
      variant: null,
      notes: null,
      status: "done",
      archived: false,
      updated_at: "2026-12-02T10:00:00.000Z",
    },
    {
      item_id: 4,
      external_id: null,
      title: "Oat Milk",
      link: null,
      variant: null,
      notes: null,
      status: "todo",
      archived: false,
      updated_at: "2026-12-01T10:00:00.000Z",
    },
    {
      item_id: 5,
      external_id: null,
      title: "Oat Milk",
      link: null,
      variant: null,
      notes: null,
      status: "todo",
      archived: false,
      updated_at: "2026-12-01T10:01:00.000Z",
    },
    // Pre-existing Todero-only item -> must stay untouched on Todero and be pulled into local wants.
    {
      item_id: 6,
      external_id: null,
      title: "Desk Lamp",
      link: "https://shop.example.com/lamp",
      variant: "Warm white",
      notes: "Brass finish",
      status: "todo",
      archived: false,
      updated_at: "2026-12-01T10:00:00.000Z",
    },
  ];

  const plan = planSync({ kind: "wishlist", localItems, remoteItems, syncState: null });

  assert.deepEqual(plan.remoteDeletes, []);

  // Only L5 is created on Todero; L1-L4 deduplicated against R1-R4!
  const creates = plan.remoteUpserts.filter(u => u.reason === "create");
  assert.equal(creates.length, 1);
  assert.equal(creates[0].local_id, "L5");
  assert.equal(creates[0].payload.link, "https://shop.example.com/pen");
  assert.equal(creates[0].payload.variant, "Fine nib");
  assert.equal(creates[0].payload.notes, "Blue-black ink");

  // L1 fills missing link + variant on R1 without overwriting Todero's title or notes!
  const up1 = plan.remoteUpserts.find(u => u.local_id === "L1");
  assert.equal(up1.reason, "update");
  assert.equal(up1.item_id, 1);
  assert.equal(up1.payload.title, "Rhodia A6 - black");
  assert.equal(up1.payload.link, "https://shop.example.com/products/rhodia-a6");
  assert.equal(up1.payload.variant, "A6 dotted");
  assert.equal(Object.hasOwn(up1.payload, "notes"), false);

  // L2 matched R2 by canonical URL -> bind-only payload (touches ZERO fields on Todero!).
  const up2 = plan.remoteUpserts.find(u => u.local_id === "L2");
  assert.equal(up2.reason, "bind");
  assert.deepEqual(up2.payload, { item_id: 2, external_id: "L2" });

  // L3 matched done R3 -> bind-only (preserves status: done!), archives local L3.
  const up3 = plan.remoteUpserts.find(u => u.local_id === "L3");
  assert.equal(up3.reason, "bind");
  assert.deepEqual(up3.payload, { item_id: 3, external_id: "L3" });
  const loc3 = plan.localUpdates.find(u => u.local_id === "L3");
  assert.equal(loc3.bucketAction, "archive");
  assert.equal(loc3.baseline.bucket, "done");

  // L4 matched R4 -> bind-only, and duplicate R5 is NOT pulled as a duplicate local copy.
  const up4 = plan.remoteUpserts.find(u => u.local_id === "L4");
  assert.equal(up4.reason, "bind");
  assert.deepEqual(up4.payload, { item_id: 4, external_id: "L4" });

  // Only R6 (Desk Lamp) is pulled into local wants (not duplicate R5).
  assert.equal(plan.localCreates.length, 1);
  assert.equal(plan.localCreates[0].todero_id, 6);
  assert.equal(plan.localCreates[0].fields.title, "Desk Lamp");
  assert.equal(plan.localCreates[0].fields.link, "https://shop.example.com/lamp");
});

test("planSync never deletes or archives existing Todero items when deleted or archived locally", () => {
  const baseline1 = { title: "Keep Me 1", link: "https://shop.example.com/1", variant: null, notes: null, bucket: "active" };
  const baseline2 = { title: "Keep Me 2", link: null, variant: null, notes: null, bucket: "active" };
  const localItems = [
    // L1 was deleted locally (not in localItems at all).
    // L2 was archived locally (not via explicit todero-list.mjs remove).
    { id: "L2", title: "Keep Me 2", link: null, variant: null, notes: null, status: "archived", updated_at: "2026-12-05T10:00:00.000Z" },
  ];
  const remoteItems = [
    { item_id: 301, external_id: "L1", title: "Keep Me 1", link: "https://shop.example.com/1", variant: null, notes: null, status: "todo", archived: false, updated_at: "2026-12-04T10:00:00.000Z" },
    { item_id: 302, external_id: "L2", title: "Keep Me 2", link: null, variant: null, notes: null, status: "todo", archived: false, updated_at: "2026-12-04T10:00:00.000Z" },
  ];
  const syncState = {
    version: 1,
    list_id: 12,
    items: {
      L1: { todero_id: 301, baseline: baseline1 },
      L2: { todero_id: 302, baseline: baseline2 },
    },
  };

  const plan = planSync({ kind: "wishlist", localItems, remoteItems, syncState });
  assert.deepEqual(plan.remoteDeletes, []);
  assert.equal(plan.remoteUpserts.some(u => u.payload.archived === true), false);
  // Active remote item R301 is pulled back locally so OpenClaw stays aware of Todero's list.
  assert.equal(plan.localCreates.length, 1);
  assert.equal(plan.localCreates[0].todero_id, 301);
  // Locally archived L2 reopens to match active remote R302 without archiving R302.
  const upd2 = plan.localUpdates.find(u => u.local_id === "L2");
  assert.equal(upd2.bucketAction, "reopen");
});
