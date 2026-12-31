'use strict';
const crypto = require('crypto');
const express = require('express');
const { requirePerm, can } = require('../app');
const { str, num, int, list, waPhone, paging } = require('../util');
const C = require('../lib/constants');
const dates = require('../lib/dates');
const R = require('../lib/reminders');
const E = require('../lib/enquiry');
const { setStage, logActivity, refreshPaid, dealPayments, quoteLabel, resolveCustomer } = require('../services');
const { createQuote } = require('./quotes');

const router = express.Router();

// ---------- Companies ----------
router.get('/companies', async (req, res) => {
  const q = str(req.query.q);
  const where = `(? IS NULL OR c.name LIKE '%' || ? || '%' OR c.tags LIKE '%' || ? || '%'
      OR EXISTS (SELECT 1 FROM contacts k WHERE k.company_id = c.id AND (k.name LIKE '%' || ? || '%' OR k.phone LIKE '%' || ? || '%')))`;
  const p = paging(req.query.page, (await req.db.get(`SELECT COUNT(*) n FROM companies c WHERE ${where}`, q, q, q, q, q)).n);
  const rows = await req.db.all(`SELECT c.*,
      (SELECT COUNT(*) FROM deals d WHERE d.company_id = c.id) deals,
      (SELECT COUNT(*) FROM deals d WHERE d.company_id = c.id AND d.stage IN ('confirmed','preparing','done','paid')) won,
      (SELECT MAX(event_date) FROM deals d WHERE d.company_id = c.id) last_event,
      (SELECT GROUP_CONCAT(name || COALESCE(' ' || phone, ''), ', ') FROM contacts k WHERE k.company_id = c.id) contacts
    FROM companies c
    WHERE ${where} ORDER BY c.name COLLATE NOCASE, c.id LIMIT ? OFFSET ?`, q, q, q, q, q, p.pageSize, p.offset);
  res.render('companies', { title: '客户 Customers', rows, q, ...p });
});

router.get('/companies/new', requirePerm('crm_edit'), async (req, res) => {
  res.render('company_form', { title: '新客户', c: {} });
});

function companyFields(b) {
  return [str(b.name), str(b.industry), str(b.address), str(b.region), str(b.source), str(b.tags), str(b.notes)];
}

router.post('/companies', requirePerm('crm_edit'), async (req, res) => {
  const f = companyFields(req.body);
  if (!f[0]) { req.flash('error', '请填公司/客户名。'); return res.redirect('/companies/new'); }
  const info = await req.db.run('INSERT INTO companies (name, industry, address, region, source, tags, notes) VALUES (?,?,?,?,?,?,?)', ...f);
  res.redirect('/companies/' + info.lastInsertRowid);
});

router.get('/companies/:id', async (req, res) => {
  const c = await req.db.get('SELECT * FROM companies WHERE id = ?', req.params.id);
  if (!c) return res.status(404).render('message', { title: '找不到', message: '没有这个客户。' });
  const contacts = await req.db.all('SELECT * FROM contacts WHERE company_id = ? ORDER BY name', c.id);
  const deals = await req.db.all(`SELECT d.*, (SELECT total FROM quotations q WHERE q.deal_id = d.id ORDER BY q.id DESC LIMIT 1) amount
    FROM deals d WHERE company_id = ? ORDER BY COALESCE(event_date, created_at) DESC`, c.id);
  res.render('company', { title: c.name, c, contacts, deals });
});

router.get('/companies/:id/edit', requirePerm('crm_edit'), async (req, res) => {
  const c = await req.db.get('SELECT * FROM companies WHERE id = ?', req.params.id);
  res.render('company_form', { title: '编辑客户', c });
});

router.post('/companies/:id', requirePerm('crm_edit'), async (req, res) => {
  const f = companyFields(req.body);
  if (!f[0]) { req.flash('error', '请填公司/客户名。'); return res.redirect(`/companies/${req.params.id}/edit`); }
  await req.db.run('UPDATE companies SET name=?, industry=?, address=?, region=?, source=?, tags=?, notes=? WHERE id = ?', ...f, req.params.id);
  res.redirect('/companies/' + req.params.id);
});

router.post('/companies/:id/contacts', requirePerm('crm_edit'), async (req, res) => {
  const name = str(req.body.name);
  if (name) {
    await req.db.run('INSERT INTO contacts (company_id, name, phone, email, position) VALUES (?,?,?,?,?)', req.params.id, name, str(req.body.phone), str(req.body.email), str(req.body.position));
  }
  res.redirect('/companies/' + req.params.id);
});

