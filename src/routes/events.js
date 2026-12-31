'use strict';
const express = require('express');
const { requirePerm, can } = require('../app');
const O = require('../lib/orders');
const EL = require('../lib/eventlist');
const { str, num, int, paging } = require('../util');
const dates = require('../lib/dates');
const R = require('../lib/reminders');
const { staffingCheck, requiredStaff, clashes } = require('../lib/staffing');
const { setStage, logActivity, refreshPaid } = require('../services');

const router = express.Router();

function monthGrid(month) {
  const first = `${month}-01`;
  const firstWd = dates.parse(first).getUTCDay(); // 0 = Sunday
  const start = dates.addDays(first, -((firstWd + 6) % 7)); // Monday start
  const days = [];
  for (let i = 0; i < 42; i++) days.push(dates.addDays(start, i));
  const weeks = [];
  for (let i = 0; i < 42; i += 7) weeks.push(days.slice(i, i + 7));
  while (weeks[weeks.length - 1][0].slice(0, 7) !== month) weeks.pop(); // no week that is all next month
  return weeks;
}

router.get('/events', async (req, res) => {
  const db = req.db;
  const month = /^\d{4}-\d{2}$/.test(req.query.month || '') ? req.query.month : dates.today().slice(0, 7);
  const weeks = monthGrid(month);
  const from = weeks[0][0];
  const to = weeks[weeks.length - 1][6];
  const events = await db.all(`SELECT e.*, d.title, d.setting, d.stage, c.name company,
      (SELECT COUNT(*) FROM event_staff es WHERE es.event_id = e.id AND es.role = 'cutter') cutters,
      (SELECT COUNT(*) FROM event_staff es WHERE es.event_id = e.id AND es.role = 'crew') crew,
      (SELECT COUNT(*) FROM event_staff es WHERE es.event_id = e.id AND es.role = 'pic') pic
    FROM events e JOIN deals d ON d.id = e.deal_id LEFT JOIN companies c ON c.id = d.company_id
    WHERE e.event_date BETWEEN ? AND ? AND e.status != 'cancelled' ORDER BY e.event_date, e.event_time`, from, to);
  for (const e of events) {
    const req2 = requiredStaff(req.settings, { kg: e.durian_kg, pax: e.pax });
    e.staffOk = e.cutters >= req2.cutter && e.crew >= req2.crew && e.pic >= req2.pic;
  }
  const tentative = await db.all(`SELECT d.*, c.name company FROM deals d LEFT JOIN companies c ON c.id = d.company_id
    WHERE d.event_date BETWEEN ? AND ? AND d.stage IN ('quoted','negotiating') ORDER BY d.event_date`, from, to);
  const clashDays = {};
  for (const day of new Set(events.map((e) => e.event_date))) {
    const c = await clashes(db, day);
    if (c.length) clashDays[day] = c.map((x) => x.name);
  }
  const inMonth = events.filter((e) => e.event_date.startsWith(month));
  const summary = {
    count: inMonth.length,
    pax: inMonth.reduce((s, e) => s + (e.pax || 0), 0),
    kg: inMonth.reduce((s, e) => s + (e.durian_kg || 0), 0),
  };
  const prev = dates.addMonths(`${month}-01`, -1).slice(0, 7);
  const next = dates.addMonths(`${month}-01`, 1).slice(0, 7);
  res.render('calendar', { title: '活动日历 Events', month, weeks, events, tentative, clashDays, summary, prev, next });
});

// Event list: what the dashboard cards open. The bottom line adds up every page and equals the card.
const LIST_SIZE = 10;
router.get('/events/list', async (req, res) => {
  const show = ['upcoming', 'past'].includes(req.query.show) ? req.query.show : 'all';
  const sort = Object.prototype.hasOwnProperty.call(EL.SORTS, req.query.sort) ? req.query.sort : 'date';
  const dir = ['asc', 'desc'].includes(req.query.dir) ? req.query.dir : (sort === 'date' && show === 'upcoming' ? 'asc' : 'desc');
  const today = dates.today();
  const stats = {};
  for (const k of Object.keys(EL.WHERE)) stats[k] = await EL.totals(req.db, k, today);
  const pages = Math.max(1, Math.ceil(stats[show].events / LIST_SIZE));
  const page = Math.min(pages, Math.max(1, parseInt(req.query.page, 10) || 1));
  const rows = await EL.rows(req.db, show, today, { sort, dir: dir.toUpperCase(), limit: LIST_SIZE, offset: (page - 1) * LIST_SIZE });
  for (const e of rows) e.mix = EL.mixText(e.grades, req.t);
  res.render('event_list', { title: '活动名单', show, sort, dir, stats, rows, page, pages, pageSize: LIST_SIZE });
});

