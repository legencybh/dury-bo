'use strict';
const express = require('express');
const { requirePerm, can } = require('../app');
const { str, num, int, list } = require('../util');
const C = require('../lib/constants');
const dates = require('../lib/dates');
const R = require('../lib/reminders');
const { setStage, logActivity, refreshPaid, quoteLabel } = require('../services');

const router = express.Router();

// ---------- Companies ----------
router.get('/companies', (req, res) => {
  const q = str(req.query.q);
  const rows = req.db.prepare(`SELECT c.*,
      (SELECT COUNT(*) FROM deals d WHERE d.company_id = c.id) deals,
      (SELECT COUNT(*) FROM deals d WHERE d.company_id = c.id AND d.stage IN ('confirmed','preparing','done','paid')) won,
      (SELECT MAX(event_date) FROM deals d WHERE d.company_id = c.id) last_event,
      (SELECT GROUP_CONCAT(name || COALESCE(' ' || phone, ''), ', ') FROM contacts k WHERE k.company_id = c.id) contacts
    FROM companies c
    WHERE (? IS NULL OR c.name LIKE '%' || ? || '%' OR c.tags LIKE '%' || ? || '%'
      OR EXISTS (SELECT 1 FROM contacts k WHERE k.company_id = c.id AND (k.name LIKE '%' || ? || '%' OR k.phone LIKE '%' || ? || '%')))
    ORDER BY c.name COLLATE NOCASE LIMIT 500`).all(q, q, q, q, q);
  res.render('companies', { title: '客户 Customers', rows, q });
});

router.get('/companies/new', requirePerm('crm_edit'), (req, res) => {
  res.render('company_form', { title: '新客户', c: {} });
});

function companyFields(b) {
  return [str(b.name), str(b.industry), str(b.address), str(b.region), str(b.source), str(b.tags), str(b.notes)];
}

router.post('/companies', requirePerm('crm_edit'), (req, res) => {
  const f = companyFields(req.body);
  if (!f[0]) { req.flash('error', '请填公司/客户名。'); return res.redirect('/companies/new'); }
  const info = req.db.prepare('INSERT INTO companies (name, industry, address, region, source, tags, notes) VALUES (?,?,?,?,?,?,?)').run(...f);
  res.redirect('/companies/' + info.lastInsertRowid);
});

router.get('/companies/:id', (req, res) => {
  const c = req.db.prepare('SELECT * FROM companies WHERE id = ?').get(req.params.id);
  if (!c) return res.status(404).render('message', { title: '找不到', message: '没有这个客户。' });
  const contacts = req.db.prepare('SELECT * FROM contacts WHERE company_id = ? ORDER BY name').all(c.id);
  const deals = req.db.prepare(`SELECT d.*, (SELECT total FROM quotations q WHERE q.deal_id = d.id ORDER BY q.id DESC LIMIT 1) amount
    FROM deals d WHERE company_id = ? ORDER BY COALESCE(event_date, created_at) DESC`).all(c.id);
  res.render('company', { title: c.name, c, contacts, deals });
});

router.get('/companies/:id/edit', requirePerm('crm_edit'), (req, res) => {
  const c = req.db.prepare('SELECT * FROM companies WHERE id = ?').get(req.params.id);
  res.render('company_form', { title: '编辑客户', c });
});

router.post('/companies/:id', requirePerm('crm_edit'), (req, res) => {
  const f = companyFields(req.body);
  if (!f[0]) { req.flash('error', '请填公司/客户名。'); return res.redirect(`/companies/${req.params.id}/edit`); }
  req.db.prepare('UPDATE companies SET name=?, industry=?, address=?, region=?, source=?, tags=?, notes=? WHERE id = ?').run(...f, req.params.id);
  res.redirect('/companies/' + req.params.id);
});

router.post('/companies/:id/contacts', requirePerm('crm_edit'), (req, res) => {
  const name = str(req.body.name);
  if (name) {
    req.db.prepare('INSERT INTO contacts (company_id, name, phone, email, position) VALUES (?,?,?,?,?)')
      .run(req.params.id, name, str(req.body.phone), str(req.body.email), str(req.body.position));
  }
  res.redirect('/companies/' + req.params.id);
});