router.post('/contacts/:id', requirePerm('crm_edit'), async (req, res) => {
  const k = await req.db.get('SELECT * FROM contacts WHERE id = ?', req.params.id);
  if (req.body.delete) {
    await req.db.run('DELETE FROM contacts WHERE id = ?', k.id);
  } else {
    await req.db.run('UPDATE contacts SET name=?, phone=?, email=?, position=? WHERE id = ?', str(req.body.name) || k.name, str(req.body.phone), str(req.body.email), str(req.body.position), k.id);
  }
  res.redirect('/companies/' + k.company_id);
});

// ---------- Deals (Enquiries) ----------
// Enquiry sub pages (left menu under 询问): each one is a group of stages.
const { DEAL_TABS } = C;
const ET = require('../lib/eventtime');
const Mail = require('../lib/mail');
const Intake = require('../lib/intake');
const PAGE_SIZE = 10;
// Stages on the Future Follow Up page: the enquiry did not go ahead.
const FOLLOW_UP = DEAL_TABS.find((x) => x.key === 'follow_up').stages;
const SORTS = {
  date: 'COALESCE(d.event_date, \'9999\')', created: 'd.id', amount: 'COALESCE(amount, 0)', company: 'COALESCE(d.company, d.title) COLLATE NOCASE',
  recall: 'CASE WHEN d.stage = \'next_time\' THEN COALESCE(d.recall_date, \'9999\') ELSE \'9999\' END', due: 'due',
};

// Summary cards: which rows each card counts (same rules as the numbers on the cards).
const CARD_ROWS = {
  quoted: 'COALESCE(amount, 0) > 0',
  due: 'due > 0',
  noquote: "COALESCE(amount, 0) = 0 AND d.stage NOT IN ('paid', 'lost', 'cancelled')",
};

// Number for the WhatsApp button on the list. '' when there is no phone, or when the text cannot be one
// phone number (too short, or two numbers typed in one box), so the button never opens a wrong chat.
function waNumber(phone) {
  const p = waPhone(String(phone || '').trim().replace(/^00/, '+'));
  return /^[1-9]\d{7,14}$/.test(p) ? p : '';
}

