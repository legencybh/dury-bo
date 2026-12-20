'use strict';
// Desktop notifications for the bell: each person gets the reminders of their role.
const crypto = require('crypto');
const webpush = require('./webpush');
const { bellFor } = require('./reminders');
const i18n = require('./i18n');
const dates = require('./dates');

async function setting(db, key, make) {
  const row = await db.get('SELECT value FROM settings WHERE key = ?', key);
  if (row && row.value) return row.value;
  const v = make();
  await db.run('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', key, v);
  return v;
}

async function vapidKeys(db) {
  return JSON.parse(await setting(db, 'push_vapid', () => JSON.stringify(webpush.makeVapidKeys())));
}

async function cronKey(db) {
  return setting(db, 'push_cron_key', () => crypto.randomBytes(18).toString('base64url'));
}

// Malaysia hour (UTC+8). Notifications go out only in working hours.
function myHour(now = new Date()) { return (now.getUTCHours() + 8) % 24; }

async function sendToSubs(db, subs, message, opts = {}) {
  const keys = await vapidKeys(db);
  let sent = 0;
  for (const s of subs) {
    try {
      const r = await webpush.send(s, message, keys, opts);
      if (r.ok) sent++;
      else if (r.gone) await db.run('DELETE FROM push_subs WHERE id = ?', s.id);
      else console.error('push failed', r.status);
    } catch (e) { console.error('push error', e.message); }
  }
  return sent;
}

function messageFor(items, lang, total) {
  const t = i18n.translator(lang);
  const line = (r) => `${t(r.title)}${r.company || r.deal ? ' · ' + (r.company || r.deal) : ''}`;
  if (items.length === 1) {
    const r = items[0];
    return { title: `Dury BO · ${t('提醒')}`, body: line(r), url: r.deal_id ? `/deals/${r.deal_id}` : '/reminders', tag: `rem-${r.id}` };
  }
  const more = total > 3 ? `\n${t('还有 {n} 项…', { n: total - 3 })}` : '';
  return { title: `Dury BO · ${t('{n} 个新提醒', { n: total })}`, body: items.slice(0, 3).map(line).join('\n') + more, url: '/reminders', tag: 'rem-batch' };
}

// Push reminders that are due and not pushed yet. Safe to run often (cron every 15 min).
async function pushDue(db, { now = new Date(), force = false, sendOpts = {} } = {}) {
  if (!force && (myHour(now) < 8 || myHour(now) >= 21)) return { users: 0, sent: 0, skipped: 'outside 8am–9pm' };
  const today = dates.today();
  const users = await db.all(`SELECT DISTINCT u.id, u.role FROM users u JOIN push_subs s ON s.user_id = u.id WHERE u.active = 1`);
  let sent = 0;
  for (const u of users) {
    const { items } = await bellFor(db, u.role, today, 500);
    const pushed = new Set((await db.all('SELECT reminder_id FROM push_log WHERE user_id = ?', u.id)).map((r) => r.reminder_id));
    const fresh = items.filter((r) => !pushed.has(r.id));
    if (!fresh.length) continue;
    const subs = await db.all('SELECT * FROM push_subs WHERE user_id = ?', u.id);
    // One notification per language on this person's devices.
    for (const lang of [...new Set(subs.map((s) => s.lang || 'en'))]) {
      sent += await sendToSubs(db, subs.filter((s) => (s.lang || 'en') === lang), messageFor(fresh.slice(0, 3), lang, fresh.length), sendOpts);
    }
    for (const r of fresh) await db.run('INSERT OR IGNORE INTO push_log (user_id, reminder_id) VALUES (?, ?)', u.id, r.id);
  }
  return { users: users.length, sent };
}

module.exports = { vapidKeys, cronKey, pushDue, sendToSubs, messageFor, myHour };
