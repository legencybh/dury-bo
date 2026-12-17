'use strict';
const path = require('path');
const fs = require('fs');
const Database = require('better-sqlite3');

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  username TEXT NOT NULL UNIQUE COLLATE NOCASE,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('owner','sales','ops')),
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT
);

CREATE TABLE IF NOT EXISTS companies (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  industry TEXT, address TEXT, region TEXT, source TEXT, tags TEXT, notes TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS contacts (
  id INTEGER PRIMARY KEY,
  company_id INTEGER REFERENCES companies(id) ON DELETE SET NULL,
  name TEXT NOT NULL,
  phone TEXT, email TEXT, position TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS deals (
  id INTEGER PRIMARY KEY,
  title TEXT NOT NULL,
  company_id INTEGER REFERENCES companies(id) ON DELETE SET NULL,
  contact_id INTEGER REFERENCES contacts(id) ON DELETE SET NULL,
  owner_id INTEGER REFERENCES users(id),
  source TEXT, event_type TEXT, setting TEXT, guest_type TEXT, durian_pref TEXT,
  enquiry_date TEXT, event_date TEXT, event_date_text TEXT, event_time TEXT,
  venue TEXT, region TEXT, pax INTEGER, budget REAL, requirements TEXT,
  stage TEXT NOT NULL DEFAULT 'new',
  lost_reasons TEXT, lost_note TEXT, recall_date TEXT,
  stage_changed_at TEXT NOT NULL DEFAULT (datetime('now')),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS activities (
  id INTEGER PRIMARY KEY,
  deal_id INTEGER NOT NULL REFERENCES deals(id) ON DELETE CASCADE,
  user_id INTEGER REFERENCES users(id),
  kind TEXT NOT NULL DEFAULT 'note',
  body TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS products (
  id INTEGER PRIMARY KEY,
  section TEXT NOT NULL CHECK (section IN ('A','B','C')),
  category TEXT NOT NULL,
  name TEXT NOT NULL,
  unit TEXT NOT NULL,
  price REAL NOT NULL DEFAULT 0,
  cost REAL,
  cost_group TEXT,
  active INTEGER NOT NULL DEFAULT 1,
  sort INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS daily_costs (
  id INTEGER PRIMARY KEY,
  date TEXT NOT NULL,
  cost_group TEXT NOT NULL,
  cost_per_kg REAL NOT NULL,
  user_id INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (date, cost_group)
);

CREATE TABLE IF NOT EXISTS quotations (
  id INTEGER PRIMARY KEY,
  deal_id INTEGER NOT NULL REFERENCES deals(id) ON DELETE CASCADE,
  number TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  option_label TEXT,
  template TEXT,
  status TEXT NOT NULL DEFAULT 'draft',
  quote_date TEXT NOT NULL,
  valid_until TEXT NOT NULL,
  pax INTEGER,
  discount REAL NOT NULL DEFAULT 0,
  subtotal REAL NOT NULL DEFAULT 0,
  total REAL NOT NULL DEFAULT 0,
  total_cost REAL NOT NULL DEFAULT 0,
  notes TEXT, terms TEXT,
  created_by INTEGER REFERENCES users(id),
  sent_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (number, version)
);

CREATE TABLE IF NOT EXISTS quotation_items (
  id INTEGER PRIMARY KEY,
  quotation_id INTEGER NOT NULL REFERENCES quotations(id) ON DELETE CASCADE,
  section TEXT NOT NULL,
  product_id INTEGER REFERENCES products(id),
  description TEXT NOT NULL,
  qty REAL NOT NULL DEFAULT 0,
  unit TEXT,
  unit_price REAL NOT NULL DEFAULT 0,
  unit_cost REAL,
  cost_group TEXT,
  amount REAL NOT NULL DEFAULT 0,
  sort INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY,
  deal_id INTEGER NOT NULL UNIQUE REFERENCES deals(id) ON DELETE CASCADE,
  quotation_id INTEGER REFERENCES quotations(id),
  event_date TEXT NOT NULL,
  event_time TEXT, assemble_time TEXT, vehicle TEXT,
  venue TEXT, site_contact TEXT, site_phone TEXT, site_notes TEXT,
  pax INTEGER, durian_kg REAL,
  status TEXT NOT NULL DEFAULT 'confirmed',
  actual_kg REAL, leftover_kg REAL, actual_expenses REAL, feedback TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS staff (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  phone TEXT,
  can_cut INTEGER NOT NULL DEFAULT 0,
  can_crew INTEGER NOT NULL DEFAULT 1,
  can_pic INTEGER NOT NULL DEFAULT 0,
  active INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS event_staff (
  id INTEGER PRIMARY KEY,
  event_id INTEGER NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  staff_id INTEGER NOT NULL REFERENCES staff(id),
  role TEXT NOT NULL CHECK (role IN ('cutter','crew','pic')),
  UNIQUE (event_id, staff_id, role)
);

CREATE TABLE IF NOT EXISTS payments (
  id INTEGER PRIMARY KEY,
  deal_id INTEGER NOT NULL REFERENCES deals(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('deposit','balance','other')),
  amount_due REAL NOT NULL DEFAULT 0,
  due_date TEXT,
  amount_paid REAL NOT NULL DEFAULT 0,
  paid_date TEXT, method TEXT, reference TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS reminders (
  id INTEGER PRIMARY KEY,
  deal_id INTEGER REFERENCES deals(id) ON DELETE CASCADE,
  due_date TEXT NOT NULL,
  title TEXT NOT NULL,
  auto_key TEXT UNIQUE,
  done INTEGER NOT NULL DEFAULT 0,
  done_at TEXT, done_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_deals_stage ON deals(stage);
CREATE INDEX IF NOT EXISTS idx_quotes_deal ON quotations(deal_id);
CREATE INDEX IF NOT EXISTS idx_rem_due ON reminders(done, due_date);
CREATE INDEX IF NOT EXISTS idx_events_date ON events(event_date);
`;

const DEFAULT_TERMS = [
  'This quotation is valid for {valid_days} days from the date of issue.',
  'A {deposit_pct}% non-refundable deposit is required to confirm the booking.',
  'The balance payment must be settled {balance_days} working days before the event date.',
  'Durian prices follow market supply and are confirmed upon deposit.',
].join('\n');

// Defaults for open questions are deliberately editable in 设定 (Settings).
const DEFAULT_SETTINGS = {
  company_name: 'DURY DURY',
  company_reg: '',
  company_address: 'Jalan Alor, Kuala Lumpur',
  company_phone: '',
  company_email: '',
  company_website: 'durydury.com',
  bank_details: '',
  default_kg_per_pax: '2',
  cutter_max_kg: '150',
  crew_pax_per_person: '50',
  margin_MK: '40',
  margin_BT: '40',
  margin_BRANDED: '40',
  transport_threshold: '20000',
  transport_fee_small: '150',
  transport_fee_large_min: '500',
  transport_fee_large_max: '800',
  quote_valid_days: '5',
  deposit_percent: '50',
  balance_working_days: '5',
  followup_days: '2,5',
  recall_month: '5',
  min_pax_onsite: '30',
  terms: DEFAULT_TERMS,
};

// [section, category, name, unit, price, cost, cost_group]
const DEFAULT_PRODUCTS = [
  ['A', 'durian', 'Musang King (D197)', 'kg', 68, null, 'MK'],
  ['A', 'durian', 'Black Thorn (D200)', 'kg', 75, null, 'BT'],
  ['A', 'durian', 'XO (D24)', 'kg', 45, null, 'BRANDED'],
  ['A', 'durian', 'D101', 'kg', 45, null, 'BRANDED'],
  ['A', 'durian', 'Red Prawn (D175)', 'kg', 45, null, 'BRANDED'],
  ['A', 'durian', 'Tekka', 'kg', 45, null, 'BRANDED'],
  ['A', 'fruit', 'Mangosteen', 'kg', 20, null, null],
  ['A', 'fruit', 'Rambutan', 'kg', 12, null, null],
  ['A', 'fruit', 'Guava', 'kg', 10, null, null],
  ['A', 'fruit', 'Jackfruit', 'kg', 15, null, null],
  ['A', 'fruit', 'Jambu Air', 'kg', 15, null, null],
  ['A', 'fruit', 'Shine Muscat', 'pack', 30, null, null],
  ['A', 'fruit', 'Pomelo', 'pcs', 20, null, null],
  ['A', 'fruit', 'Banana', 'kg', 8, null, null],
  ['A', 'dessert', 'Fresh Coconut', 'pcs', 10, null, null],
  ['A', 'dessert', 'Cendol Bingsu', 'bowl', 15, null, null],
  ['A', 'dessert', 'Durian Mochi', 'pcs', 8, null, null],
  ['A', 'dessert', 'Durian Pancake', 'pcs', 8, null, null],
  ['B', 'service', 'Event Services (Decoration, Manpower & Utensils) - Lumpsum', 'lot', 1200, null, null],
  ['B', 'service', 'Round Table & Chairs', 'set', 65, 65, null],
  ['B', 'service', 'Transport', 'trip', 150, null, null],
  ['B', 'service', 'Transport & Workmanship', 'lot', 500, null, null],
  ['B', 'service', 'Live Station Booth', 'lot', 800, null, null],
  ['B', 'service', 'Air Cooler', 'unit', 150, 150, null],
  ['B', 'service', 'Genset', 'unit', 350, 350, null],
  ['C', 'complimentary', 'Mineral Water', 'btl', 0, null, null],
  ['C', 'complimentary', 'Takeaway Box', 'set', 0, null, null],
  ['C', 'complimentary', 'Event Photography / Video', 'lot', 0, null, null],
];

function open(file) {
  const dbFile = file || process.env.DB_FILE || path.join(__dirname, '..', 'data', 'dury.db');
  if (dbFile !== ':memory:') fs.mkdirSync(path.dirname(dbFile), { recursive: true });
  const db = new Database(dbFile);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.exec(SCHEMA);

  const insSetting = db.prepare('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)');
  for (const [k, v] of Object.entries(DEFAULT_SETTINGS)) insSetting.run(k, v);

  if (db.prepare('SELECT COUNT(*) c FROM products').get().c === 0) {
    const ins = db.prepare(`INSERT INTO products (section, category, name, unit, price, cost, cost_group, sort)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
    DEFAULT_PRODUCTS.forEach((p, i) => ins.run(...p, i));
  }
  db.dbFile = dbFile;
  return db;
}

function getSettings(db) {
  const out = {};
  for (const r of db.prepare('SELECT key, value FROM settings').all()) out[r.key] = r.value;
  return out;
}

module.exports = { open, getSettings, DEFAULT_SETTINGS };
