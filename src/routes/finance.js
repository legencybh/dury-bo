'use strict';
const express = require('express');
const crypto = require('crypto');
const { requirePerm, can } = require('../app');
const { str, num, int, waPhone } = require('../util');
const { round2, fmt } = require('../lib/money');
const { shareToken, sharePath } = require('./quotes');
const dates = require('../lib/dates');
const Q = require('../lib/quote');
const C = require('../lib/constants');
const { logActivity, refreshPaid, paymentRows, dealPayments, voidInvoice } = require('../services');

const router = express.Router();

// ---- Invoices & Payments: every deposit and balance, its invoice (issued by acc outside the BO) and its payment. ----
const PAGE_SIZE = 10;
const TABS = {
  all: () => true,
  n: (r) => r.step === 'n',
  w: (r) => r.step === 'w',
  pay: (r) => !r.paid && (r.step === 'i' || r.step === 's'),
  due: (r) => !r.paid,
  o: (r) => r.overdue,
  p: (r) => r.paid,
};
// Money still to come in for the "still to collect", "overdue" and "waiting for payment" lists; the invoice amount for the others.
const tabSum = (rows, tab) => round2(rows.reduce((s, r) => s + (['due', 'o', 'pay'].includes(tab) ? r.owe : r.amount_due), 0));
const KIND = { deposit: '订金', balance: '尾款', other: '其他' };
const KIND_EN = { deposit: 'Deposit', balance: 'Balance', other: 'Other', full: 'Full amount' };
const METHODS = ['银行转账', '现金', '支票', '信用卡', 'E-wallet', '其他'];
const METHOD_EN = { 银行转账: 'Bank Transfer', 现金: 'Cash', 支票: 'Cheque', 信用卡: 'Credit Card', 其他: 'Other' };

const tabOf = (v) => (Object.prototype.hasOwnProperty.call(TABS, v) ? v : 'all');
function listUrl(b, extra) {
  const q = new URLSearchParams({ tab: tabOf(b.tab), ...(int(b.page) > 1 ? { page: String(int(b.page)) } : {}), ...extra });
  return '/payments?' + q;
}
const openRow = async (req, res, next) => {
  req.row = (await paymentRows(req.db, 'p.id = ?', int(req.params.id)))[0];
  if (!req.row) return res.status(404).render('message', { title: '找不到', message: '没有这笔收款。' });
  next();
};

// What can go on one invoice, starting from this payment: itself, the deal's other payments without an invoice,
// or deposit + balance together.
async function invoiceChoices(db, row) {
  const free = (await dealPayments(db, row.deal_id)).filter((r) => r.step === 'n');
  const out = free.map((r) => ({ key: String(r.id), kind: r.kind, ids: [r.id], amount: r.amount_due, due: r.due_date }));
  const both = ['deposit', 'balance'].map((k) => free.filter((r) => r.kind === k));
  const all = await dealPayments(db, row.deal_id);
  if (both.every((x) => x.length === 1) && all.filter((r) => r.kind !== 'other').length === 2) {
    out.push({ key: 'full', kind: 'full', ids: both.map((x) => x[0].id), amount: round2(both[0][0].amount_due + both[1][0].amount_due), due: both[0][0].due_date });
  }
  return out;
}
const pickChoice = (choices, row, scope) => choices.find((c) => c.key === String(scope)) || choices.find((c) => c.key === String(row.id));

async function invoiceInfo(db, row) {
  const deal = await db.get(`SELECT d.*, c.name company, c.address, k.name contact, k.salutation, k.phone FROM deals d
    LEFT JOIN companies c ON c.id = d.company_id LEFT JOIN contacts k ON k.id = d.contact_id WHERE d.id = ?`, row.deal_id);
  const quote = await db.get(`SELECT * FROM quotations WHERE deal_id = ? AND status = 'accepted' ORDER BY id DESC LIMIT 1`, row.deal_id);
  return { deal, quote, who: [deal.salutation, deal.contact].filter(Boolean).join(' ') };
}
const RM = (n) => 'RM ' + fmt(n);
const enDate = (d) => (d ? dates.display(d) : '');
function part(kind, amount, quote) {
  if (kind === 'full') return 'Full amount';
  const pct = quote && quote.total ? round2(amount / quote.total * 100) : 0;
  return KIND_EN[kind] + (kind !== 'other' && pct && Number.isInteger(pct) && pct < 100 ? ` ${pct}%` : '');
}

