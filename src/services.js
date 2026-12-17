'use strict';
const dates = require('./lib/dates');
const R = require('./lib/reminders');
const { round2 } = require('./lib/money');
const { STAGE_LABEL } = require('./lib/constants');
const { displayNumber } = require('./lib/quote');

function logActivity(db, dealId, userId, kind, body) {
  db.prepare('INSERT INTO activities (deal_id, user_id, kind, body) VALUES (?, ?, ?, ?)').run(dealId, userId || null, kind, body);
}

function setStage(db, dealId, stage, userId, note) {
  const deal = db.prepare('SELECT stage FROM deals WHERE id = ?').get(dealId);
  if (!deal || deal.stage === stage) return false;
  db.prepare(`UPDATE deals SET stage = ?, stage_changed_at = datetime('now'), updated_at = datetime('now') WHERE id = ?`).run(stage, dealId);
  logActivity(db, dealId, userId, 'stage', `阶段：${STAGE_LABEL[deal.stage]} → ${STAGE_LABEL[stage]}${note ? '（' + note + '）' : ''}`);
  return true;
}

function quoteLabel(q) {
  return displayNumber(q) + (q.option_label ? ` (${q.option_label})` : '');
}

// Customer accepts a quotation: deal confirmed, event created, deposit + balance scheduled, reminders set.
function acceptQuote(db, settings, quoteId, user) {
  const tx = db.transaction(() => {
    const q = db.prepare('SELECT * FROM quotations WHERE id = ?').get(quoteId);
    const deal = db.prepare('SELECT * FROM deals WHERE id = ?').get(q.deal_id);
    if (!deal.event_date) throw new Error('请先在询问资料里填活动日期，才能确认。');
    db.prepare(`UPDATE quotations SET status = 'superseded' WHERE deal_id = ? AND id != ? AND status IN ('draft','sent','accepted')`).run(deal.id, q.id);
    db.prepare(`UPDATE quotations SET status = 'accepted' WHERE id = ?`).run(q.id);
    setStage(db, deal.id, 'confirmed', user.id, `客户接受报价 ${quoteLabel(q)}`);

    const kg = db.prepare(`SELECT COALESCE(SUM(qty),0) kg FROM quotation_items WHERE quotation_id = ? AND cost_group IS NOT NULL AND unit = 'kg'`).get(q.id).kg;
    let event = db.prepare('SELECT * FROM events WHERE deal_id = ?').get(deal.id);
    if (event) {
      db.prepare(`UPDATE events SET quotation_id = ?, event_date = ?, pax = ?, durian_kg = ?, status = CASE WHEN status='cancelled' THEN 'confirmed' ELSE status END WHERE id = ?`)
        .run(q.id, deal.event_date, q.pax || deal.pax, kg, event.id);
    } else {
      const info = db.prepare(`INSERT INTO events (deal_id, quotation_id, event_date, event_time, venue, pax, durian_kg)
        VALUES (?, ?, ?, ?, ?, ?, ?)`).run(deal.id, q.id, deal.event_date, deal.event_time, deal.venue, q.pax || deal.pax, kg);
      event = { id: Number(info.lastInsertRowid) };
    }
    event = db.prepare('SELECT * FROM events WHERE id = ?').get(event.id);

    // Payments: replace unpaid schedule with one based on this quote.
    db.prepare(`DELETE FROM payments WHERE deal_id = ? AND amount_paid = 0 AND kind IN ('deposit','balance')`).run(deal.id);
    const paid = db.prepare(`SELECT COALESCE(SUM(amount_paid),0) p FROM payments WHERE deal_id = ?`).get(deal.id).p;
    const pct = Number(settings.deposit_percent) || 50;
    const deposit = round2(q.total * pct / 100);
    const balanceDue = dates.addWorkingDays(deal.event_date, -(Number(settings.balance_working_days) || 5));
    const ins = db.prepare('INSERT INTO payments (deal_id, kind, amount_due, due_date) VALUES (?, ?, ?, ?)');
    if (paid < deposit) ins.run(deal.id, 'deposit', round2(deposit - paid), dates.today());
    ins.run(deal.id, 'balance', round2(q.total - Math.max(paid, deposit)), balanceDue);

    R.onConfirmed(db, deal.id);
    R.onEventScheduled(db, settings, event, balanceDue);
    return event;
  });
  return tx();
}

// Event done and nothing owed -> Closed-Paid.
function refreshPaid(db, dealId, userId) {
  const deal = db.prepare('SELECT stage FROM deals WHERE id = ?').get(dealId);
  if (!deal || deal.stage !== 'done') return;
  const owed = db.prepare(`SELECT COALESCE(SUM(amount_due - amount_paid), 0) o FROM payments WHERE deal_id = ?`).get(dealId).o;
  const count = db.prepare(`SELECT COUNT(*) c FROM payments WHERE deal_id = ?`).get(dealId).c;
  if (count > 0 && owed <= 0.004) {
    setStage(db, dealId, 'paid', userId, '款项已收齐');
    R.onPaid(db, dealId);
  }
}

module.exports = { logActivity, setStage, acceptQuote, refreshPaid, quoteLabel };