async function loadEvent(db, id) {
  return await db.get(`SELECT e.*, d.title, d.stage, d.setting, d.event_type, d.guest_type, d.requirements, d.venue_address, d.region, d.durian_allowed, d.durian_unload, d.id deal_id,
      c.name company, c.address company_address, k.name contact, k.salutation, k.position, k.phone, k.email FROM events e JOIN deals d ON d.id = e.deal_id
      LEFT JOIN companies c ON c.id = d.company_id LEFT JOIN contacts k ON k.id = d.contact_id WHERE e.id = ?`, id);
}

router.get('/events/:id', async (req, res) => {
  const db = req.db;
  const e = await loadEvent(db, req.params.id);
  if (!e) return res.status(404).render('message', { title: '找不到', message: '没有这场活动。' });
  const assigned = await db.all(`SELECT es.*, s.name, s.phone FROM event_staff es JOIN staff s ON s.id = es.staff_id WHERE event_id = ? ORDER BY role, s.name`, e.id);
  const check = staffingCheck(req.settings, e, assigned);
  const staff = await db.all('SELECT * FROM staff WHERE active = 1 ORDER BY name');
  // Who is already booked elsewhere that day.
  const busy = {};
  for (const r of await db.all(`SELECT es.staff_id, d.title FROM event_staff es JOIN events e2 ON e2.id = es.event_id JOIN deals d ON d.id = e2.deal_id
      WHERE e2.event_date = ? AND e2.id != ? AND e2.status != 'cancelled'`, e.event_date, e.id)) busy[r.staff_id] = r.title;
  const items = e.quotation_id ? await db.all('SELECT * FROM quotation_items WHERE quotation_id = ? ORDER BY section, sort', e.quotation_id) : [];
  const quote = e.quotation_id ? await db.get('SELECT * FROM quotations WHERE id = ?', e.quotation_id) : null;
  const sameDay = await db.all(`SELECT e2.id, d.title, e2.event_time FROM events e2 JOIN deals d ON d.id = e2.deal_id WHERE e2.event_date = ? AND e2.id != ? AND e2.status != 'cancelled'`, e.event_date, e.id);
  const orders = await O.eventOrders(db, e, req.t);
  const pay = await db.get('SELECT COALESCE(SUM(amount_due), 0) due, COALESCE(SUM(amount_paid), 0) paid FROM payments WHERE deal_id = ?', e.deal_id);
  res.render('event', { title: e.title, e, assigned, check, staff, busy, items, quote, sameDay, orders, pay, seeCost: can(req.user, 'see_cost') });
});

router.post('/events/:id', requirePerm('event_edit'), async (req, res) => {
  const b = req.body;
  await req.db.run(`UPDATE events SET event_time=?, assemble_time=?, vehicle=?, venue=?, site_contact=?, site_phone=?, site_notes=?,
      pax=?, durian_kg=?, actual_kg=?, leftover_kg=?, actual_expenses=?, feedback=? WHERE id = ?`, str(b.event_time), str(b.assemble_time), str(b.vehicle), str(b.venue), str(b.site_contact), str(b.site_phone), str(b.site_notes),
      int(b.pax), num(b.durian_kg), num(b.actual_kg), num(b.leftover_kg), num(b.actual_expenses), str(b.feedback), req.params.id);
  req.flash('ok', '已保存。');
  res.redirect('/events/' + req.params.id);
});

