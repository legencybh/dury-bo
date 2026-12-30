'use strict';
const crypto = require('crypto');
const express = require('express');
const { PassThrough } = require('stream');
const { requirePerm, can } = require('../app');
const { str, num, int, list, waPhone } = require('../util');
const dates = require('../lib/dates');
const C = require('../lib/constants');
const Q = require('../lib/quote');
const R = require('../lib/reminders');
const Mail = require('../lib/mail');
const { round2, fmt } = require('../lib/money');
const { quoteEmail, quoteNotice, quoteWhatsapp } = require('../lib/quotemail');
const { setStage, logActivity, acceptQuote, quoteLabel, resolveCustomer } = require('../services');
const { renderPdf } = require('../lib/pdf');
const { dealPayments } = require('../services');

const router = express.Router();
const PAGE_SIZE = 10;

async function loadQuote(db, id) {
  const q = await db.get('SELECT * FROM quotations WHERE id = ?', id);
  if (!q) return null;
  q.label = quoteLabel(q);
  q.displayNumber = Q.displayNumber(q);
  q.items = await db.all('SELECT * FROM quotation_items WHERE quotation_id = ? ORDER BY section, sort, id', q.id);
  q.deal = await db.get(`SELECT d.*, c.name company, c.address company_address, k.name contact, k.salutation, k.position, k.phone, k.email
    FROM deals d LEFT JOIN companies c ON c.id = d.company_id LEFT JOIN contacts k ON k.id = d.contact_id WHERE d.id = ?`, q.deal_id);
  return q;
}

// Products for the picker, at the price in the products table. Costs are for Owners only.
async function pickerProducts(db, settings, date, seeCost) {
  const products = await db.all('SELECT * FROM products WHERE active = 1 ORDER BY section, sort');
  const costs = await Q.productCosts(db, products, date);
  const grades = await Q.gradeCostsOn(db, date);
  return products.map((p) => {
    const cost = costs[p.id];
    const out = { id: p.id, section: p.section, category: p.category, name: p.name, details: p.details || '', unit: p.unit, price: p.price, cost_group: p.cost_group };
    if (seeCost) { out.cost = cost; out.grade_mix = Q.usualMix(settings, grades, p.cost_group); }
    return out;
  });
}

async function insertItems(db, quoteId, items) {
  for (const [i, it] of items.entries()) {
    await db.run(`INSERT INTO quotation_items (quotation_id, section, product_id, description, details, qty, unit, unit_price, unit_cost, cost_group, grade_mix, amount, sort)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`, quoteId, it.section, it.product_id || null, it.description, it.details || null, it.qty, it.unit, it.unit_price,
    it.unit_cost == null || it.unit_cost === '' ? null : it.unit_cost, it.cost_group || null, it.cost_group ? it.grade_mix || null : null, it.amount, i);
  }
}

async function saveTotals(db, quoteId) {
  const q = await db.get('SELECT discount FROM quotations WHERE id = ?', quoteId);
  const items = await db.all('SELECT * FROM quotation_items WHERE quotation_id = ?', quoteId);
  const t = Q.computeTotals(items, q.discount);
  await db.run('UPDATE quotations SET subtotal = ?, total = ?, total_cost = ? WHERE id = ?', t.subtotal, t.total, t.totalCost, quoteId);
  return t;
}

router.get('/quotes', async (req, res) => {
  const status = str(req.query.status);
  const q = str(req.query.q);
  const from = `FROM quotations q JOIN deals d ON d.id = q.deal_id LEFT JOIN companies c ON c.id = d.company_id LEFT JOIN contacts k ON k.id = d.contact_id
    WHERE (? IS NULL OR q.status = ?) AND (? IS NULL OR q.number LIKE '%'||?||'%' OR c.name LIKE '%'||?||'%' OR k.name LIKE '%'||?||'%' OR d.title LIKE '%'||?||'%')`;
  const args = [status, status, q, q, q, q, q];
  const total = (await req.db.get(`SELECT COUNT(*) n ${from}`, ...args)).n;
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const page = Math.min(pages, Math.max(1, int(req.query.page) || 1));
  const rows = await req.db.all(`SELECT q.*, d.title deal, d.event_date, c.name company, k.name contact ${from}
    ORDER BY q.number DESC, q.version DESC LIMIT ${PAGE_SIZE} OFFSET ${(page - 1) * PAGE_SIZE}`, ...args);
  rows.forEach((r) => { r.label = quoteLabel(r); });
  res.render('quotes', { title: '报价单 Quotations', rows, status, q, total, page, pages, pageSize: PAGE_SIZE });
});

