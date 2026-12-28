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

// Selling price that gives the target gross margin on the cost, rounded up to whole ringgit.
function suggestedPrice(cost, marginPct) {
  const c = Number(cost);
  const m = Number(marginPct);
  if (!c || !(m < 100)) return null;
  return Math.ceil(c / (1 - m / 100));
}

// Latest wholesale cost per kg on or before the date for each cost group.
async function costsOn(db, date) {
  const out = {};
  const rows = await db.all(`SELECT cost_group, cost_per_kg, date FROM daily_costs d1
    WHERE date = (SELECT MAX(date) FROM daily_costs d2 WHERE d2.cost_group = d1.cost_group AND d2.date <= ?)`, date);
  for (const r of rows) out[r.cost_group] = { cost: r.cost_per_kg, date: r.date };
  return out;
}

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
  const costs = await costsOn(db, date);
  const kg = suggestedKg(settings, pax || 0);
  const items = [];
  const push = (p, qty, overrides = {}) => {
    if (!p) return;
    const cost = p.cost_group ? (costs[p.cost_group] ? costs[p.cost_group].cost : null) : p.cost;
    // Durian: start from today's suggested price (wholesale cost + target margin) when a cost is recorded.
    const suggested = p.cost_group && cost ? suggestedPrice(cost, settings['margin_' + p.cost_group]) : null;
    items.push({
      section: p.section, product_id: p.id, description: p.name, details: p.details || null, qty, unit: p.unit,
      unit_price: suggested || p.price, unit_cost: cost, cost_group: p.cost_group, ...overrides,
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
  nextQuoteNumber, displayNumber, computeTotals, suggestedPrice, costsOn, transportSuggestion,
  suggestedKg, validUntil, renderTerms, templateItems,
};
