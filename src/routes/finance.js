'use strict';
const express = require('express');
const { requirePerm } = require('../app');
const { str, num } = require('../util');
const dates = require('../lib/dates');
const Q = require('../lib/quote');
const C = require('../lib/constants');
const { logActivity, refreshPaid } = require('../services');

const router = express.Router();

router.get('/payments', async (req, res) => {
  const show = req.query.show === 'all' ? 'all' : 'due';
  const rows = await req.db.all(`SELECT p.*, d.title, d.event_date, d.stage, c.name company FROM payments p
    JOIN deals d ON d.id = p.deal_id LEFT JOIN companies c ON c.id = d.company_id
    WHERE (? = 'all' OR p.amount_paid < p.amount_due - 0.004) AND d.stage NOT IN ('cancelled','lost')
    ORDER BY p.due_date LIMIT 1000`, show);
  const outstanding = rows.reduce((s, r) => s + Math.max(0, r.amount_due - r.amount_paid), 0);
  res.render('payments', { title: '收款 Payments', rows, show, outstanding });
});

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
    if (paid !== p.amount_paid) {
      await logActivity(req.db, p.deal_id, req.user.id, 'payment', `收款（${{ deposit: '订金', balance: '尾款', other: '其他' }[p.kind]}）：RM ${paid.toFixed(2)}${str(req.body.reference) ? ' ref ' + str(req.body.reference) : ''}`);
      // Deposit received closes the deposit reminder.
      if (p.kind === 'deposit' && paid >= p.amount_due - 0.004) {
        await req.db.run(`UPDATE reminders SET done = 1, done_at = datetime('now') WHERE auto_key = ? AND done = 0`, `deal:${p.deal_id}:deposit`);
      }
      if (p.kind === 'balance' && paid >= p.amount_due - 0.004) {
        await req.db.run(`UPDATE reminders SET done = 1, done_at = datetime('now') WHERE auto_key LIKE 'event:%:balance' AND deal_id = ? AND done = 0`, p.deal_id);
      }
    }
    await refreshPaid(req.db, p.deal_id, req.user.id);
  }
  res.redirect(req.body.back || '/deals/' + p.deal_id + '#payments');
});

// Daily wholesale durian cost (Owners see it, the Super Owner records it) and suggested selling prices.
router.get('/costs', requirePerm('costs'), async (req, res) => {
  const today = dates.today();
  const current = await Q.costsOn(req.db, today);
  const history = await req.db.all(`SELECT date,
      MAX(CASE WHEN cost_group='MK' THEN cost_per_kg END) MK,
      MAX(CASE WHEN cost_group='BT' THEN cost_per_kg END) BT,
      MAX(CASE WHEN cost_group='BRANDED' THEN cost_per_kg END) BRANDED
    FROM daily_costs GROUP BY date ORDER BY date DESC LIMIT 60`);
  const suggestions = C.COST_GROUPS.map((g) => ({
    ...g, cost: current[g.key] && current[g.key].cost, date: current[g.key] && current[g.key].date,
    margin: req.settings['margin_' + g.key],
    price: current[g.key] ? Q.suggestedPrice(current[g.key].cost, req.settings['margin_' + g.key]) : null,
  }));
  const products = await req.db.all('SELECT * FROM products ORDER BY section, sort, id');
  res.render('costs', { title: '每日进价 Daily Cost', history, suggestions, today, products });
});

router.post('/costs', requirePerm('money_edit'), async (req, res) => {
  const date = dates.isValidDate(req.body.date) ? req.body.date : dates.today();
  for (const g of C.COST_GROUPS) {
    const v = num(req.body[g.key]);
    if (v && v > 0) {
      await req.db.run(`INSERT INTO daily_costs (date, cost_group, cost_per_kg, user_id) VALUES (?, ?, ?, ?)
        ON CONFLICT(date, cost_group) DO UPDATE SET cost_per_kg = excluded.cost_per_kg, user_id = excluded.user_id`, date, g.key, v, req.user.id);
    }
  }
  req.flash('ok', `${dates.display(date)} 进价已记录。`);
  res.redirect('/costs');
});

module.exports = router;