// Old links and bookmarks of the page that used to ask for template, number and date before a quotation was made.
router.get('/deals/:id/quotes/new', requirePerm('quote_edit'), (req, res) => res.redirect('/deals/' + req.params.id));

// A quotation made straight from its enquiry: today's date, the next number, the enquiry's pax and venue type,
// and its ticked items (nothing ticked: the default items). Everything but the number can be changed on its page.
// A second click must not use up a second number: `first` = open the quotation the enquiry already has;
// otherwise the one this person made a moment ago.
async function createQuote(db, settings, deal, user, { first = false } = {}) {
  const date = dates.today();
  const template = deal.setting || 'onsite';
  const pax = deal.pax || 0;
  return db.transaction(async (t) => {
    const made = first ? await t.get('SELECT id FROM quotations WHERE deal_id = ? ORDER BY id DESC LIMIT 1', deal.id)
      : await t.get(`SELECT id FROM quotations WHERE deal_id = ? AND created_by = ? AND status = 'draft' AND created_at >= datetime('now', '-5 seconds')
        ORDER BY id DESC LIMIT 1`, deal.id, user.id);
    if (made) return made.id;
    const number = await Q.nextQuoteNumber(t, date);
    const info = await t.run(`INSERT INTO quotations (deal_id, number, version, template, quote_date, valid_until, pax, terms, created_by)
      VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?)`, deal.id, number, template, date, Q.validUntil(settings, date), pax, Q.renderTerms(settings), user.id);
    const id = Number(info.lastInsertRowid);
    const picked = await t.all(`SELECT di.product_id, di.qty FROM deal_items di
      JOIN products p ON p.id = di.product_id WHERE di.deal_id = ? ORDER BY p.section, p.sort, p.id`, deal.id);
    const items = await Q.templateItems(t, settings, template, { pax, durianPref: deal.durian_pref, date, picked });
    Q.computeTotals(items);
    await insertItems(t, id, items);
    await saveTotals(t, id);
    await logActivity(t, deal.id, user.id, 'quote', `建立报价 ${number}`);
    return id;
  });
}

router.post('/deals/:id/quotes', requirePerm('quote_edit'), async (req, res) => {
  const deal = await req.db.get('SELECT * FROM deals WHERE id = ?', req.params.id);
  if (!deal) return res.status(404).render('message', { title: '找不到', message: '没有这笔询问。' });
  res.redirect('/quotes/' + await createQuote(req.db, req.settings, deal, req.user));
});

router.get('/quotes/:id', async (req, res) => {
  const q = await loadQuote(req.db, req.params.id);
  if (!q) return res.status(404).render('message', { title: '找不到', message: '没有这张报价。' });
  const seeCost = can(req.user, 'see_cost');
  const totals = Q.computeTotals(q.items.map((i) => ({ ...i })), q.discount);
  const editable = can(req.user, 'quote_edit') && ['draft', 'sent'].includes(q.status);
  const versions = await req.db.all('SELECT id, number, version, status, total, option_label FROM quotations WHERE deal_id = ? ORDER BY number, version', q.deal_id);
  versions.forEach((v) => { v.label = quoteLabel(v); });
  const foodServices = q.items.filter((i) => i.section !== 'C' && !/^Transport/i.test(i.description)).reduce((s, i) => s + i.amount, 0);
  const pays = q.status === 'accepted' ? await dealPayments(req.db, q.deal_id) : [];
  const emailed = await lastEmail(req.db, q.id);
  // ?whatsapp=1: the message that sends the quotation, with the link to its PDF.
  // ?notify=1: the message that tells the customer to check their email (only once it was emailed).
  let notice = null;
  if (req.query.whatsapp && editable) notice = { quote: true, phone: waPhone(q.deal.phone), text: quoteWhatsapp(q, await customerLink(req, q), req.user) };
  else if (emailed && req.query.notify && can(req.user, 'quote_edit')) notice = { phone: waPhone(q.deal.phone), text: quoteNotice(q, emailed.to, req.user) };
  res.render('quote', {
    pays, emailed, notice,
    title: q.displayNumber, q, totals, editable, seeCost, versions, sharePath: sharePath(q),
    products: editable ? await pickerProducts(req.db, req.settings, q.quote_date, seeCost) : [],
    grades: seeCost && editable ? await Q.gradeCostsOn(req.db, q.quote_date) : {}, GRADES: Q.GRADES, parseMix: Q.parseMix,
    // Durian lines priced under the target margin. Everyone gets the warning; only Owners get the numbers behind it.
    low: new Set(editable ? q.items.filter((i) => i.section !== 'C' && Q.belowTarget(req.settings, i.cost_group, i.unit_price, i.unit_cost)).map((i) => i.id) : []),
    targets: seeCost ? { MK: Number(req.settings.margin_MK), BT: Number(req.settings.margin_BT), BRANDED: Number(req.settings.margin_BRANDED) } : {},
    transport: Q.transportSuggestion(req.settings, foodServices),
    hasTransport: q.items.some((i) => /^Transport/i.test(i.description)),
    expired: q.status === 'sent' && dates.today() > q.valid_until,
    kgSuggested: Q.suggestedKg(req.settings, q.pax),
    durianKg: round2(q.items.filter((i) => i.cost_group && i.unit === 'kg').reduce((s, i) => s + i.qty, 0)),
  });
});

