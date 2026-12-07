import { CliError } from "./errors.mjs";
import { createIdGenerator } from "./ids.mjs";
import { exponentMinorText } from "./money.mjs";
import { ORDER_STATUSES } from "./order-records.mjs";
import { canonicalTimestamp, nameCi } from "./validate.mjs";

export const CURRENT_SCHEMA_VERSION = 5;

const V1_DDL = `
CREATE TABLE lists (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  name_ci TEXT NOT NULL UNIQUE,
  is_default INTEGER NOT NULL DEFAULT 0 CHECK(is_default IN (0,1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX lists_one_default ON lists(is_default) WHERE is_default = 1;
CREATE TABLE items (
  id TEXT PRIMARY KEY,
  list_id TEXT NOT NULL REFERENCES lists(id) ON DELETE RESTRICT,
  title TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'need' CHECK(kind IN ('specific','need')),
  status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','purchased','archived')),
  link TEXT,
  model TEXT,
  variant TEXT,
  condition TEXT,
  category TEXT,
  recipient TEXT,
  quantity INTEGER NOT NULL DEFAULT 1 CHECK(quantity>=1),
  notes TEXT,
  priority TEXT NOT NULL DEFAULT 'medium' CHECK(priority IN ('low','medium','high')),
  shortlisted INTEGER NOT NULL DEFAULT 0 CHECK(shortlisted IN (0,1)),
  budget_amount TEXT,
  budget_currency TEXT,
  budget_kind TEXT CHECK(budget_kind IN ('firm_max','target')),
  purchase_date TEXT,
  purchase_amount TEXT,
  purchase_currency TEXT,
  purchase_where TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK((budget_amount IS NULL AND budget_currency IS NULL) OR (budget_amount IS NOT NULL AND budget_currency IS NOT NULL)),
  CHECK(status <> 'active' OR (purchase_date IS NULL AND purchase_amount IS NULL AND purchase_currency IS NULL AND purchase_where IS NULL))
);
CREATE INDEX items_list_id ON items(list_id);
CREATE INDEX items_status ON items(status);
CREATE INDEX items_shortlisted ON items(shortlisted);
CREATE TABLE item_requirements (
  id TEXT PRIMARY KEY,
  item_id TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK(kind IN ('must','prefer','avoid')),
  text TEXT NOT NULL,
  position INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(item_id, kind, position)
);
CREATE TABLE candidate_offers (
  id TEXT PRIMARY KEY,
  item_id TEXT REFERENCES items(id) ON DELETE CASCADE,
  title TEXT, model TEXT, variant TEXT, condition TEXT, seller TEXT, link TEXT,
  price_amount TEXT, price_currency TEXT, delivery_amount TEXT,
  source TEXT, checked_at TEXT, notes TEXT,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE decisions (
  id TEXT PRIMARY KEY,
  item_id TEXT REFERENCES items(id) ON DELETE CASCADE,
  candidate_id TEXT REFERENCES candidate_offers(id) ON DELETE SET NULL,
  decision TEXT CHECK(decision IN ('accepted','rejected')),
  reason TEXT,
  created_at TEXT NOT NULL
);
CREATE TABLE watches (
  id TEXT PRIMARY KEY,
  item_id TEXT REFERENCES items(id) ON DELETE CASCADE,
  target_amount TEXT, target_currency TEXT, include_shipping INTEGER,
  acceptable_condition TEXT, sources TEXT, frequency TEXT, expires_at TEXT,
  notification_destination TEXT,
  status TEXT DEFAULT 'active' CHECK(status IN ('active','paused','stopped','expired')),
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE order_references (
  id TEXT PRIMARY KEY,
  item_id TEXT REFERENCES items(id) ON DELETE CASCADE,
  provider TEXT, order_ref TEXT, status TEXT, placed_at TEXT, notes TEXT,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE todero_mappings (
  id TEXT PRIMARY KEY,
  local_entity_type TEXT CHECK(local_entity_type IN ('list','item')),
  local_id TEXT NOT NULL,
  todero_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(local_entity_type, local_id)
);
`;