// Messages are in English, like the quotation. A person reads them and presses send in WhatsApp.
function requestText({ deal, quote, who }, c, link) {
  return ['Hi, please issue invoice:', '',
    quote && `Quotation: ${Q.displayNumber(quote)}`,
    `Bill to: ${deal.company || deal.contact || deal.title}`,
    deal.address && `Address: ${deal.address.replace(/\s*\n\s*/g, ' ')}`,
    who && `Attn: ${who}${deal.phone ? ` (${deal.phone})` : ''}`,
    'For: ' + ['Durian buffet', enDate(deal.event_date), deal.pax && `${deal.pax} pax`].filter(Boolean).join(', '),
    `Invoice amount: ${RM(c.amount)} (${part(c.kind, c.amount, quote)}${quote && c.kind !== 'full' && c.kind !== 'other' ? ' of ' + RM(quote.total) : ''})`,
    c.due && `Due date: ${enDate(c.due)}`,
    link && '\nQuotation PDF: ' + link,
  ].filter((x) => x || x === '').join('\n');
}
function customerText({ deal, quote, who }, row, link) {
  return [`Hi ${who || 'there'}, here is invoice ${row.invoice_no} for your durian buffet${deal.event_date ? ' on ' + enDate(deal.event_date) : ''}:`,
    link,
    `Amount: ${RM(row.invoice_amount)} (${part(row.invoice_scope, row.invoice_amount, quote)}).${row.due_date && row.due_date >= dates.today() && row.invoice_scope !== 'full' ? ` Please pay by ${enDate(row.due_date)}.` : ''}`,
    'Please send us the payment slip after payment. Thank you!'].filter(Boolean).join('\n');
}
// {amount} {date} {how} {left} are filled in by public/payments.js while the form is typed.
function paidText({ deal, quote }, row) {
  return ['Payment received:', '',
    `Customer: ${deal.company || deal.contact || deal.title}`,
    `Invoice: ${row.invoice_no || 'not issued yet'} (${[quote && Q.displayNumber(quote), part(row.kind, row.amount_due, quote)].filter(Boolean).join(', ')})`,
    'Amount: RM {amount}', 'Date: {date}{how}', 'Still to pay for this event: RM {left}'].join('\n');
}

const siteUrl = (req, p) => `${req.protocol}://${req.get('host')}${p}`;
const invoicePath = (r) => `/i/${String(r.invoice_no || r.number).replace(/[^\w.-]+/g, '_')}-${r.invoice_token || r.share_token}`;
const waLink = (text, phone) => `https://wa.me/${phone || ''}?text=${encodeURIComponent(text)}`;

// A file sent with a form as a data: URL. Its type is read from its first bytes, not from its name.
const MAX_FILE = 5 * 1024 * 1024;
function readFile(b) {
  const m = /^data:[^,]*;base64,([A-Za-z0-9+/=\s]+)$/.exec(String(b.file_data || ''));
  if (!m) return null;
  const buf = Buffer.from(m[1], 'base64');
  const mime = buf.subarray(0, 5).toString('latin1') === '%PDF-' ? 'application/pdf'
    : buf.subarray(0, 3).toString('hex') === 'ffd8ff' ? 'image/jpeg'
    : buf.subarray(0, 8).toString('hex') === '89504e470d0a1a0a' ? 'image/png' : null;
  if (!mime) throw new Error('文件只能是 PDF、JPG 或 PNG。');
  if (buf.length > MAX_FILE) throw new Error('文件太大，最多 5 MB。');
  return { name: (str(b.file_name) || 'file').slice(0, 120), mime, size: buf.length, data: buf.toString('base64') };
}
const saveFile = (db, f, owner) => db.run('INSERT INTO files (invoice_id, payment_id, name, mime, size, data) VALUES (?, ?, ?, ?, ?, ?)',
  owner.invoice || null, owner.payment || null, f.name, f.mime, f.size, f.data);
function sendFile(res, f) {
  const ext = { 'application/pdf': 'pdf', 'image/jpeg': 'jpg', 'image/png': 'png' }[f.mime];
  const name = f.name.replace(/\.\w+$/, '').replace(/[^\w.-]+/g, '_') || 'file';
  res.set({ 'Content-Type': f.mime, 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'private, no-store', 'Content-Disposition': `inline; filename="${name}.${ext}"` });
  res.send(Buffer.from(f.data, 'base64'));
}