router.post('/contacts/:id', requirePerm('crm_edit'), (req, res) => {
  const k = req.db.prepare('SELECT * FROM contacts WHERE id = ?').get(req.params.id);
  if (req.body.delete) {
    req.db.prepare('DELETE FROM contacts WHERE id = ?').run(k.id);
  } else {
    req.db.prepare('UPDATE contacts SET name=?, phone=?, email=?, position=? WHERE id = ?')
      .run(str(req.body.name) || k.name, str(req.body.phone), str(req.body.email), str(req.body.position), k.id);
  }
  res.redirect('/companies/' + k.company_id);
});

// ---------- Deals (Enquiries) ----------
router.get('/deals', (req, res) => {
  const view = req.query.view === 'list' ? 'list' : 'board';
  const filter = req.query.f || 'open';
  const q = str(req.query.q);
  const mine = req.query.mine === '1';
  let where = '1=1';
  if (filter === 'open') where = `d.stage IN ('new','qualifying','quoted','negotiating','confirmed','preparing','done')`;
  else if (C.STAGE_LABEL[filter]) where = `d.stage = '${filter}'`;
  const rows = req.db.prepare(`SELECT d.*, c.name company, k.name contact, k.phone, u.name owner,
      (SELECT total FROM quotations q WHERE q.deal_id = d.id AND q.status != 'superseded' ORDER BY q.id DESC LIMIT 1) amount
    FROM deals d LEFT JOIN companies c ON c.id = d.company_id LEFT JOIN contacts k ON k.id = d.contact_id
    LEFT JOIN users u ON u.id = d.owner_id
    WHERE ${where} AND (? IS NULL OR d.title LIKE '%'||?||'%' OR c.name LIKE '%'||?||'%' OR k.name LIKE '%'||?||'%' OR k.phone LIKE '%'||?||'%' OR d.venue LIKE '%'||?||'%')
      AND (? = 0 OR d.owner_id = ?)
    ORDER BY COALESCE(d.event_date, '9999') ASC, d.id DESC LIMIT 1000`).all(q, q, q, q, q, q, mine ? 1 : 0, req.user.id);
  res.render('deals', { title: '询问 Enquiries', rows, view, filter, q, mine });
});

function dealForm(req) {
  const b = req.body;
  return {
    title: str(b.title), owner_id: int(b.owner_id) || req.user.id, source: str(b.source), event_type: str(b.event_type),
    setting: str(b.setting), guest_type: str(b.guest_type), durian_pref: str(b.durian_pref),
    enquiry_date: dates.isValidDate(b.enquiry_date) ? b.enquiry_date : dates.today(),
    event_date: dates.isValidDate(b.event_date) ? b.event_date : null, event_date_text: str(b.event_date_text),
    event_time: str(b.event_time), venue: str(b.venue), region: str(b.region), pax: int(b.pax), budget: num(b.budget),
    requirements: str(b.requirements),
  };
}

// Find or create the company and contact typed on the deal form.
function resolveCustomer(db, b) {
  let companyId = int(b.company_id);
  const companyName = str(b.company_name);
  if (!companyId && companyName) {
    const found = db.prepare('SELECT id FROM companies WHERE name = ? COLLATE NOCASE').get(companyName);
    companyId = found ? found.id : Number(db.prepare('INSERT INTO companies (name, region, source) VALUES (?, ?, ?)').run(companyName, str(b.region), str(b.source)).lastInsertRowid);
  }
  let contactId = int(b.contact_id);
  const cname = str(b.contact_name);
  const phone = str(b.contact_phone);
  if (!contactId && (cname || phone)) {
    const found = phone ? db.prepare('SELECT id FROM contacts WHERE phone = ?').get(phone)
      : db.prepare('SELECT id FROM contacts WHERE name = ? COLLATE NOCASE AND company_id IS ?').get(cname, companyId);
    if (found) contactId = found.id;
    else {
      contactId = Number(db.prepare('INSERT INTO contacts (company_id, name, phone, email, position) VALUES (?,?,?,?,?)')
        .run(companyId, cname || phone, phone, str(b.contact_email), str(b.contact_position)).lastInsertRowid);
    }
  }
  return { companyId, contactId };
}

