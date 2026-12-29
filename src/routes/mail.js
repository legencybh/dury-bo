'use strict';
// Email Inbox: customer emails pulled in from the company mailbox, and the mailbox settings (Owner).
const express = require('express');
const { requirePerm } = require('../app');
const { str, int, waPhone } = require('../util');
const Mail = require('../lib/mail');
const WaCloud = require('../lib/wacloud');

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
  res.set('Cache-Control', 'no-store'); // going Back from an email must show it as read
  res.render('email_inbox', { title: '收件箱', rows, cfg, ready: !!(cfg.host && cfg.user && cfg.pass) });
});

// One whole email, as plain text only: senders are strangers, so none of their HTML, scripts or pictures are loaded.
router.get('/email/:id', requirePerm('crm_edit'), async (req, res, next) => {
  if (!/^\d+$/.test(req.params.id)) return next(); // /email/compose
  const db = req.db;
  const m = await db.get(`SELECT m.*, (SELECT k.id FROM contacts k WHERE lower(k.email) = m.addr ORDER BY k.id DESC LIMIT 1) contact_id
    FROM messages m WHERE m.id = ? AND m.channel = 'email'`, Number(req.params.id));
  if (!m) return next();
  const deal = m.contact_id ? await db.get('SELECT id, title FROM deals WHERE contact_id = ? ORDER BY id DESC LIMIT 1', m.contact_id) : null;
  let files = [];
  try { files = JSON.parse(m.attachments) || []; } catch (e) { /* none saved */ }
  if (!m.read_at) {
    await db.run('UPDATE messages SET read_at = ? WHERE id = ? AND read_at IS NULL', Mail.sqlTime(new Date()), m.id);
    res.locals.mailUnread = await Mail.unreadCount(db);
  }
  res.locals.navPath = '/email';
  res.render('email_view', { title: '邮件', m, deal, files, bodyHtml: Mail.textToHtml(m.full_text || m.body) });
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

// WhatsApp page: messages that came in through the official WhatsApp API.
router.get('/whatsapp', requirePerm('crm_edit'), async (req, res) => {
  const db = req.db;
  const rows = await db.all(`SELECT * FROM messages WHERE channel = 'whatsapp' ORDER BY sent_at DESC LIMIT 200`);
  // Match each number to a contact (phones are typed many ways, so compare them as wa.me numbers).
  const byPhone = {};
  for (const k of await db.all(`SELECT id, name, phone FROM contacts WHERE phone IS NOT NULL AND phone != '' ORDER BY id`)) {
    const p = waPhone(k.phone);
    if (p) byPhone[p] = k;
  }
  for (const m of rows) {
    const k = byPhone[m.addr];
    m.contact = k || null;
    m.deal = k ? await db.get('SELECT id, title FROM deals WHERE contact_id = ? ORDER BY id DESC LIMIT 1', k.id) : null;
  }
  const cfg = await WaCloud.getWaSettings(db);
  res.render('whatsapp_inbox', { title: 'WhatsApp', rows, cfg, ready: !!(cfg.appSecret && cfg.phoneId) });
});

// The "Connect WhatsApp" popup finished: finish the connection on the server (fetch from the Settings page).
router.post('/settings/whatsapp/connect', requirePerm('settings'), async (req, res) => {
  try {
    const info = await WaCloud.connect(req.db, { code: String(req.body.code || ''), wabaId: req.body.waba_id, phoneId: req.body.phone_number_id });
    res.json({ ok: true, info });
  } catch (e) {
    await WaCloud.setSetting(req.db, 'wa_last_error', String(e.message || e).slice(0, 300));
    res.status(400).json({ ok: false, error: String(e.message || e) });
  }
});

router.post('/settings/whatsapp', requirePerm('settings'), async (req, res) => {
  const b = req.body;
  await WaCloud.setSetting(req.db, 'wa_phone_id', (str(b.wa_phone_id) || '').replace(/\D/g, ''));
  await WaCloud.setSetting(req.db, 'wa_business_phone', waPhone(str(b.wa_business_phone) || ''));
  // Secrets are never shown again; leaving the box empty keeps the saved one.
  if (b.wa_app_secret) await WaCloud.setSetting(req.db, 'wa_app_secret', String(b.wa_app_secret).trim());
  if (b.wa_token) await WaCloud.setSetting(req.db, 'wa_token', String(b.wa_token).trim());
  await WaCloud.setSetting(req.db, 'wa_app_id', (str(b.wa_app_id) || '').replace(/\D/g, ''));
  await WaCloud.setSetting(req.db, 'wa_config_id', (str(b.wa_config_id) || '').replace(/\D/g, ''));
  req.flash('ok', 'WhatsApp 设定已保存。');
  res.redirect('/settings#whatsapp');
});

module.exports = router;
