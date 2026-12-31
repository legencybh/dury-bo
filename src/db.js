'use strict';
const path = require('path');
const fs = require('fs');
const { createClient } = require('@libsql/client');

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

-- Durian cost per grade (A, B, C, CC). daily_costs keeps the average of the usual mix.
CREATE TABLE IF NOT EXISTS daily_grade_costs (
  id INTEGER PRIMARY KEY,
  date TEXT NOT NULL,
  cost_group TEXT NOT NULL,
  grade TEXT NOT NULL,
  cost_per_kg REAL NOT NULL,
  UNIQUE (date, cost_group, grade)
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

CREATE TABLE IF NOT EXISTS deal_items (
  id INTEGER PRIMARY KEY,
  deal_id INTEGER NOT NULL REFERENCES deals(id) ON DELETE CASCADE,
  product_id INTEGER NOT NULL REFERENCES products(id),
  qty REAL NOT NULL DEFAULT 0,
  UNIQUE (deal_id, product_id)
);

CREATE TABLE IF NOT EXISTS push_subs (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  endpoint TEXT NOT NULL UNIQUE,
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  lang TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS push_log (
  user_id INTEGER NOT NULL,
  reminder_id INTEGER NOT NULL,
  sent_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (user_id, reminder_id)
);

-- Suppliers. categories / default_for are comma lists of SUPPLIER_CATS keys;
-- default_for = the categories this supplier is the default for (one default per category).
CREATE TABLE IF NOT EXISTS suppliers (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  categories TEXT NOT NULL DEFAULT '',
  default_for TEXT NOT NULL DEFAULT '',
  contact TEXT, phone TEXT, area TEXT, supplies TEXT,
  lead_days INTEGER, min_order TEXT, payment_terms TEXT, bank TEXT, notes TEXT,
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
-- Supplier cost prices. A new price is a new row, so older prices stay for comparison.
CREATE TABLE IF NOT EXISTS supplier_prices (
  id INTEGER PRIMARY KEY,
  supplier_id INTEGER NOT NULL REFERENCES suppliers(id) ON DELETE CASCADE,
  product_id INTEGER REFERENCES products(id) ON DELETE SET NULL,
  item TEXT NOT NULL,
  unit TEXT,
  cost REAL,
  effective_date TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
-- What we order from suppliers for an event, one row per supplier category. Lines come from the event's quote.
CREATE TABLE IF NOT EXISTS event_orders (
  id INTEGER PRIMARY KEY,
  event_id INTEGER NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  cat TEXT NOT NULL,
  supplier_id INTEGER REFERENCES suppliers(id) ON DELETE SET NULL,
  status TEXT NOT NULL DEFAULT 'none',
  ordered_at TEXT, delivered_at TEXT,
  UNIQUE (event_id, cat)
);
-- Customer emails / WhatsApp messages pulled in automatically. addr = the customer's email (lower case)
-- or phone digits; a message shows on every enquiry whose contact has that email or phone.
CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY,
  channel TEXT NOT NULL,
  direction TEXT NOT NULL,
  ext_id TEXT NOT NULL UNIQUE,
  addr TEXT NOT NULL,
  name TEXT,
  subject TEXT,
  body TEXT,
  sent_at TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
-- What the system read from an incoming email (Add New Enquiry is filled from this).
-- status: reading | skip (known customer, newsletter) | no (not an enquiry) | open | asked (we replied) | merged (a later email took over) | done (enquiry saved) | ignored
CREATE TABLE IF NOT EXISTS mail_intake (
  message_id INTEGER PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
  addr TEXT NOT NULL,
  status TEXT NOT NULL,
  engine TEXT,
  data TEXT,
  deal_id INTEGER REFERENCES deals(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_intake_addr ON mail_intake(addr, status);
-- One reply per incoming email. Only a person pressing Send moves it from draft to sent.
CREATE TABLE IF NOT EXISTS mail_drafts (
  message_id INTEGER PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
  subject TEXT NOT NULL,
  body TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'draft',
  sent_by INTEGER REFERENCES users(id),
  sent_at TEXT,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
-- One row per invoice we ask acc to issue. scope: deposit | balance | other | full (deposit + balance on one invoice).
-- payments.invoice_id points here. Acc issues the invoice in their own system; the number and PDF are typed in afterwards.
-- void = 1: the amount changed or the request was taken back, so a new invoice is needed.
CREATE TABLE IF NOT EXISTS invoices (
  id INTEGER PRIMARY KEY,
  deal_id INTEGER NOT NULL REFERENCES deals(id) ON DELETE CASCADE,
  quotation_id INTEGER REFERENCES quotations(id) ON DELETE SET NULL,
  scope TEXT NOT NULL,
  amount REAL NOT NULL,
  requested_at TEXT NOT NULL DEFAULT (datetime('now')),
  requested_by INTEGER REFERENCES users(id),
  number TEXT, invoice_date TEXT,
  share_token TEXT,
  sent_at TEXT, sent_via TEXT,
  void INTEGER NOT NULL DEFAULT 0
);
-- Invoice PDFs and payment slips, kept as base64 text (at most 5 MB each).
CREATE TABLE IF NOT EXISTS files (
  id INTEGER PRIMARY KEY,
  invoice_id INTEGER REFERENCES invoices(id) ON DELETE CASCADE,
  payment_id INTEGER REFERENCES payments(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  mime TEXT NOT NULL,
  size INTEGER NOT NULL,
  data TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
-- Documents already copied to the owner's Google Drive (src/lib/backup.js). sig changes when the document changes.
CREATE TABLE IF NOT EXISTS backup_files (
  key TEXT PRIMARY KEY,
  sig TEXT NOT NULL,
  drive_id TEXT,
  sent_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_files_invoice ON files(invoice_id);
CREATE INDEX IF NOT EXISTS idx_files_payment ON files(payment_id);
CREATE INDEX IF NOT EXISTS idx_invoices_deal ON invoices(deal_id);
CREATE INDEX IF NOT EXISTS idx_messages_addr ON messages(channel, addr, sent_at);
CREATE INDEX IF NOT EXISTS idx_deals_stage ON deals(stage);
CREATE INDEX IF NOT EXISTS idx_quotes_deal ON quotations(deal_id);
CREATE INDEX IF NOT EXISTS idx_rem_due ON reminders(done, due_date);
CREATE INDEX IF NOT EXISTS idx_events_date ON events(event_date);
`;

// Terms used before Step 5 of Jimmy's quotation layout. Kept so a database that still has them can be upgraded.
const OLD_TERMS = [
  'This quotation is valid for {valid_days} days from the date of issue.',
  'A {deposit_pct}% non-refundable deposit is required to confirm the booking.',
  'The balance payment must be settled {balance_days} working days before the event date.',
  'Durian prices follow market supply and are confirmed upon deposit.',
].join('\n');

const DEFAULT_TERMS = [
  'Price quoted is valid for {valid_days} days from the date of this quotation.',
  'A {deposit_pct}% non-refundable deposit is required upon order confirmation.',
  'The remaining {balance_pct}% balance must be settled no later than {balance_days} working days before the event date.',
  'All deposits are strictly non-refundable, regardless of cancellation or changes to the event.',
  'All durians served may vary in grade due to seasonal availability, but total quantity will be provided as agreed.',
  'Prices quoted are for pre-arranged buffet events only.',
  'Additional durians will be provided during the event to fulfill any on-the-spot requests. The cost of these durians will be charged separately, based on the prevailing seasonal price on the event day.',
].join('\n');

// Company details printed on the quotation (from QT202606055).
const COMPANY = {
  company_name: 'AGRO TECH ASIA SDN BHD',
  company_reg: '202201041265 (1486962-D)',
  company_address: '22, Jalan Tong Shin, Bukit Bintang, 50200 Kuala Lumpur',
  company_phone: '+60 11-1302 9885',
  company_email: 'event@durydury.com / info@durydury.com',
  company_website: 'durydury.com',
};

// Defaults for open questions are deliberately editable in 设定 (Settings).
const DEFAULT_SETTINGS = {
  // Usual durian grade mix in % (Jimmy, 2026-12-29). Changed on the Daily Cost page.
  grade_mix_MK: 'B:10,C:60,CC:30',
  grade_mix_BT: 'B:10,C:60,CC:30',
  grade_mix_BRANDED: 'B:50,C:50',
  ...COMPANY,
  company_logo: '',
  payment_term: 'Bank Transfer',
  quote_intro: 'Thank you for your inquiry. We are pleased to submit our quote as follows :',
  bank_details: '',
  default_lang: 'en',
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
  followup_days: '1,3,7',
  auto_next_time_days: '14',
  monthly_target: '',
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

// Columns added after the first release: [table, column, type].
const ADDED_COLUMNS = [
  ['contacts', 'salutation', 'TEXT'],
  ['deals', 'venue_address', 'TEXT'],
  ['deals', 'durian_allowed', 'TEXT'],
  // Where our team can unload the durians at the venue (asked instead of durian_allowed since 2026-12-30).
  ['deals', 'durian_unload', 'TEXT'],
  ['products', 'details', 'TEXT'],
  ['quotation_items', 'details', 'TEXT'],
  // The supplier we buy this product from; its latest price is the cost.
  ['products', 'supplier_id', 'INTEGER'],
  // Durian grades in this line, e.g. B:20,C:80 (see src/lib/quote.js). Never shown to the customer.
  ['quotation_items', 'grade_mix', 'TEXT'],
  ['quotations', 'share_token', 'TEXT'],
  // The whole email (body is shortened for the Conversation log) and its attachment names.
  ['messages', 'full_text', 'TEXT'],
  ['messages', 'attachments', 'TEXT'],
  // When someone first opened the email; empty = unread.
  ['messages', 'read_at', 'TEXT'],
  // 1 = newsletter or automatic email (from its headers): never read as an enquiry.
  ['messages', 'bulk', 'INTEGER'],
  // Emails we sent: everyone in To and Cc ({"to":[{address,name}],"cc":[...]}), and who pressed Send in the BO.
  ['messages', 'recipients', 'TEXT'],
  ['messages', 'sent_by', 'INTEGER'],
  // The invoice that covers this deposit or balance (see the invoices table).
  ['payments', 'invoice_id', 'INTEGER'],
  // 1 = Super Owner: the one account above every Owner (see src/lib/perms.js).
  ['users', 'is_super', 'INTEGER NOT NULL DEFAULT 0'],
];

// Lines printed under an item on the quotation, by product name.
const PRODUCT_DETAILS = [
  [/^Dining Utensils/i, '- Complete provision of gloves, tissues, serving utensils, and other necessary consumables.'],
  [/^Takeaway Box/i, '- Takeaway packaging will be provided for up to 30 sets.'],
  [/^Event Manpower/i, '- Approximately 3-5 on-site staff will manage food service, durian opening, and full post-event cleaning and waste disposal.'],
  [/^Event Space Decoration/i, '- Our team will decorate the on-site event space to enhance the ambiance and overall guest experience.'],
];

// Settings first released with other values: upgrade only when nobody has changed them yet.
const OLD_SETTINGS = [
  ['company_name', 'DURY DURY', COMPANY.company_name],
  ['company_reg', '', COMPANY.company_reg],
  ['company_address', 'Jalan Alor, Kuala Lumpur', COMPANY.company_address],
  ['company_phone', '', COMPANY.company_phone],
  ['company_email', '', COMPANY.company_email],
  ['terms', OLD_TERMS, DEFAULT_TERMS],
  ['followup_days', '2,5', '1,3,7'],
];

// Products the enquiry checklist needs that the first release did not seed.
const ADDED_PRODUCTS = [
  ['B', 'service', 'Event Manpower', 'person', 0, null, null],
  ['B', 'service', 'Event Space Decoration', 'lot', 0, null, null],
  ['B', 'service', 'Canopy', 'unit', 0, null, null],
  ['B', 'service', 'Videography', 'person', 0, null, null],
  ['C', 'complimentary', 'Dining Utensils & Consumables', 'lot', 0, null, null],
];

// Asked for by Jimmy on 2026-12-30: [product, words that mean it is already in the list].
const WASTE_PRODUCTS = [
  [['B', 'service', 'RORO Bin (2 ft)', 'unit', 0, null, null], '%roro%'],
  [['B', 'service', 'Cleaner', 'person', 0, null, null], '%cleaner%'],
];

async function migrate(db) {
  for (const [table, col, type] of ADDED_COLUMNS) {
    const cols = await db.all(`PRAGMA table_info(${table})`);
    if (!cols.some((c) => c.name === col)) await db.run(`ALTER TABLE ${table} ADD COLUMN ${col} ${type}`);
  }
  if (!(await db.get(`SELECT 1 FROM settings WHERE key = 'seed_products_v2'`))) {
    let sort = (await db.get('SELECT COALESCE(MAX(sort), 0) m FROM products')).m + 1;
    for (const p of ADDED_PRODUCTS) {
      if (!(await db.get('SELECT 1 FROM products WHERE name = ? COLLATE NOCASE', p[2]))) {
        await db.run(`INSERT INTO products (section, category, name, unit, price, cost, cost_group, sort) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`, ...p, sort++);
      }
    }
    await db.run(`INSERT INTO settings (key, value) VALUES ('seed_products_v2', '1')`);
  }
  if (!(await db.get(`SELECT 1 FROM settings WHERE key = 'seed_quote_v3'`))) {
    for (const p of await db.all(`SELECT id, name FROM products WHERE details IS NULL OR details = ''`)) {
      const hit = PRODUCT_DETAILS.find(([re]) => re.test(p.name));
      if (hit) await db.run('UPDATE products SET details = ? WHERE id = ?', hit[1], p.id);
    }
    for (const [key, oldValue, newValue] of OLD_SETTINGS) {
      await db.run('UPDATE settings SET value = ? WHERE key = ? AND COALESCE(value, \'\') = ?', newValue, key, oldValue);
    }
    await db.run(`INSERT INTO settings (key, value) VALUES ('seed_quote_v3', '1')`);
  }
  if (!(await db.get(`SELECT 1 FROM settings WHERE key = 'seed_waste_v1'`))) {
    let sort = (await db.get('SELECT COALESCE(MAX(sort), 0) m FROM products')).m + 1;
    for (const [p, known] of WASTE_PRODUCTS) {
      if (!(await db.get(`SELECT 1 FROM products WHERE section = 'B' AND name LIKE ?`, known))) {
        await db.run(`INSERT INTO products (section, category, name, unit, price, cost, cost_group, sort) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`, ...p, sort++);
      }
    }
    await db.run(`INSERT INTO settings (key, value) VALUES ('seed_waste_v1', '1')`);
  }
  // Jimmy (2026-12-28): Fresh Coconut is the first option under Fruits & Desserts. One-time move.
  if (!(await db.get(`SELECT 1 FROM settings WHERE key = 'coconut_first_v1'`))) {
    const min = (await db.get(`SELECT COALESCE(MIN(sort), 0) m FROM products WHERE section = 'A'`)).m;
    await db.run(`UPDATE products SET sort = ? WHERE name = 'Fresh Coconut' COLLATE NOCASE AND section = 'A'`, min - 1);
    await db.run(`INSERT INTO settings (key, value) VALUES ('coconut_first_v1', '1')`);
  }
  // v1 put it before the durians too, which moved it to the top of the quotation. Durians stay first;
  // Fresh Coconut is the first item after them (first fruit on the form and on the quote).
  if (!(await db.get(`SELECT 1 FROM settings WHERE key = 'coconut_first_v2'`))) {
    const d = (await db.get(`SELECT COALESCE(MAX(sort), 0) m FROM products WHERE section = 'A' AND cost_group IS NOT NULL`)).m;
    await db.run(`UPDATE products SET sort = sort + 1 WHERE section = 'A' AND cost_group IS NULL AND sort > ? AND name <> 'Fresh Coconut' COLLATE NOCASE`, d);
    await db.run(`UPDATE products SET sort = ? WHERE name = 'Fresh Coconut' COLLATE NOCASE AND section = 'A'`, d + 1);
    await db.run(`INSERT INTO settings (key, value) VALUES ('coconut_first_v2', '1')`);
  }
  // Emails saved before full_text existed: read the last 30 days of the mailbox once more to fill it in
  // (nothing is added twice, see recordEmail). They count as read: only mail from now on starts unread.
  if (!(await db.get(`SELECT 1 FROM settings WHERE key = 'mail_full_text_v1'`))) {
    await db.run(`UPDATE settings SET value = '{}' WHERE key = 'mail_state'`);
    await db.run(`UPDATE messages SET read_at = datetime('now') WHERE channel = 'email' AND read_at IS NULL`);
    await db.run(`INSERT INTO settings (key, value) VALUES ('mail_full_text_v1', '1')`);
  }
  // Emails already here when this feature arrives are not announced one by one; they are read when someone opens the form.
  await db.run(`INSERT OR IGNORE INTO settings (key, value) VALUES ('intake_after_id', (SELECT COALESCE(MAX(id), 0) FROM messages))`);
}

// Turn positional args or one named-args object into what libsql expects.
function normArgs(args) {
  if (args.length === 1 && args[0] && typeof args[0] === 'object' && !Array.isArray(args[0])) {
    const out = {};
    for (const [k, v] of Object.entries(args[0])) out[k] = v === undefined ? null : v;
    return out;
  }
  return args.map((v) => (v === undefined ? null : v));
}

function plainRows(rs) {
  return rs.rows.map((r) => Object.fromEntries(rs.columns.map((c, i) => [c, r[i]])));
}

// Small async API used everywhere: get / all / run / transaction.
function wrap(execute) {
  return {
    async all(sql, ...args) { return plainRows(await execute({ sql, args: normArgs(args) })); },
    async get(sql, ...args) { return (await this.all(sql, ...args))[0]; },
    async run(sql, ...args) {
      const rs = await execute({ sql, args: normArgs(args) });
      return { lastInsertRowid: rs.lastInsertRowid == null ? null : Number(rs.lastInsertRowid), changes: rs.rowsAffected };
    },
  };
}

// DATABASE_URL: Turso (libsql://...) in production, or a local file (file:./data/dury.db) by default.
async function open(url) {
  let dbUrl = url || process.env.DATABASE_URL;
  if (!dbUrl && process.env.NODE_ENV === 'production' && !process.env.DB_FILE) {
    // Free hosts (e.g. Render) wipe local files, so a production server must point at a real database.
    throw new Error('DATABASE_URL is not set. Set DATABASE_URL (and DATABASE_AUTH_TOKEN) to your Turso database, or DB_FILE to a file on a persistent disk.');
  }
  if (!dbUrl) {
    const file = process.env.DB_FILE || path.join(__dirname, '..', 'data', 'dury.db');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    dbUrl = 'file:' + file;
  }
  const client = createClient({ url: dbUrl, authToken: process.env.DATABASE_AUTH_TOKEN || undefined });
  const db = wrap((stmt) => client.execute(stmt));
  db.client = client;
  db.url = dbUrl.replace(/\?.*$/, '');
  db.transaction = async (fn) => {
    const tx = await client.transaction('write');
    try {
      const t = wrap((stmt) => tx.execute(stmt));
      t.transaction = (inner) => inner(t);
      const result = await fn(t);
      await tx.commit();
      return result;
    } catch (e) {
      await tx.rollback().catch(() => {});
      throw e;
    } finally {
      tx.close();
    }
  };
  db.close = () => client.close();

  if (dbUrl.startsWith('file:')) await client.execute('PRAGMA busy_timeout = 5000');
  await client.execute('PRAGMA foreign_keys = ON');
  await client.executeMultiple(SCHEMA);
  for (const [k, v] of Object.entries(DEFAULT_SETTINGS)) {
    await db.run('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)', k, v);
  }
  if ((await db.get('SELECT COUNT(*) c FROM products')).c === 0) {
    await db.transaction(async (t) => {
      let i = 0;
      for (const p of DEFAULT_PRODUCTS) {
        await t.run(`INSERT INTO products (section, category, name, unit, price, cost, cost_group, sort)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)`, ...p, i++);
      }
    });
  }
  await migrate(db);
  return db;
}

async function getSettings(db) {
  const out = {};
  for (const r of await db.all('SELECT key, value FROM settings')) out[r.key] = r.value;
  return out;
}

module.exports = { open, getSettings, DEFAULT_SETTINGS };
