'use strict';
const dates = require('./dates');

async function upsert(db, { dealId, key, due, title }) {
  await db.run(`INSERT INTO reminders (deal_id, auto_key, due_date, title) VALUES (?, ?, ?, ?)
    ON CONFLICT(auto_key) DO UPDATE SET due_date = excluded.due_date, title = excluded.title
    WHERE reminders.done = 0`, dealId, key, due, title);
}

// Close open automatic reminders for a deal, optionally keeping keys that contain one of `keep`.
async function closeAuto(db, dealId, keep = []) {
  const open = await db.all(`SELECT id, auto_key FROM reminders WHERE deal_id = ? AND done = 0 AND auto_key IS NOT NULL`, dealId);
  for (const r of open) {
    if (!keep.some((p) => r.auto_key.includes(p))) await db.run(`UPDATE reminders SET done = 1, done_at = datetime('now') WHERE id = ?`, r.id);
  }
}

async function onDealCreated(db, deal) {
  await upsert(db, {
    dealId: deal.id, key: `deal:${deal.id}:qualify`, due: dates.addDays(dates.today(), 2),
    title: '资料收集超过 2 天：补问日期、时间、地点、人数、客群',
  });
}

// Follow-ups after a quotation is sent (default day 1, 3 and 7).
async function onQuoteSent(db, settings, quote, sentDate) {
  const days = String(settings.followup_days || '1,3,7').split(',').map((s) => Number(s.trim())).filter((n) => n > 0);
  await db.run(`UPDATE reminders SET done = 1, done_at = datetime('now') WHERE deal_id = ? AND done = 0 AND auto_key = ?`, quote.deal_id, `deal:${quote.deal_id}:qualify`);
  for (const [i, d] of days.entries()) {
    let ask;
    if (i === days.length - 1 && days.length > 1) ask = `最后一次跟进，提醒客户报价有效到 ${dates.display(quote.valid_until)}`;
    else if (i === 0) ask = '问客户「收到报价吗？有问题吗？」';
    else ask = '问客户人数 / 日期有没有改';
    await upsert(db, {
      dealId: quote.deal_id, key: `quote:${quote.id}:d${d}`, due: dates.addDays(sentDate, d),
      title: `报价 ${quote.label} 第 ${d} 天：${ask}`,
    });
  }
}

// When to call a "next time" customer again: same date next year minus 2 months,
// or the 1st of the recall month (default May, before the Jun-Aug season) when there is no date.
function recallDate(settings, eventDate, today = dates.today()) {
  if (dates.isValidDate(eventDate)) {
    let d = dates.addMonths(dates.addYears(eventDate, 1), -2);
    while (d <= today) d = dates.addYears(d, 1);
    return d;
  }
  return dates.nextMonthStart(Number(settings.recall_month) || 5, today);
}

async function onConfirmed(db, dealId) {
  await closeAuto(db, dealId, ['event:']);
  await upsert(db, { dealId, key: `deal:${dealId}:deposit`, due: dates.today(), title: '已确认：提醒客户付订金 Deposit' });
}

async function onEventScheduled(db, settings, event, balanceDue) {
  const d = event.event_date;
  const id = event.deal_id;
  await upsert(db, { dealId: id, key: `event:${event.id}:d7`, due: dates.addDays(d, -7), title: '活动前 7 天：确认人数、场地、榴莲订货量' });
  if (balanceDue) await upsert(db, { dealId: id, key: `event:${event.id}:balance`, due: balanceDue, title: `收尾款（活动前 ${settings.balance_working_days} 个工作日）` });
  await upsert(db, { dealId: id, key: `event:${event.id}:d1`, due: dates.addDays(d, -1), title: '活动前 1 天：出车、人手、物资清单' });
}

async function onEventDone(db, event) {
  await upsert(db, { dealId: event.deal_id, key: `event:${event.id}:review`, due: dates.addDays(event.event_date, 2), title: '活动后：要 Google Review / 客户照片' });
  await upsert(db, {
    dealId: event.deal_id, key: `event:${event.id}:anniv`, due: dates.addMonths(dates.addYears(event.event_date, 1), -2),
    title: '去年办过活动：周年前 2 个月回访，问今年要不要再办',
  });
}

async function onNextTime(db, dealId, recallDate) {
  await closeAuto(db, dealId);
  await upsert(db, { dealId, key: `deal:${dealId}:recall`, due: recallDate, title: 'Next Time 客户：榴莲季快到了，回访问今年要不要办' });
}

// Fully paid: keep only the after-event reminders (review, anniversary).
async function onPaid(db, dealId) {
  await closeAuto(db, dealId, [':review', ':anniv']);
}

// Lost or cancelled: nothing left to chase.
async function onLost(db, dealId) {
  await closeAuto(db, dealId);
}

// Which role a reminder is for. Owner sees everything.
// sales: follow-ups, missing info, recalls · ops: event preparation · both: money to collect.
function rolesFor(key) {
  const k = String(key || '');
  if (!k) return ['sales', 'ops'];
  if (/:(deposit|balance)$/.test(k)) return ['sales', 'ops'];
  if (/^event:/.test(k)) return /:(anniv)$/.test(k) ? ['sales'] : ['ops'];
  return ['sales'];
}

function visibleTo(role, key) {
  return role === 'owner' || rolesFor(key).includes(role);
}

// Where a reminder leads: its enquiry, the email it is about, or the list.
function linkFor(r) {
  const mail = /^mail:(\d+)$/.exec(r.auto_key || '');
  return r.deal_id ? `/deals/${r.deal_id}` : mail ? `/email/${mail[1]}` : '/reminders';
}

// Open reminders due today or earlier, for the bell in the top bar.
async function bellFor(db, role, today, limit = 8) {
  const rows = await db.all(`SELECT r.id, r.deal_id, r.due_date, r.title, r.auto_key, d.title deal, c.name company
    FROM reminders r LEFT JOIN deals d ON d.id = r.deal_id LEFT JOIN companies c ON c.id = d.company_id
    WHERE r.done = 0 AND r.due_date <= ? ORDER BY r.due_date ASC, r.id ASC`, today);
  const mine = rows.filter((r) => visibleTo(role, r.auto_key));
  return { count: mine.length, items: mine.slice(0, limit).map((r) => ({ ...r, href: linkFor(r) })) };
}

module.exports = { linkFor, rolesFor, visibleTo, bellFor, recallDate, upsert, closeAuto, onDealCreated, onQuoteSent, onConfirmed, onEventScheduled, onEventDone, onNextTime, onPaid, onLost };
