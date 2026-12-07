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
  assert.deepEqual(syncableVariant("Black dotted", "wishlist"), { value: "Black dotted", unsupported: false, omitted: false });
  assert.deepEqual(syncableVariant("Black dotted", "shopping"), { value: null, unsupported: true, omitted: false });
  assert.deepEqual(syncableVariant("Card 4111 1111 1111 1111", "wishlist"), { value: null, unsupported: false, omitted: true });
  assert.deepEqual(syncableVariant("See https://shop.example.com/checkout/abc", "wishlist"), {
    value: "See [link omitted]",
    unsupported: false,
    omitted: true,
  });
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

test("O-8: syncableLink blocks private/CGNAT/IPv6/single-label hosts, credentialed fragments, and strips tracking params", () => {
  // Tracking/subscriber query params are stripped from the returned URL while keeping product params.
  assert.deepEqual(
    syncableLink("https://shop.example.com/item?utm_source=email&mc_eid=sub123&fbclid=xyz&variant=42&_hsenc=abc&mkt_tok=tok#details"),
    { value: "https://shop.example.com/item?variant=42#details", omitted: false },
  );
  // Public IPs and normal public hosts pass.
  assert.deepEqual(syncableLink("https://93.184.216.34/product"), { value: "https://93.184.216.34/product", omitted: false });
  assert.deepEqual(syncableLink("https://100.63.255.255/product"), { value: "https://100.63.255.255/product", omitted: false });
  assert.deepEqual(syncableLink("https://100.128.0.1/product"), { value: "https://100.128.0.1/product", omitted: false });

  for (const blocked of [
    "https://localhost./item",
    "https://127.0.0.1./item",
    "https://intranet/item",
    "https://intranet./item",
    "https://printer.lan/item",
    "https://wiki.internal/item",
    "https://nas.home.arpa/item",
    "https://0.0.0.1/item",
    "https://10.0.0.1/item",
    "https://100.64.0.1/item",
    "https://100.127.255.254/item",
    "https://169.254.169.254/latest/meta-data",
    "https://172.16.0.1/item",
    "https://172.31.255.254/item",
    "https://224.0.0.1/item",
    "https://255.255.255.255/item",
    "https://[::1]/item",
    "https://[::]/item",
    "https://[fc00::1]/item",
    "https://[fd12:3456::1]/item",
    "https://[fe80::1]/item",
    "https://[febf::1]/item",
    "https://[::ffff:127.0.0.1]/item",
    "https://[::ffff:7f00:1]/item",
    "https://[::ffff:192.168.1.1]/item",
    "https://[::ffff:c0a8:101]/item",
    "https://[0:0:0:0:0:ffff:10.0.0.1]/item",
    "https://shop.example.com/item#access_token=abc123",
    "https://shop.example.com/item#token=secret",
    "https://shop.example.com/item#foo=1&sig=xyz",
    "https://shop.example.com/item#auth=xyz",
    "https://shop.example.com/item#secret=xyz",
    "https://shop.example.com/item#key=xyz",
    "https://shop.example.com/item#session=xyz",
    "https://shop.example.com/item#password=xyz",
    "https://shop.example.com/item#Bearer%20supersecrettoken123",
    "https://shop.example.com/item#sk_live_abcdefghijklmno",
  ]) {
    assert.deepEqual(syncableLink(blocked), { value: null, omitted: true }, `expected omitted for ${blocked}`);
  }
});

