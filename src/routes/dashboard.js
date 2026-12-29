'use strict';
const express = require('express');
const { can } = require('../app');
const dates = require('../lib/dates');
const Q = require('../lib/quote');
const C = require('../lib/constants');
const { waPhone } = require('../util');
const { linkFor } = require('../lib/reminders');

const router = express.Router();

const DAY = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const shortDate = (d, lang) => {
  const t = dates.parse(d);
  if (lang !== 'en') return `${t.getUTCMonth() + 1}月${t.getUTCDate()}日（${dates.weekday(d)}）`;
  return `${DAY[t.getUTCDay()]} ${t.getUTCDate()} ${MON[t.getUTCMonth()]}`;
};
const monthLabel = (d, lang) => {
  const t = dates.parse(d);
  return lang !== 'en' ? `${t.getUTCFullYear()}年${t.getUTCMonth() + 1}月` : `${MON[t.getUTCMonth()]} ${t.getUTCFullYear()}`;
};
const GROUP_LABEL = { MK: 'Musang King D197', BT: 'Black Thorn D200', BRANDED: '名种' };
const GROUP_SHORT = { MK: 'MK', BT: 'BT', BRANDED: '名种' };

// What kind of job a reminder is, from its automatic key.
function reminderTag(key) {
  const k = String(key || '');
  if (/^quote:/.test(k)) return { tag: '跟进', tone: 'orange' };
  if (/:deposit$/.test(k)) return { tag: '收订金', tone: 'red' };
  if (/:balance$/.test(k)) return { tag: '收尾款', tone: 'grey' };
  if (/:qualify$/.test(k)) return { tag: '补资料', tone: 'grey' };
  if (/:recall$/.test(k)) return { tag: '回访', tone: 'orange' };
  if (/:anniv$/.test(k)) return { tag: '周年回访', tone: 'orange' };
  if (/^mail:/.test(k)) return { tag: '新邮件', tone: 'orange' };
  if (/^event:/.test(k)) return { tag: '活动', tone: 'green' };
  return { tag: '提醒', tone: 'grey' };
}

function waLink(phone, name) {
  const p = waPhone(phone);
  if (!p) return null;
  return `https://wa.me/${p}?text=${encodeURIComponent(`Hi ${name || ''}`.trim() + ', ')}`;
}

// Days until 1 June (durian season Jun-Aug); null while the season is on.
function seasonCountdown(today) {
  const m = Number(today.slice(5, 7));
  if (m >= 6 && m <= 8) return null;
  const y = Number(today.slice(0, 4)) + (m > 8 ? 1 : 0);
  return Math.round((dates.parse(`${y}-06-01`) - dates.parse(today)) / 86400000);
}

