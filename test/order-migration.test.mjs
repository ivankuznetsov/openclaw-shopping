import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { makeTempDir, runCli, runSqliteChild } from "./helpers.mjs";
import { CURRENT_SCHEMA_VERSION } from "../src/schema.mjs";

const TS = "2026-01-01T00:00:00.000Z";
const IDS = {
  list: "01ARZ3NDEKTSV4RRFFQ69G5FA1",
  item1: "01ARZ3NDEKTSV4RRFFQ69G5FA2",
  item2: "01ARZ3NDEKTSV4RRFFQ69G5FA3",
  ref1: "01ARZ3NDEKTSV4RRFFQ69G5FB1",
  ref2: "01ARZ3NDEKTSV4RRFFQ69G5FB2",
  ref3: "01ARZ3NDEKTSV4RRFFQ69G5FB3",
  ref4: "01ARZ3NDEKTSV4RRFFQ69G5FB4",
};

test("v4 store migrates to v5 with backup and grouped order backfill", () => {
  const dir = makeTempDir();
  const d = path.join(dir, "s.sqlite3");
  const made = runSqliteChild("create-previous-store", {
    db: d,
    rows: {
      lists: [{ id: IDS.list, name: "Wants", name_ci: "wants", is_default: 1, created_at: TS, updated_at: TS }],
      items: [
        { id: IDS.item1, list_id: IDS.list, title: "Coat", created_at: TS, updated_at: TS },
        { id: IDS.item2, list_id: IDS.list, title: "Hat", created_at: TS, updated_at: TS },
      ],
      order_references: [
        { id: IDS.ref1, item_id: IDS.item1, provider: "shop", order_ref: "ORD-X", status: "confirmed", placed_at: TS, notes: null, created_at: TS, updated_at: TS, shop: "fixture.example", paid_total_minor: 2000, currency: "GBP" },
        { id: IDS.ref2, item_id: IDS.item2, provider: "shop", order_ref: "ORD-X", status: "confirmed", placed_at: TS, notes: null, created_at: "2026-01-02T00:00:00.000Z", updated_at: TS, shop: "fixture.example", paid_total_minor: 2000, currency: "GBP" },
        { id: IDS.ref3, item_id: IDS.item1, provider: "shop", order_ref: null, status: null, placed_at: null, notes: null, created_at: TS, updated_at: TS },
        { id: IDS.ref4, item_id: null, provider: null, order_ref: null, status: null, placed_at: null, notes: null, created_at: TS, updated_at: TS },
      ],
    },
  });
  assert.equal(made.json.ok, true, JSON.stringify(made));
  assert.equal(made.json.schema_version, CURRENT_SCHEMA_VERSION - 1);
  const info = runCli(["info"], { db: d });
  assert.equal(info.json.data.schema_version, CURRENT_SCHEMA_VERSION);
  assert.ok(fs.readdirSync(dir).some((n) => n.includes(`.backup-v${CURRENT_SCHEMA_VERSION - 1}-`)), "migration backup taken");
  const orders = runCli(["order", "list", "--status", "all"], { db: d }).json.data.orders;
  assert.equal(orders.length, 3, "grouped pair + null-ref + legacy row");
  const grouped = orders.find((o) => o.order_ref === "ORD-X");
  assert.equal(grouped.order_reference_id, IDS.ref1, "earliest reference keeps the link");
  assert.equal(grouped.retailer, "fixture.example");
  assert.deepEqual(grouped.amount_paid, { amount: "20.00", currency: "GBP" });
  assert.equal(grouped.delivery_estimate, null, "nothing invented");
  assert.equal(grouped.status, "placed");
  assert.ok(orders.some((o) => o.provider === "unknown" && o.retailer === "unknown"), "legacy null rows survive");
  // Reopen is a no-op (no duplicate backfill).
  assert.equal(runCli(["order", "list", "--status", "all"], { db: d }).json.data.orders.length, 3);
  // No check-history table exists.
  const tables = runSqliteChild("query", { db: d, sql: "SELECT name FROM sqlite_master WHERE type='table'" });
  const names = JSON.stringify(tables.json);
  assert.ok(!names.includes("order_check_runs"));
  assert.ok(names.includes("order_reminders"));
});

test("v5 migration preserves an exact three-decimal paid total", () => {
  const d = path.join(makeTempDir(), "s.sqlite3");
  const made = runSqliteChild("create-previous-store", {
    db: d,
    rows: {
      lists: [{ id: IDS.list, name: "Wants", name_ci: "wants", is_default: 1, created_at: TS, updated_at: TS }],
      items: [{ id: IDS.item1, list_id: IDS.list, title: "Coat", created_at: TS, updated_at: TS }],
      order_references: [
        { id: IDS.ref1, item_id: IDS.item1, provider: "shop", order_ref: "ORD-KWD", status: "confirmed", placed_at: TS, notes: null, created_at: TS, updated_at: TS, shop: "fixture.example", paid_total_minor: 1001, currency: "KWD" },
      ],
    },
  });
  assert.equal(made.json.ok, true, JSON.stringify(made));
  const orders = runCli(["order", "list", "--status", "all"], { db: d }).json.data.orders;
  assert.deepEqual(orders[0].amount_paid, { amount: "1.001", currency: "KWD" });
});

test("provider partial unique index rejects duplicate references at SQL level", () => {
  const d = path.join(makeTempDir(), "s.sqlite3");
  runCli(["order", "add", "--retailer", "S", "--provider", "shop", "--order-ref", "DUP-1"], { db: d });
  const r = runSqliteChild("exec", {
    db: d,
    sql: "INSERT INTO orders(id,source,provider,retailer,retailer_ci,order_ref,created_at,updated_at) VALUES ('01ARZ3NDEKTSV4RRFFQ69G5FAV','provider','shop','S','s','DUP-1','2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z')",
  });
  assert.notEqual(r.status, 0, JSON.stringify(r));
});

test("v5 migration normalizes lowercase currency and trims whitespace provider/shop/order_ref", () => {
  const dir = makeTempDir();
  const d = path.join(dir, "s.sqlite3");
  const made = runSqliteChild("create-previous-store", {
    db: d,
    rows: {
      lists: [{ id: IDS.list, name: "Wants", name_ci: "wants", is_default: 1, created_at: TS, updated_at: TS }],
      items: [{ id: IDS.item1, list_id: IDS.list, title: "Coat", created_at: TS, updated_at: TS }],
      order_references: [
        { id: IDS.ref1, item_id: IDS.item1, provider: " shop ", order_ref: " ORD-LC ", status: "confirmed", placed_at: TS, notes: null, created_at: TS, updated_at: TS, shop: " fixture.example ", paid_total_minor: 1500, currency: "gbp" },
        { id: IDS.ref2, item_id: IDS.item1, provider: "   ", order_ref: "   ", status: "confirmed", placed_at: TS, notes: null, created_at: TS, updated_at: TS, shop: "   ", paid_total_minor: null, currency: null },
      ],
    },
  });
  assert.equal(made.json.ok, true, JSON.stringify(made));
  const orders = runCli(["order", "list", "--status", "all"], { db: d }).json.data.orders;
  assert.equal(orders.length, 2);
  const lc = orders.find((o) => o.order_ref === "ORD-LC");
  assert.ok(lc);
  assert.equal(lc.provider, "shop");
  assert.equal(lc.retailer, "fixture.example");
  assert.deepEqual(lc.amount_paid, { amount: "15.00", currency: "GBP" });
  const ws = orders.find((o) => o.order_ref === null);
  assert.ok(ws);
  assert.equal(ws.provider, "unknown");
  assert.equal(ws.retailer, "unknown");
});
