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

async function onQuoteSent(db, settings, quote, sentDate) {
  const days = String(settings.followup_days || '2,5').split(',').map((s) => Number(s.trim())).filter(Boolean);
  await db.run(`UPDATE reminders SET done = 1, done_at = datetime('now') WHERE deal_id = ? AND done = 0 AND auto_key = ?`, quote.deal_id, `deal:${quote.deal_id}:qualify`);
  for (const [i, d] of days.entries()) {
    const last = i === days.length - 1;
    await upsert(db, {
      dealId: quote.deal_id, key: `quote:${quote.id}:d${d}`, due: dates.addDays(sentDate, d),
      title: last
        ? `报价 ${quote.label} 第 ${d} 天（有效期到）：最后跟进，可更新报价`
        : `报价 ${quote.label} 第 ${d} 天：问客户看了没、有没有问题`,
    });
  }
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

module.exports = { upsert, closeAuto, onDealCreated, onQuoteSent, onConfirmed, onEventScheduled, onEventDone, onNextTime, onPaid, onLost };