router.post('/quotes/:id', requirePerm('quote_edit'), async (req, res) => {
  const db = req.db;
  const q = await db.get('SELECT * FROM quotations WHERE id = ?', req.params.id);
  if (!['draft', 'sent'].includes(q.status)) { req.flash('error', '这张报价已锁定，请出新版本。'); return res.redirect('/quotes/' + q.id); }
  const editCost = can(req.user, 'money_edit');
  const date = dates.isValidDate(req.body.quote_date) ? req.body.quote_date : q.quote_date;
  const grades = await Q.gradeCostsOn(db, date);
  const existing = Object.fromEntries((await db.all('SELECT * FROM quotation_items WHERE quotation_id = ?', q.id)).map((i) => [i.id, i]));
  const allProducts = await db.all('SELECT * FROM products');
  const products = Object.fromEntries(allProducts.map((p) => [p.id, p]));
  const costs = await Q.productCosts(db, allProducts, date);

  const items = [];
  for (const raw of list(req.body.items)) {
    if (!raw || raw.remove) continue;
    const description = str(raw.description);
    if (!description) continue;
    const product = products[int(raw.product_id)];
    const old = existing[int(raw.id)];
    const costGroup = product ? product.cost_group : (old ? old.cost_group : null);
    // Only the Super Owner changes a cost or the grades behind it.
    let unitCost, gradeMix;
    if (editCost) { unitCost = num(raw.unit_cost); gradeMix = Q.formatMix(Q.parseMix(raw.grade_mix)); }
    else if (old && (!product || old.product_id === product.id)) { unitCost = old.unit_cost; gradeMix = old.grade_mix; }
    else { unitCost = product ? costs[product.id] : null; gradeMix = Q.usualMix(req.settings, grades, costGroup); }
    items.push({
      section: ['A', 'B', 'C'].includes(raw.section) ? raw.section : 'A',
      product_id: product ? product.id : null, description, details: str(raw.details), qty: num(raw.qty, 0), unit: str(raw.unit) || '',
      unit_price: num(raw.unit_price, 0), unit_cost: unitCost == null ? null : unitCost, cost_group: costGroup, grade_mix: gradeMix,
    });
  }
  const order = { A: 0, B: 1, C: 2 };
  items.sort((a, b) => order[a.section] - order[b.section]);
  Q.computeTotals(items);

  await db.transaction(async (t) => {
    await t.run(`UPDATE quotations SET quote_date = ?, valid_until = ?, pax = ?, discount = ?, notes = ?, terms = ? WHERE id = ?`, date, dates.isValidDate(req.body.valid_until) ? req.body.valid_until : Q.validUntil(req.settings, date),
        int(req.body.pax), num(req.body.discount, 0), str(req.body.notes), str(req.body.terms), q.id);
    // The venue type belongs to the enquiry (the PDF and the event read it there). It never changes the lines or prices.
    if (C.SETTINGS_TYPES.some((x) => x.key === req.body.setting)) await t.run(`UPDATE deals SET setting = ?, updated_at = datetime('now') WHERE id = ? AND setting IS NOT ?`, req.body.setting, q.deal_id, req.body.setting);
    await t.run('DELETE FROM quotation_items WHERE quotation_id = ?', q.id);
    await insertItems(t, q.id, items);
    await saveTotals(t, q.id);
  });
  req.flash('ok', '报价已保存。');
  res.redirect('/quotes/' + q.id);
});

