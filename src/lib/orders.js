'use strict';
// Event orders: each quote line of an event goes to the supplier of its category (the category's
// default supplier unless someone picked another one for this event). Lines are read from the
// accepted quote every time, so a changed quote changes the orders too.
const C = require('./constants');
const dates = require('./dates');
const { waPhone } = require('../util');

const CAT_KEYS = C.SUPPLIER_CATS.map((c) => c.key);
const STATUSES = ['none', 'ordered', 'delivered'];

// Which supplier category a quote line belongs to; null = our own staff / stock (manpower, utensils...).
function supplierCat(it) {
  const name = String(it.description || it.name || '');
  const cat = it.category || '';
  if (it.cost_group || cat === 'durian') return 'durian';
  if (/coconut|kelapa/i.test(name)) return 'coconut';
  if (cat === 'fruit') return 'fruit';
  if (cat === 'dessert' || /cendol|mochi|pancake/i.test(name)) return 'dessert';
  if (/canopy/i.test(name)) return 'canopy';
  if (/air cooler/i.test(name)) return 'aircooler';
  if (/table/i.test(name)) return 'tables';
  if (/transport|lorry/i.test(name)) return 'transport';
  if (/video|photo/i.test(name) && it.section !== 'C') return 'photo';
  if (/genset/i.test(name)) return 'other';
  return null;
}

const hasCat = (s, cat) => String(s.categories || '').split(',').includes(cat);
const isDefault = (s, cat) => String(s.default_for || '').split(',').includes(cat);

// Latest cost of a supplier for a quote line: matched by product, else by item name.
function costFor(prices, it) {
  const hit = prices.find((p) => it.product_id && p.product_id === it.product_id)
    || prices.find((p) => p.item.toLowerCase() === String(it.description || '').toLowerCase());
  return hit ? hit.cost : null;
}

function qtyText(q) {
  return Number.isInteger(q) ? String(q) : String(Math.round(q * 100) / 100);
}

// The ready-to-send WhatsApp text. t = the page's translate function, so the message follows the UI language.
function orderText(t, sup, lines, e) {
  const when = dates.display(e.event_date) + (e.assemble_time ? ' ' + t('{x} 之前', { x: e.assemble_time }) : '');
  const place = [e.venue, e.venue_address].filter(Boolean).join(', ');
  return [
    t('Hi {name}，Dury Dury 订货：', { name: sup.contact || sup.name }),
    ...lines.map((l) => `${l.description} × ${qtyText(l.qty)} ${l.unit || ''}`.trim()),
    place ? t('送到：{x}', { x: place }) : null,
    t('日期：{x}', { x: when }),
    t('谢谢！'),
  ].filter(Boolean).join('\n');
}

async function eventOrders(db, e, t = (s, v) => s.replace(/\{(\w+)\}/g, (_, k) => (v && v[k] != null ? v[k] : ''))) {
  if (!e.quotation_id) return [];
  const items = await db.all(`SELECT qi.*, p.category FROM quotation_items qi LEFT JOIN products p ON p.id = qi.product_id
    WHERE qi.quotation_id = ? AND qi.qty > 0 ORDER BY qi.section, qi.sort`, e.quotation_id);
  const suppliers = await db.all('SELECT * FROM suppliers WHERE active = 1 ORDER BY name COLLATE NOCASE');
  const saved = Object.fromEntries((await db.all('SELECT * FROM event_orders WHERE event_id = ?', e.id)).map((o) => [o.cat, o]));
  const groups = new Map();
  for (const it of items) {
    const cat = supplierCat(it);
    if (!cat) continue;
    if (!groups.has(cat)) groups.set(cat, []);
    groups.get(cat).push(it);
  }
  const out = [];
  for (const cat of CAT_KEYS.filter((k) => groups.has(k))) {
    const o = saved[cat] || { status: 'none' };
    const choices = suppliers.filter((s) => hasCat(s, cat));
    const sup = (o.supplier_id && suppliers.find((s) => s.id === o.supplier_id)) || choices.find((s) => isDefault(s, cat)) || null;
    const prices = sup ? await db.all(`SELECT * FROM supplier_prices x WHERE supplier_id = ? AND id = (SELECT y.id FROM supplier_prices y
      WHERE y.supplier_id = x.supplier_id AND y.item = x.item ORDER BY y.effective_date DESC, y.id DESC LIMIT 1)`, sup.id) : [];
    const lines = groups.get(cat).map((it) => {
      const cost = sup ? costFor(prices, it) : null;
      return { description: it.description, qty: it.qty, unit: it.unit, cost, amount: cost == null ? null : Math.round(cost * it.qty * 100) / 100 };
    });
    const known = lines.filter((l) => l.amount != null);
    const label = (C.SUPPLIER_CATS.find((c) => c.key === cat) || {}).label;
    const text = sup ? orderText(t, sup, lines, e) : '';
    const phone = sup && waPhone(sup.phone);
    out.push({
      cat, label, sup, choices, status: STATUSES.includes(o.status) ? o.status : 'none', ordered_at: o.ordered_at, delivered_at: o.delivered_at,
      lines, cost: known.reduce((s, l) => s + l.amount, 0), costUnknown: known.length < lines.length, text,
      wa: phone ? `https://wa.me/${phone}?text=${encodeURIComponent(text)}` : null,
      leadDays: sup && sup.lead_days != null ? sup.lead_days : null,
    });
  }
  return out;
}

async function setOrder(db, eventId, cat, fields) {
  const cur = await db.get('SELECT * FROM event_orders WHERE event_id = ? AND cat = ?', eventId, cat);
  const row = { supplier_id: null, status: 'none', ordered_at: null, delivered_at: null, ...(cur || {}), ...fields };
  if (row.status === 'none') { row.ordered_at = null; row.delivered_at = null; }
  if (row.status === 'ordered') { row.ordered_at = row.ordered_at || dates.today(); row.delivered_at = null; }
  if (row.status === 'delivered') { row.ordered_at = row.ordered_at || dates.today(); row.delivered_at = row.delivered_at || dates.today(); }
  await db.run(`INSERT INTO event_orders (event_id, cat, supplier_id, status, ordered_at, delivered_at) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(event_id, cat) DO UPDATE SET supplier_id = excluded.supplier_id, status = excluded.status,
      ordered_at = excluded.ordered_at, delivered_at = excluded.delivered_at`, eventId, cat, row.supplier_id, row.status, row.ordered_at, row.delivered_at);
}

// Orders still not placed for upcoming events, due when the event is within the supplier's lead time (at least 2 days).
async function dueOrders(db, today = dates.today()) {
  const events = await db.all(`SELECT e.*, d.title, d.venue_address FROM events e JOIN deals d ON d.id = e.deal_id
    WHERE e.status NOT IN ('done','cancelled') AND e.event_date >= ? AND e.event_date <= ? AND e.quotation_id IS NOT NULL ORDER BY e.event_date`,
  today, dates.addDays(today, 30));
  const due = [];
  for (const e of events) {
    for (const o of await eventOrders(db, e)) {
      if (o.status !== 'none') continue;
      const lead = Math.max(2, o.leadDays || 0);
      if (dates.addDays(e.event_date, -lead) <= today) due.push({ event: e, order: o });
    }
  }
  return due;
}

module.exports = { supplierCat, eventOrders, setOrder, dueOrders, orderText, STATUSES };