async function dealsPage(req, res, tab, extra = {}) {
  const db = req.db;
  const query = { ...req.query, ...extra };
  // All Enquiries writes everything on the Future Follow Up page as Cancelled, and its stage filter does the same.
  const cancelled = tab.key === 'all' && FOLLOW_UP.includes(query.stage);
  const stage = cancelled ? 'cancelled' : (tab.stages.includes(query.stage) ? query.stage : '');
  const stages = C.withOldStages(cancelled ? FOLLOW_UP : stage ? [stage] : tab.stages);
  // Clicking a summary card shows the enquiries that card counts. Only All Enquiries has the cards, so
  // an old card link to another page shows that page's full list.
  const show = tab.key === 'all' && CARD_ROWS[query.show] ? query.show : '';
  const q = str(query.q);
  const setting = ['onsite', 'instore'].includes(query.setting) ? query.setting : '';
  const owner = query.owner === 'me' ? String(req.user.id) : (/^\d+$/.test(query.owner || '') ? query.owner : '');
  // Event date "from": shows events from that day on, plus enquiries with no date yet. Empty = every date
  // (the default). A text search always looks at every date.
  const from = dates.isValidDate(query.from) ? query.from : '';
  const sort = SORTS[query.sort] ? query.sort : (tab.key === 'follow_up' ? 'recall' : tab.key === 'closed' ? 'created' : 'date');
  const dir = query.dir === 'desc' || (!query.dir && (sort === 'created' || sort === 'amount' || sort === 'due')) ? 'DESC' : 'ASC';
  const today = dates.today();
  const base = `FROM (SELECT d.*, c.name company, k.name contact, k.phone, u.name owner,
        (SELECT total FROM quotations q WHERE q.deal_id = d.id AND q.status != 'superseded' ORDER BY q.id DESC LIMIT 1) amount,
        (SELECT COUNT(*) FROM reminders r WHERE r.deal_id = d.id AND r.done = 0 AND r.due_date <= ?) due,
        (SELECT MIN(r.due_date) FROM reminders r WHERE r.deal_id = d.id AND r.done = 0) next_due
      FROM deals d LEFT JOIN companies c ON c.id = d.company_id LEFT JOIN contacts k ON k.id = d.contact_id
      LEFT JOIN users u ON u.id = d.owner_id) d
    WHERE d.stage IN (${stages.map(() => '?').join(',')})
      AND (? IS NULL OR d.title LIKE '%'||?||'%' OR d.company LIKE '%'||?||'%' OR d.contact LIKE '%'||?||'%' OR d.phone LIKE '%'||?||'%' OR d.venue LIKE '%'||?||'%')
      AND (? = '' OR d.setting = ?) AND (? = '' OR d.owner_id = CAST(? AS INTEGER)) AND (? = '' OR ? IS NOT NULL OR d.event_date IS NULL OR d.event_date = '' OR d.event_date >= ?)`;
  const args = [today, ...stages, q, q, q, q, q, q, setting, setting, owner, owner, from, q, from];
  // Summary cards. "Awaiting quotation" only counts enquiries still open (not paid, lost or cancelled).
  const stats = await db.get(`SELECT COUNT(*) n, COALESCE(SUM(amount), 0) amount, SUM(CASE WHEN COALESCE(amount, 0) > 0 THEN 1 ELSE 0 END) quoted,
      SUM(CASE WHEN due > 0 THEN 1 ELSE 0 END) due,
      SUM(CASE WHEN COALESCE(amount, 0) = 0 AND d.stage NOT IN ('paid', 'lost', 'cancelled') THEN 1 ELSE 0 END) noquote,
      SUM(CASE WHEN substr(datetime(d.created_at, '+8 hours'), 1, 7) = '${today.slice(0, 7)}' THEN 1 ELSE 0 END) newmonth ${base}`, ...args);
  const total = (show ? stats[show] : stats.n) || 0;
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const page = Math.min(pages, Math.max(1, parseInt(query.page, 10) || 1));
  const order = `ORDER BY ${SORTS[sort]} ${dir}, d.id DESC`;
  const rows = await db.all(`SELECT d.* ${base} ${show ? `AND ${CARD_ROWS[show]}` : ''} ${order} LIMIT ${PAGE_SIZE} OFFSET ${(page - 1) * PAGE_SIZE}`, ...args);
  for (const r of rows) r.wa = waNumber(r.phone);
  const users = await db.all('SELECT id, name FROM users WHERE active = 1 ORDER BY name');
  res.render('deals', {
    title: tab.label, tab, tabs: DEAL_TABS, followUp: FOLLOW_UP, rows, stats, show, total, page, pages, pageSize: PAGE_SIZE,
    stage, q, setting, owner: query.owner === 'me' ? 'me' : owner, from, today, sort, dir: dir.toLowerCase(), users,
  });
}

router.get('/deals', async (req, res) => {
  // Old links: ?f=<tab> or ?f=<stage> (e.g. from the dashboard).
  const f = req.query.f === 'open' ? 'sales' : C.stageNow(req.query.f);
  let tab = DEAL_TABS.find((x) => x.key === f);
  if (!tab && C.STAGE_LABEL[f]) return dealsPage(req, res, DEAL_TABS.find((x) => x.key !== 'all' && x.stages.includes(f)), { stage: f });
  return dealsPage(req, res, tab || DEAL_TABS[0]);
});
for (const tab of DEAL_TABS) router.get(`/deals/${tab.path}`, (req, res) => dealsPage(req, res, tab));

// Delete wrong enquiries (Owner only). Removes the enquiry with its quotes, event, reminders and notes.
// An enquiry that has received money is kept: change it to Cancelled instead.
router.post('/deals/delete', requirePerm('deal_delete'), async (req, res) => {
  const ids = [].concat(req.body.ids || []).map((x) => parseInt(x, 10)).filter((x) => x > 0);
  let done = 0, kept = 0;
  for (const id of ids) {
    const paid = await req.db.get('SELECT COALESCE(SUM(amount_paid), 0) n FROM payments WHERE deal_id = ?', id);
    if (paid.n > 0) { kept++; continue; }
    await req.db.run('DELETE FROM deals WHERE id = ?', id);
    done++;
  }
  if (kept) req.flash('error', done ? `已删除 ${done} 笔询问。${kept} 笔已经收过款，不能删除，请改成「取消」。` : `${kept} 笔询问已经收过款，不能删除，请改成「取消」。`);
  else req.flash('ok', `已删除 ${done} 笔询问。`);
  const back = String(req.body.back || '');
  res.redirect(/^\/deals(\/[a-z-]+)?(\?[^\s]*)?$/.test(back) ? back : '/deals');
});