test("O-8 & O-10: title/notes/variant screening, UTF-16 length cap, local private-field preservation, remote raw-field preservation, and safe warnings", () => {
  // Secrets/PANs rejected in titles.
  assert.equal(syncableTitle("Use card 4111 1111 1111 1111"), null);
  assert.equal(syncableTitle("Bearer supersecrettoken123456"), null);

  // Notes screen private embedded URLs and strip tracking params from public URLs.
  assert.deepEqual(
    syncableNotes("Check https://shop.example.com/checkout/secret and https://shop.example.com/p?utm_source=x&variant=1"),
    { value: "Check [link omitted] and https://shop.example.com/p?variant=1", omitted: true },
  );

  // Astral characters: 260 emoji = 520 UTF-16 code units -> exceeds 500 UTF-16 limit!
  const astralTitle = "🎁".repeat(260);
  assert.equal([...astralTitle].length, 260);
  assert.equal(astralTitle.length, 520);
  assert.equal(syncableTitle(astralTitle), null);

  // Local private fields MUST NOT be overwritten when remote has non-null public values.
  const privateLocal = {
    id: "L_PRIV",
    title: "Gift https://shop.example.com/checkout/my-secret-token",
    link: "https://shop.example.com/checkout/my-secret-token",
    variant: "Size M https://192.168.1.5/internal",
    notes: "Receipt https://shop.example.com/orders/999",
    status: "active",
    updated_at: "2026-12-05T10:00:00.000Z",
  };
  const publicRemote = {
    item_id: 701,
    external_id: "L_PRIV",
    title: "Gift [link omitted]",
    link: "https://shop.example.com/products/public-gift",
    variant: "Size M",
    notes: "Public gift note",
    status: "todo",
    archived: false,
    updated_at: "2026-12-05T10:01:00.000Z",
  };
  const privPlan = planSync({
    kind: "wishlist",
    localItems: [privateLocal],
    remoteItems: [publicRemote],
    syncState: {
      version: 1,
      list_id: 1,
      items: {
        L_PRIV: {
          todero_id: 701,
          baseline: { title: "Gift [link omitted]", link: "https://shop.example.com/products/public-gift", variant: "Size M", notes: "Public gift note", bucket: "active" },
        },
      },
    },
  });
  // No localPatch destroying raw private link/variant/notes!
  assert.equal(privPlan.localUpdates.length, 0);
  // Warnings NEVER leak raw private URL from local.title!
  assert.ok(privPlan.warnings.length >= 2);
  for (const w of privPlan.warnings) {
    assert.ok(!JSON.stringify(w).includes("my-secret-token"), `warning leaked private URL: ${JSON.stringify(w)}`);
  }

  // First-time adoption preserves screened non-empty remote fields without overwriting remote or wiping local.
  const adoptPlan = planSync({
    kind: "wishlist",
    localItems: [
      {
        id: "L_ADOPT",
        title: "Vintage Kettle",
        link: "https://shop.example.com/kettle",
        variant: "Silver",
        notes: "Local clean note",
        status: "active",
        updated_at: "2026-12-05T10:00:00.000Z",
      },
    ],
    remoteItems: [
      {
        item_id: 702,
        external_id: null,
        title: "Vintage Kettle",
        link: "http://legacy-retailer.example/kettle", // non-https -> screened to null, but non-empty on Todero!
        variant: null,
        notes: "sk_live_abcdefghijklmno", // screened to null, but non-empty on Todero!
        status: "todo",
        archived: false,
        updated_at: "2026-12-01T10:00:00.000Z",
      },
    ],
    syncState: null,
  });
  const adoptUp = adoptPlan.remoteUpserts.find(u => u.local_id === "L_ADOPT");
  assert.ok(adoptUp);
  // Only missing variant should be filled; screened remote link & notes MUST NOT be overwritten!
  assert.equal(adoptUp.payload.variant, "Silver");
  assert.equal(Object.hasOwn(adoptUp.payload, "link"), false);
  assert.equal(Object.hasOwn(adoptUp.payload, "notes"), false);
  // Valid local link & notes MUST NOT be wiped either!
  assert.equal(adoptPlan.localUpdates.length, 0);
});