// Supplier orders: change the supplier for this event, or the order status.
router.post('/events/:id/orders/:cat', requirePerm('event_edit'), async (req, res) => {
  const e = await req.db.get('SELECT id FROM events WHERE id = ?', req.params.id);
  const cat = req.params.cat;
  if (!e || !require('../lib/constants').SUPPLIER_CATS.some((c) => c.key === cat)) return res.redirect('/events');
  const b = req.body;
  if (b.supplier_id !== undefined) {
    const sup = int(b.supplier_id) ? await req.db.get('SELECT id FROM suppliers WHERE id = ? AND active = 1', int(b.supplier_id)) : null;
    await O.setOrder(req.db, e.id, cat, { supplier_id: sup ? sup.id : null, status: 'none' });
  }
  if (O.STATUSES.includes(b.status)) await O.setOrder(req.db, e.id, cat, { status: b.status });
  // "Order on WhatsApp" opens WhatsApp with the order typed in, and marks the order as ordered.
  if (b.go && /^https:\/\/wa\.me\//.test(b.go)) return res.redirect(b.go);
  res.redirect(`/events/${e.id}#orders`);
});

router.post('/events/:id/staff', requirePerm('event_edit'), async (req, res) => {
  const role = req.body.role;
  const staffId = int(req.body.staff_id);
  if (staffId && ['cutter', 'crew', 'pic'].includes(role)) {
    await req.db.run('INSERT OR IGNORE INTO event_staff (event_id, staff_id, role) VALUES (?, ?, ?)', req.params.id, staffId, role);
  }
  res.redirect('/events/' + req.params.id + '#staff');
});

router.post('/events/:id/staff/:esid/remove', requirePerm('event_edit'), async (req, res) => {
  await req.db.run('DELETE FROM event_staff WHERE id = ? AND event_id = ?', req.params.esid, req.params.id);
  res.redirect('/events/' + req.params.id + '#staff');
});

router.post('/events/:id/status', requirePerm('event_edit'), async (req, res) => {
  const db = req.db;
  const e = await loadEvent(db, req.params.id);
  const status = req.body.status;
  if (!['preparing', 'ready', 'done'].includes(status)) return res.redirect('/events/' + e.id);
  if (status === 'ready') {
    const assigned = await db.all('SELECT role FROM event_staff WHERE event_id = ?', e.id);
    const check = staffingCheck(req.settings, e, assigned);
    if (!check.ok) {
      req.flash('error', '人手还不够，不能确认出车：' + Object.entries(check.missing).map(([k, n]) => `${{ cutter: '刀手', crew: '服务员', pic: '客户对接' }[k]} 缺 ${n} 人`).join('，'));
      return res.redirect('/events/' + e.id + '#staff');
    }
  }
  await db.run('UPDATE events SET status = ? WHERE id = ?', status, e.id);
  await logActivity(db, e.deal_id, req.user.id, 'note', `活动状态：${status}`);
  if (status === 'preparing' || status === 'ready') {
    if (e.stage === 'confirmed') await setStage(db, e.deal_id, 'preparing', req.user.id);
  }
  if (status === 'done') {
    await setStage(db, e.deal_id, 'done', req.user.id);
    await R.onEventDone(db, e);
    await refreshPaid(db, e.deal_id, req.user.id);
  }
  res.redirect('/events/' + e.id);
});

// Staff master list (cutters, crew, PIC).
router.get('/staff', async (req, res) => {
  const p = paging(req.query.page, (await req.db.get('SELECT COUNT(*) n FROM staff')).n);
  const rows = await req.db.all(`SELECT s.*, (SELECT COUNT(*) FROM event_staff es JOIN events e ON e.id = es.event_id
      WHERE es.staff_id = s.id AND e.event_date >= ?) upcoming FROM staff s ORDER BY active DESC, name, id LIMIT ? OFFSET ?`, dates.today(), p.pageSize, p.offset);
  res.render('staff', { title: '员工 Staff', rows, ...p });
});

router.post('/staff', requirePerm('staff_edit'), async (req, res) => {
  const name = str(req.body.name);
  if (name) {
    await req.db.run('INSERT INTO staff (name, phone, can_cut, can_crew, can_pic) VALUES (?,?,?,?,?)', name, str(req.body.phone), req.body.can_cut ? 1 : 0, req.body.can_crew ? 1 : 0, req.body.can_pic ? 1 : 0);
  }
  res.redirect('/staff');
});

router.post('/staff/:id', requirePerm('staff_edit'), async (req, res) => {
  const b = req.body;
  await req.db.run('UPDATE staff SET name=?, phone=?, can_cut=?, can_crew=?, can_pic=?, active=? WHERE id = ?', str(b.name), str(b.phone), b.can_cut ? 1 : 0, b.can_crew ? 1 : 0, b.can_pic ? 1 : 0, b.active ? 1 : 0, req.params.id);
  res.redirect('/staff' + (int(b.page) > 1 ? '?page=' + int(b.page) : '')); // back to the page it was on
});

module.exports = router;