// "Other ..." keeps what the event is behind its type, on one line.
function eventType(b) {
  const type = str(b.event_type);
  const text = String(b.event_other || '').replace(/\s+/g, ' ').trim().slice(0, 120);
  return text && C.EVENT_KINDS.some((k) => k.other === type) ? `${type}: ${text}` : type;
}

function dealForm(req) {
  const b = req.body;
  return {
    title: str(b.title), owner_id: int(b.owner_id) || req.user.id, source: str(b.source), event_type: eventType(b),
    setting: str(b.setting), guest_type: str(b.guest_type),
    enquiry_date: dates.isValidDate(b.enquiry_date) ? b.enquiry_date : dates.today(),
    event_date: dates.isValidDate(b.event_date) ? b.event_date : null, event_date_text: str(b.event_date_text),
    event_time: ('event_start' in b || 'event_end' in b) ? (ET.toText(b.event_start, b.event_end) || str(b.event_time_keep)) : str(b.event_time), venue: str(b.venue), venue_address: str(b.venue_address), region: str(b.region),
    pax: int(b.pax), budget: num(b.budget), requirements: str(b.requirements),
    durian_unload: str(b.durian_unload),
  };
}

async function formOptions(db) {
  return {
    users: await db.all(`SELECT id, name FROM users WHERE active = 1 ORDER BY name`),
    companies: await db.all('SELECT id, name, address FROM companies ORDER BY name COLLATE NOCASE'),
    cat: await E.catalogue(db),
  };
}

// "Save & Create Quotation" makes the quotation and opens it (the one it already has after a second click);
// plain Save (it has a quotation, is over, or no right to quote) opens the enquiry.
// "Save & View Quotation" opens the one in use: the newest that is not replaced or declined.
async function afterSave(req, id) {
  if (!['quote', 'view'].includes(req.body.next) || !can(req.user, 'quote_edit')) return '/deals/' + id;
  if (req.body.next === 'view') {
    const q = await req.db.get("SELECT id FROM quotations WHERE deal_id = ? ORDER BY status IN ('superseded', 'rejected'), id DESC LIMIT 1", id);
    return q ? '/quotes/' + q.id : '/deals/' + id;
  }
  const deal = await req.db.get('SELECT * FROM deals WHERE id = ?', id);
  return '/quotes/' + await createQuote(req.db, req.settings, deal, req.user, { first: true });
}

// New enquiry forms already saved: form key -> the enquiry it made. A double click, or Back and Save again,
// must not make a second enquiry and quotation. Kept in memory for a day.
const savedForms = new Map();
function saveOnce(key, make) {
  const now = Date.now();
  for (const [k, v] of savedForms) if (now - v.at > 24 * 3600e3) savedForms.delete(k);
  const done = savedForms.get(key);
  if (done) return done.id.then((id) => ({ id, again: true }));
  const id = make();
  savedForms.set(key, { at: now, id });
  id.catch(() => savedForms.delete(key));
  return id.then((x) => ({ id: x }));
}