function formOptions(db) {
  return {
    users: db.prepare(`SELECT id, name FROM users WHERE active = 1 ORDER BY name`).all(),
    companies: db.prepare('SELECT id, name FROM companies ORDER BY name COLLATE NOCASE').all(),
  };
}

router.get('/deals/new', requirePerm('crm_edit'), (req, res) => {
  const company = req.query.company ? req.db.prepare('SELECT * FROM companies WHERE id = ?').get(req.query.company) : null;
  const contacts = company ? req.db.prepare('SELECT * FROM contacts WHERE company_id = ?').all(company.id) : [];
  res.render('deal_form', { title: '新询问', deal: { owner_id: req.user.id, enquiry_date: dates.today(), company_id: company && company.id }, company, contacts, ...formOptions(req.db) });
});

router.post('/deals', requirePerm('crm_edit'), (req, res) => {
  const f = dealForm(req);
  const { companyId, contactId } = resolveCustomer(req.db, req.body);
  if (!f.title) {
    const cname = companyId ? req.db.prepare('SELECT name FROM companies WHERE id = ?').get(companyId).name : (str(req.body.contact_name) || '新客户');
    f.title = `${cname}${f.event_date ? ' ' + dates.display(f.event_date) : f.event_date_text ? ' ' + f.event_date_text : ''}`;
  }
  const info = req.db.prepare(`INSERT INTO deals (title, company_id, contact_id, owner_id, source, event_type, setting, guest_type, durian_pref,
      enquiry_date, event_date, event_date_text, event_time, venue, region, pax, budget, requirements, stage)
    VALUES (@title, @company_id, @contact_id, @owner_id, @source, @event_type, @setting, @guest_type, @durian_pref,
      @enquiry_date, @event_date, @event_date_text, @event_time, @venue, @region, @pax, @budget, @requirements, @stage)`)
    .run({ ...f, company_id: companyId, contact_id: contactId, stage: 'new' });
  const id = Number(info.lastInsertRowid);
  logActivity(req.db, id, req.user.id, 'stage', '新询问建立');
  if (str(req.body.first_note)) logActivity(req.db, id, req.user.id, 'note', str(req.body.first_note));
  R.onDealCreated(req.db, { id });
  res.redirect('/deals/' + id);
});

function missingInfo(deal) {
  const miss = [];
  if (!deal.event_date && !deal.event_date_text) miss.push('活动日期');
  if (!deal.event_time) miss.push('时间');
  if (!deal.venue && deal.setting !== 'instore') miss.push('地点');
  if (!deal.pax) miss.push('人数');
  if (!deal.guest_type) miss.push('客群');
  if (!deal.setting) miss.push('场景 On-Site/In-Store');
  return miss;
}

router.get('/deals/:id', (req, res) => {
  const db = req.db;
  const deal = db.prepare(`SELECT d.*, c.name company, k.name contact, k.phone, k.email, u.name owner
    FROM deals d LEFT JOIN companies c ON c.id = d.company_id LEFT JOIN contacts k ON k.id = d.contact_id
    LEFT JOIN users u ON u.id = d.owner_id WHERE d.id = ?`).get(req.params.id);
  if (!deal) return res.status(404).render('message', { title: '找不到', message: '没有这笔询问。' });
  const quotes = db.prepare('SELECT * FROM quotations WHERE deal_id = ? ORDER BY number, version').all(deal.id);
  quotes.forEach((q) => { q.label = quoteLabel(q); });
  const activities = db.prepare(`SELECT a.*, u.name user FROM activities a LEFT JOIN users u ON u.id = a.user_id WHERE deal_id = ? ORDER BY a.id DESC`).all(deal.id);
  const reminders = db.prepare('SELECT * FROM reminders WHERE deal_id = ? AND done = 0 ORDER BY due_date').all(deal.id);
  const payments = db.prepare('SELECT * FROM payments WHERE deal_id = ? ORDER BY id').all(deal.id);
  const event = db.prepare('SELECT * FROM events WHERE deal_id = ?').get(deal.id);
  const recallDefault = dates.nextMonthStart(Number(req.settings.recall_month) || 5, dates.today());
  res.render('deal', {
    title: deal.title, deal, quotes, activities, reminders, payments, event, missing: missingInfo(deal), recallDefault,
    lostReasons: (deal.lost_reasons || '').split('|').filter(Boolean),
  });
});