export const RESERVED_TABLES = [
  "watches",
  "todero_mappings",
];

export const CANDIDATE_CONDITIONS = ["new", "used", "refurbished", "open-box", "unknown"];
export const CANDIDATE_AVAILABILITIES = ["in_stock", "out_of_stock", "unknown"];

const REPAIR_HINT = "repair the named rows under the v1 binary and its export/import path (fix or remove them in a v1 export, re-import at v1), then open the store with this binary again";

function preflightAbort(table, field, ids) {
  throw new CliError(
    "invalid_input",
    `cannot migrate store to schema 2: ${table}.${field} has no restorable mapping for row(s) ${ids.join(", ")}; ${REPAIR_HINT}`,
    { details: { table, field, ids } },
  );
}

function isMoneyText(value) {
  return typeof value === "string" && /^\d+(\.\d{1,2})?$/.test(value.trim());
}

function canonicalMoneyText(value) {
  const s = String(value).trim();
  const [intPart, frac = ""] = s.split(".");
  return `${intPart.replace(/^0+(?=\d)/, "")}.${(frac + "00").slice(0, 2)}`;
}

function preflightV2(db) {
  const itemIds = new Set(db.prepare("SELECT id FROM items").all().map((r) => r.id));
  const candidates = db.prepare("SELECT * FROM candidate_offers").all();
  const candidateIds = new Set(candidates.map((r) => r.id));
  const checks = [
    ["candidate_offers", "item_id", candidates.filter((r) => !r.item_id || !itemIds.has(r.item_id))],
    ["candidate_offers", "price_amount", candidates.filter((r) => (r.price_amount === null) !== (r.price_currency === null))],
    ["candidate_offers", "price_amount", candidates.filter((r) => r.price_amount !== null && !isMoneyText(r.price_amount))],
    ["candidate_offers", "price_currency", candidates.filter((r) => r.price_currency !== null && !/^[A-Za-z]{3}$/.test(String(r.price_currency).trim()))],
    ["candidate_offers", "delivery_amount", candidates.filter((r) => r.delivery_amount !== null)],
  ];
  const decisions = db.prepare("SELECT * FROM decisions").all();
  const candidateById = new Map(candidates.map((r) => [r.id, r]));
  checks.push(
    ["decisions", "item_id", decisions.filter((r) => !r.item_id || !itemIds.has(r.item_id))],
    ["decisions", "candidate_id", decisions.filter((r) => !r.candidate_id || !candidateIds.has(r.candidate_id))],
    // A cross-item decision is unrestorable: decisions are append-only, so no
    // post-migration edit can re-home it, and export would refuse the store.
    ["decisions", "candidate_id", decisions.filter((r) => r.candidate_id && candidateById.has(r.candidate_id) && candidateById.get(r.candidate_id).item_id !== r.item_id)],
    ["decisions", "decision", decisions.filter((r) => r.decision === null)],
    ["decisions", "reason", decisions.filter((r) => r.decision === "rejected" && (r.reason === null || String(r.reason).trim() === ""))],
    // Loose (non-ISO) decision timestamps cannot be canonicalized to Z, so
    // text ordering would no longer equal instant ordering after migration.
    ["decisions", "created_at", decisions.filter((r) => canonicalTimestamp(r.created_at) === null)],
  );
  for (const [table, field, rows] of checks) {
    if (rows.length) preflightAbort(table, field, rows.map((r) => r.id));
  }
  return { candidates, decisions };
}

function blankToNull(value) {
  if (value === null || value === undefined) return null;
  return String(value).trim() === "" ? null : value;
}

function decisionTimeKey(row) {
  return canonicalTimestamp(row.created_at) ?? (typeof row.created_at === "string" ? row.created_at : "");
}