router.get('/deals/new', requirePerm('crm_edit'), async (req, res) => {
  const company = req.query.company ? await req.db.get('SELECT * FROM companies WHERE id = ?', req.query.company) : null;
  const opts = await formOptions(req.db);
  // Breadcrumb, lit sub menu and Cancel follow the sub page the button was clicked on (default All Enquiries).
  const fromTab = DEAL_TABS.find((x) => x.path === req.query.from) || DEAL_TABS.find((x) => x.key === 'all');
  res.locals.navPath = '/deals/' + fromTab.path;
  res.locals.formKey = crypto.randomBytes(12).toString('hex');
  // Opened from an email: fill in what the customer wrote and mark what is missing. The person checks it and saves.
  const mail = /^\d+$/.test(req.query.mail || '') ? await req.db.get(`SELECT * FROM messages WHERE id = ? AND channel = 'email' AND direction = 'in'`, Number(req.query.mail)) : null;
  if (mail) {
    const intake = await Intake.ensureOpen(req.db, mail);
    const f = intake.data.fields;
    const known = f.company_name ? await req.db.get('SELECT address FROM companies WHERE name = ? COLLATE NOCASE', f.company_name) : null;
    if (known && known.address && !f.company_address) f.company_address = known.address;
    return res.render('deal_form', {
      fromTab, title: '添加新询问', ...opts, mail, canQuote: can(req.user, 'quote_edit'),
      deal: { ...f, owner_id: req.user.id, source: 'Email', enquiry_date: Intake.sentDay(mail), event_time: ET.toText(f.event_start, f.event_end) },
      company: { name: f.company_name, address: f.company_address },
      contact: { salutation: f.contact_salutation, name: f.contact_name || mail.name, phone: f.contact_phone, email: mail.addr, position: f.contact_position },
      items: { ...E.defaultItems(opts.cat), ...intake.data.items },
      intake: { filled: Object.keys(f), quotes: intake.data.quotes || {}, missing: Intake.missing(intake.data, opts.cat), engine: intake.engine, status: intake.status },
    });
  }
  res.render('deal_form', {
    fromTab, canQuote: can(req.user, 'quote_edit'),
    title: '添加新询问', deal: { owner_id: req.user.id, enquiry_date: dates.today(), company_id: company && company.id },
    // "+ New Enquiry" from the Email Inbox fills in the sender.
    company, contact: (req.query.email || req.query.phone) ? { email: String(req.query.email || '').slice(0, 200), phone: String(req.query.phone || '').slice(0, 40), name: String(req.query.name || '').slice(0, 200) } : null,
    items: E.defaultItems(opts.cat), ...opts,
  });
});

async function createDeal(req) {
  const f = dealForm(req);
  const { companyId, contactId } = await resolveCustomer(req.db, req.body);
  const items = E.itemsFromBody(req.body);
  f.durian_pref = E.durianPref(await E.catalogue(req.db), items);
  if (!f.title) {
    const cname = companyId ? (await req.db.get('SELECT name FROM companies WHERE id = ?', companyId)).name : (str(req.body.contact_name) || '新客户');
    f.title = `${cname}${f.event_date ? ' ' + dates.display(f.event_date) : f.event_date_text ? ' ' + f.event_date_text : ''}`;
  }
  const info = await req.db.run(`INSERT INTO deals (title, company_id, contact_id, owner_id, source, event_type, setting, guest_type, durian_pref,
      enquiry_date, event_date, event_date_text, event_time, venue, venue_address, durian_unload, region, pax, budget, requirements, stage)
    VALUES (@title, @company_id, @contact_id, @owner_id, @source, @event_type, @setting, @guest_type, @durian_pref,
      @enquiry_date, @event_date, @event_date_text, @event_time, @venue, @venue_address, @durian_unload, @region, @pax, @budget, @requirements, @stage)`, { ...f, company_id: companyId, contact_id: contactId, stage: 'qualifying' });
  const id = Number(info.lastInsertRowid);
  await E.saveItems(req.db, id, items);
  await logActivity(req.db, id, req.user.id, 'stage', '新询问建立');
  if (str(req.body.first_note)) await logActivity(req.db, id, req.user.id, 'note', str(req.body.first_note));
  await R.onDealCreated(req.db, { id });
  if (int(req.body.mail_id)) await Intake.finish(req.db, int(req.body.mail_id), id);
  return id;
}

router.post('/deals', requirePerm('crm_edit'), async (req, res) => {
  const key = str(req.body.form_key);
  const { id, again } = key ? await saveOnce(`${req.user.id}:${key}`, () => createDeal(req)) : { id: await createDeal(req) };
  // Saved before and removed since: nothing to go back to.
  if (again && !await req.db.get('SELECT 1 FROM deals WHERE id = ?', id)) return res.redirect('/deals/new');
  if (again) req.flash('ok', '这份询问已经保存过，没有再建一份。要改资料请到询问按「编辑资料」。');
  res.redirect(await afterSave(req, id));
});

function missingInfo(deal) {
  const miss = [];
  if (!deal.event_date && !deal.event_date_text) miss.push('活动日期');
  if (!deal.event_time) miss.push('时间');
  if (!deal.venue && deal.setting !== 'instore') miss.push('地点');
  if (!deal.pax) miss.push('人数');
  if (!deal.guest_type) miss.push('客群');
  if (!deal.setting) miss.push('场景 On-Site/In-Store');
  if (deal.setting === 'onsite' && !deal.durian_unload) miss.push('榴莲下货地点');
  return miss;
}