router.get('/payments', async (req, res) => {
  const db = req.db;
  const tab = tabOf(req.query.tab);
  const rows = await paymentRows(db, `d.stage NOT IN ('cancelled','lost')`);
  // Unpaid first, the earliest due date on top; then the latest payments.
  rows.sort((a, b) => a.paid - b.paid || (a.paid ? String(b.paid_date || '').localeCompare(String(a.paid_date || '')) : String(a.due_date || '9').localeCompare(String(b.due_date || '9'))) || a.id - b.id);
  const stats = Object.fromEntries(Object.keys(TABS).map((k) => { const x = rows.filter(TABS[k]); return [k, { n: x.length, sum: tabSum(x, k) }]; }));
  const pages = Math.max(1, Math.ceil(stats[tab].n / PAGE_SIZE));
  const page = Math.min(pages, Math.max(1, int(req.query.page) || 1));

  // The step opened from a button: /payments?open=<payment>&step=request|number|send|paid
  let dlg = null;
  const row = req.query.open && can(req.user, 'payments') ? (await paymentRows(db, 'p.id = ?', int(req.query.open)))[0] : null;
  if (row) {
    const info = await invoiceInfo(db, row);
    const step = req.query.step;
    if (step === 'request' && row.step === 'n') {
      const choices = await invoiceChoices(db, row);
      const choice = pickChoice(choices, row, req.query.scope);
      let link = null;
      if (info.quote) { await shareToken(db, info.quote); link = siteUrl(req, sharePath(info.quote)); }
      dlg = { step, choices, choice, text: requestText(info, choice, link) };
    } else if (step === 'number') {
      const choices = row.step === 'n' ? await invoiceChoices(db, row) : [];
      dlg = { step, choices, choice: choices.length ? pickChoice(choices, row, req.query.scope) : null,
        file: row.invoice_file ? await db.get('SELECT id, name, size FROM files WHERE id = ?', row.invoice_file) : null };
    } else if (step === 'send' && row.invoice_no) {
      dlg = { step, phone: waPhone(info.deal.phone), text: customerText(info, row, row.invoice_file ? siteUrl(req, invoicePath(row)) : null) };
    } else if (step === 'paid' && !row.paid) {
      const left = (await dealPayments(db, row.deal_id)).reduce((s, r) => s + r.amount_due - r.amount_paid, 0);
      dlg = { step, tpl: paidText(info, row), left: round2(left), methods: METHODS.map((m) => [m, METHOD_EN[m] || m]) };
    }
    if (dlg) { dlg.row = row; dlg.who = row.company || info.who || row.title; }
  }
  res.render('payments', { title: '发票与付款', rows: rows.filter(TABS[tab]).slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE), tab, stats, page, pages, pageSize: PAGE_SIZE,
    dlg, KIND, url: (extra) => listUrl({ tab, page }, extra) });
});

// Create the invoice record and put it on its payment(s). Only payments that have no invoice yet.
async function createInvoice(db, req, choice) {
  const quote = await db.get(`SELECT id FROM quotations WHERE deal_id = ? AND status = 'accepted' ORDER BY id DESC LIMIT 1`, req.row.deal_id);
  const info = await db.run('INSERT INTO invoices (deal_id, quotation_id, scope, amount, requested_by, share_token) VALUES (?, ?, ?, ?, ?, ?)',
    req.row.deal_id, quote ? quote.id : null, choice.kind, choice.amount, req.user.id, crypto.randomBytes(12).toString('hex'));
  const id = Number(info.lastInsertRowid);
  for (const p of choice.ids) {
    const r = await db.run('UPDATE payments SET invoice_id = ? WHERE id = ? AND invoice_id IS NULL', id, p);
    if (!r.changes) throw new Error('这一笔已经请求过了。'); // two people at the same moment: nothing is saved twice
  }
  return id;
}

// Ask acc for the invoice: record it, then open WhatsApp with the message (the person picks the acc group).
router.post('/payments/:id/request', requirePerm('payments'), openRow, async (req, res) => {
  const { db, row } = req;
  const text = str(req.body.text);
  const copied = !!req.body.copied;
  if (row.step === 'n') {
    const choice = pickChoice(await invoiceChoices(db, row), row, req.body.scope);
    await db.transaction(async (t) => {
      await createInvoice(t, req, choice);
      await logActivity(t, row.deal_id, req.user.id, 'payment', `请 acc 开发票（${KIND[choice.kind] || '全额'}）：RM ${choice.amount.toFixed(2)}`);
    });
    req.flash('ok', copied ? '信息已复制，也记下已经请求开发票。请贴到 acc 群。' : '已记下请求开发票。acc 发来发票后，按「填发票号码」。');
  } else req.flash('error', '这一笔已经请求过了。');
  res.redirect(copied || !text ? listUrl(req.body) : waLink(text));
});

