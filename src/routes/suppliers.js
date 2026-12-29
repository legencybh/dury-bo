'use strict';
// Suppliers: list with category filter, supplier details, add/edit form and cost price list.
// Cost prices and bank details: only Owners see them (see_cost), only the Super Owner changes them (money_edit).
const express = require('express');
const { requirePerm, can } = require('../app');
const { str, int, num, list, waPhone } = require('../util');
const C = require('../lib/constants');
const dates = require('../lib/dates');

const router = express.Router();
const PAGE_SIZE = 10;
const CAT_KEYS = C.SUPPLIER_CATS.map((c) => c.key);
const splitCats = (s) => String(s || '').split(',').filter((k) => CAT_KEYS.includes(k));

// Latest price per item for each supplier (older rows are history).
async function currentPrices(db, supplierId) {
  return db.all(`SELECT sp.*, p.price sell, p.name product FROM supplier_prices sp LEFT JOIN products p ON p.id = sp.product_id
    WHERE sp.supplier_id = ? AND sp.id = (SELECT x.id FROM supplier_prices x WHERE x.supplier_id = sp.supplier_id AND x.item = sp.item
      ORDER BY x.effective_date DESC, x.id DESC LIMIT 1) ORDER BY sp.item`, supplierId);
}

function priceSummary(prices) {
  const withCost = prices.filter((p) => p.cost != null);
  if (!withCost.length) return '';
  if (withCost.length === 1) return `RM ${withCost[0].cost.toFixed(2)} / ${withCost[0].unit || '-'}`;
  const lo = Math.min(...withCost.map((p) => p.cost)), hi = Math.max(...withCost.map((p) => p.cost));
  return lo === hi ? `RM ${lo.toFixed(2)}` : `RM ${lo.toFixed(2)} – ${hi.toFixed(2)}`;
}

router.get('/suppliers', async (req, res) => {
  const db = req.db;
  const q = str(req.query.q) || '';
  const cat = CAT_KEYS.includes(req.query.cat) ? req.query.cat : '';
  const where = ['s.active = 1'];
  const args = [];
  if (q) {
    where.push(`(s.name LIKE ? OR s.contact LIKE ? OR s.phone LIKE ? OR s.supplies LIKE ? OR s.area LIKE ?)`);
    args.push(...Array(5).fill(`%${q}%`));
  }
  if (cat) { where.push(`(',' || s.categories || ',') LIKE ?`); args.push(`%,${cat},%`); }
  const total = (await db.get(`SELECT COUNT(*) n FROM suppliers s WHERE ${where.join(' AND ')}`, ...args)).n;
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const page = Math.min(Math.max(1, int(req.query.page) || 1), pages);
  const rows = await db.all(`SELECT s.* FROM suppliers s WHERE ${where.join(' AND ')} ORDER BY s.default_for = '', s.name COLLATE NOCASE
    LIMIT ? OFFSET ?`, ...args, PAGE_SIZE, (page - 1) * PAGE_SIZE);
  const seeCost = can(req.user, 'see_cost');
  for (const r of rows) {
    r.cats = splitCats(r.categories);
    r.defaults = splitCats(r.default_for);
    if (seeCost) r.price = priceSummary(await currentPrices(db, r.id));
  }
  const all = await db.all('SELECT categories FROM suppliers WHERE active = 1');
  const counts = Object.fromEntries(CAT_KEYS.map((k) => [k, all.filter((s) => splitCats(s.categories).includes(k)).length]));
  res.render('suppliers', { title: '供应商', rows, q, cat, page, pages, total, all: all.length, counts, seeCost });
});

function blank() {
  return { categories: '', default_for: '', lead_days: '' };
}

router.get('/suppliers/new', requirePerm('supplier_edit'), (req, res) => {
  res.render('supplier_form', { title: '添加供应商', s: blank() });
});

function formData(req) {
  const b = req.body;
  const cats = list(b.categories).filter((k) => CAT_KEYS.includes(k));
  const f = {
    name: str(b.name), categories: cats.join(','), default_for: b.is_default ? cats.join(',') : '',
    contact: str(b.contact), phone: str(b.phone), area: str(b.area), supplies: str(b.supplies),
    lead_days: int(b.lead_days), min_order: str(b.min_order), payment_terms: str(b.payment_terms), notes: str(b.notes),
  };
  return f;
}

// One default supplier per category: taking a category away from the others.
async function claimDefaults(db, id, cats) {
  if (!cats.length) return;
  for (const o of await db.all(`SELECT id, default_for FROM suppliers WHERE id != ? AND default_for != ''`, id)) {
    const left = splitCats(o.default_for).filter((k) => !cats.includes(k));
    await db.run('UPDATE suppliers SET default_for = ? WHERE id = ?', left.join(','), o.id);
  }
}