router.get('/deals/:id', async (req, res) => {
  const db = req.db;
  const deal = await db.get(`SELECT d.*, c.name company, c.address company_address, k.name contact, k.salutation, k.position, k.phone, k.email, u.name owner
    FROM deals d LEFT JOIN companies c ON c.id = d.company_id LEFT JOIN contacts k ON k.id = d.contact_id
    LEFT JOIN users u ON u.id = d.owner_id WHERE d.id = ?`, req.params.id);
  if (!deal) return res.status(404).render('message', { title: '找不到', message: '没有这笔询问。' });
  const quotes = await db.all('SELECT * FROM quotations WHERE deal_id = ? ORDER BY number, version', deal.id);
  quotes.forEach((q) => { q.label = quoteLabel(q); });
  const activities = await db.all(`SELECT a.*, u.name user FROM activities a LEFT JOIN users u ON u.id = a.user_id WHERE deal_id = ? ORDER BY a.id DESC`, deal.id);
  // Emails with this customer (pulled in from the mailbox) sit in the same log, newest first.
  const log = [
    ...activities.map((a) => ({ type: 'activity', at: a.created_at, a })),
    ...(await Mail.messagesFor(db, deal)).map((m) => ({ type: 'message', at: m.sent_at, m })),
  ].sort((x, y) => (x.at < y.at ? 1 : x.at > y.at ? -1 : 0));
  const reminders = await db.all('SELECT * FROM reminders WHERE deal_id = ? AND done = 0 ORDER BY due_date', deal.id);
  const payments = await dealPayments(db, deal.id);
  const event = await db.get('SELECT * FROM events WHERE deal_id = ?', deal.id);
  const recallDefault = R.recallDate(req.settings, deal.event_date);
  const items = await E.itemRows(db, deal.id);
  res.render('deal', {
    title: deal.title, deal, items, quotes, activities, log, reminders, payments, event, missing: missingInfo(deal), recallDefault,
    lostReasons: (deal.lost_reasons || '').split('|').filter(Boolean),
  });
});

router.get('/deals/:id/edit', requirePerm('crm_edit'), async (req, res) => {
  const deal = await req.db.get('SELECT * FROM deals WHERE id = ?', req.params.id);
  if (!deal) return res.status(404).render('message', { title: '找不到', message: '没有这笔询问。' });
  const company = deal.company_id ? await req.db.get('SELECT * FROM companies WHERE id = ?', deal.company_id) : null;
  const contact = deal.contact_id ? await req.db.get('SELECT * FROM contacts WHERE id = ?', deal.contact_id) : null;
  // While the event can still happen, saving goes on to the quotation: a new one, or the one the enquiry already has.
  const over = C.DEAL_TABS.some((x) => ['follow_up', 'closed'].includes(x.key) && x.stages.includes(deal.stage));
  const canQuote = can(req.user, 'quote_edit') && !over;
  const hasQuote = Boolean(await req.db.get('SELECT 1 FROM quotations WHERE deal_id = ?', deal.id));
  res.render('deal_form', { title: '编辑询问', canQuote, hasQuote, deal, company, contact, items: await E.loadItems(req.db, deal.id), ...(await formOptions(req.db)) });
});

router.post('/deals/:id', requirePerm('crm_edit'), async (req, res) => {
  const f = dealForm(req);
  const old = await req.db.get('SELECT * FROM deals WHERE id = ?', req.params.id);
  const { companyId, contactId } = await resolveCustomer(req.db, req.body, old);
  const cat = await E.catalogue(req.db);
  const items = E.itemsFromBody(req.body);
  f.durian_pref = E.durianPref(cat, items);
  await E.saveItems(req.db, old.id, items);
  await req.db.run(`UPDATE deals SET title=@title, company_id=@company_id, contact_id=@contact_id, owner_id=@owner_id, source=@source,
      event_type=@event_type, setting=@setting, guest_type=@guest_type, durian_pref=@durian_pref, enquiry_date=@enquiry_date,
      event_date=@event_date, event_date_text=@event_date_text, event_time=@event_time, venue=@venue, venue_address=@venue_address,
      durian_unload=@durian_unload, region=@region, pax=@pax,
      budget=@budget, requirements=@requirements, updated_at=datetime('now') WHERE id=@id`, { ...f, title: f.title || old.title, company_id: companyId, contact_id: contactId, id: old.id });
  if (C.stageNow(old.stage) !== old.stage) await setStage(req.db, old.id, C.stageNow(old.stage), req.user.id);
  // Keep the event date in step with the deal.
  const ev = await req.db.get('SELECT * FROM events WHERE deal_id = ?', old.id);
  if (ev && f.event_date && f.event_date !== ev.event_date) {
    await req.db.run('UPDATE events SET event_date = ? WHERE id = ?', f.event_date, ev.id);
    const balanceDue = dates.addWorkingDays(f.event_date, -(Number(req.settings.balance_working_days) || 5));
    await req.db.run(`UPDATE payments SET due_date = ? WHERE deal_id = ? AND kind = 'balance' AND amount_paid < amount_due`, balanceDue, old.id);
    await R.onEventScheduled(req.db, req.settings, { ...ev, event_date: f.event_date }, balanceDue);
    await logActivity(req.db, old.id, req.user.id, 'note', `活动日期改为 ${dates.display(f.event_date)}`);
  }
  res.redirect(await afterSave(req, old.id));
});