test("O-6 & O-14: Pass 4b enforces URL and variant compatibility; steps 6 & 7 keep distinct wishlist variants and notes separate", () => {
  // Pass 4b: same title, different URLs -> MUST NOT adopt into each other!
  const diffUrlPlan = planSync({
    kind: "wishlist",
    localItems: [
      { id: "L1", title: "Notebook", link: "https://shop.example.com/a", variant: null, notes: null, status: "active", updated_at: "2026-12-05T10:00:00Z" },
    ],
    remoteItems: [
      { item_id: 11, external_id: null, title: "Notebook", link: "https://shop.example.com/b", variant: null, notes: null, status: "todo", archived: false, updated_at: "2026-12-01T10:00:00Z" },
    ],
    syncState: null,
  });
  assert.equal(diffUrlPlan.remoteUpserts.filter(u => u.reason === "create").length, 1);
  assert.equal(diffUrlPlan.localCreates.length, 1);

  // Pass 4b: same title, different wishlist variants -> MUST NOT adopt into each other!
  const diffVarPlan = planSync({
    kind: "wishlist",
    localItems: [
      { id: "L1", title: "T-shirt", link: null, variant: "Red", notes: null, status: "active", updated_at: "2026-12-05T10:00:00Z" },
    ],
    remoteItems: [
      { item_id: 12, external_id: null, title: "T-shirt", link: null, variant: "Blue", notes: null, status: "todo", archived: false, updated_at: "2026-12-01T10:00:00Z" },
    ],
    syncState: null,
  });
  assert.equal(diffVarPlan.remoteUpserts.filter(u => u.reason === "create").length, 1);
  assert.equal(diffVarPlan.localCreates.length, 1);

  // Step 6 & Step 7: two wishlist items at the SAME product URL with Red vs Blue variants stay separate!
  const pushVariants = planSync({
    kind: "wishlist",
    localItems: [
      { id: "LR", title: "Shirt", link: "https://shop.example.com/shirt", variant: "Red", notes: null, status: "active", updated_at: "2026-12-05T10:00:00Z" },
      { id: "LB", title: "Shirt", link: "https://shop.example.com/shirt", variant: "Blue", notes: null, status: "active", updated_at: "2026-12-05T10:00:00Z" },
    ],
    remoteItems: [],
    syncState: null,
  });
  assert.equal(pushVariants.remoteUpserts.length, 2);

  const pullVariants = planSync({
    kind: "wishlist",
    localItems: [],
    remoteItems: [
      { item_id: 21, external_id: null, title: "Shirt", link: "https://shop.example.com/shirt", variant: "Red", notes: null, status: "todo", archived: false, updated_at: "2026-12-01T10:00:00Z" },
      { item_id: 22, external_id: null, title: "Shirt", link: "https://shop.example.com/shirt", variant: "Blue", notes: null, status: "todo", archived: false, updated_at: "2026-12-01T10:00:00Z" },
    ],
    syncState: null,
  });
  assert.equal(pullVariants.localCreates.length, 2);

  // Step 6: same title with different notes stay separate on push (mirroring Step 7).
  const pushNotes = planSync({
    kind: "shopping",
    localItems: [
      { id: "M1", title: "Milk", link: null, variant: null, notes: "Whole", status: "active", updated_at: "2026-12-05T10:00:00Z" },
      { id: "M2", title: "Milk", link: null, variant: null, notes: "Oat", status: "active", updated_at: "2026-12-05T10:00:00Z" },
    ],
    remoteItems: [],
    syncState: null,
  });
  assert.equal(pushNotes.remoteUpserts.length, 2);
});