router.get('/deals/:id/edit', requirePerm('crm_edit'), (req, res) => {
  const deal = req.db.prepare('SELECT * FROM deals WHERE id = ?').get(req.params.id);
  const company = deal.company_id ? req.db.prepare('SELECT * FROM companies WHERE id = ?').get(deal.company_id) : null;
  const contacts = company ? req.db.prepare('SELECT * FROM contacts WHERE company_id = ?').all(company.id) : [];
  res.render('deal_form', { title: '编辑询问', deal, company, contacts, ...formOptions(req.db) });
});

router.post('/deals/:id', requirePerm('crm_edit'), (req, res) => {
  const f = dealForm(req);
  const old = req.db.prepare('SELECT * FROM deals WHERE id = ?').get(req.params.id);
  const { companyId, contactId } = resolveCustomer(req.db, req.body);
  req.db.prepare(`UPDATE deals SET title=@title, company_id=@company_id, contact_id=@contact_id, owner_id=@owner_id, source=@source,
      event_type=@event_type, setting=@setting, guest_type=@guest_type, durian_pref=@durian_pref, enquiry_date=@enquiry_date,
      event_date=@event_date, event_date_text=@event_date_text, event_time=@event_time, venue=@venue, region=@region, pax=@pax,
      budget=@budget, requirements=@requirements, updated_at=datetime('now') WHERE id=@id`)
    .run({ ...f, title: f.title || old.title, company_id: companyId, contact_id: contactId, id: old.id });
  if (old.stage === 'new' && missingInfo({ ...old, ...f }).length < missingInfo(old).length) {
    setStage(req.db, old.id, 'qualifying', req.user.id);
  }
  // Keep the event date in step with the deal.
  const ev = req.db.prepare('SELECT * FROM events WHERE deal_id = ?').get(old.id);
  if (ev && f.event_date && f.event_date !== ev.event_date) {
    req.db.prepare('UPDATE events SET event_date = ? WHERE id = ?').run(f.event_date, ev.id);
    const balanceDue = dates.addWorkingDays(f.event_date, -(Number(req.settings.balance_working_days) || 5));
    req.db.prepare(`UPDATE payments SET due_date = ? WHERE deal_id = ? AND kind = 'balance' AND amount_paid < amount_due`).run(balanceDue, old.id);
    R.onEventScheduled(req.db, req.settings, { ...ev, event_date: f.event_date }, balanceDue);
    logActivity(req.db, old.id, req.user.id, 'note', `活动日期改为 ${dates.display(f.event_date)}`);
  }
  res.redirect('/deals/' + old.id);
});

router.post('/deals/:id/activities', (req, res) => {
  const body = str(req.body.body);
  if (body) logActivity(req.db, req.params.id, req.user.id, str(req.body.kind) || 'note', body);
  req.db.prepare(`UPDATE deals SET updated_at = datetime('now') WHERE id = ?`).run(req.params.id);
  res.redirect('/deals/' + req.params.id + '#activity');
});