// Acc sent the invoice back: its number, date and PDF.
router.post('/payments/:id/number', requirePerm('payments'), openRow, async (req, res) => {
  const { db, row } = req;
  const back = (extra) => listUrl(req.body, extra);
  const again = (msg) => { req.flash('error', msg); res.redirect(back({ open: row.id, step: 'number' })); };
  const number = str(req.body.number);
  if (!number) return again('请填发票号码。');
  if (await db.get('SELECT 1 FROM invoices WHERE number = ? COLLATE NOCASE AND void = 0 AND deal_id != ?', number, row.deal_id)) return again('这个发票号码已经用在另一个客户，请检查。');
  let file;
  try { file = readFile(req.body); } catch (e) { return again(e.message); }
  const date = dates.isValidDate(req.body.invoice_date) ? req.body.invoice_date : dates.today();
  await db.transaction(async (t) => {
    const id = row.inv || await createInvoice(t, req, pickChoice(await invoiceChoices(t, row), row, req.body.scope));
    await t.run('UPDATE invoices SET number = ?, invoice_date = ? WHERE id = ?', number, date, id);
    if (file) {
      await t.run('DELETE FROM files WHERE invoice_id = ?', id);
      await saveFile(t, file, { invoice: id });
    }
    if (number !== row.invoice_no) await logActivity(t, row.deal_id, req.user.id, 'payment', `收到发票 ${number}`);
  });
  req.flash('ok', '发票已保存。');
  res.redirect(req.body.next === 'send' ? back({ open: row.id, step: 'send' }) : back());
});

// Send the invoice to the customer: open their WhatsApp chat, or just record that it went out another way.
router.post('/payments/:id/send-invoice', requirePerm('payments'), openRow, async (req, res) => {
  const { db, row } = req;
  if (!row.invoice_no) { req.flash('error', '请先填发票号码。'); return res.redirect(listUrl(req.body)); }
  const other = !!req.body.other;
  if (!row.invoice_sent) await db.run('UPDATE invoices SET sent_at = ?, sent_via = ? WHERE id = ?', dates.today(), other ? 'other' : 'whatsapp', row.inv);
  await logActivity(db, row.deal_id, req.user.id, 'payment', `发票 ${row.invoice_no} 已发给客户${other ? '' : '（WhatsApp）'}`);
  req.flash('ok', '已记下发票发给客户，等客户付款。');
  if (other) return res.redirect(listUrl(req.body));
  const { deal } = await invoiceInfo(db, row);
  res.redirect(waLink(str(req.body.text) || '', waPhone(deal.phone)));
});

// Take back a request or cancel an invoice, so that a new one can be requested.
router.post('/payments/:id/void-invoice', requirePerm('payments'), openRow, async (req, res) => {
  const { db, row } = req;
  if (row.inv) {
    await db.transaction(async (t) => voidInvoice(t, await t.get('SELECT * FROM invoices WHERE id = ?', row.inv), req.user.id, '要重新开'));
    req.flash('ok', '已作废，可以重新请求开发票。如果 acc 已经开了，请也通知 acc。');
  }
  res.redirect(listUrl(req.body));
});

// The customer paid: add the money to this payment, keep the slip, and open WhatsApp to tell acc.
router.post('/payments/:id/receive', requirePerm('payments'), openRow, async (req, res) => {
  const { db, row } = req;
  const again = (msg) => { req.flash('error', msg); res.redirect(listUrl(req.body, row.paid ? {} : { open: row.id, step: 'paid' })); };
  const amount = round2(num(req.body.amount, 0));
  if (!(amount > 0)) return again('请填收到的金额。');
  if (amount > row.owe + 0.004) return again(`收到的金额比这一笔多（还欠 RM ${row.owe.toFixed(2)}）。如果客户连尾款一起付，请分开记录。`);
  let file;
  try { file = readFile(req.body); } catch (e) { return again(e.message); }
  const date = dates.isValidDate(req.body.paid_date) ? req.body.paid_date : dates.today();
  const done = await db.transaction(async (t) => {
    // Nothing is added when someone else recorded a payment since this form was opened (or the button was pressed twice).
    const r = await t.run('UPDATE payments SET amount_paid = ?, paid_date = ?, method = ?, reference = ? WHERE id = ? AND ABS(amount_paid - ?) < 0.005',
      round2(row.amount_paid + amount), date, str(req.body.method), str(req.body.reference), row.id, num(req.body.before, -1));
    if (!r.changes) return false;
    if (file) await saveFile(t, file, { payment: row.id });
    await afterPaid(t, row, round2(row.amount_paid + amount), req.user, amount, str(req.body.reference));
    return true;
  });
  if (!done) return again('这一笔刚刚已经有人记录过，请看清楚再记。');
  const text = str(req.body.text);
  req.flash('ok', '收款已记录。');
  res.redirect(req.body.notify && text ? waLink(text) : listUrl(req.body));
});