test("O-7: shopping excludes done remote items from adoption and push dedup, while wishlist keeps done adoption", () => {
  // Shopping: last week's checked-off Milk (both mapped and unmapped) MUST NOT block re-adding fresh active Milk!
  const shopPlan = planSync({
    kind: "shopping",
    localItems: [
      { id: "L_OLD", title: "Milk", link: null, variant: null, notes: null, status: "archived", updated_at: "2026-12-01T10:00:00Z" },
      { id: "L_NEW", title: "Milk", link: null, variant: null, notes: null, status: "active", updated_at: "2026-12-05T10:00:00Z" },
      { id: "L_EGGS", title: "Eggs", link: null, variant: null, notes: null, status: "active", updated_at: "2026-12-05T10:00:00Z" },
    ],
    remoteItems: [
      { item_id: 501, external_id: "L_OLD", title: "Milk", link: null, variant: null, notes: null, status: "done", archived: false, updated_at: "2026-12-01T10:00:00Z" },
      { item_id: 502, external_id: null, title: "Eggs", link: null, variant: null, notes: null, status: "done", archived: false, updated_at: "2026-12-01T10:00:00Z" },
    ],
    syncState: {
      version: 1,
      list_id: 20,
      items: {
        L_OLD: { todero_id: 501, baseline: { title: "Milk", link: null, variant: null, notes: null, bucket: "done" } },
      },
    },
  });
  const createdIds = shopPlan.remoteUpserts.filter(u => u.reason === "create").map(u => u.local_id).sort();
  assert.deepEqual(createdIds, ["L_EGGS", "L_NEW"]);

  // Wishlist: done remote item IS still adopted for received gifts!
  const wishPlan = planSync({
    kind: "wishlist",
    localItems: [
      { id: "W_MUG", title: "Ceramic Mug", link: "https://shop.example.com/mug", variant: null, notes: null, status: "active", updated_at: "2026-12-05T10:00:00Z" },
    ],
    remoteItems: [
      { item_id: 601, external_id: null, title: "Ceramic Mug", link: "https://shop.example.com/mug", variant: null, notes: null, status: "done", archived: false, updated_at: "2026-12-01T10:00:00Z" },
    ],
    syncState: null,
  });
  assert.equal(wishPlan.remoteUpserts.filter(u => u.reason === "create").length, 0);
  assert.equal(wishPlan.localUpdates[0].bucketAction, "archive");
});

test("O-11: planSync never plans reopen for items with local purchase history", () => {
  const baseline = { title: "Headphones", link: null, variant: null, notes: null, bucket: "done" };
  const plan = planSync({
    kind: "wishlist",
    localItems: [
      {
        id: "LP1",
        title: "Headphones",
        link: null,
        variant: null,
        notes: null,
        status: "archived",
        purchase: { date: "2026-12-01", amount: "120.00", currency: "GBP", where: "Shop" },
        updated_at: "2026-12-01T10:00:00Z",
      },
      {
        id: "LP2",
        title: "Keyboard",
        link: null,
        variant: null,
        notes: null,
        status: "purchased",
        purchase: { date: "2026-12-01", amount: "90.00", currency: "GBP", where: "Shop" },
        updated_at: "2026-12-01T10:00:00Z",
      },
    ],
    remoteItems: [
      { item_id: 801, external_id: "LP1", title: "Headphones", link: null, variant: null, notes: null, status: "todo", archived: false, updated_at: "2026-12-05T10:00:00Z" },
      { item_id: 802, external_id: "LP2", title: "Keyboard", link: null, variant: null, notes: null, status: "todo", archived: false, updated_at: "2026-12-05T10:00:00Z" },
    ],
    syncState: {
      version: 1,
      list_id: 30,
      items: {
        LP1: { todero_id: 801, baseline },
        LP2: { todero_id: 802, baseline: { ...baseline, title: "Keyboard" } },
      },
    },
  });
  assert.equal(plan.localUpdates.some(u => u.bucketAction === "reopen"), false);
  const purchaseConflicts = plan.conflicts.filter(c => c.reason === "purchase_recorded_locally");
  assert.equal(purchaseConflicts.length, 2);
  assert.deepEqual(purchaseConflicts.map(c => c.local_id).sort(), ["LP1", "LP2"]);
});

