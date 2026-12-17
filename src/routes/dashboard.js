'use strict';
const express = require('express');
const { can } = require('../app');
const dates = require('../lib/dates');
const C = require('../lib/constants');

const router = express.Router();

router.get('/', (req, res) => {
  const db = req.db;
  const today = dates.today();
  const month = today.slice(0, 7);
  const nextMonth = dates.addMonths(`${month}-01`, 1).slice(0, 7);

  const due = db.prepare(`SELECT r.*, d.title deal, u.name owner FROM reminders r LEFT JOIN deals d ON d.id = r.deal_id
    LEFT JOIN users u ON u.id = d.owner_id WHERE r.done = 0 AND r.due_date <= ? ORDER BY r.due_date LIMIT 50`).all(today);
  const upcomingReminders = db.prepare(`SELECT COUNT(*) c FROM reminders WHERE done = 0 AND due_date > ? AND due_date <= ?`).get(today, dates.addDays(today, 7)).c;

  // Funnel: count + latest live quote value per stage.
  const funnel = C.PIPELINE_STAGES.map((stage) => {
    const r = db.prepare(`SELECT COUNT(*) n, COALESCE(SUM((SELECT total FROM quotations q WHERE q.deal_id = d.id AND q.status != 'superseded' ORDER BY q.id DESC LIMIT 1)), 0) amount
      FROM deals d WHERE stage = ?`).get(stage);
    return { stage, label: C.STAGE_LABEL[stage], ...r };
  });
  const maxN = Math.max(1, ...funnel.map((f) => f.n));

  const eventsFor = (m) => db.prepare(`SELECT COUNT(*) n, COALESCE(SUM(pax),0) pax, COALESCE(SUM(durian_kg),0) kg
    FROM events WHERE substr(event_date,1,7) = ? AND status != 'cancelled'`).get(m);
  const thisMonth = eventsFor(month);
  const nextMonthStats = eventsFor(nextMonth);
  const upcoming = db.prepare(`SELECT e.*, d.title, c.name company FROM events e JOIN deals d ON d.id = e.deal_id
    LEFT JOIN companies c ON c.id = d.company_id WHERE e.event_date >= ? AND e.status NOT IN ('cancelled','done')
    ORDER BY e.event_date LIMIT 8`).all(today);

  const receivable = db.prepare(`SELECT COALESCE(SUM(p.amount_due - p.amount_paid),0) total,
      COALESCE(SUM(CASE WHEN p.due_date < ? THEN p.amount_due - p.amount_paid END),0) overdue
    FROM payments p JOIN deals d ON d.id = p.deal_id WHERE p.amount_paid < p.amount_due AND d.stage NOT IN ('cancelled','lost')`).get(today);

  // Lost reasons, last 12 months.
  const since = dates.addYears(today, -1);
  const counts = {};
  for (const r of db.prepare(`SELECT lost_reasons FROM deals WHERE stage IN ('lost','next_time') AND lost_reasons IS NOT NULL AND stage_changed_at >= ?`).all(since)) {
    for (const reason of r.lost_reasons.split('|')) counts[reason] = (counts[reason] || 0) + 1;
  }
  const lost = Object.entries(counts).sort((a, b) => b[1] - a[1]);
  const lostMax = Math.max(1, ...lost.map((l) => l[1]));

  const winRate = db.prepare(`SELECT
      SUM(CASE WHEN stage IN ('confirmed','preparing','done','paid') THEN 1 ELSE 0 END) won,
      SUM(CASE WHEN stage IN ('lost','next_time','cancelled') THEN 1 ELSE 0 END) lost
    FROM deals WHERE created_at >= ?`).get(since);

  let money = null;
  if (can(req.user, 'see_cost')) {
    money = db.prepare(`SELECT COALESCE(SUM(q.total),0) revenue, COALESCE(SUM(q.total_cost),0) cost FROM events e
      JOIN quotations q ON q.id = e.quotation_id WHERE substr(e.event_date,1,7) = ? AND e.status != 'cancelled'`).get(month);
    const todayCost = db.prepare('SELECT COUNT(*) c FROM daily_costs WHERE date = ?').get(today).c;
    money.needCost = todayCost === 0;
  }

  res.render('dashboard', {
    title: 'Dashboard', due, upcomingReminders, funnel, maxN, thisMonth, nextMonthStats, upcoming, receivable,
    lost, lostMax, winRate, money, month, nextMonth,
  });
});

module.exports = router;
