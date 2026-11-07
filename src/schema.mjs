export const CURRENT_SCHEMA_VERSION = 1;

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
  "candidate_offers",
  "decisions",
  "watches",
  "order_references",
  "todero_mappings",
];

export const MIGRATIONS = [
  {
    to: 1,
    up(db) {
      db.exec(V1_DDL);
    },
  },
];