test("O-19: step-3 remote deletion archives unchanged local items with dropMapping and reports conflict on locally modified items", () => {
  const plan = planSync({
    kind: "wishlist",
    localItems: [
      { id: "L_UNCHANGED", title: "Deleted on Todero", link: null, variant: null, notes: "Same", status: "active", updated_at: "2026-12-04T10:00:00Z" },
      { id: "L_MODIFIED", title: "Deleted on Todero", link: null, variant: null, notes: "Edited locally!", status: "active", updated_at: "2026-12-05T10:00:00Z" },
    ],
    remoteItems: [],
    syncState: {
      version: 1,
      list_id: 40,
      items: {
        L_UNCHANGED: { todero_id: 901, baseline: { title: "Deleted on Todero", link: null, variant: null, notes: "Same", bucket: "active" } },
        L_MODIFIED: { todero_id: 902, baseline: { title: "Deleted on Todero", link: null, variant: null, notes: "Original", bucket: "active" } },
      },
    },
  });
  assert.equal(plan.localUpdates.length, 1);
  assert.equal(plan.localUpdates[0].local_id, "L_UNCHANGED");
  assert.equal(plan.localUpdates[0].bucketAction, "archive");
  assert.equal(plan.localUpdates[0].dropMapping, true);
  assert.equal(plan.conflicts.length, 1);
  assert.deepEqual(plan.conflicts[0], {
    local_id: "L_MODIFIED",
    todero_id: 902,
    field: "item",
    winner: "local",
    reason: "remote_deleted_local_modified",
  });
});

test("O-20: no external_id ping-pong across multiple stores and updated_at wins for post-unlink external_id pairs", () => {
  // Multi-store: hadBaseline=true and remote.external_id belongs to Store B -> zero bind upsert!
  const baseline = { title: "Coffee", link: null, variant: null, notes: null, bucket: "active" };
  const multiStore = planSync({
    kind: "shopping",
    localItems: [{ id: "STORE_A_1", title: "Coffee", link: null, variant: null, notes: null, status: "active", updated_at: "2026-12-05T10:00:00Z" }],
    remoteItems: [{ item_id: 950, external_id: "STORE_B_9", title: "Coffee", link: null, variant: null, notes: null, status: "todo", archived: false, updated_at: "2026-12-05T10:00:00Z" }],
    syncState: { version: 1, list_id: 50, items: { STORE_A_1: { todero_id: 950, baseline } } },
  });
  assert.equal(multiStore.remoteUpserts.length, 0);
  assert.equal(multiStore.unchanged.length, 1);

  // Post-unlink (syncState: null) matched via external_id === local.id: newer local edit wins over older remote value!
  const postUnlink = planSync({
    kind: "wishlist",
    localItems: [
      { id: "L_UNLINKED", title: "Newer Local Title", link: null, variant: "Newer Variant", notes: "Newer local note", status: "active", updated_at: "2026-12-05T12:00:00Z" },
    ],
    remoteItems: [
      { item_id: 951, external_id: "L_UNLINKED", title: "Older Remote Title", link: null, variant: "Older Variant", notes: "Older remote note", status: "todo", archived: false, updated_at: "2026-12-05T08:00:00Z" },
    ],
    syncState: null,
  });
  assert.equal(postUnlink.localUpdates.length, 0);
  assert.equal(postUnlink.remoteUpserts.length, 1);
  assert.equal(postUnlink.remoteUpserts[0].payload.title, "Newer Local Title");
  assert.equal(postUnlink.remoteUpserts[0].payload.variant, "Newer Variant");
  assert.equal(postUnlink.remoteUpserts[0].payload.notes, "Newer local note");
});