// Invoice PDF or payment slip, for staff.
router.get('/payments/files/:id', requirePerm('payments'), async (req, res) => {
  const f = await req.db.get('SELECT * FROM files WHERE id = ?', int(req.params.id));
  if (!f) return res.status(404).render('message', { title: '找不到', message: '没有这个文件。' });
  sendFile(res, f);
});

// Invoice link sent to the customer: /i/INV-0123-<24 random characters>. No login. A void invoice no longer opens.
async function publicInvoice(req, res) {
  const token = String(req.params.code || '').split('-').pop();
  const f = /^[a-f0-9]{24}$/.test(token) ? await req.db.get(`SELECT f.* FROM files f JOIN invoices i ON i.id = f.invoice_id
    WHERE i.share_token = ? AND i.void = 0 AND i.number IS NOT NULL ORDER BY f.id DESC LIMIT 1`, token) : null;
  if (!f) return res.status(404).send('Invoice not found.');
  sendFile(res, f);
}

// Everything that follows when the paid amount of a payment changes.
async function afterPaid(db, p, paid, user, logged, reference) {
  await logActivity(db, p.deal_id, user.id, 'payment', `收款（${KIND[p.kind]}）：RM ${logged.toFixed(2)}${reference ? ' ref ' + reference : ''}`);
  // Deposit received closes the deposit reminder.
  if (p.kind === 'deposit' && paid >= p.amount_due - 0.004) {
    await db.run(`UPDATE reminders SET done = 1, done_at = datetime('now') WHERE auto_key = ? AND done = 0`, `deal:${p.deal_id}:deposit`);
  }
  if (p.kind === 'balance' && paid >= p.amount_due - 0.004) {
    await db.run(`UPDATE reminders SET done = 1, done_at = datetime('now') WHERE auto_key LIKE 'event:%:balance' AND deal_id = ? AND done = 0`, p.deal_id);
  }
  await refreshPaid(db, p.deal_id, user.id);
}

router.post('/deals/:id/payments', requirePerm('payments'), async (req, res) => {
  const amount = num(req.body.amount_due, 0);
  if (amount > 0) {
    await req.db.run('INSERT INTO payments (deal_id, kind, amount_due, due_date) VALUES (?, ?, ?, ?)', req.params.id, ['deposit', 'balance', 'other'].includes(req.body.kind) ? req.body.kind : 'other', amount,
        dates.isValidDate(req.body.due_date) ? req.body.due_date : dates.today());
  }
  res.redirect('/deals/' + req.params.id + '#payments');
});

router.post('/payments/:id', requirePerm('payments'), async (req, res) => {
  const p = await req.db.get('SELECT * FROM payments WHERE id = ?', req.params.id);
  if (req.body.delete && p.amount_paid === 0) {
    await req.db.run('DELETE FROM payments WHERE id = ?', p.id);
  } else {
    const paid = num(req.body.amount_paid, 0);
    const paidDate = dates.isValidDate(req.body.paid_date) ? req.body.paid_date : (paid ? dates.today() : null);
    await req.db.run('UPDATE payments SET amount_due = ?, due_date = ?, amount_paid = ?, paid_date = ?, method = ?, reference = ? WHERE id = ?', num(req.body.amount_due, p.amount_due), dates.isValidDate(req.body.due_date) ? req.body.due_date : p.due_date,
        paid, paid ? paidDate : null, str(req.body.method), str(req.body.reference), p.id);
    if (paid !== p.amount_paid) await afterPaid(req.db, p, paid, req.user, paid, str(req.body.reference));
    else await refreshPaid(req.db, p.deal_id, req.user.id);
  }
  res.redirect(req.body.back || '/deals/' + p.deal_id + '#payments');
});

