'use strict';
// Desktop notifications: turn on/off per browser, test, and the cron link.
const express = require('express');
const push = require('../lib/push');

const router = express.Router();

router.get('/push/key', async (req, res) => {
  res.json({ key: (await push.vapidKeys(req.db)).publicKey });
});

router.post('/push/subscribe', async (req, res) => {
  const s = req.body && req.body.subscription;
  const keys = (s && s.keys) || {};
  if (!s || !/^https:\/\//.test(String(s.endpoint || '')) || !keys.p256dh || !keys.auth) return res.status(400).json({ ok: false });
  await req.db.run(`INSERT INTO push_subs (user_id, endpoint, p256dh, auth, lang) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(endpoint) DO UPDATE SET user_id = excluded.user_id, p256dh = excluded.p256dh, auth = excluded.auth, lang = excluded.lang`,
  req.user.id, String(s.endpoint), String(keys.p256dh), String(keys.auth), req.lang);
  // Reminders already showing in the bell are not pushed again.
  const { items } = await require('../lib/reminders').bellFor(req.db, req.user.role, require('../lib/dates').today(), 500);
  for (const r of items) await req.db.run('INSERT OR IGNORE INTO push_log (user_id, reminder_id) VALUES (?, ?)', req.user.id, r.id);
  res.json({ ok: true });
});

router.post('/push/unsubscribe', async (req, res) => {
  const endpoint = String((req.body && req.body.endpoint) || '');
  await req.db.run('DELETE FROM push_subs WHERE endpoint = ? AND user_id = ?', endpoint, req.user.id);
  res.json({ ok: true });
});

router.post('/push/test', async (req, res) => {
  const endpoint = String((req.body && req.body.endpoint) || '');
  const subs = await req.db.all('SELECT * FROM push_subs WHERE user_id = ? AND (? = \'\' OR endpoint = ?)', req.user.id, endpoint, endpoint);
  const sent = await push.sendToSubs(req.db, subs, { title: 'Dury BO', body: req.t('电脑通知已开启，到期的提醒会在这里弹出。'), url: '/', tag: 'test' });
  res.json({ ok: sent > 0, sent });
});

module.exports = router;