// Derive items.chosen_candidate_id from the migrated (offer-scope) decisions
// so the pointer agrees with them from the start, as recomputeChosenCandidate
// would compute it: latest decision per candidate wins, newest acceptance
// that is not rejected is chosen.
function initializeChosenCandidates(db) {
  const rows = db.prepare("SELECT *, rowid AS _rowid FROM decisions").all()
    .sort((a, b) => {
      const ka = decisionTimeKey(a);
      const kb = decisionTimeKey(b);
      return ka === kb ? a._rowid - b._rowid : (ka < kb ? -1 : 1);
    });
  const current = new Map();
  for (const r of rows) current.set(`${r.item_id}|${r.candidate_id}`, r);
  const accepted = [...current.values()]
    .filter((r) => r.decision === "accepted")
    .sort((a, b) => {
      const ka = decisionTimeKey(a);
      const kb = decisionTimeKey(b);
      return ka === kb ? b._rowid - a._rowid : (ka < kb ? 1 : -1);
    });
  const chosenByItem = new Map();
  for (const r of accepted) {
    if (chosenByItem.has(r.item_id)) continue;
    const candidate = db.prepare("SELECT item_id FROM candidate_offers WHERE id=?").get(r.candidate_id);
    if (!candidate || candidate.item_id !== r.item_id) continue;
    chosenByItem.set(r.item_id, r.candidate_id);
  }
  const update = db.prepare("UPDATE items SET chosen_candidate_id=? WHERE id=?");
  for (const [itemId, candidateId] of chosenByItem) update.run(candidateId, itemId);
}

