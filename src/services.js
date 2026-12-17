'use strict';
const dates = require('./lib/dates');
const R = require('./lib/reminders');
const { round2 } = require('./lib/money');
const { STAGE_LABEL } = require('./lib/constants');
const { displayNumber } = require('./lib/quote');

async function logActivity(db, dealId, userId, kind, body) {
  await db.run('INSERT INTO activities (deal_id, user_id, kind, body) VALUES (?, ?, ?, ?)', dealId, userId || null, kind, body);
}

async function setStage(db, dealId, stage, userId, note) {
  const deal = await db.get('SELECT stage FROM deals WHERE id = ?', dealId);
  if (!deal || deal.stage === stage) return false;
  await db.run(`UPDATE deals SET stage = ?, stage_changed_at = datetime('now'), updated_at = datetime('now') WHERE id = ?`, stage, dealId);
  await logActivity(db, dealId, userId, 'stage', `阶段：${STAGE_LABEL[deal.stage]} → ${STAGE_LABEL[stage]}${note ? '（' + note + '）' : ''}`);
  return true;
}

function quoteLabel(q) {
  return displayNumber(q) + (q.option_label ? ` (${q.option_label})` : '');
}

// Customer accepts a quotation: deal confirmed, event created, deposit + balance scheduled, reminders set.
async function acceptQuote(db, settings, quoteId, user) {
  return db.transaction(async (t) => {
    const q = await t.get('SELECT * FROM quotations WHERE id = ?', quoteId);
    const deal = await t.get('SELECT * FROM deals WHERE id = ?', q.deal_id);
    if (!deal.event_date) throw new Error('请先在询问资料里填活动日期，才能确认。');
    await t.run(`UPDATE quotations SET status = 'superseded' WHERE deal_id = ? AND id != ? AND status IN ('draft','sent','accepted')`, deal.id, q.id);
    await t.run(`UPDATE quotations SET status = 'accepted' WHERE id = ?`, q.id);
    await setStage(t, deal.id, 'confirmed', user.id, `客户接受报价 ${quoteLabel(q)}`);

    const kg = (await t.get(`SELECT COALESCE(SUM(qty),0) kg FROM quotation_items WHERE quotation_id = ? AND cost_group IS NOT NULL AND unit = 'kg'`, q.id)).kg;
    let event = await t.get('SELECT * FROM events WHERE deal_id = ?', deal.id);
    if (event) {
      await t.run(`UPDATE events SET quotation_id = ?, event_date = ?, pax = ?, durian_kg = ?, status = CASE WHEN status='cancelled' THEN 'confirmed' ELSE status END WHERE id = ?`, q.id, deal.event_date, q.pax || deal.pax, kg, event.id);
    } else {
      const info = await t.run(`INSERT INTO events (deal_id, quotation_id, event_date, event_time, venue, pax, durian_kg)
        VALUES (?, ?, ?, ?, ?, ?, ?)`, deal.id, q.id, deal.event_date, deal.event_time, deal.venue, q.pax || deal.pax, kg);
      event = { id: Number(info.lastInsertRowid) };
    }
    event = await t.get('SELECT * FROM events WHERE id = ?', event.id);

    // Payments: replace unpaid schedule with one based on this quote.
    await t.run(`DELETE FROM payments WHERE deal_id = ? AND amount_paid = 0 AND kind IN ('deposit','balance')`, deal.id);
    const paid = (await t.get(`SELECT COALESCE(SUM(amount_paid),0) p FROM payments WHERE deal_id = ?`, deal.id)).p;
    const pct = Number(settings.deposit_percent) || 50;
    const deposit = round2(q.total * pct / 100);
    const balanceDue = dates.addWorkingDays(deal.event_date, -(Number(settings.balance_working_days) || 5));
    const ins = 'INSERT INTO payments (deal_id, kind, amount_due, due_date) VALUES (?, ?, ?, ?)';
    if (paid < deposit) await t.run(ins, deal.id, 'deposit', round2(deposit - paid), dates.today());
    await t.run(ins, deal.id, 'balance', round2(q.total - Math.max(paid, deposit)), balanceDue);

    await R.onConfirmed(t, deal.id);
    await R.onEventScheduled(t, settings, event, balanceDue);
    return event;
  });
}

// Event done and nothing owed -> Closed-Paid.
async function refreshPaid(db, dealId, userId) {
  const deal = await db.get('SELECT stage FROM deals WHERE id = ?', dealId);
  if (!deal || deal.stage !== 'done') return;
  const owed = (await db.get(`SELECT COALESCE(SUM(amount_due - amount_paid), 0) o FROM payments WHERE deal_id = ?`, dealId)).o;
  const count = (await db.get(`SELECT COUNT(*) c FROM payments WHERE deal_id = ?`, dealId)).c;
  if (count > 0 && owed <= 0.004) {
    await setStage(db, dealId, 'paid', userId, '款项已收齐');
    await R.onPaid(db, dealId);
  }
}

// Quoted customers who have gone quiet: N days (default 14) after the last quotation was sent,
// with nothing logged since, move to "Next Time" with reason 客户没回复 and a recall date.
const NO_REPLY = '客户没回复';
async function autoNextTime(db, settings, today = dates.today()) {
  const days = Number(settings.auto_next_time_days);
  if (!(days > 0)) return 0;
  const cutoff = dates.addDays(today, -days);
  const rows = await db.all(`SELECT d.id, d.event_date FROM deals d
    WHERE d.stage IN ('quoted','negotiating')
      AND (SELECT MAX(q.sent_at) FROM quotations q WHERE q.deal_id = d.id AND q.status = 'sent') <= ?
      AND NOT EXISTS (SELECT 1 FROM quotations q WHERE q.deal_id = d.id AND q.status = 'sent' AND q.sent_at > ?)
      AND NOT EXISTS (SELECT 1 FROM activities a WHERE a.deal_id = d.id AND substr(a.created_at, 1, 10) > ?)`, cutoff, cutoff, cutoff);
  for (const r of rows) {
    const recall = R.recallDate(settings, r.event_date, today);
    await db.transaction(async (t) => {
      await t.run('UPDATE deals SET recall_date = ?, lost_reasons = ?, lost_note = ? WHERE id = ?', recall, NO_REPLY,
        `报价发出 ${days} 天没回复，系统自动转「等下次」`, r.id);
      await setStage(t, r.id, 'next_time', null, `${NO_REPLY}，${dates.display(recall)} 回访`);
      await R.onNextTime(t, r.id, recall);
    });
  }
  return rows.length;
}

module.exports = { autoNextTime, logActivity, setStage, acceptQuote, refreshPaid, quoteLabel };