test("QA03-S09-01: outbound privacy blocks glued/dotted/Amex/Diners PANs, CVVs, IBANs, JWTs, API keys, emails, addresses, and dangerous embedded URLs without false positives", () => {
  // Payment cards (glued expiry/CVV, Amex 4-6-5, Diners 4-6-4, dotted, NBSP), IBAN, CVV, JWT, tokens, email, street address:
  for (const sensitive of [
    "4111111111111111 12/28",
    "4111 1111 1111 1111 123",
    "41111111111111111228",
    "3782 822463 10005",
    "3782 822463 10005 1234",
    "3056 930902 5904",
    "4111.1111.1111.1111",
    "4111\u00a01111\u00a01111\u00a01111",
    "CVV: 987",
    "cvc=456",
    "security code: 1234",
    "password: supersecret",
    "api_key=abcdef12345678",
    "token=abc12345",
    "-----BEGIN RSA PRIVATE KEY-----",
    "Bearer abcdef+/123456==",
    "Basic dXNlcjpwYXNz",
    "sk-proj-abcdefghijklmnop1234",
    "AKIAIOSFODNN7EXAMPLE",
    "AIzaSyD-1234567890abcdefghijklmnopqrstu",
    "xoxb-1234567890-abcdefghij",
    "github_pat_1234567890abcdefghijkl",
    "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U",
    "GB29 NWBK 6016 1331 9268 19",
    "DE89370400440532013000",
    "alice@example.com",
    "Ship to 221B Baker Street",
    "123 Main St, Apt 4B",
    "London SW1A 2AA",
    "P.O. Box 42",
  ]) {
    assert.deepEqual(syncableNotes(sensitive), { value: null, omitted: true }, `expected notes omitted for: ${sensitive}`);
    assert.deepEqual(syncableVariant(sensitive, "wishlist"), { value: null, unsupported: false, omitted: true }, `expected variant omitted for: ${sensitive}`);
    assert.equal(syncableTitle(sensitive), null, `expected title omitted for: ${sensitive}`);
  }

  // Zero false positives on ordinary shopping metadata, EAN/ISBN numbers, and handles:
  for (const clean of [
    "Dot grid, orange cover",
    "2 cartons barista oat milk",
    "58mm walnut flat base",
    "Rhodia No. 16 A5 pad",
    "3 way HDMI splitter",
    "ISBN 9780134685991 edition",
    "Buy @cultpens if on sale",
    "Model 42 matte black",
  ]) {
    assert.equal(syncableNotes(clean).omitted, false, `unexpected false positive in notes for: ${clean}`);
    assert.equal(syncableVariant(clean, "wishlist").omitted, false, `unexpected false positive in variant for: ${clean}`);
    assert.equal(syncableTitle(clean), clean, `unexpected false positive in title for: ${clean}`);
  }

  // Embedded non-http schemes, bare IPv4/localhost, and schemeless host:port URLs are scrubbed:
  assert.deepEqual(
    syncableNotes("Check javascript:alert(1) and data:text/html,hi and 127.0.0.1/admin and localhost:3000/x and shop.example.com:8443/checkout/1"),
    { value: "Check [link omitted] and [link omitted] and [link omitted] and [link omitted] and [link omitted]", omitted: true },
  );
  // Balanced wrapping quotes/brackets around public URLs are preserved cleanly without corrupting the URL:
  assert.deepEqual(
    syncableNotes("See <https://shop.example.com/products/rhodia-a6>"),
    { value: "See <https://shop.example.com/products/rhodia-a6>", omitted: false },
  );
});