router.post('/deals/:id/activities', async (req, res) => {
  const body = str(req.body.body);
  if (body) await logActivity(req.db, req.params.id, req.user.id, str(req.body.kind) || 'note', body);
  await req.db.run(`UPDATE deals SET updated_at = datetime('now') WHERE id = ?`, req.params.id);
  res.redirect('/deals/' + req.params.id + '#activity');
});

// WhatsApp chat exported from the phone ("Export chat"), read in the browser and posted as text.
// First post shows who is who; the second (with `ours`) saves the messages into the Conversation log.
router.post('/deals/:id/whatsapp', requirePerm('crm_edit'), async (req, res) => {
  const WA = require('../lib/whatsapp');
  const deal = await req.db.get(`SELECT d.id, d.title, k.name contact, k.phone FROM deals d LEFT JOIN contacts k ON k.id = d.contact_id WHERE d.id = ?`, req.params.id);
  if (!deal) return res.redirect('/deals');
  const text = String(req.body.text || '');
  const back = `/deals/${deal.id}#activity`;
  if (!require('../util').waPhone(deal.phone)) { req.flash('error', '这个询问的联系人没有电话，先在编辑里填电话。'); return res.redirect(back); }
  const msgs = WA.parseExport(text);
  if (!msgs.length) { req.flash('error', '读不到讯息。请用手机 WhatsApp 的「导出聊天」文件（.txt 或 .zip）。'); return res.redirect(back); }
  const people = WA.names(msgs);
  if (req.body.ours === undefined || !people.includes(req.body.ours)) {
    return res.render('wa_import', { title: '导入 WhatsApp 对话', deal, text, people, ours: WA.guessOurs(people, deal.contact), msgs });
  }
  const r = await WA.importChat(req.db, { phone: deal.phone, text, ours: req.body.ours });
  req.flash('ok', req.t('已导入 {n} 条 WhatsApp 讯息（{m} 条之前已经有了）。', { n: r.added, m: r.total - r.added }));
  res.redirect(back);
});

