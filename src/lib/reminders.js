'use strict';
const dates = require('./dates');

function upsert(db, { dealId, key, due, title }) {
  db.prepare(`INSERT INTO reminders (deal_id, auto_key, due_date, title) VALUES (?, ?, ?, ?)
    ON CONFLICT(auto_key) DO UPDATE SET due_date = excluded.due_date, title = excluded.title
    WHERE reminders.done = 0`).run(dealId, key, due, title);
}

// Close open automatic reminders for a deal, optionally keeping keys that contain one of `keep`.
function closeAuto(db, dealId, keep = []) {
  const open = db.prepare(`SELECT id, auto_key FROM reminders WHERE deal_id = ? AND done = 0 AND auto_key IS NOT NULL`).all(dealId);
  const upd = db.prepare(`UPDATE reminders SET done = 1, done_at = datetime('now') WHERE id = ?`);
  for (const r of open) if (!keep.some((p) => r.auto_key.includes(p))) upd.run(r.id);
}

function onDealCreated(db, deal) {
  upsert(db, {
    dealId: deal.id, key: `deal:${deal.id}:qualify`, due: dates.addDays(dates.today(), 2),
    title: '资料收集超过 2 天：补问日期、时间、地点、人数、客群',
  });
}

function onQuoteSent(db, settings, quote, sentDate) {
  const days = String(settings.followup_days || '2,5').split(',').map((s) => Number(s.trim())).filter(Boolean);
  db.prepare(`UPDATE reminders SET done = 1, done_at = datetime('now') WHERE deal_id = ? AND done = 0 AND auto_key = ?`)
    .run(quote.deal_id, `deal:${quote.deal_id}:qualify`);
  days.forEach((d, i) => {
    const last = i === days.length - 1;
    upsert(db, {
      dealId: quote.deal_id, key: `quote:${quote.id}:d${d}`, due: dates.addDays(sentDate, d),
      title: last
        ? `报价 ${quote.label} 第 ${d} 天（有效期到）：最后跟进，可更新报价`
        : `报价 ${quote.label} 第 ${d} 天：问客户看了没、有没有问题`,
    });
  });
}

function onConfirmed(db, dealId) {
  closeAuto(db, dealId, ['event:']);
  upsert(db, { dealId, key: `deal:${dealId}:deposit`, due: dates.today(), title: '已确认：提醒客户付订金 Deposit' });
}

function onEventScheduled(db, settings, event, balanceDue) {
  const d = event.event_date;
  const id = event.deal_id;
  upsert(db, { dealId: id, key: `event:${event.id}:d7`, due: dates.addDays(d, -7), title: '活动前 7 天：确认人数、场地、榴莲订货量' });
  if (balanceDue) upsert(db, { dealId: id, key: `event:${event.id}:balance`, due: balanceDue, title: `收尾款（活动前 ${settings.balance_working_days} 个工作日）` });
  upsert(db, { dealId: id, key: `event:${event.id}:d1`, due: dates.addDays(d, -1), title: '活动前 1 天：出车、人手、物资清单' });
}

function onEventDone(db, event) {
  upsert(db, { dealId: event.deal_id, key: `event:${event.id}:review`, due: dates.addDays(event.event_date, 2), title: '活动后：要 Google Review / 客户照片' });
  upsert(db, {
    dealId: event.deal_id, key: `event:${event.id}:anniv`, due: dates.addMonths(dates.addYears(event.event_date, 1), -2),
    title: '去年办过活动：周年前 2 个月回访，问今年要不要再办',
  });
}

function onNextTime(db, dealId, recallDate) {
  closeAuto(db, dealId);
  upsert(db, { dealId, key: `deal:${dealId}:recall`, due: recallDate, title: 'Next Time 客户：榴莲季快到了，回访问今年要不要办' });
}

// Fully paid: keep only the after-event reminders (review, anniversary).
function onPaid(db, dealId) {
  closeAuto(db, dealId, [':review', ':anniv']);
}

// Lost or cancelled: nothing left to chase.
function onLost(db, dealId) {
  closeAuto(db, dealId);
}

module.exports = { upsert, closeAuto, onDealCreated, onQuoteSent, onConfirmed, onEventScheduled, onEventDone, onNextTime, onPaid, onLost };