// Daily wholesale durian cost per grade (Owners see it, the Super Owner records it), a reference price for the target margin,
// and the products with the supplier each one is bought from.
router.get('/costs', requirePerm('costs'), async (req, res) => {
  const today = dates.today();
  const date = dates.isValidDate(req.query.date) ? req.query.date : today;
  const current = await Q.costsOn(req.db, date);
  const grades = await Q.gradeCostsOn(req.db, date);
  const products = await req.db.all('SELECT * FROM products ORDER BY section, sort, id');
  const varieties = C.COST_GROUPS.map((g) => {
    const cur = current[g.key];
    const margin = req.settings['margin_' + g.key];
    return { ...g, cost: cur && cur.cost, date: cur && cur.date, margin, price: cur ? Q.suggestedPrice(cur.cost, margin) : null,
      selling: products.filter((p) => p.cost_group === g.key && p.active && p.price > 0).map((p) => p.price).sort((a, b) => a - b),
      grades: grades[g.key] || {}, mix: Q.parseMix(req.settings['grade_mix_' + g.key]) };
  });
  const history = await req.db.all('SELECT date, cost_group, cost_per_kg FROM daily_costs WHERE date IN (SELECT DISTINCT date FROM daily_costs ORDER BY date DESC LIMIT 60) ORDER BY date DESC');
  const byDate = new Map();
  for (const h of history) byDate.set(h.date, { ...(byDate.get(h.date) || { date: h.date }), [h.cost_group]: { cost: h.cost_per_kg, grades: [] } });
  for (const r of history.length ? await req.db.all('SELECT * FROM daily_grade_costs WHERE date >= ?', history[history.length - 1].date) : []) {
    const day = byDate.get(r.date);
    if (day && day[r.cost_group]) day[r.cost_group].grades.push(r);
  }
  const options = await Q.supplierOptions(req.db, products.filter((p) => !p.cost_group));
  const costs = await Q.productCosts(req.db, products, today);
  res.render('costs', { title: '每日进价 Daily Cost', history: [...byDate.values()], varieties, GRADES: Q.GRADES, marginOf: Q.marginOf, belowTarget: (p, cost) => Q.belowTarget(req.settings, p.cost_group, p.price, cost), date, today, products, options, costs });
});

router.post('/costs', requirePerm('money_edit'), async (req, res) => {
  const date = dates.isValidDate(req.body.date) ? req.body.date : dates.today();
  const back = '/costs' + (date === dates.today() ? '' : '?date=' + date);
  const save = [];
  for (const g of C.COST_GROUPS) {
    const costs = {}, mix = {};
    for (const k of Q.GRADES) {
      const cost = num(req.body[`${g.key}_${k}`]), share = num(req.body[`mix_${g.key}_${k}`]);
      if (cost > 0) costs[k] = cost;
      if (share > 0) mix[k] = share;
    }
    // A form without shares keeps the usual mix.
    const usual = Object.keys(mix).length ? mix : Q.parseMix(req.settings['grade_mix_' + g.key]);
    const name = res.locals.groupLabel(g.key);
    if (Math.abs(Object.values(usual).reduce((s, v) => s + v, 0) - 100) > 0.01) {
      req.flash('error', req.t('{x} 的比例加起来要等于 100%。', { x: name }));
      return res.redirect(back);
    }
    const average = Q.mixCost(costs, usual);
    if (Object.keys(costs).length && average == null) {
      req.flash('error', req.t('{x} 有用到的果级都要填进价。', { x: name }));
      return res.redirect(back);
    }
    save.push({ key: g.key, costs, average, mix: Q.formatMix(usual) });
  }
  await req.db.transaction(async (t) => {
    for (const s of save) {
      await t.run('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', 'grade_mix_' + s.key, s.mix);
      if (s.average == null) continue;
      await t.run(`INSERT INTO daily_costs (date, cost_group, cost_per_kg, user_id) VALUES (?, ?, ?, ?)
        ON CONFLICT(date, cost_group) DO UPDATE SET cost_per_kg = excluded.cost_per_kg, user_id = excluded.user_id`, date, s.key, s.average, req.user.id);
      await t.run('DELETE FROM daily_grade_costs WHERE date = ? AND cost_group = ?', date, s.key);
      for (const [k, v] of Object.entries(s.costs)) await t.run('INSERT INTO daily_grade_costs (date, cost_group, grade, cost_per_kg) VALUES (?, ?, ?, ?)', date, s.key, k, v);
    }
  });
  req.flash('ok', `${dates.display(date)} 进价已记录。`);
  res.redirect(back);
});

module.exports = router;
module.exports.publicInvoice = publicInvoice;