// Edit Customer: the company and contact belong to the enquiry, so the enquiry and every PDF follow.
router.get('/quotes/:id/customer', requirePerm('crm_edit'), async (req, res) => {
  const q = await loadQuote(req.db, req.params.id);
  if (!q) return res.status(404).render('message', { title: '找不到', message: '没有这张报价。' });
  res.render('quote_customer', {
    title: '编辑客户', q,
    company: q.deal.company_id ? await req.db.get('SELECT * FROM companies WHERE id = ?', q.deal.company_id) : null,
    contact: q.deal.contact_id ? await req.db.get('SELECT * FROM contacts WHERE id = ?', q.deal.contact_id) : null,
    companies: await req.db.all('SELECT name, address FROM companies ORDER BY name COLLATE NOCASE'),
  });
});

router.post('/quotes/:id/customer', requirePerm('crm_edit'), async (req, res) => {
  const q = await loadQuote(req.db, req.params.id);
  if (!q) return res.status(404).render('message', { title: '找不到', message: '没有这张报价。' });
  const name = str(req.body.company_name);
  if (!name && !str(req.body.contact_name)) {
    req.flash('error', '请填公司名称或联络人全名。');
    return res.redirect(`/quotes/${q.id}/customer`);
  }
  const deal = q.deal;
  await req.db.transaction(async (t) => {
    const { companyId, contactId } = await resolveCustomer(t, { ...req.body, region: deal.region, source: deal.source }, deal);
    // The enquiry title usually starts with the company name ("ABC Company 12 Aug 2027"): keep it in step.
    const title = name && deal.company && deal.title.startsWith(deal.company) ? name + deal.title.slice(deal.company.length) : deal.title;
    await t.run(`UPDATE deals SET company_id = ?, contact_id = ?, title = ?, updated_at = datetime('now') WHERE id = ?`, companyId, contactId, title, deal.id);
  });
  req.flash('ok', '客户资料已更新，询问和 PDF 也一起更新了。');
  res.redirect('/quotes/' + q.id);
});

// Mark a quotation as sent: stage moves to Quoted (or Negotiating for V2+) and follow-up reminders start.
async function markSent(db, settings, q, user, how) {
  const today = dates.today();
  await db.transaction(async (t) => {
    await t.run(`UPDATE quotations SET status = 'sent', sent_at = COALESCE(sent_at, ?) WHERE id = ?`, today, q.id);
    await t.run(`UPDATE quotations SET status = 'superseded' WHERE number = ? AND version < ? AND status IN ('draft','sent')`, q.number, q.version);
    const stage = q.deal.stage;
    if (['new', 'qualifying'].includes(stage)) await setStage(t, q.deal_id, 'quoted', user.id, q.label);
    else if (stage === 'quoted' && q.version > 1) await setStage(t, q.deal_id, 'negotiating', user.id, q.label);
    await logActivity(t, q.deal_id, user.id, 'quote', `报价 ${q.label} 已发给客户${how ? '（' + how + '）' : ''}（RM ${q.total.toFixed(2)}）`);
    if (!q.sent_at) await R.onQuoteSent(t, settings, q, today);
  });
}

async function shareToken(db, q) {
  if (q.share_token) return q.share_token;
  const token = crypto.randomBytes(18).toString('base64url');
  await db.run('UPDATE quotations SET share_token = ? WHERE id = ?', token, q.id);
  q.share_token = token;
  return token;
}

// Customer link: /q/QT202612003-k7xm9p2a. The quotation number can be read, and the 8 characters after it
// (made from this quotation's random share_token) stop anyone from opening other quotations by guessing numbers.
const KEY_CHARS = 'abcdefghjkmnpqrstuvwxyz23456789';
function linkKey(token) {
  const h = crypto.createHash('sha256').update('quote-link:' + token).digest();
  let n = h.readBigUInt64BE(0);
  let key = '';
  for (let i = 0; i < 8; i += 1) { key += KEY_CHARS[Number(n % 31n)]; n /= 31n; }
  return key;
}