router.post('/suppliers', requirePerm('supplier_edit'), async (req, res) => {
  const f = formData(req);
  if (!f.name) { req.flash('error', '请填供应商名字。'); return res.redirect('/suppliers/new'); }
  const bank = can(req.user, 'money_edit') ? str(req.body.bank) : null;
  const info = await req.db.run(`INSERT INTO suppliers (name, categories, default_for, contact, phone, area, supplies, lead_days, min_order, payment_terms, bank, notes)
    VALUES (@name, @categories, @default_for, @contact, @phone, @area, @supplies, @lead_days, @min_order, @payment_terms, @bank, @notes)`, { ...f, bank });
  const id = Number(info.lastInsertRowid);
  await claimDefaults(req.db, id, splitCats(f.default_for));
  req.flash('ok', '供应商已保存。');
  res.redirect('/suppliers/' + id);
});

async function load(req, res) {
  const s = await req.db.get('SELECT * FROM suppliers WHERE id = ? AND active = 1', req.params.id);
  if (!s) { res.status(404).render('message', { title: '找不到', message: '没有这个供应商。' }); return null; }
  s.cats = splitCats(s.categories);
  s.defaults = splitCats(s.default_for);
  return s;
}

// Removing a supplier hides it (price history and later orders keep their link).
router.post('/suppliers/delete', requirePerm('supplier_edit'), async (req, res) => {
  const ids = list(req.body.ids).map(Number).filter(Boolean);
  for (const id of ids) await req.db.run(`UPDATE suppliers SET active = 0, default_for = '' WHERE id = ?`, id);
  if (ids.length) req.flash('ok', req.t('已删除 {n} 个供应商。', { n: ids.length }));
  res.redirect(str(req.body.back) && str(req.body.back).startsWith('/suppliers') ? str(req.body.back) : '/suppliers');
});

router.get('/suppliers/:id', async (req, res) => {
  const s = await load(req, res); if (!s) return;
  const seeCost = can(req.user, 'see_cost');
  const prices = seeCost ? await currentPrices(req.db, s.id) : [];
  const history = seeCost ? await req.db.all('SELECT * FROM supplier_prices WHERE supplier_id = ? ORDER BY effective_date DESC, id DESC', s.id) : [];
  const products = seeCost ? await req.db.all('SELECT id, name, unit, price FROM products WHERE active = 1 ORDER BY section, sort, id') : [];
  const wa = waPhone(s.phone);
  res.render('supplier', { title: s.name, s, seeCost, prices, history, products, wa, today: dates.today() });
});

router.get('/suppliers/:id/edit', requirePerm('supplier_edit'), async (req, res) => {
  const s = await load(req, res); if (!s) return;
  res.render('supplier_form', { title: '编辑供应商', s });
});

router.post('/suppliers/:id', requirePerm('supplier_edit'), async (req, res) => {
  const s = await load(req, res); if (!s) return;
  const f = formData(req);
  if (!f.name) f.name = s.name;
  // Only the Super Owner changes bank details (Owners see them).
  const bank = can(req.user, 'money_edit') ? str(req.body.bank) : s.bank;
  await req.db.run(`UPDATE suppliers SET name=@name, categories=@categories, default_for=@default_for, contact=@contact, phone=@phone, area=@area,
    supplies=@supplies, lead_days=@lead_days, min_order=@min_order, payment_terms=@payment_terms, bank=@bank, notes=@notes WHERE id=@id`, { ...f, bank, id: s.id });
  await claimDefaults(req.db, s.id, splitCats(f.default_for));
  req.flash('ok', '供应商已保存。');
  res.redirect('/suppliers/' + s.id);
});

router.post('/suppliers/:id/prices', requirePerm('money_edit'), async (req, res) => {
  const s = await load(req, res); if (!s) return;
  const product = int(req.body.product_id) ? await req.db.get('SELECT id, name, unit FROM products WHERE id = ?', int(req.body.product_id)) : null;
  const item = str(req.body.item) || (product && product.name);
  if (!item) { req.flash('error', '请选产品或填品名。'); return res.redirect(`/suppliers/${s.id}#prices`); }
  await req.db.run('INSERT INTO supplier_prices (supplier_id, product_id, item, unit, cost, effective_date) VALUES (?, ?, ?, ?, ?, ?)',
    s.id, product ? product.id : null, item, str(req.body.unit) || (product && product.unit) || null, num(req.body.cost),
    dates.isValidDate(req.body.effective_date) ? req.body.effective_date : dates.today());
  res.redirect(`/suppliers/${s.id}#prices`);
});

router.post('/suppliers/:id/prices/:pid/delete', requirePerm('money_edit'), async (req, res) => {
  await req.db.run('DELETE FROM supplier_prices WHERE id = ? AND supplier_id = ?', req.params.pid, req.params.id);
  res.redirect(`/suppliers/${req.params.id}#prices`);
});

module.exports = router;