function upTo2(db) {
  const { candidates } = preflightV2(db);
  const idgen = createIdGenerator();
  // Snapshot decisions first so recreating candidate_offers can never fire
  // ON DELETE SET NULL on live rows.
  db.exec(`
CREATE TABLE _v2_decisions_snapshot (
  id TEXT, item_id TEXT, candidate_id TEXT, decision TEXT, reason TEXT, created_at TEXT
);
`);
  db.exec("INSERT INTO _v2_decisions_snapshot(id,item_id,candidate_id,decision,reason,created_at) SELECT id,item_id,candidate_id,decision,reason,created_at FROM decisions ORDER BY rowid");
  db.exec("DROP TABLE decisions");
  db.exec(`
CREATE TABLE candidate_offers_v2 (
  id TEXT PRIMARY KEY,
  item_id TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  title TEXT, model TEXT, variant TEXT,
  condition TEXT NOT NULL DEFAULT 'unknown' CHECK(condition IN ('new','used','refurbished','open-box','unknown')),
  seller TEXT, link TEXT,
  price_amount TEXT, price_currency TEXT,
  delivery_amount TEXT, delivery_currency TEXT,
  availability TEXT NOT NULL DEFAULT 'unknown' CHECK(availability IN ('in_stock','out_of_stock','unknown')),
  checked_at TEXT,
  notes TEXT,
  archived_at TEXT,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
  CHECK((price_amount IS NULL) = (price_currency IS NULL)),
  CHECK((delivery_amount IS NULL) = (delivery_currency IS NULL))
);
`);
  const insertCandidate = db.prepare(
    `INSERT INTO candidate_offers_v2(id,item_id,title,model,variant,condition,seller,link,price_amount,price_currency,delivery_amount,delivery_currency,availability,checked_at,notes,archived_at,created_at,updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  );
  const evidenceRows = [];
  for (const r of candidates) {
    const condText = r.condition === null || r.condition === undefined ? "" : String(r.condition).trim().toLowerCase();
    const condition = CANDIDATE_CONDITIONS.includes(condText) ? condText : "unknown";
    insertCandidate.run(
      r.id, r.item_id, blankToNull(r.title), blankToNull(r.model), blankToNull(r.variant), condition,
      r.seller ?? null, r.link ?? null,
      r.price_amount !== null ? canonicalMoneyText(r.price_amount) : null,
      r.price_currency !== null ? String(r.price_currency).trim().toUpperCase() : null,
      null, null, "unknown", r.checked_at ?? null, r.notes ?? null, null,
      r.created_at, r.updated_at,
    );
    if (r.source !== null && r.source !== undefined && String(r.source).trim() !== "" && r.link !== null && r.link !== undefined && String(r.link).trim() !== "") {
      evidenceRows.push({ candidate_id: r.id, label: String(r.source).trim(), url: String(r.link).trim(), created_at: r.created_at });
    }
  }
  db.exec("DROP TABLE candidate_offers");
  db.exec("ALTER TABLE candidate_offers_v2 RENAME TO candidate_offers");
  db.exec(`
CREATE INDEX candidate_offers_item_id ON candidate_offers(item_id);
CREATE TABLE candidate_points (
  id TEXT PRIMARY KEY,
  candidate_id TEXT NOT NULL REFERENCES candidate_offers(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK(kind IN ('pro','con','unknown')),
  text TEXT NOT NULL,
  position INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(candidate_id, kind, position)
);
CREATE TABLE candidate_evidence (
  id TEXT PRIMARY KEY,
  candidate_id TEXT NOT NULL REFERENCES candidate_offers(id) ON DELETE CASCADE,
  label TEXT NOT NULL,
  url TEXT NOT NULL,
  position INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(candidate_id, position)
);
CREATE TABLE candidate_observations (
  id TEXT PRIMARY KEY,
  candidate_id TEXT NOT NULL REFERENCES candidate_offers(id) ON DELETE CASCADE,
  price_amount TEXT, price_currency TEXT,
  delivery_amount TEXT, delivery_currency TEXT,
  checked_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE decisions (
  id TEXT PRIMARY KEY,
  item_id TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  candidate_id TEXT REFERENCES candidate_offers(id) ON DELETE SET NULL,
  scope TEXT NOT NULL DEFAULT 'offer' CHECK(scope IN ('offer','product')),
  model TEXT,
  variant TEXT,
  decision TEXT NOT NULL CHECK(decision IN ('accepted','rejected')),
  reason TEXT,
  created_at TEXT NOT NULL,
  CHECK(scope <> 'offer' OR candidate_id IS NOT NULL),
  CHECK(scope <> 'product' OR model IS NOT NULL)
);
CREATE INDEX decisions_item_id ON decisions(item_id);
`);
  db.exec("INSERT INTO decisions(id,item_id,candidate_id,scope,model,variant,decision,reason,created_at) SELECT id,item_id,candidate_id,'offer',NULL,NULL,decision,reason,created_at FROM _v2_decisions_snapshot ORDER BY rowid");
  db.exec("DROP TABLE _v2_decisions_snapshot");
  const insertEvidence = db.prepare(
    "INSERT INTO candidate_evidence(id,candidate_id,label,url,position,created_at) VALUES (?,?,?,?,?,?)",
  );
  for (const e of evidenceRows) insertEvidence.run(idgen(), e.candidate_id, e.label, e.url, 0, e.created_at);
  db.exec("ALTER TABLE items ADD COLUMN chosen_candidate_id TEXT REFERENCES candidate_offers(id) ON DELETE SET NULL");
  // Stored decision timestamps must be canonical Z so text ordering (the
  // latest-wins selection) equals instant ordering.
  const updateDecisionTime = db.prepare("UPDATE decisions SET created_at=? WHERE id=?");
  for (const r of db.prepare("SELECT id, created_at FROM decisions").all()) {
    const canonical = canonicalTimestamp(r.created_at);
    if (canonical !== null && canonical !== r.created_at) updateDecisionTime.run(canonical, r.id);
  }
  initializeChosenCandidates(db);
}

function upTo3(db) {
  // Additive only: loose legacy watches rows survive untouched.
  for (const col of [
    "model TEXT", "variant TEXT", "next_due_at TEXT", "last_checked_at TEXT",
    "last_alert_at TEXT", "stop_reason TEXT",
    "alert_generation INTEGER NOT NULL DEFAULT 0",
  ]) db.exec(`ALTER TABLE watches ADD COLUMN ${col}`);
  db.exec(`
CREATE TABLE watch_check_runs (
  id TEXT PRIMARY KEY,
  watch_id TEXT NOT NULL REFERENCES watches(id) ON DELETE CASCADE,
  checked_at TEXT NOT NULL,
  sources_checked TEXT NOT NULL,
  sources_failed TEXT NOT NULL,
  all_sources_failed INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE TABLE watch_observations (
  id TEXT PRIMARY KEY,
  watch_id TEXT NOT NULL REFERENCES watches(id) ON DELETE CASCADE,
  check_run_id TEXT NOT NULL REFERENCES watch_check_runs(id) ON DELETE CASCADE,
  source TEXT, seller TEXT, link TEXT, model TEXT, variant TEXT,
  condition TEXT, availability TEXT,
  price_amount TEXT, price_currency TEXT,
  delivery_amount TEXT, total_amount TEXT, compared_amount TEXT,
  matched INTEGER NOT NULL DEFAULT 0,
  non_match_reason TEXT,
  checked_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE watch_notifications (
  id TEXT PRIMARY KEY,
  watch_id TEXT NOT NULL REFERENCES watches(id) ON DELETE CASCADE,
  check_run_id TEXT REFERENCES watch_check_runs(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK(kind IN ('alert','failing','expired')),
  alert_generation INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','delivered','undelivered','superseded')),
  payload TEXT NOT NULL,
  created_at TEXT NOT NULL,
  delivered_at TEXT
);
CREATE TABLE watch_notification_offers (
  id TEXT PRIMARY KEY,
  notification_id TEXT NOT NULL REFERENCES watch_notifications(id) ON DELETE CASCADE,
  observation_id TEXT NOT NULL REFERENCES watch_observations(id) ON DELETE CASCADE,
  seller TEXT, link TEXT, variant TEXT, condition TEXT, compared_amount TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX watch_check_runs_watch ON watch_check_runs(watch_id, created_at, id);
CREATE INDEX watch_observations_watch ON watch_observations(watch_id, created_at, id);
CREATE INDEX watch_notifications_watch ON watch_notifications(watch_id, status);
`);
}

function upTo4(db) {
  db.exec(`
ALTER TABLE items ADD COLUMN purchase_order_ref TEXT;
ALTER TABLE candidate_offers ADD COLUMN current_observation_id TEXT;
UPDATE candidate_offers SET current_observation_id=id;
ALTER TABLE candidate_offers ADD COLUMN purchase_flow_status TEXT CHECK(purchase_flow_status IN ('supported','unsupported'));
ALTER TABLE candidate_offers ADD COLUMN purchase_flow_reason TEXT;
ALTER TABLE candidate_offers ADD COLUMN purchase_flow_checked_at TEXT;
CREATE TABLE purchase_attempts (
 id TEXT PRIMARY KEY, state TEXT NOT NULL CHECK(state IN ('prepared','approved','completion_attempted','unresolved','confirmed','failed','abandoned','expired')),
 shop TEXT NOT NULL, checkout_id TEXT, continue_url TEXT,
 price_minor INTEGER, delivery_minor INTEGER, total_minor INTEGER, currency TEXT NOT NULL, address_country TEXT NOT NULL,
 provider_status TEXT, mode TEXT NOT NULL CHECK(mode IN ('agent','handoff')),
 address_id TEXT, address_label TEXT, delivery_option_id TEXT, delivery_option_label TEXT, delivery_date TEXT,
 private_terms_digest TEXT, create_idempotency_key TEXT NOT NULL, update_idempotency_key TEXT, completion_idempotency_key TEXT,
 was_unresolved INTEGER NOT NULL DEFAULT 0 CHECK(was_unresolved IN (0,1)), reason TEXT,
 completion_attempted_at TEXT, confirmed_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX purchase_checkout_identity ON purchase_attempts(shop,checkout_id) WHERE checkout_id IS NOT NULL;
CREATE TABLE purchase_attempt_lines (
 id TEXT PRIMARY KEY, attempt_id TEXT NOT NULL REFERENCES purchase_attempts(id) ON DELETE CASCADE,
 item_id TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
 candidate_id TEXT NOT NULL REFERENCES candidate_offers(id) ON DELETE CASCADE,
 product_id TEXT NOT NULL, variant_id TEXT NOT NULL, shop_line_id TEXT,
 selected_options TEXT NOT NULL, condition TEXT, quantity INTEGER NOT NULL CHECK(quantity>=1),
 observation_id TEXT, checked_at TEXT NOT NULL, price_minor INTEGER NOT NULL, currency TEXT NOT NULL,
 checkout_unit_minor INTEGER, checkout_line_minor INTEGER, attributable_total_minor INTEGER,
 open INTEGER NOT NULL CHECK(open IN (0,1)), created_at TEXT NOT NULL,
 UNIQUE(attempt_id,item_id)
);
CREATE UNIQUE INDEX purchase_one_open_item ON purchase_attempt_lines(item_id) WHERE open=1;
CREATE TABLE purchase_approvals (
 id TEXT PRIMARY KEY, attempt_id TEXT NOT NULL REFERENCES purchase_attempts(id) ON DELETE CASCADE,
 checkout_id TEXT NOT NULL, terms_digest TEXT NOT NULL, utterance TEXT NOT NULL,
 instrument_brand TEXT, instrument_last_digits TEXT, instrument_description TEXT,
 acknowledge_currency_mismatch INTEGER NOT NULL DEFAULT 0 CHECK(acknowledge_currency_mismatch IN (0,1)),
 approved_at TEXT NOT NULL, voided_at TEXT, void_reason TEXT
);
CREATE TABLE purchase_attempt_events (
 id TEXT PRIMARY KEY, attempt_id TEXT NOT NULL REFERENCES purchase_attempts(id) ON DELETE CASCADE,
 kind TEXT NOT NULL, prior_state TEXT, new_state TEXT NOT NULL, checked_at TEXT, recorded_at TEXT NOT NULL,
 note TEXT, provider_status TEXT, error_category TEXT, provider_error_code TEXT,
 user_requested INTEGER NOT NULL DEFAULT 0 CHECK(user_requested IN (0,1)),
 accept_duplicate_risk INTEGER NOT NULL DEFAULT 0 CHECK(accept_duplicate_risk IN (0,1)), utterance TEXT
);
ALTER TABLE order_references ADD COLUMN attempt_id TEXT REFERENCES purchase_attempts(id) ON DELETE CASCADE;
ALTER TABLE order_references ADD COLUMN checkout_id TEXT;
ALTER TABLE order_references ADD COLUMN shop TEXT;
ALTER TABLE order_references ADD COLUMN paid_total_minor INTEGER;
ALTER TABLE order_references ADD COLUMN currency TEXT;
ALTER TABLE order_references ADD COLUMN permalink_url TEXT;
ALTER TABLE order_references ADD COLUMN confirmation_source TEXT CHECK(confirmation_source IN ('complete','get'));
CREATE UNIQUE INDEX purchase_one_order_member ON order_references(attempt_id,item_id) WHERE attempt_id IS NOT NULL;
CREATE INDEX purchase_events_attempt ON purchase_attempt_events(attempt_id,recorded_at,id);
`);
}

function normalizeCurrency(currency) {
  if (typeof currency !== "string") return null;
  const trimmed = currency.trim().toUpperCase();
  return trimmed || null;
}

function paidMinorToText(minor, currency) {
  const norm = normalizeCurrency(currency);
  if (minor === null || minor === undefined || !norm) return null;
  try { return exponentMinorText(minor, norm); } catch { return null; }
}

function trimmedNonEmpty(value) {
  if (value === null || value === undefined) return null;
  const s = String(value).trim();
  return s === "" ? null : s;
}

// Grouping shared by the v5 backfill: one order per distinct non-null
// (provider, order_ref); one per reference when order_ref is NULL.
export function groupOrderReferences(refs) {
  const sorted = [...refs].sort((a, b) => {
    const ca = String(a.created_at ?? ""); const cb = String(b.created_at ?? "");
    if (ca !== cb) return ca < cb ? -1 : 1;
    return String(a.id) < String(b.id) ? -1 : String(a.id) > String(b.id) ? 1 : 0;
  });
  const groups = [];
  const byKey = new Map();
  for (const r of sorted) {
    const ref = trimmedNonEmpty(r.order_ref);
    if (ref === null) { groups.push([r]); continue; }
    const provider = trimmedNonEmpty(r.provider) ?? "unknown";
    const key = JSON.stringify([provider, ref]);
    if (!byKey.has(key)) { const g = []; byKey.set(key, g); groups.push(g); }
    byKey.get(key).push(r);
  }
  return groups;
}

function upTo5(db) {
  db.exec(`
CREATE TABLE orders (
  id TEXT PRIMARY KEY,
  item_id TEXT REFERENCES items(id) ON DELETE SET NULL,
  order_reference_id TEXT UNIQUE REFERENCES order_references(id) ON DELETE SET NULL,
  source TEXT NOT NULL CHECK(source IN ('provider','manual')),
  provider TEXT NOT NULL,
  retailer TEXT NOT NULL,
  retailer_ci TEXT NOT NULL,
  order_ref TEXT,
  carrier TEXT,
  tracking_number TEXT,
  tracking_link TEXT,
  items_text TEXT,
  ordered_at TEXT,
  status TEXT NOT NULL DEFAULT 'placed' CHECK(status IN ('placed','shipped','partially_shipped','partially_delivered','delivered','cancelled')),
  disposition TEXT CHECK(disposition IN ('returned','kept')),
  disposition_at TEXT,
  delivery_estimate TEXT,
  delivery_estimate_text TEXT,
  estimate_source TEXT,
  estimate_checked_at TEXT,
  return_deadline TEXT,
  return_deadline_source TEXT CHECK(return_deadline_source IN ('provider','user')),
  amount_paid TEXT,
  amount_currency TEXT,
  poll_enabled INTEGER NOT NULL DEFAULT 0 CHECK(poll_enabled IN (0,1)),
  poll_enabled_at TEXT,
  next_poll_at TEXT,
  last_checked_at TEXT,
  last_check_outcome TEXT CHECK(last_check_outcome IN ('ok','failed','auth_required','unsupported')),
  last_check_source TEXT,
  poll_stop_reason TEXT CHECK(poll_stop_reason IN ('delivered','cancelled','estimate_passed','no_estimate','returned','kept','user')),
  notification_destination TEXT,
  delivered_at TEXT,
  cancelled_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK((amount_paid IS NULL) = (amount_currency IS NULL))
);
CREATE UNIQUE INDEX orders_provider_ref ON orders(provider, order_ref) WHERE order_ref IS NOT NULL AND provider <> 'manual';
CREATE INDEX orders_retailer_tracking ON orders(retailer_ci, tracking_number) WHERE tracking_number IS NOT NULL;
CREATE INDEX orders_item ON orders(item_id);
CREATE TABLE order_items (
  id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  text TEXT NOT NULL,
  status TEXT CHECK(status IN ('placed','shipped','partially_shipped','partially_delivered','delivered','cancelled')),
  position INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(order_id, position)
);
CREATE TABLE order_links (
  id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK(kind IN ('product','retailer_order','returns','manufacturer','warranty_registration')),
  url TEXT NOT NULL,
  source TEXT NOT NULL CHECK(source IN ('provider','research','user')),
  position INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(order_id, kind, url)
);
CREATE TABLE order_notifications (
  id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK(kind IN ('shipped','estimate_moved','delivered','cancelled','return_deadline_changed')),
  dedupe_key TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','delivered','undelivered','superseded')),
  payload TEXT NOT NULL,
  created_at TEXT NOT NULL,
  delivered_at TEXT
);
CREATE INDEX order_notifications_order ON order_notifications(order_id, status);
CREATE INDEX order_notifications_dedupe ON order_notifications(order_id, dedupe_key);
CREATE TABLE order_reminders (
  id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  mode TEXT NOT NULL CHECK(mode IN ('offset','explicit')),
  offset_days INTEGER CHECK(offset_days IS NULL OR offset_days >= 0),
  fire_at TEXT NOT NULL,
  destination TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','claimed','sent','cancelled')),
  claimed_at TEXT,
  sent_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK((mode = 'offset') = (offset_days IS NOT NULL))
);
CREATE UNIQUE INDEX order_reminders_one_pending ON order_reminders(order_id) WHERE status = 'pending';
`);
  // Backfill confirmed provider orders; nothing is invented.
  const idgen = createIdGenerator();
  const refs = db.prepare("SELECT * FROM order_references").all();
  const itemIds = new Set(db.prepare("SELECT id FROM items").all().map((r) => r.id));
  const insert = db.prepare(`INSERT INTO orders(id,item_id,order_reference_id,source,provider,retailer,retailer_ci,order_ref,ordered_at,status,amount_paid,amount_currency,delivered_at,cancelled_at,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  for (const group of groupOrderReferences(refs)) {
    const r = group[0];
    const provider = trimmedNonEmpty(r.provider) ?? "unknown";
    const retailer = trimmedNonEmpty(r.shop) ?? provider;
    const status = ORDER_STATUSES.includes(r.status) ? r.status : "placed";
    const orderedAt = canonicalTimestamp(r.placed_at) ?? canonicalTimestamp(r.created_at);
    const currency = normalizeCurrency(r.currency);
    const amount = paidMinorToText(r.paid_total_minor, currency);
    const ts = canonicalTimestamp(r.created_at) ?? orderedAt ?? new Date().toISOString();
    insert.run(
      idgen(), r.item_id && itemIds.has(r.item_id) ? r.item_id : null, r.id, "provider",
      provider, retailer, nameCi(retailer),
      trimmedNonEmpty(r.order_ref),
      orderedAt, status, amount, amount ? currency : null,
      status === "delivered" ? orderedAt : null, status === "cancelled" ? orderedAt : null, ts, ts,
    );
  }
}

const V1_TABLES = [
  "lists", "items", "item_requirements", "candidate_offers", "decisions",
  "watches", "order_references", "todero_mappings",
];
const V2_TABLES = [...V1_TABLES, "candidate_points", "candidate_evidence", "candidate_observations"];
const V3_TABLES = [...V2_TABLES, "watch_check_runs", "watch_observations", "watch_notifications", "watch_notification_offers"];
const V4_TABLES = [...V3_TABLES, "purchase_attempts", "purchase_attempt_lines", "purchase_approvals", "purchase_attempt_events"];
const V5_TABLES = [...V4_TABLES, "orders", "order_items", "order_links", "order_notifications", "order_reminders"];

export const REQUIRED_TABLES_BY_VERSION = {
  1: V1_TABLES,
  2: V2_TABLES,
  3: V3_TABLES,
  4: V4_TABLES,
  5: V5_TABLES,
};

export function requiredTablesForVersion(version) {
  return Object.hasOwn(REQUIRED_TABLES_BY_VERSION, version) ? REQUIRED_TABLES_BY_VERSION[version] : null;
}

export const MIGRATIONS = [
  {
    to: 1,
    up(db) {
      db.exec(V1_DDL);
    },
  },
  {
    to: 2,
    up(db) {
      upTo2(db);
    },
  },
  {
    to: 3,
    up(db) {
      upTo3(db);
    },
  },
  { to: 4, up: upTo4 },
  { to: 5, up: upTo5 },
];