// Manual stage change. "Confirmed" only happens by accepting a quotation.
router.post('/deals/:id/stage', async (req, res) => {
  const db = req.db;
  const id = Number(req.params.id);
  const stage = C.stageNow(req.body.stage);
  const deal = await db.get('SELECT * FROM deals WHERE id = ?', id);
  const isOps = req.user.role === 'ops';
  if (!C.STAGE_LABEL[stage] || stage === 'confirmed') { req.flash('error', '要确认请在报价单按「标记为已接受」（报价发出后才有）。'); return res.redirect('/deals/' + id); }
  if (isOps && !['preparing', 'done', 'paid'].includes(stage)) { req.flash('error', 'Ops 只能更新活动阶段。'); return res.redirect('/deals/' + id); }

  const reasons = list(req.body.reasons).filter((r) => C.LOST_REASONS.includes(r));
  if (['lost', 'next_time', 'cancelled'].includes(stage) && !reasons.length && deal.stage !== stage) {
    req.flash('error', `改成「${C.STAGE_LABEL[stage]}」必须选至少一个原因。`);
    return res.redirect('/deals/' + id + '#stage');
  }
  if (stage === 'lost') {
    await db.run('UPDATE deals SET lost_reasons = ?, lost_note = ? WHERE id = ?', reasons.join('|'), str(req.body.note), id);
    await setStage(db, id, stage, req.user.id, reasons.join('、'));
    await R.onLost(db, id);
  } else if (stage === 'next_time') {
    const recall = dates.isValidDate(req.body.recall_date) ? req.body.recall_date : R.recallDate(req.settings, deal.event_date);
    await db.run('UPDATE deals SET recall_date = ?, lost_reasons = ?, lost_note = ? WHERE id = ?', recall, reasons.join('|') || null, str(req.body.note), id);
    await setStage(db, id, stage, req.user.id, `${dates.display(recall)} 回访${reasons.length ? '；' + reasons.join('、') : ''}`);
    await R.onNextTime(db, id, recall);
  } else if (stage === 'cancelled') {
    await setStage(db, id, stage, req.user.id, [reasons.join('、'), str(req.body.note)].filter(Boolean).join('；'));
    await db.run(`UPDATE events SET status = 'cancelled' WHERE deal_id = ?`, id);
    await db.run(`UPDATE deals SET lost_reasons = ?, lost_note = ? WHERE id = ?`, reasons.join('|') || deal.lost_reasons, str(req.body.note), id);
    await R.onLost(db, id);
  } else {
    if (['preparing', 'done', 'paid'].includes(stage) && !await db.get('SELECT 1 FROM events WHERE deal_id = ?', id)) {
      req.flash('error', '这笔还没有确认成活动。'); return res.redirect('/deals/' + id);
    }
    await setStage(db, id, stage, req.user.id, str(req.body.note));
    if (stage === 'done') {
      const ev = await db.get('SELECT * FROM events WHERE deal_id = ?', id);
      await db.run(`UPDATE events SET status = 'done' WHERE id = ?`, ev.id);
      await R.onEventDone(db, ev);
      await refreshPaid(db, id, req.user.id);
    }
    if (stage === 'paid') await R.onPaid(db, id);
  }
  if (deal.stage !== stage) req.flash('ok', `已改为「${C.STAGE_LABEL[stage]}」`);
  res.redirect('/deals/' + id);
});

// ---------- Reminders ----------
router.get('/reminders', async (req, res) => {
  const mine = req.query.mine === '1';
  const show = req.query.show === 'done' ? 1 : 0;
  const from = `FROM reminders r LEFT JOIN deals d ON d.id = r.deal_id LEFT JOIN users u ON u.id = d.owner_id
    WHERE r.done = ? AND (? = 0 OR d.owner_id = ?)`;
  const args = [show, mine ? 1 : 0, req.user.id];
  const p = paging(req.query.page, (await req.db.get(`SELECT COUNT(*) n ${from}`, ...args)).n);
  const rows = await req.db.all(`SELECT r.*, d.title deal, d.stage, u.name owner ${from}
    ORDER BY ${show ? 'r.done_at DESC, r.id DESC' : 'r.due_date ASC, r.id'} LIMIT ? OFFSET ?`, ...args, p.pageSize, p.offset);
  res.render('reminders', { title: '提醒 Follow-up', rows: rows.map((r) => ({ ...r, href: R.linkFor(r) })), mine, show, ...p });
});

router.post('/reminders', async (req, res) => {
  const due = dates.isValidDate(req.body.due_date) ? req.body.due_date : dates.today();
  const title = str(req.body.title);
  if (title) await req.db.run('INSERT INTO reminders (deal_id, due_date, title) VALUES (?, ?, ?)', int(req.body.deal_id), due, title);
  res.redirect(req.body.back || '/reminders');
});

router.post('/reminders/:id/done', async (req, res) => {
  const r = await req.db.get('SELECT * FROM reminders WHERE id = ?', req.params.id);
  if (r) {
    await req.db.run(`UPDATE reminders SET done = 1, done_at = datetime('now'), done_by = ? WHERE id = ?`, req.user.id, r.id);
    if (r.deal_id && str(req.body.note)) await logActivity(req.db, r.deal_id, req.user.id, 'note', `完成提醒「${r.title}」：${str(req.body.note)}`);
  }
  res.redirect(req.body.back || '/reminders');
});

router.post('/reminders/:id/snooze', async (req, res) => {
  const days = int(req.body.days) || 1;
  await req.db.run(`UPDATE reminders SET due_date = ? WHERE id = ? AND done = 0`, dates.addDays(dates.today(), days), req.params.id);
  res.redirect(req.body.back || '/reminders');
});

module.exports = router;
