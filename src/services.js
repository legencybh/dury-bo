'use strict';
const dates = require('./lib/dates');
const R = require('./lib/reminders');
const { round2 } = require('./lib/money');
const { str } = require('./util');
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
    const before = await t.all(`SELECT kind, amount_due, invoice_id FROM payments WHERE deal_id = ? AND amount_paid = 0 AND invoice_id IS NOT NULL`, deal.id);
    await t.run(`DELETE FROM payments WHERE deal_id = ? AND amount_paid = 0 AND kind IN ('deposit','balance')`, deal.id);
    const paid = (await t.get(`SELECT COALESCE(SUM(amount_paid),0) p FROM payments WHERE deal_id = ?`, deal.id)).p;
    const pct = Number(settings.deposit_percent) || 50;
    const deposit = round2(q.total * pct / 100);
    const balanceDue = dates.addWorkingDays(deal.event_date, -(Number(settings.balance_working_days) || 5));
    const ins = 'INSERT INTO payments (deal_id, kind, amount_due, due_date) VALUES (?, ?, ?, ?)';
    if (paid < deposit) await t.run(ins, deal.id, 'deposit', round2(deposit - paid), dates.today());
    await t.run(ins, deal.id, 'balance', round2(q.total - Math.max(paid, deposit)), balanceDue);
    await keepInvoices(t, deal.id, before, user.id);

    await R.onConfirmed(t, deal.id);
    await R.onEventScheduled(t, settings, event, balanceDue);
    return event;
  });
}

// After the schedule is rebuilt: an invoice whose amount is still right stays on its payment. If the amount changed,
// that invoice is void and a new one has to be requested.
async function keepInvoices(db, dealId, before, userId) {
  for (const b of before) {
    await db.run(`UPDATE payments SET invoice_id = ? WHERE id = (SELECT id FROM payments WHERE deal_id = ? AND kind = ? AND amount_paid = 0
      AND invoice_id IS NULL AND ABS(amount_due - ?) < 0.005 LIMIT 1)`, b.invoice_id, dealId, b.kind, b.amount_due);
  }
  for (const i of await db.all('SELECT * FROM invoices WHERE deal_id = ? AND void = 0', dealId)) {
    const sum = (await db.get('SELECT COALESCE(SUM(amount_due), 0) s FROM payments WHERE invoice_id = ?', i.id)).s;
    if (Math.abs(sum - i.amount) >= 0.005) await voidInvoice(db, i, userId, '报价金额改了');
  }
}

async function voidInvoice(db, invoice, userId, why) {
  await db.run('UPDATE payments SET invoice_id = NULL WHERE invoice_id = ?', invoice.id);
  await db.run('UPDATE invoices SET void = 1 WHERE id = ?', invoice.id);
  await logActivity(db, invoice.deal_id, userId, 'payment', invoice.number ? `发票 ${invoice.number} 作废：${why}` : `开发票的请求取消：${why}`);
}

// Payments of one deal (or, with a WHERE clause, of many) with their invoice and the step they are at:
// n = no invoice requested, w = waiting for acc, i = issued but not sent to the customer, s = sent to the customer.
async function paymentRows(db, where, ...args) {
  const rows = await db.all(`SELECT p.*, i.number invoice_no, i.scope invoice_scope, i.amount invoice_amount, i.invoice_date, i.share_token invoice_token,
      i.sent_at invoice_sent, i.requested_at, i.id inv, d.title, d.event_date, d.stage, c.name company,
      (SELECT f.id FROM files f WHERE f.invoice_id = i.id ORDER BY f.id DESC LIMIT 1) invoice_file,
      (SELECT f.id FROM files f WHERE f.payment_id = p.id ORDER BY f.id DESC LIMIT 1) slip_file,
      (SELECT q.number || CASE WHEN q.version > 1 THEN '-V' || q.version ELSE '' END FROM quotations q WHERE q.deal_id = d.id AND q.status = 'accepted' ORDER BY q.id DESC LIMIT 1) quote_no
    FROM payments p JOIN deals d ON d.id = p.deal_id LEFT JOIN companies c ON c.id = d.company_id LEFT JOIN invoices i ON i.id = p.invoice_id
    WHERE ${where} ORDER BY p.id`, ...args);
  const today = dates.today();
  for (const r of rows) {
    r.owe = Math.max(0, round2(r.amount_due - r.amount_paid));
    r.paid = r.owe <= 0.004;
    r.step = !r.inv ? 'n' : !r.invoice_no ? 'w' : !r.invoice_sent ? 'i' : 's';
    r.overdue = !r.paid && !!r.due_date && r.due_date < today;
    // What the coloured label says: paid first, then late, then the invoice step.
    r.label = r.paid ? 'p' : r.overdue && r.step === 's' ? 'o' : r.step;
  }
  return rows;
}