router.get('/', async (req, res) => {
  const db = req.db;
  const today = dates.today();
  const tomorrow = dates.addDays(today, 1);
  const month = today.slice(0, 7);
  const in14 = dates.addDays(today, 14);
  const since = dates.addYears(today, -1);
  const seeCost = can(req.user, 'see_cost');

  // ---- 1. Today's jobs: due reminders + quotes about to expire + overdue payments, in one list.
  const contactCols = `d.title deal, c.name company, k.name contact, k.salutation, k.phone`;
  const contactJoin = `LEFT JOIN companies c ON c.id = d.company_id LEFT JOIN contacts k ON k.id = d.contact_id`;
  const todo = [];
  const reminders = await db.all(`SELECT r.*, ${contactCols} FROM reminders r LEFT JOIN deals d ON d.id = r.deal_id ${contactJoin}
    WHERE r.done = 0 AND r.due_date <= ? ORDER BY r.due_date LIMIT 60`, today);
  for (const r of reminders) {
    if (/^mail:/.test(r.auto_key || '') && !can(req.user, 'crm_edit')) continue; // emails are for owner and sales
    const t = reminderTag(r.auto_key);
    todo.push({
      ...t, text: `${r.company || r.deal || ''}${r.company || r.deal ? ' · ' : ''}${r.title}`, late: r.due_date < today ? r.due_date : null,
      dealId: r.deal_id, href: /^mail:/.test(r.auto_key || '') ? linkFor(r) : null, reminderId: r.id, wa: ['跟进', '收订金', '收尾款', '回访', '周年回访', '补资料'].includes(t.tag) ? waLink(r.phone, [r.salutation, r.contact].filter(Boolean).join(' ')) : null,
    });
  }
  const expiring = await db.all(`SELECT q.id, q.number, q.version, q.valid_until, ${contactCols}, d.id deal_id FROM quotations q
    JOIN deals d ON d.id = q.deal_id ${contactJoin}
    WHERE q.status = 'sent' AND q.valid_until BETWEEN ? AND ? AND d.stage IN ('quoted','negotiating') ORDER BY q.valid_until`, today, tomorrow);
  for (const q of expiring) {
    const num = q.version > 1 ? `${q.number}-V${q.version}` : q.number;
    todo.push({
      tag: '报价快过期', tone: 'orange', text: `${q.company || q.deal} · ${num} ${q.valid_until === today ? '今天' : '明天'}到期`,
      dealId: q.deal_id, quoteId: q.id, wa: waLink(q.phone, [q.salutation, q.contact].filter(Boolean).join(' ')),
    });
  }
  const remindedPay = new Set(reminders.filter((r) => /:(deposit|balance)$/.test(r.auto_key || '')).map((r) => `${r.deal_id}:${r.auto_key.endsWith('deposit') ? 'deposit' : 'balance'}`));
  const overdue = await db.all(`SELECT p.*, ${contactCols} FROM payments p JOIN deals d ON d.id = p.deal_id ${contactJoin}
    WHERE p.amount_paid < p.amount_due AND p.due_date < ? AND d.stage NOT IN ('cancelled','lost') ORDER BY p.due_date`, today);
  for (const p of overdue) {
    if (remindedPay.has(`${p.deal_id}:${p.kind}`)) continue;
    const days = Math.round((dates.parse(today) - dates.parse(p.due_date)) / 86400000);
    todo.push({
      tag: p.kind === 'deposit' ? '收订金' : (p.kind === 'balance' ? '收尾款' : '收款'), tone: 'red',
      text: `${p.company || p.deal} · RM${(p.amount_due - p.amount_paid).toLocaleString('en-MY', { maximumFractionDigits: 2 })} 逾期 ${days} 天`,
      dealId: p.deal_id, wa: waLink(p.phone, [p.salutation, p.contact].filter(Boolean).join(' ')),
    });
  }
  // Supplier orders not placed yet for events coming up within the supplier's lead time.
  if (can(req.user, 'event_edit')) {
    for (const { event: e, order: o } of await require('../lib/orders').dueOrders(db, today)) {
      todo.push({ tag: '订货', tone: 'orange', text: `${e.title} · ${o.sup ? o.sup.name : req.t(o.label)} ${req.t('还没订')}`, href: `/events/${e.id}#orders`, wa: null });
    }
  }
  const upcomingReminders = (await db.get(`SELECT COUNT(*) c FROM reminders WHERE done = 0 AND due_date > ? AND due_date <= ?`, today, dates.addDays(today, 7))).c;

  // ---- Alert strip
  const needCost = seeCost && !(await db.get('SELECT 1 FROM daily_costs WHERE date = ?', today));
  // Owners: durian whose own selling price no longer reaches the target margin at the latest cost.
  const lowPrices = [];
  if (seeCost) {
    const durian = await db.all('SELECT * FROM products WHERE active = 1 AND cost_group IS NOT NULL ORDER BY sort');
    const cost = await Q.productCosts(db, durian, today);
    lowPrices.push(...durian.filter((p) => Q.belowTarget(req.settings, p.cost_group, p.price, cost[p.id])).map((p) => p.name));
  }
  const alerts = [];
  const expTomorrow = expiring.filter((q) => q.valid_until === tomorrow).length;
  if (expTomorrow) alerts.push(`${expTomorrow} 张报价明天到期。`);
  const overdueDeposits = overdue.filter((p) => p.kind === 'deposit').length;
  if (overdueDeposits) alerts.push(`${overdueDeposits} 笔订金逾期。`);

  // ---- 2. Funnel with amounts (latest live quote per deal)
  const latestQuote = `(SELECT total FROM quotations q WHERE q.deal_id = d.id AND q.status NOT IN ('superseded','rejected') ORDER BY q.id DESC LIMIT 1)`;
  const funnel = [];
  for (const stage of ['new', ...C.PIPELINE_STAGES]) {
    const r = await db.get(`SELECT COUNT(*) n, COALESCE(SUM(${latestQuote}), 0) amount FROM deals d WHERE stage = ?`, stage);
    if (stage === 'new' && !r.n) continue; // only while old enquiries still hold it
    funnel.push({ stage, label: C.STAGE_LABEL[stage], ...r });
  }
  const maxN = Math.max(1, ...funnel.map((f) => f.n));
  const closed = {};
  for (const r of await db.all(`SELECT stage, COUNT(*) n FROM deals WHERE stage IN ('next_time','lost','cancelled') GROUP BY stage`)) closed[r.stage] = r.n;
  const avg = await db.get(`SELECT AVG(julianday(e.created_at) - julianday(d.created_at)) days FROM events e JOIN deals d ON d.id = e.deal_id WHERE e.created_at >= ?`, since);
  const avgDays = avg && avg.days != null ? Math.max(0, Math.round(avg.days)) : null;

  // ---- Tiles
  const wonMonth = await db.get(`SELECT COUNT(*) n, COALESCE(SUM(q.total),0) amount FROM events e JOIN quotations q ON q.id = e.quotation_id
    WHERE substr(e.created_at,1,7) = ? AND e.status != 'cancelled'`, month);
  const talking = await db.get(`SELECT COUNT(*) n, COALESCE(SUM(${latestQuote}),0) amount FROM deals d WHERE stage IN ('quoted','negotiating')`);
  const winRate = await db.get(`SELECT
      SUM(CASE WHEN stage IN ('confirmed','preparing','done','paid') THEN 1 ELSE 0 END) won,
      SUM(CASE WHEN stage IN ('lost','next_time','cancelled') THEN 1 ELSE 0 END) lost
    FROM deals WHERE created_at >= ?`, since);
  const receivable = await db.get(`SELECT COALESCE(SUM(p.amount_due - p.amount_paid),0) total,
      COALESCE(SUM(CASE WHEN p.due_date < ? THEN p.amount_due - p.amount_paid END),0) overdue
    FROM payments p JOIN deals d ON d.id = p.deal_id WHERE p.amount_paid < p.amount_due AND d.stage NOT IN ('cancelled','lost')`, today);
  const next14 = await db.get(`SELECT COUNT(*) n, COALESCE(SUM(pax),0) pax, COALESCE(SUM(durian_kg),0) kg FROM events
    WHERE event_date BETWEEN ? AND ? AND status NOT IN ('cancelled','done')`, today, in14);
  let money = null;
  if (seeCost) {
    money = await db.get(`SELECT COALESCE(SUM(q.total),0) revenue, COALESCE(SUM(q.total_cost),0) cost FROM events e
      JOIN quotations q ON q.id = e.quotation_id WHERE substr(e.event_date,1,7) = ? AND e.status != 'cancelled'`, month);
  }

  // ---- 3. Upcoming events with durian mix and payment status
  const upcoming = await db.all(`SELECT e.*, d.title, c.name company FROM events e JOIN deals d ON d.id = e.deal_id
    LEFT JOIN companies c ON c.id = d.company_id WHERE e.event_date >= ? AND e.status NOT IN ('cancelled','done')
    ORDER BY e.event_date LIMIT 8`, today);
  for (const e of upcoming) {
    e.short = shortDate(e.event_date, req.lang);
    const mix = e.quotation_id ? await db.all(`SELECT cost_group, SUM(qty) kg FROM quotation_items WHERE quotation_id = ? AND cost_group IS NOT NULL AND unit = 'kg'
      GROUP BY cost_group ORDER BY cost_group`, e.quotation_id) : [];
    e.mix = mix.map((m) => `${req.t(GROUP_SHORT[m.cost_group] || m.cost_group)} ${Math.round(m.kg * 10) / 10}`).join(' / ');
    const pays = await db.all('SELECT kind, amount_due, amount_paid FROM payments WHERE deal_id = ?', e.deal_id);
    const dep = pays.find((p) => p.kind === 'deposit');
    const owed = pays.reduce((s, p) => s + p.amount_due - p.amount_paid, 0);
    if (!pays.length) e.pay = null;
    else if (owed <= 0.004) e.pay = { label: '已收齐', tone: 'green' };
    else if (dep && dep.amount_paid < dep.amount_due) e.pay = { label: '等订金', tone: 'orange' };
    else e.pay = { label: '订金已收 · 尾款未收', tone: 'green' };
  }

  // ---- 4. Durian to order for confirmed events in the next 14 days
  const order = await db.all(`SELECT qi.cost_group, SUM(qi.qty) kg FROM events e JOIN quotation_items qi ON qi.quotation_id = e.quotation_id
    WHERE e.event_date BETWEEN ? AND ? AND e.status NOT IN ('cancelled','done') AND qi.cost_group IS NOT NULL AND qi.unit = 'kg'
    GROUP BY qi.cost_group`, today, in14);
  const costs = {};
  if (seeCost) {
    for (const r of await db.all(`SELECT cost_group, cost_per_kg FROM daily_costs d1
      WHERE date = (SELECT MAX(date) FROM daily_costs d2 WHERE d2.cost_group = d1.cost_group AND d2.date <= ?)`, today)) costs[r.cost_group] = r.cost_per_kg;
  }
  const orderRows = C.COST_GROUPS.map((g) => ({
    key: g.key, label: GROUP_LABEL[g.key] || g.label,
    kg: Math.round(((order.find((o) => o.cost_group === g.key) || {}).kg || 0) * 10) / 10, cost: costs[g.key],
  }));

  // ---- 5. Which source works best (12 months)
  const sources = await db.all(`SELECT COALESCE(NULLIF(source,''),'没填') source, COUNT(*) n,
      SUM(CASE WHEN stage IN ('confirmed','preparing','done','paid') THEN 1 ELSE 0 END) won
    FROM deals WHERE created_at >= ? GROUP BY 1 ORDER BY n DESC`, since);

  // ---- 6. Lost / next time / cancelled reasons (12 months)
  const counts = {};
  for (const r of await db.all(`SELECT lost_reasons FROM deals WHERE stage IN ('lost','next_time','cancelled') AND lost_reasons IS NOT NULL AND stage_changed_at >= ?`, since)) {
    for (const reason of r.lost_reasons.split('|')) counts[reason] = (counts[reason] || 0) + 1;
  }
  const lost = Object.entries(counts).sort((a, b) => b[1] - a[1]);
  const lostMax = Math.max(1, ...lost.map((l) => l[1]));

  // ---- 7. Next-time recall list
  const recall = await db.all(`SELECT d.id, d.title, d.recall_date, d.lost_reasons, d.pax, c.name company FROM deals d
    LEFT JOIN companies c ON c.id = d.company_id WHERE d.stage = 'next_time' ORDER BY d.recall_date IS NULL, d.recall_date, d.id LIMIT 8`);
  recall.forEach((r) => { r.month = r.recall_date ? monthLabel(r.recall_date, req.lang) : '-'; r.reason = (r.lost_reasons || '').split('|').filter(Boolean)[0] || ''; });
  const recallTotal = closed.next_time || 0;

  res.render('dashboard', {
    title: '总览', countdown: seasonCountdown(today), needCost, lowPrices, alerts, todo, upcomingReminders,
    funnel, maxN, closed, avgDays, wonMonth, talking, winRate, receivable, next14, money, month,
    upcoming, orderRows, seeCost, sources, lost, lostMax, recall, recallTotal,
  });
});

module.exports = router;
module.exports.seasonCountdown = seasonCountdown;