function sharePath(q) {
  return q.share_token ? `/q/${Q.displayNumber(q)}-${linkKey(q.share_token)}` : null;
}

async function customerLink(req, q) {
  await shareToken(req.db, q);
  return `${req.protocol}://${req.get('host')}${sharePath(q)}`;
}

async function findShared(db, code) {
  // Links sent before the quotation number was in the link: the token alone.
  if (code.length >= 20) {
    const old = await db.get('SELECT id FROM quotations WHERE share_token = ?', code);
    if (old) return old;
  }
  const m = /^(.+)-([a-z0-9]{8})$/i.exec(code);
  if (!m) return null;
  const rows = await db.all(`SELECT id, share_token FROM quotations WHERE share_token IS NOT NULL
    AND number || CASE WHEN version > 1 THEN '-V' || version ELSE '' END = ?`, m[1].toUpperCase());
  const key = Buffer.from(m[2].toLowerCase());
  return rows.find((r) => crypto.timingSafeEqual(Buffer.from(linkKey(r.share_token)), key)) || null;
}

router.post('/quotes/:id/send', requirePerm('quote_edit'), async (req, res) => {
  const q = await loadQuote(req.db, req.params.id);
  await markSent(req.db, req.settings, q, req.user);
  req.flash('ok', '已标记为已发出，系统会在第 ' + req.settings.followup_days + ' 天提醒跟进。');
  res.redirect('/quotes/' + q.id);
});

// ---------- Send Quotation: by email with the PDF attached, then a WhatsApp message asking the customer to check it ----------
// Email is the main way: the email in Sent is the proof that we sent it. Sending the link on WhatsApp is kept beside it (2026-12-30).
// The email's Message-ID starts with quote-<id>, which is how a quotation finds its own emails.
async function lastEmail(db, quoteId) {
  const m = await db.get(`SELECT m.*, u.name sender FROM messages m LEFT JOIN users u ON u.id = m.sent_by
    WHERE m.channel = 'email' AND m.direction = 'out' AND m.ext_id LIKE ? ORDER BY m.id DESC LIMIT 1`, `email:<quote-${Number(quoteId)}-%`);
  return m ? { id: m.id, at: m.sent_at, sender: m.sender, to: Mail.recipientsOf(m).to.map((p) => p.address).join(', ') } : null;
}

async function openQuote(req, res) {
  const q = await loadQuote(req.db, req.params.id);
  if (!q) { res.status(404).render('message', { title: '找不到', message: '没有这张报价。' }); return null; }
  if (!['draft', 'sent'].includes(q.status)) { req.flash('error', '这张报价已锁定，请出新版本。'); res.redirect('/quotes/' + q.id); return null; }
  return q;
}

async function emailPage(req, res, q, form, error) {
  const cfg = await Mail.getMailSettings(req.db);
  res.set('Cache-Control', 'no-store'); // Back after sending must not offer the sent email again
  res.render('quote_email', { title: '发送报价', q, form, error, from: cfg.user, ready: !!(cfg.smtpHost && cfg.user && cfg.pass), pdfName: pdfName(q) });
}

router.get('/quotes/:id/email', requirePerm('quote_edit'), async (req, res) => {
  const q = await openQuote(req, res);
  if (!q) return;
  await emailPage(req, res, q, { id: crypto.randomBytes(16).toString('hex'), to: q.deal.email || '', cc: '', ...quoteEmail(q, await customerLink(req, q), req.user, req.settings) });
});

