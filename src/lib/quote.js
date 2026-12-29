'use strict';
const { round2, amountInWords } = require('./money');
const dates = require('./dates');

// QT + YYYYMMDD + running number for that day, e.g. QT202612281, QT202612282 ... QT2026122810.
async function nextQuoteNumber(db, date) {
  const prefix = 'QT' + date.slice(0, 4) + date.slice(5, 7) + date.slice(8, 10);
  const rows = await db.all(`SELECT number FROM quotations WHERE number LIKE ?`, prefix + '%');
  // Numbers are compared as numbers (10 comes after 9), not as text.
  let seq = 1;
  for (const r of rows) {
    const m = r.number.slice(prefix.length).match(/^(\d+)/);
    if (m) seq = Math.max(seq, Number(m[1]) + 1);
  }
  return prefix + seq;
}

function displayNumber(q) {
  return q.version > 1 ? `${q.number}-V${q.version}` : q.number;
}

// Totals for a list of items {qty, unit_price, unit_cost}. Section C (complimentary) is shown but usually RM0.
function computeTotals(items, discount = 0) {
  let subtotal = 0;
  let totalCost = 0;
  const sections = { A: 0, B: 0, C: 0 };
  for (const it of items) {
    const amount = round2((Number(it.qty) || 0) * (Number(it.unit_price) || 0));
    it.amount = amount;
    subtotal += amount;
    sections[it.section] = round2((sections[it.section] || 0) + amount);
    if (it.unit_cost != null && it.unit_cost !== '') totalCost += (Number(it.qty) || 0) * Number(it.unit_cost);
  }
  subtotal = round2(subtotal);
  const total = round2(subtotal - (Number(discount) || 0));
  totalCost = round2(totalCost);
  return {
    subtotal, total, totalCost, sections,
    margin: round2(total - totalCost),
    marginPct: total > 0 ? Math.round(((total - totalCost) / total) * 1000) / 10 : 0,
    words: amountInWords(total),
  };
}

// Reference only: the price that gives the target gross margin on the cost, rounded up to whole ringgit.
// Quotations start from the price in the products table (Jimmy, 2026-12-29).
function suggestedPrice(cost, marginPct) {
  const c = Number(cost);
  const m = Number(marginPct);
  if (!c || !(m < 100)) return null;
  return Math.ceil(c / (1 - m / 100));
}

// Gross margin in % of a selling price, one decimal; null when the price or the cost is missing.
function marginOf(price, cost) {
  if (!(price > 0) || cost == null || cost === '') return null;
  return Math.round((price - cost) / price * 1000) / 10;
}

// True when a durian price no longer reaches the target margin of its variety.
function belowTarget(settings, group, price, cost) {
  const target = Number(settings['margin_' + group]);
  return !!group && marginOf(price, cost) != null && (price - cost) / price * 100 < target - 1e-9;
}

// Latest wholesale cost per kg on or before the date for each cost group.
async function costsOn(db, date) {
  const out = {};
  const rows = await db.all(`SELECT cost_group, cost_per_kg, date FROM daily_costs d1
    WHERE date = (SELECT MAX(date) FROM daily_costs d2 WHERE d2.cost_group = d1.cost_group AND d2.date <= ?)`, date);
  for (const r of rows) out[r.cost_group] = { cost: r.cost_per_kg, date: r.date };
  return out;
}

// Durian grades. Each grade has its own cost per kg; the customer pays one price for the variety.
// A mix says how much of each grade goes in: "B:10,C:60,CC:30". The numbers are shares, so kg works as well as %.
const GRADES = ['A', 'B', 'C', 'CC'];

function parseMix(text) {
  const mix = {};
  for (const part of String(text || '').split(',')) {
    const [g, v] = part.split(':');
    const n = Number(v);
    if (GRADES.includes(g) && Number.isFinite(n) && n > 0) mix[g] = n;
  }
  return mix;
}

function formatMix(mix) {
  return GRADES.filter((g) => mix[g] > 0).map((g) => `${g}:${mix[g]}`).join(',');
}

// Average cost per kg of a mix; null when the mix is empty or one of its grades has no cost.
function mixCost(costs, mix) {
  const used = GRADES.filter((g) => mix[g] > 0);
  if (!costs || !used.length || used.some((g) => costs[g] == null)) return null;
  const total = used.reduce((s, g) => s + mix[g], 0);
  return round2(used.reduce((s, g) => s + mix[g] * costs[g], 0) / total);
}

// Grade costs behind the daily cost in use on a date: { MK: { B: 40, C: 32, CC: 28 }, ... }.
async function gradeCostsOn(db, date) {
  const out = {};
  const rows = await db.all(`SELECT g.cost_group, g.grade, g.cost_per_kg FROM daily_grade_costs g
    WHERE g.date = (SELECT MAX(date) FROM daily_costs d WHERE d.cost_group = g.cost_group AND d.date <= ?)`, date);
  for (const r of rows) (out[r.cost_group] = out[r.cost_group] || {})[r.grade] = r.cost_per_kg;
  return out;
}

const same = (a, b) => String(a || '').trim().toLowerCase() === String(b || '').trim().toLowerCase();