test("QA03-S09-03 & QA03-S09-07: SSRF IPv4/IPv6/port/encoded-path/query-key screening, RFC-3986 path encoding, C1 controls, truncation trim, and canonical URL normalization", () => {
  for (const blocked of [
    "https://shop.example.com:8443/item",
    "https://shop.localdomain/item",
    "https://shop.example.com../item",
    "https://shop..example.com/item",
    "https://[64:ff9b::127.0.0.1]/item",
    "https://[64:ff9b:1::1]/item",
    "https://[::ffff:0:127.0.0.1]/item",
    "https://[fec0::1]/item",
    "https://[2002:7f00:1::]/item",
    "https://[2001::1]/item",
    "https://[2001:db8::1]/item",
    "https://[100::1]/item",
    "https://192.0.0.1/item",
    "https://192.0.2.1/item",
    "https://192.88.99.1/item",
    "https://198.18.0.1/item",
    "https://198.51.100.1/item",
    "https://203.0.113.1/item",
    "https://shop.example.com/%63heckout/secret",
    "https://shop.example.com/%2563heckout/secret",
    "https://shop.example.com/item?sk_live_abcdefghijklmno",
    "https://shop.example.com/item?4111111111111111",
    "https://shop.example.com/item?session_id=abc",
    "https://shop.example.com/item?client_secret=abc",
    "https://shop.example.com/item?x-amz-signature=abc",
    "https://shop.example.com/item?custom_token=abc",
    "https://shop.example.com/item?email=alice@example.com",
    "https://shop.example.com/" + "é".repeat(1000),
    "https://shop.example.com/item\u0085x",
  ]) {
    assert.deepEqual(syncableLink(blocked), { value: null, omitted: true }, `expected omitted for ${blocked}`);
  }

  // Default :443 passes; RFC-3986 unsafe path/hash chars are percent-encoded so live Todero accepts them:
  assert.deepEqual(syncableLink("https://shop.example.com:443/products/mug|blue"), {
    value: "https://shop.example.com/products/mug%7Cblue",
    omitted: false,
  });
  assert.deepEqual(syncableLink("https://shop.example.com/products/kit[2]#sec{1}"), {
    value: "https://shop.example.com/products/kit%5B2%5D#sec%7B1%7D",
    omitted: false,
  });

  // C1 control characters are stripped from title, variant, and notes:
  assert.equal(syncableTitle("Rhodia\u0085A6\u009fPad"), "Rhodia A6 Pad");
  assert.equal(syncableVariant("Black\u0085Dotted", "wishlist").value, "Black Dotted");
  assert.equal(syncableNotes("Line1\u0085Line2").value, "Line1Line2");

  // Truncation trims trailing whitespace so live Todero .strip never causes an infinite sync diff loop:
  const v = syncableVariant("a".repeat(499) + " extra", "wishlist");
  assert.equal(v.value.length, 499);
  assert.equal(v.value.endsWith(" "), false);
  const n = syncableNotes("a".repeat(1999) + "\nextra");
  assert.equal(n.value.length, 1999);
  assert.equal(n.value.endsWith("\n"), false);

  // Canonical URL normalizes unreserved percent-encoding, hex case, and extended tracking params:
  assert.equal(
    canonicalMatchUrl("https://shop.example.com/products/rhodia%2da6?gad_source=1&_gl=abc&epik=xyz"),
    canonicalMatchUrl("https://shop.example.com/products/rhodia-a6"),
  );
  assert.equal(
    canonicalMatchUrl("https://shop.example.com/caf%c3%a9"),
    canonicalMatchUrl("https://shop.example.com/caf%C3%A9"),
  );
});

