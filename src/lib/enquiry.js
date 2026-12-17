'use strict';
// The enquiry checklist: which durians, fruit, services and free items the customer wants.
// Each ticked product becomes one line on the quotation.
const { num, list } = require('../util');

const { DURIAN_ALLOWED } = require('./constants');

// Ticked by default on a new enquiry: [product name pattern, default qty ('pax' = number of guests)].
const FOC_DEFAULTS = [[/^Dining Utensils/i, 1], [/^Takeaway/i, 30]];

async function catalogue(db) {
  const products = await db.all('SELECT id, section, category, name, unit, cost_group FROM products WHERE active = 1 ORDER BY section, sort, id');
  return {
    durian: products.filter((p) => p.section === 'A' && p.cost_group),
    fruit: products.filter((p) => p.section === 'A' && !p.cost_group),
    service: products.filter((p) => p.section === 'B'),
    foc: products.filter((p) => p.section === 'C'),
  };
}

async function loadItems(db, dealId) {
  const out = {};
  if (!dealId) return out;
  for (const r of await db.all('SELECT product_id, qty FROM deal_items WHERE deal_id = ?', dealId)) out[r.product_id] = r.qty;
  return out;
}

function defaultItems(cat) {
  const out = {};
  for (const [re, qty] of FOC_DEFAULTS) {
    const p = cat.foc.find((x) => re.test(x.name));
    if (p) out[p.id] = qty;
  }
  return out;
}

// Form: checkbox `pick` (product ids) + `qty_<id>`.
function itemsFromBody(body) {
  const out = {};
  for (const id of list(body.pick)) {
    const pid = parseInt(id, 10);
    if (Number.isFinite(pid)) out[pid] = Math.max(0, num(body['qty_' + pid], 0));
  }
  return out;
}

async function saveItems(db, dealId, items) {
  const valid = new Set((await db.all('SELECT id FROM products')).map((p) => p.id));
  await db.run('DELETE FROM deal_items WHERE deal_id = ?', dealId);
  for (const [pid, qty] of Object.entries(items)) {
    if (valid.has(Number(pid))) await db.run('INSERT INTO deal_items (deal_id, product_id, qty) VALUES (?, ?, ?)', dealId, Number(pid), qty);
  }
}

// Ticked items with their products, in catalogue order.
async function itemRows(db, dealId) {
  return db.all(`SELECT p.*, di.qty FROM deal_items di JOIN products p ON p.id = di.product_id
    WHERE di.deal_id = ? ORDER BY p.section, p.sort, p.id`, dealId);
}

// Keep the old one-word preference in step, for lists and the quote fallback.
function durianPref(cat, items) {
  const groups = new Set(cat.durian.filter((p) => items[p.id] !== undefined).map((p) => p.cost_group));
  if (!groups.size) return null;
  if (groups.size > 1) return 'Mix';
  return { MK: 'Musang King', BT: 'Black Thorn', BRANDED: '名种' }[[...groups][0]] || 'Mix';
}

// Durian, fruit or a service ticked: the customer has told us what they want.
function hasFoodOrService(cat, items) {
  return [...cat.durian, ...cat.fruit, ...cat.service].some((p) => items[p.id] !== undefined);
}

module.exports = { hasFoodOrService, DURIAN_ALLOWED, catalogue, loadItems, defaultItems, itemsFromBody, saveItems, itemRows, durianPref };
