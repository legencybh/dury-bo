'use strict';
const express = require('express');
const { requirePerm } = require('../app');
const { str, num, int } = require('../util');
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
  if (weeks[5][0].slice(0, 7) !== month) weeks.pop();
  return weeks;
}

router.get('/events', (req, res) => {
  const db = req.db;
  const month = /^\d{4}-\d{2}$/.test(req.query.month || '') ? req.query.month : dates.today().slice(0, 7);
  const weeks = monthGrid(month);
  const from = weeks[0][0];
  const to = weeks[weeks.length - 1][6];
  const events = db.prepare(`SELECT e.*, d.title, d.setting, d.stage, c.name company,
      (SELECT COUNT(*) FROM event_staff es WHERE es.event_id = e.id AND es.role = 'cutter') cutters,
      (SELECT COUNT(*) FROM event_staff es WHERE es.event_id = e.id AND es.role = 'crew') crew,
      (SELECT COUNT(*) FROM event_staff es WHERE es.event_id = e.id AND es.role = 'pic') pic
    FROM events e JOIN deals d ON d.id = e.deal_id LEFT JOIN companies c ON c.id = d.company_id
    WHERE e.event_date BETWEEN ? AND ? AND e.status != 'cancelled' ORDER BY e.event_date, e.event_time`).all(from, to);
  for (const e of events) {
    const req2 = requiredStaff(req.settings, { kg: e.durian_kg, pax: e.pax });
    e.staffOk = e.cutters >= req2.cutter && e.crew >= req2.crew && e.pic >= req2.pic;
  }
  const tentative = db.prepare(`SELECT d.*, c.name company FROM deals d LEFT JOIN companies c ON c.id = d.company_id
    WHERE d.event_date BETWEEN ? AND ? AND d.stage IN ('quoted','negotiating') ORDER BY d.event_date`).all(from, to);
  const clashDays = {};
  for (const day of new Set(events.map((e) => e.event_date))) {
    const c = clashes(db, day);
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

function loadEvent(db, id) {
  return db.prepare(`SELECT e.*, d.title, d.stage, d.setting, d.event_type, d.guest_type, d.requirements, d.id deal_id,
      c.name company, k.name contact, k.phone FROM events e JOIN deals d ON d.id = e.deal_id
      LEFT JOIN companies c ON c.id = d.company_id LEFT JOIN contacts k ON k.id = d.contact_id WHERE e.id = ?`).get(id);
}

router.get('/events/:id', (req, res) => {
  const db = req.db;
  const e = loadEvent(db, req.params.id);
  if (!e) return res.status(404).render('message', { title: '找不到', message: '没有这场活动。' });
  const assigned = db.prepare(`SELECT es.*, s.name, s.phone FROM event_staff es JOIN staff s ON s.id = es.staff_id WHERE event_id = ? ORDER BY role, s.name`).all(e.id);
  const check = staffingCheck(req.settings, e, assigned);
  const staff = db.prepare('SELECT * FROM staff WHERE active = 1 ORDER BY name').all();
  // Who is already booked elsewhere that day.
  const busy = {};
  for (const r of db.prepare(`SELECT es.staff_id, d.title FROM event_staff es JOIN events e2 ON e2.id = es.event_id JOIN deals d ON d.id = e2.deal_id
      WHERE e2.event_date = ? AND e2.id != ? AND e2.status != 'cancelled'`).all(e.event_date, e.id)) busy[r.staff_id] = r.title;
  const items = e.quotation_id ? db.prepare('SELECT * FROM quotation_items WHERE quotation_id = ? ORDER BY section, sort').all(e.quotation_id) : [];
  const quote = e.quotation_id ? db.prepare('SELECT * FROM quotations WHERE id = ?').get(e.quotation_id) : null;
  const sameDay = db.prepare(`SELECT e2.id, d.title, e2.event_time FROM events e2 JOIN deals d ON d.id = e2.deal_id WHERE e2.event_date = ? AND e2.id != ? AND e2.status != 'cancelled'`).all(e.event_date, e.id);
  res.render('event', { title: e.title, e, assigned, check, staff, busy, items, quote, sameDay });
});

router.post('/events/:id', requirePerm('event_edit'), (req, res) => {
  const b = req.body;
  req.db.prepare(`UPDATE events SET event_time=?, assemble_time=?, vehicle=?, venue=?, site_contact=?, site_phone=?, site_notes=?,
      pax=?, durian_kg=?, actual_kg=?, leftover_kg=?, actual_expenses=?, feedback=? WHERE id = ?`)
    .run(str(b.event_time), str(b.assemble_time), str(b.vehicle), str(b.venue), str(b.site_contact), str(b.site_phone), str(b.site_notes),
      int(b.pax), num(b.durian_kg), num(b.actual_kg), num(b.leftover_kg), num(b.actual_expenses), str(b.feedback), req.params.id);
  req.flash('ok', '已保存。');
  res.redirect('/events/' + req.params.id);
});

router.post('/events/:id/staff', requirePerm('event_edit'), (req, res) => {
  const role = req.body.role;
  const staffId = int(req.body.staff_id);
  if (staffId && ['cutter', 'crew', 'pic'].includes(role)) {
    req.db.prepare('INSERT OR IGNORE INTO event_staff (event_id, staff_id, role) VALUES (?, ?, ?)').run(req.params.id, staffId, role);
  }
  res.redirect('/events/' + req.params.id + '#staff');
});

router.post('/events/:id/staff/:esid/remove', requirePerm('event_edit'), (req, res) => {
  req.db.prepare('DELETE FROM event_staff WHERE id = ? AND event_id = ?').run(req.params.esid, req.params.id);
  res.redirect('/events/' + req.params.id + '#staff');
});

router.post('/events/:id/status', requirePerm('event_edit'), (req, res) => {
  const db = req.db;
  const e = loadEvent(db, req.params.id);
  const status = req.body.status;
  if (!['preparing', 'ready', 'done'].includes(status)) return res.redirect('/events/' + e.id);
  if (status === 'ready') {
    const assigned = db.prepare('SELECT role FROM event_staff WHERE event_id = ?').all(e.id);
    const check = staffingCheck(req.settings, e, assigned);
    if (!check.ok) {
      req.flash('error', '人手还不够，不能确认出车：' + Object.entries(check.missing).map(([k, n]) => `${{ cutter: '刀手', crew: 'Service Crew', pic: 'PIC' }[k]} 缺 ${n} 人`).join('，'));
      return res.redirect('/events/' + e.id + '#staff');
    }
  }
  db.prepare('UPDATE events SET status = ? WHERE id = ?').run(status, e.id);
  logActivity(db, e.deal_id, req.user.id, 'note', `活动状态：${status}`);
  if (status === 'preparing' || status === 'ready') {
    if (e.stage === 'confirmed') setStage(db, e.deal_id, 'preparing', req.user.id);
  }
  if (status === 'done') {
    setStage(db, e.deal_id, 'done', req.user.id);
    R.onEventDone(db, e);
    refreshPaid(db, e.deal_id, req.user.id);
  }
  res.redirect('/events/' + e.id);
});

// Staff master list (cutters, crew, PIC).
router.get('/staff', (req, res) => {
  const rows = req.db.prepare(`SELECT s.*, (SELECT COUNT(*) FROM event_staff es JOIN events e ON e.id = es.event_id
      WHERE es.staff_id = s.id AND e.event_date >= ?) upcoming FROM staff s ORDER BY active DESC, name`).all(dates.today());
  res.render('staff', { title: '员工 Staff', rows });
});

router.post('/staff', requirePerm('staff_edit'), (req, res) => {
  const name = str(req.body.name);
  if (name) {
    req.db.prepare('INSERT INTO staff (name, phone, can_cut, can_crew, can_pic) VALUES (?,?,?,?,?)')
      .run(name, str(req.body.phone), req.body.can_cut ? 1 : 0, req.body.can_crew ? 1 : 0, req.body.can_pic ? 1 : 0);
  }
  res.redirect('/staff');
});

router.post('/staff/:id', requirePerm('staff_edit'), (req, res) => {
  const b = req.body;
  req.db.prepare('UPDATE staff SET name=?, phone=?, can_cut=?, can_crew=?, can_pic=?, active=? WHERE id = ?')
    .run(str(b.name), str(b.phone), b.can_cut ? 1 : 0, b.can_crew ? 1 : 0, b.can_pic ? 1 : 0, b.active ? 1 : 0, req.params.id);
  res.redirect('/staff');
});

module.exports = router;