test("QA03-S09-02 & QA03-S09-05: planSync avoids foreign external_id rebind, Step 2+3 collision, purchase baseline flip, title:null push, and title/link privacy conflation", () => {
  // 1. Multi-store foreign external_id: never emit bind upsert or conflicting external_id even on first-time adoption!
  const multiAdopt = planSync({
    kind: "wishlist",
    localItems: [{ id: "STORE_A_1", title: "Watch", link: "https://shop.example.com/watch", variant: null, notes: "Added note", status: "active", updated_at: "2026-12-05T10:00:00Z" }],
    remoteItems: [{ item_id: 500, external_id: "STORE_B_9", title: "Watch", link: "https://shop.example.com/watch", variant: null, notes: null, status: "todo", archived: false, updated_at: "2026-12-04T10:00:00Z" }],
    syncState: null,
  });
  assert.equal(multiAdopt.remoteUpserts.length, 1);
  assert.equal(Object.hasOwn(multiAdopt.remoteUpserts[0].payload, "external_id"), false);
  assert.equal(multiAdopt.remoteUpserts[0].payload.notes, "Added note");

  const multiPullCreate = planSync({
    kind: "wishlist",
    localItems: [],
    remoteItems: [{ item_id: 501, external_id: "STORE_B_10", title: "Lamp", link: null, variant: null, notes: null, status: "todo", archived: false, updated_at: "2026-12-04T10:00:00Z" }],
    syncState: null,
  });
  assert.equal(multiPullCreate.localCreates[0].remote_external_id, "STORE_B_10");

  // 2. Step 2 + Step 3 collision: Step 2 re-matched L1 to item_id 200 via external_id while stale prevEntries pointed to 100 -> must NOT archive L1!
  const step23 = planSync({
    kind: "wishlist",
    localItems: [{ id: "L1", title: "Book", link: null, variant: null, notes: null, status: "active", updated_at: "2026-12-05T10:00:00Z" }],
    remoteItems: [{ item_id: 200, external_id: "L1", title: "Book", link: null, variant: null, notes: null, status: "todo", archived: false, updated_at: "2026-12-05T10:00:00Z" }],
    syncState: { version: 1, list_id: 1, items: { L1: { todero_id: 100, baseline: { title: "Book", link: null, variant: null, notes: null, bucket: "active" } } } },
  });
  assert.equal(step23.localUpdates.length, 0);
  assert.equal(step23.unchanged.length, 1);
  assert.equal(step23.unchanged[0].todero_id, 200);

  // 3. purchase_recorded_locally keeps baseline.bucket="done" so Sync 2 does NOT silently flip remote back to done!
  const localPurchased = [{ id: "LP1", title: "Headphones", link: null, variant: null, notes: null, status: "purchased", purchase: { date: "2026-12-01" }, updated_at: "2026-12-01T10:00:00Z" }];
  const remoteReopened = [{ item_id: 801, external_id: "LP1", title: "Headphones", link: null, variant: null, notes: null, status: "todo", archived: false, updated_at: "2026-12-05T10:00:00Z" }];
  const p1 = planSync({
    kind: "wishlist", localItems: localPurchased, remoteItems: remoteReopened,
    syncState: { version: 1, list_id: 1, items: { LP1: { todero_id: 801, baseline: { title: "Headphones", link: null, variant: null, notes: null, bucket: "done" } } } },
  });
  assert.equal(p1.remoteUpserts.length, 0);
  assert.equal(p1.conflicts[0].reason, "purchase_recorded_locally");
  assert.equal(p1.unchanged[0].baseline.bucket, "done");
  const p2 = planSync({
    kind: "wishlist", localItems: localPurchased, remoteItems: remoteReopened,
    syncState: { version: 1, list_id: 1, items: { LP1: { todero_id: 801, baseline: p1.unchanged[0].baseline } } },
  });
  assert.equal(p2.remoteUpserts.length, 0);
  assert.equal(p2.conflicts[0].reason, "purchase_recorded_locally");

  // 4. Synced item edited locally to >500 UTF-16 code units never sends title: null and emits invalid_title_skipped warning:
  const longEdit = planSync({
    kind: "wishlist",
    localItems: [{ id: "L3", title: "🎁".repeat(260), link: null, variant: null, notes: null, status: "active", updated_at: "2026-12-05T12:00:00Z" }],
    remoteItems: [{ item_id: 301, external_id: "L3", title: "Gift", link: null, variant: null, notes: null, status: "todo", archived: false, updated_at: "2026-12-05T10:00:00Z" }],
    syncState: { version: 1, list_id: 1, items: { L3: { todero_id: 301, baseline: { title: "Gift", link: null, variant: null, notes: null, bucket: "active" } } } },
  });
  assert.equal(longEdit.remoteUpserts.length, 0);
  assert.ok(longEdit.warnings.some(w => w.code === "invalid_title_skipped" && w.local_id === "L3"));

  // 5. Private URL in local.title does NOT block valid local.link edit AND remote title change does NOT overwrite raw local.title!
  const titleLinkSep = planSync({
    kind: "wishlist",
    localItems: [{ id: "L4", title: "Gift https://shop.example.com/checkout/secret", link: "https://shop.example.com/v2", variant: null, notes: null, status: "active", updated_at: "2026-12-05T12:00:00Z" }],
    remoteItems: [{ item_id: 401, external_id: "L4", title: "Birthday Gift", link: "https://shop.example.com/v1", variant: null, notes: null, status: "todo", archived: false, updated_at: "2026-12-05T10:00:00Z" }],
    syncState: { version: 1, list_id: 1, items: { L4: { todero_id: 401, baseline: { title: "Gift [link omitted]", link: "https://shop.example.com/v1", variant: null, notes: null, bucket: "active" } } } },
  });
  assert.equal(titleLinkSep.localUpdates.length, 0); // Neither clobbers raw private title nor reverts valid v2 link!
  assert.equal(titleLinkSep.remoteUpserts.length, 1);
  assert.equal(titleLinkSep.remoteUpserts[0].payload.link, "https://shop.example.com/v2");
});
