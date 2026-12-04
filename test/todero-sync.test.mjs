import assert from "node:assert/strict";
import test from "node:test";
import { planSync, syncableLink, syncableNotes, syncableVariant } from "../src/todero-sync.mjs";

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