// Each active supplier's latest price of a product: { productId: [{ supplier_id, supplier, cost, unit, usable }] }.
// cost null = "market price"; usable = the price is there and in the product's own unit.
async function supplierOptions(db, products) {
  const rows = await db.all(`SELECT sp.*, s.name supplier FROM supplier_prices sp JOIN suppliers s ON s.id = sp.supplier_id AND s.active = 1
    WHERE sp.effective_date <= ? ORDER BY sp.effective_date DESC, sp.id DESC`, dates.today());
  const out = {};
  for (const p of products) {
    const seen = new Set();
    out[p.id] = [];
    for (const r of rows) {
      if (seen.has(r.supplier_id) || !(r.product_id ? r.product_id === p.id : same(r.item, p.name))) continue;
      seen.add(r.supplier_id);
      out[p.id].push({ supplier_id: r.supplier_id, supplier: r.supplier, cost: r.cost, unit: r.unit, usable: r.cost != null && (!r.unit || same(r.unit, p.unit)) });
    }
    out[p.id].sort((a, b) => a.supplier.localeCompare(b.supplier));
  }
  return out;
}

// The one cost of every product: durian = the daily cost; others = the chosen supplier's latest price, else the fixed cost.
async function productCosts(db, products, date) {
  const daily = await costsOn(db, date);
  const options = await supplierOptions(db, products.filter((p) => p.supplier_id && !p.cost_group));
  const out = {};
  for (const p of products) {
    if (p.cost_group) out[p.id] = daily[p.cost_group] ? daily[p.cost_group].cost : null;
    else {
      const o = (options[p.id] || []).find((x) => x.supplier_id === p.supplier_id && x.usable);
      out[p.id] = o ? o.cost : p.cost;
    }
  }
  return out;
}

// The usual mix a new durian line starts with (only when grade costs are recorded).
const usualMix = (settings, grades, group) => (group && grades[group] ? formatMix(parseMix(settings['grade_mix_' + group])) || null : null);

function transportSuggestion(settings, foodAndServicesTotal) {
  const threshold = Number(settings.transport_threshold) || 20000;
  if (foodAndServicesTotal > threshold) {
    return {
      name: 'Transport & Workmanship',
      amount: Number(settings.transport_fee_large_min) || 500,
      hint: `总价超过 RM${threshold.toLocaleString()}：建议 RM${settings.transport_fee_large_min}–${settings.transport_fee_large_max}`,
    };
  }
  return {
    name: 'Transport',
    amount: Number(settings.transport_fee_small) || 150,
    hint: `总价 RM${threshold.toLocaleString()} 以下：默认 RM${settings.transport_fee_small}`,
  };
}

function suggestedKg(settings, pax) {
  return round2((Number(pax) || 0) * (Number(settings.default_kg_per_pax) || 2));
}

function validUntil(settings, quoteDate) {
  return dates.addDays(quoteDate, Number(settings.quote_valid_days) || 5);
}

function renderTerms(settings) {
  return String(settings.terms || '')
    .replace(/\{valid_days\}/g, settings.quote_valid_days)
    .replace(/\{deposit_pct\}/g, settings.deposit_percent)
    .replace(/\{balance_pct\}/g, 100 - (Number(settings.deposit_percent) || 0))
    .replace(/\{balance_days\}/g, settings.balance_working_days);
}

// Build the starting lines for a template. Durian kg follows pax x default kg/pax, split per the customer's preference.
// `picked`: the enquiry checklist ({ product_id, qty }). When the enquiry has one, each ticked
// product becomes a line, in that order; otherwise the template's defaults are used.
async function templateItems(db, settings, template, { pax, durianPref, date, picked = [] }) {
  if (template === 'blank') return [];
  const products = await db.all('SELECT * FROM products WHERE active = 1 ORDER BY section, sort');
  const byName = (re) => products.find((p) => re.test(p.name));
  const costs = await productCosts(db, products, date);
  const grades = await gradeCostsOn(db, date);
  const kg = suggestedKg(settings, pax || 0);
  const items = [];
  const push = (p, qty, overrides = {}) => {
    if (!p) return;
    const cost = costs[p.id];
    items.push({
      section: p.section, product_id: p.id, description: p.name, details: p.details || null, qty, unit: p.unit,
      unit_price: p.price, unit_cost: cost, cost_group: p.cost_group, grade_mix: usualMix(settings, grades, p.cost_group), ...overrides,
    });
  };

  if (picked.length) {
    const byId = new Map(products.map((p) => [p.id, p]));
    for (const it of picked) push(byId.get(it.product_id), it.qty);
    return items;
  }

  const mk = byName(/Musang King/);
  const bt = byName(/Black Thorn/);
  const branded = products.filter((p) => p.cost_group === 'BRANDED');
  const pref = durianPref || 'Mix';
  if (pref === 'Musang King') push(mk, kg);
  else if (pref === 'Black Thorn') push(bt, kg);
  else if (pref === '名种') branded.slice(0, 2).forEach((p) => push(p, round2(kg / 2)));
  else {
    push(mk, round2(kg * 0.5));
    push(bt, round2(kg * 0.25));
    push(branded[0], round2(kg * 0.25));
  }
  if (template === 'prestige') {
    push(byName(/Mangosteen/), Math.ceil((pax || 0) * 0.2));
    push(byName(/Coconut/), pax || 0);
    push(byName(/Cendol/), pax || 0);
  } else if (template === 'classic') {
    push(byName(/Coconut/), pax || 0);
  }

  if (template !== 'instore') {
    push(byName(/Lumpsum/), 1);
  }
  push(byName(/^Mineral Water/), pax || 0);
  push(byName(/^Takeaway Box/), Math.min(50, Math.max(30, Math.ceil((pax || 0) / 2))));
  return items;
}

module.exports = {
  nextQuoteNumber, displayNumber, computeTotals, suggestedPrice, marginOf, belowTarget, costsOn, transportSuggestion,
  suggestedKg, validUntil, renderTerms, templateItems,
  GRADES, parseMix, formatMix, mixCost, gradeCostsOn, supplierOptions, productCosts, usualMix,
};