// Manual stage change. "Confirmed" only happens by accepting a quotation.
router.post('/deals/:id/stage', (req, res) => {
  const db = req.db;
  const id = Number(req.params.id);
  const stage = req.body.stage;
  const deal = db.prepare('SELECT * FROM deals WHERE id = ?').get(id);
  const isOps = req.user.role === 'ops';
  if (!C.STAGE_LABEL[stage] || stage === 'confirmed') { req.flash('error', '要确认请在报价单按「客户接受」。'); return res.redirect('/deals/' + id); }
  if (isOps && !['preparing', 'done', 'paid'].includes(stage)) { req.flash('error', 'Ops 只能更新活动阶段。'); return res.redirect('/deals/' + id); }

  if (stage === 'lost') {
    const reasons = list(req.body.reasons).filter((r) => C.LOST_REASONS.includes(r));
    if (!reasons.length) { req.flash('error', '输单必须选至少一个原因。'); return res.redirect('/deals/' + id + '#stage'); }
    db.prepare('UPDATE deals SET lost_reasons = ?, lost_note = ? WHERE id = ?').run(reasons.join('|'), str(req.body.note), id);
    setStage(db, id, stage, req.user.id, reasons.join('、'));
    R.onLost(db, id);
  } else if (stage === 'next_time') {
    const recall = dates.isValidDate(req.body.recall_date) ? req.body.recall_date
      : dates.nextMonthStart(Number(req.settings.recall_month) || 5, dates.today());
    const reasons = list(req.body.reasons).filter((r) => C.LOST_REASONS.includes(r));
    db.prepare('UPDATE deals SET recall_date = ?, lost_reasons = ?, lost_note = ? WHERE id = ?').run(recall, reasons.join('|') || null, str(req.body.note), id);
    setStage(db, id, stage, req.user.id, `${dates.display(recall)} 回访${reasons.length ? '；' + reasons.join('、') : ''}`);
    R.onNextTime(db, id, recall);
  } else if (stage === 'cancelled') {
    setStage(db, id, stage, req.user.id, str(req.body.note));
    db.prepare(`UPDATE events SET status = 'cancelled' WHERE deal_id = ?`).run(id);
    db.prepare(`UPDATE deals SET lost_note = ? WHERE id = ?`).run(str(req.body.note), id);
    R.onLost(db, id);
  } else {
    if (['preparing', 'done', 'paid'].includes(stage) && !db.prepare('SELECT 1 FROM events WHERE deal_id = ?').get(id)) {
      req.flash('error', '这笔还没有确认成活动。'); return res.redirect('/deals/' + id);
    }
    setStage(db, id, stage, req.user.id, str(req.body.note));
    if (stage === 'done') {
      const ev = db.prepare('SELECT * FROM events WHERE deal_id = ?').get(id);
      db.prepare(`UPDATE events SET status = 'done' WHERE id = ?`).run(ev.id);
      R.onEventDone(db, ev);
      refreshPaid(db, id, req.user.id);
    }
    if (stage === 'paid') R.onPaid(db, id);
  }
  if (deal.stage !== stage) req.flash('ok', `已改为「${C.STAGE_LABEL[stage]}」`);
  res.redirect('/deals/' + id);
});

// ---------- Reminders ----------
router.get('/reminders', (req, res) => {
  const mine = req.query.mine === '1';
  const show = req.query.show === 'done' ? 1 : 0;
  const rows = req.db.prepare(`SELECT r.*, d.title deal, d.stage, u.name owner FROM reminders r
    LEFT JOIN deals d ON d.id = r.deal_id LEFT JOIN users u ON u.id = d.owner_id
    WHERE r.done = ? AND (? = 0 OR d.owner_id = ?)
    ORDER BY ${show ? 'r.done_at DESC' : 'r.due_date ASC'} LIMIT 500`).all(show, mine ? 1 : 0, req.user.id);
  res.render('reminders', { title: '提醒 Follow-up', rows, mine, show });
});

router.post('/reminders', (req, res) => {
  const due = dates.isValidDate(req.body.due_date) ? req.body.due_date : dates.today();
  const title = str(req.body.title);
  if (title) req.db.prepare('INSERT INTO reminders (deal_id, due_date, title) VALUES (?, ?, ?)').run(int(req.body.deal_id), due, title);
  res.redirect(req.body.back || '/reminders');
});

router.post('/reminders/:id/done', (req, res) => {
  const r = req.db.prepare('SELECT * FROM reminders WHERE id = ?').get(req.params.id);
  if (r) {
    req.db.prepare(`UPDATE reminders SET done = 1, done_at = datetime('now'), done_by = ? WHERE id = ?`).run(req.user.id, r.id);
    if (r.deal_id && str(req.body.note)) logActivity(req.db, r.deal_id, req.user.id, 'note', `完成提醒「${r.title}」：${str(req.body.note)}`);
  }
  res.redirect(req.body.back || '/reminders');
});

router.post('/reminders/:id/snooze', (req, res) => {
  const days = int(req.body.days) || 1;
  req.db.prepare(`UPDATE reminders SET due_date = ? WHERE id = ? AND done = 0`).run(dates.addDays(dates.today(), days), req.params.id);
  res.redirect(req.body.back || '/reminders');
});

module.exports = router;