const sending = new Set();
router.post('/quotes/:id/email', requirePerm('quote_edit'), async (req, res) => {
  const db = req.db;
  const q = await openQuote(req, res);
  if (!q) return;
  const { form, to, cc, error } = Mail.readForm(req.body, req.t);
  if (error) return emailPage(req, res, q, form, error);
  // A second click, or Back and Send again, must not send the same email twice.
  const id = `quote-${q.id}-${form.id}`;
  if (sending.has(id) || await db.get('SELECT 1 FROM messages WHERE ext_id LIKE ?', `email:<${id}@%`) || sending.has(id)) {
    req.flash('error', '这封邮件已经寄出，或者正在寄出。');
    return res.redirect('/quotes/' + q.id);
  }
  sending.add(id);
  let refused;
  try {
    const content = await pdfBuffer(q, req.settings);
    refused = await Mail.sendMail(db, { to, cc, subject: form.subject, text: form.body + '\n', sentBy: req.user.id, id,
      attachments: [{ filename: pdfName(q), content, contentType: 'application/pdf' }] }, req.app.locals.mailOpts);
  } catch (e) {
    sending.delete(id);
    return emailPage(req, res, q, form, req.t('没有寄出：{e}', { e: e.message === 'mailbox not set up' ? req.t('还没连上公司邮箱。') : e.message }));
  }
  if (refused.length) req.flash('error', req.t('已寄出，但这些地址被拒收：{x}', { x: refused.join(', ') }));
  // Nobody in To got it: the customer does not have the quotation, so it does not count as sent.
  const got = to.filter((p) => !refused.some((x) => x.toLowerCase() === p.address));
  if (!got.length) return res.redirect('/quotes/' + q.id);
  await markSent(db, req.settings, q, req.user, 'Email: ' + got.map((p) => p.address).join(', '));
  // A customer without an email address keeps the one used here, so it is filled in next time.
  if (q.deal.contact_id && !q.deal.email) await db.run(`UPDATE contacts SET email = ? WHERE id = ? AND COALESCE(email, '') = ''`, got[0].address, q.deal.contact_id);
  if (!refused.length) req.flash('ok', req.t('报价已寄给 {x}。', { x: got.map((p) => p.address).join(', ') }));
  res.redirect(`/quotes/${q.id}?notify=1`);
});

// Send the quotation on WhatsApp: open the chat with the message and the PDF link, and record the quotation as sent.
// WhatsApp only opens with the text in it; staff still press send there.
router.post('/quotes/:id/send-whatsapp', requirePerm('quote_edit'), async (req, res) => {
  const q = await openQuote(req, res);
  if (!q) return;
  const link = await customerLink(req, q);
  const text = (str(req.body.text) || quoteWhatsapp(q, link, req.user)).replace(/\r\n?/g, '\n').slice(0, 3000);
  await markSent(req.db, req.settings, q, req.user, 'WhatsApp');
  res.redirect(`https://wa.me/${waPhone(q.deal.phone)}?text=${encodeURIComponent(text)}`);
});

// Open WhatsApp with the message that asks the customer to check their email. No quotation and no link in it.
router.post('/quotes/:id/whatsapp', requirePerm('quote_edit'), async (req, res) => {
  const q = await loadQuote(req.db, req.params.id);
  if (!q) return res.status(404).render('message', { title: '找不到', message: '没有这张报价。' });
  const emailed = await lastEmail(req.db, q.id);
  if (!emailed) { req.flash('error', '请先用 Email 发报价，再用 WhatsApp 通知客户。'); return res.redirect('/quotes/' + q.id); }
  const text = (str(req.body.text) || quoteNotice(q, emailed.to, req.user)).replace(/\r\n?/g, '\n').slice(0, 3000);
  await logActivity(req.db, q.deal_id, req.user.id, 'quote', `用 WhatsApp 通知客户查看 Email（报价 ${q.label}）`);
  res.redirect(`https://wa.me/${waPhone(q.deal.phone)}?text=${encodeURIComponent(text)}`);
});

// New version (V2, V3...) of the same quotation number.
async function copyQuote(db, settings, q, user) {
  const today = dates.today();
  const version = (await db.get('SELECT MAX(version) v FROM quotations WHERE number = ?', q.number)).v + 1;
  const info = await db.run(`INSERT INTO quotations (deal_id, number, version, option_label, template, quote_date, valid_until, pax, discount, notes, terms, created_by)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`, q.deal_id, q.number, version, q.option_label, q.template,
    today, Q.validUntil(settings, today), q.pax, q.discount, q.notes, q.terms, user.id);
  const id = Number(info.lastInsertRowid);
  // Refresh costs: durian to today's wholesale price (with this line's own grades), others to the chosen supplier's price.
  const daily = await Q.costsOn(db, today);
  const grades = await Q.gradeCostsOn(db, today);
  const bought = await db.all('SELECT * FROM products WHERE supplier_id IS NOT NULL AND cost_group IS NULL');
  const costs = await Q.productCosts(db, bought, today);
  const items = q.items.map((i) => {
    let cost = null;
    if (i.cost_group) {
      if (i.grade_mix) cost = Q.mixCost(grades[i.cost_group], Q.parseMix(i.grade_mix));
      if (cost == null && daily[i.cost_group]) cost = daily[i.cost_group].cost;
    } else if (i.product_id) cost = costs[i.product_id];
    return { ...i, unit_cost: cost == null ? i.unit_cost : cost };
  });
  Q.computeTotals(items);
  await insertItems(db, id, items);
  await saveTotals(db, id);
  return id;
}