const dealPayments = (db, dealId) => paymentRows(db, 'p.deal_id = ?', dealId);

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

// Find or create the company and contact typed on the enquiry form or on a quotation's Edit Customer page.
// `current` is the deal being edited: its contact is updated in place rather than duplicated.
async function resolveCustomer(db, b, current = {}) {
  let companyId = null;
  const companyName = str(b.company_name);
  const address = str(b.company_address);
  if (companyName) {
    const found = await db.get('SELECT id FROM companies WHERE name = ? COLLATE NOCASE ORDER BY id = ? DESC LIMIT 1', companyName, current.company_id || 0);
    companyId = found ? found.id : Number((await db.run('INSERT INTO companies (name, address, region, source) VALUES (?, ?, ?, ?)', companyName, address, str(b.region), str(b.source))).lastInsertRowid);
    // Still the same company: save exactly what was typed (capital letters fixed, address emptied).
    if (found && found.id === current.company_id) await db.run(`UPDATE companies SET name = ?, address = ${b.company_address === undefined ? 'COALESCE(?, address)' : '?'} WHERE id = ?`, companyName, address, companyId);
    else if (found && address) await db.run('UPDATE companies SET address = ? WHERE id = ?', address, companyId);
  }
  const k = {
    salutation: str(b.contact_salutation), name: str(b.contact_name), phone: str(b.contact_phone),
    email: str(b.contact_email), position: str(b.contact_position),
  };
  let contactId = current.contact_id || null;
  if (!k.name && !k.phone) return { companyId, contactId: null };
  const old = contactId ? await db.get('SELECT * FROM contacts WHERE id = ?', contactId) : null;
  // Same phone, or same name with no other phone: the same person, update. Otherwise a different contact.
  const samePerson = old && ((k.phone && old.phone === k.phone) || (!k.phone || !old.phone || old.phone === k.phone) && (!k.name || old.name.toLowerCase() === k.name.toLowerCase() || old.name === old.phone));
  if (old && samePerson) {
    await db.run('UPDATE contacts SET company_id = COALESCE(?, company_id), salutation = ?, name = ?, phone = ?, email = ?, position = ? WHERE id = ?',
      companyId, k.salutation, k.name || old.name, k.phone, k.email, k.position, old.id);
    return { companyId, contactId: old.id };
  }
  const found = k.phone ? await db.get('SELECT * FROM contacts WHERE phone = ?', k.phone)
    : await db.get('SELECT * FROM contacts WHERE name = ? COLLATE NOCASE AND company_id IS ?', k.name, companyId);
  if (found) {
    await db.run(`UPDATE contacts SET company_id = COALESCE(company_id, ?), salutation = COALESCE(?, salutation), name = COALESCE(?, name),
      email = COALESCE(?, email), position = COALESCE(?, position) WHERE id = ?`, companyId, k.salutation, k.name, k.email, k.position, found.id);
    contactId = found.id;
  } else {
    contactId = Number((await db.run('INSERT INTO contacts (company_id, salutation, name, phone, email, position) VALUES (?,?,?,?,?,?)',
      companyId, k.salutation, k.name || k.phone, k.phone, k.email, k.position)).lastInsertRowid);
  }
  return { companyId, contactId };
}

module.exports = { voidInvoice, paymentRows, dealPayments, autoNextTime, resolveCustomer, logActivity, setStage, acceptQuote, refreshPaid, quoteLabel };
