'use strict';
// Email Inbox: customer emails pulled in from the company mailbox, and the mailbox settings (Owner).
const express = require('express');
const { requirePerm } = require('../app');
const { str, int } = require('../util');
const Mail = require('../lib/mail');

const router = express.Router();

router.get('/email', requirePerm('crm_edit'), async (req, res) => {
  const db = req.db;
  // Each email with the enquiries of the contact who has that address (none = not a customer yet).
  const rows = await db.all(`SELECT m.*, (SELECT k.id FROM contacts k WHERE lower(k.email) = m.addr ORDER BY k.id DESC LIMIT 1) contact_id
    FROM messages m WHERE m.channel = 'email' ORDER BY m.sent_at DESC LIMIT 200`);
  for (const m of rows) {
    m.deal = m.contact_id ? await db.get('SELECT id, title FROM deals WHERE contact_id = ? ORDER BY id DESC LIMIT 1', m.contact_id) : null;
  }
  const cfg = await Mail.getMailSettings(db);
  res.render('email_inbox', { title: '收件箱', rows, cfg, ready: !!(cfg.host && cfg.user && cfg.pass) });
});

router.post('/settings/mail', requirePerm('settings'), async (req, res) => {
  const b = req.body;
  await Mail.setSetting(req.db, 'mail_host', str(b.mail_host) || '');
  await Mail.setSetting(req.db, 'mail_port', int(b.mail_port) || 993);
  const user = str(b.mail_user) || '';
  const old = await Mail.getMailSettings(req.db);
  if (user !== old.user) await Mail.setSetting(req.db, 'mail_state', '{}'); // another mailbox: start again
  await Mail.setSetting(req.db, 'mail_user', user);
  // The password is never shown again; leaving the box empty keeps the saved one.
  if (b.mail_pass) await Mail.setSetting(req.db, 'mail_pass', String(b.mail_pass));
  req.flash('ok', '邮箱设定已保存。');
  res.redirect('/settings#mail');
});

router.post('/settings/mail/sync', requirePerm('settings'), async (req, res) => {
  const r = await Mail.syncMail(req.db);
  if (r.skipped) req.flash('error', '请先填好邮箱设定。');
  else if (r.error) req.flash('error', req.t('连不上邮箱：{e}', { e: r.error }));
  else req.flash('ok', req.t('邮箱同步好了：新加 {n} 封邮件。', { n: r.added }));
  res.redirect(str(req.body.back) === '/email' ? '/email' : '/settings#mail');
});

module.exports = router;