router.post('/quotes/:id/revise', requirePerm('quote_edit'), async (req, res) => {
  const q = await loadQuote(req.db, req.params.id);
  const id = await req.db.transaction((t) => copyQuote(t, req.settings, q, req.user));
  await logActivity(req.db, q.deal_id, req.user.id, 'quote', `从 ${q.label} 出新版本`);
  if (q.deal.stage === 'quoted') await setStage(req.db, q.deal_id, 'negotiating', req.user.id);
  res.redirect('/quotes/' + id);
});

router.post('/quotes/:id/accept', requirePerm('quote_edit'), async (req, res) => {
  try {
    const event = await acceptQuote(req.db, req.settings, Number(req.params.id), req.user);
    req.flash('ok', '已确认！活动已排进日历，订金和尾款已排好。请安排人手，再到「发票与付款」请求开发票。');
    res.redirect('/events/' + event.id);
  } catch (e) {
    req.flash('error', e.message);
    res.redirect('/quotes/' + req.params.id);
  }
});

router.post('/quotes/:id/reject', requirePerm('quote_edit'), async (req, res) => {
  const q = await loadQuote(req.db, req.params.id);
  await req.db.run(`UPDATE quotations SET status = 'rejected' WHERE id = ?`, q.id);
  await logActivity(req.db, q.deal_id, req.user.id, 'quote', `报价 ${q.label} 标记为不接受`);
  req.flash('ok', '已标记。如果整笔输单，请到询问页面选「输单」并填原因。');
  res.redirect('/deals/' + q.deal_id);
});

router.post('/quotes/:id/delete', requirePerm('quote_edit'), async (req, res) => {
  const q = await req.db.get('SELECT * FROM quotations WHERE id = ?', req.params.id);
  if (!q) return res.status(404).render('message', { title: '找不到', message: '没有这张报价。' });
  if (q.status !== 'draft') { req.flash('error', '只有草稿可以删除。'); return res.redirect('/quotes/' + q.id); }
  await req.db.run('DELETE FROM quotation_items WHERE quotation_id = ?', q.id);
  await req.db.run('DELETE FROM quotations WHERE id = ?', q.id);
  req.flash('ok', req.t('报价草稿 {q} 已删除。', { q: quoteLabel(q) }));
  res.redirect(req.body.back === 'list' ? '/quotes' : '/deals/' + q.deal_id);
});

const pdfName = (q) => `${q.displayNumber}${q.deal.company ? '_' + q.deal.company.replace(/[^\w.-]+/g, '_') : ''}.pdf`;
function writePdf(out, q, settings) {
  renderPdf(out, { q, totals: Q.computeTotals(q.items.map((i) => ({ ...i })), q.discount), settings });
}

function sendPdf(req, res, q, inline) {
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `${inline ? 'inline' : 'attachment'}; filename="${pdfName(q)}"`);
  writePdf(res, q, req.settings);
}

// The same PDF as a Buffer, to attach to the email.
async function pdfBuffer(q, settings) {
  const out = new PassThrough();
  const chunks = [];
  out.on('data', (c) => chunks.push(c));
  const done = new Promise((resolve, reject) => { out.on('end', resolve); out.on('error', reject); });
  writePdf(out, q, settings);
  await done;
  return Buffer.concat(chunks);
}

router.get('/quotes/:id/pdf', async (req, res) => {
  const q = await loadQuote(req.db, req.params.id);
  if (!q) return res.status(404).end();
  sendPdf(req, res, q, !req.query.download);
});

// The link in the customer's email. No login; the end of the link is random and only this quotation's.
async function publicPdf(req, res) {
  const row = await findShared(req.db, String(req.params.token || ''));
  if (!row) return res.status(404).send('Quotation not found.');
  sendPdf(req, res, await loadQuote(req.db, row.id), true);
}

module.exports = router;
module.exports.publicPdf = publicPdf;
module.exports.createQuote = createQuote;
module.exports.waPhone = waPhone;
module.exports.shareToken = shareToken;
module.exports.sharePath = sharePath;
