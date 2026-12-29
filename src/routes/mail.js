'use strict';
// Email Inbox and Sent: customer emails pulled in from the company mailbox, and the mailbox settings (Owner).
const crypto = require('crypto');
const express = require('express');
const { requirePerm } = require('../app');
const { str, int, waPhone } = require('../util');
const Mail = require('../lib/mail');
const Intake = require('../lib/intake');
const E = require('../lib/enquiry');
const dates = require('../lib/dates');
const WaCloud = require('../lib/wacloud');

const router = express.Router();

// Who pressed Send in the BO, for an outgoing message `m`. Empty = sent outside the BO (webmail, phone).
// Replies from before `sent_by` existed: marked sent moments after going out, so match on address, subject and time.
const SENDER = `COALESCE((SELECT name FROM users WHERE id = m.sent_by), (SELECT u.name FROM mail_drafts d JOIN messages i ON i.id = d.message_id JOIN users u ON u.id = d.sent_by
  WHERE d.status = 'sent' AND i.addr = m.addr AND d.subject = m.subject AND d.sent_at BETWEEN m.sent_at AND datetime(m.sent_at, '+5 minutes')
  ORDER BY d.sent_at LIMIT 1))`;

router.get(['/email', '/email/sent'], requirePerm('crm_edit'), async (req, res) => {
  const db = req.db;
  const sent = req.path === '/email/sent';
  // Each email with the enquiries of the contact who has that address (none = not a customer yet).
  const rows = await db.all(`SELECT m.*, (SELECT k.id FROM contacts k WHERE lower(k.email) = m.addr ORDER BY k.id DESC LIMIT 1) contact_id${sent ? `, ${SENDER} sender` : ''}
    FROM messages m WHERE m.channel = 'email' AND m.direction = ? ORDER BY m.sent_at DESC LIMIT 200`, sent ? 'out' : 'in');
  for (const m of rows) {
    m.deal = m.contact_id ? await db.get('SELECT id, title FROM deals WHERE contact_id = ? ORDER BY id DESC LIMIT 1', m.contact_id) : null;
  }
  if (sent) for (const m of rows) m.people = Mail.recipientsOf(m);
  // What was read from each email: how many details are still missing.
  const cat = await E.catalogue(db);
  const read = Object.fromEntries((await db.all(`SELECT * FROM mail_intake WHERE status IN ('open', 'asked')`)).map((i) => [i.message_id, i]));
  for (const m of rows) {
    const i = read[m.id];
    if (i) m.intake = { status: i.status, missing: Intake.missing(JSON.parse(i.data), cat).length };
  }
  const cfg = await Mail.getMailSettings(db);
  res.set('Cache-Control', 'no-store'); // going Back from an email must show it as read
  res.render('email_inbox', { title: sent ? '已发送' : '收件箱', sent, rows, cfg, ready: !!(cfg.host && cfg.user && cfg.pass) });
});

// ---------- Compose: a new email ----------
// Every opened form carries its own id, which becomes the email's Message-ID: a second click or a reload cannot send it twice.
const sending = new Set();
const MAX_PEOPLE = 50;

async function composePage(req, res, form, error) {
  const cfg = await Mail.getMailSettings(req.db);
  res.set('Cache-Control', 'no-store'); // Back after sending gives an empty form, not the sent one
  res.render('email_compose', { title: '写邮件', form, error, from: cfg.user, ready: !!(cfg.smtpHost && cfg.user && cfg.pass) });
}

router.get('/email/compose', requirePerm('crm_edit'), (req, res) => composePage(req, res, { id: crypto.randomBytes(16).toString('hex') }));

router.post('/email/compose', requirePerm('crm_edit'), async (req, res) => {
  const db = req.db;
  const b = req.body;
  const form = {
    id: /^[0-9a-f]{32}$/.test(b.id) ? b.id : crypto.randomBytes(16).toString('hex'),
    to: String(b.to || '').slice(0, 5000), cc: String(b.cc || '').slice(0, 5000),
    subject: String(b.subject || '').replace(/[\r\n]+/g, ' ').trim().slice(0, 300),
    body: String(b.body || '').replace(/\r\n?/g, '\n').trimEnd().slice(0, 50000),
  };
  const to = Mail.parseAddresses(form.to);
  const cc = Mail.parseAddresses(form.cc);
  cc.list = cc.list.filter((c) => !to.list.some((p) => p.address === c.address));
  const bad = [...to.bad, ...cc.bad];
  // Whatever is wrong, the page comes back with everything that was typed.
  if (bad.length) return composePage(req, res, form, req.t('这些不是正确的 email 地址：{x}', { x: bad.join(', ') }));
  if (!to.list.length) return composePage(req, res, form, req.t('请填写寄给谁。'));
  if (to.list.length + cc.list.length > MAX_PEOPLE) return composePage(req, res, form, req.t('一次最多寄给 {n} 个地址。', { n: MAX_PEOPLE }));
  if (!form.subject) return composePage(req, res, form, req.t('请填写主题。'));
  if (!form.body.trim()) return composePage(req, res, form, req.t('请填写内容。'));
  const already = sending.has(form.id) || await db.get(`SELECT 1 FROM messages WHERE ext_id LIKE ?`, `email:<${form.id}@%`);
  // Checked again after the wait above: two clicks at the same moment.
  if (already || sending.has(form.id)) { req.flash('error', '这封邮件已经寄出，或者正在寄出。'); return res.redirect('/email/sent'); }
  sending.add(form.id);
  let refused;
  try {
    refused = await Mail.sendMail(db, { to: to.list, cc: cc.list, subject: form.subject, text: form.body + '\n', sentBy: req.user.id, id: form.id }, req.app.locals.mailOpts);
  } catch (e) {
    sending.delete(form.id);
    return composePage(req, res, form, req.t('没有寄出：{e}', { e: e.message === 'mailbox not set up' ? req.t('还没连上公司邮箱。') : e.message }));
  }
  if (refused.length) req.flash('error', req.t('已寄出，但这些地址被拒收：{x}', { x: refused.join(', ') }));
  else req.flash('ok', req.t('已寄给 {x}。', { x: [...to.list, ...cc.list].map((p) => p.address).join(', ') }));
  res.redirect('/email/sent');
});

// One whole email, as plain text only: senders are strangers, so none of their HTML, scripts or pictures are loaded.
router.get('/email/:id', requirePerm('crm_edit'), async (req, res, next) => {
  if (!/^\d+$/.test(req.params.id)) return next();
  const db = req.db;
  const m = await db.get(`SELECT m.*, (SELECT k.id FROM contacts k WHERE lower(k.email) = m.addr ORDER BY k.id DESC LIMIT 1) contact_id, ${SENDER} sender
    FROM messages m WHERE m.id = ? AND m.channel = 'email'`, Number(req.params.id));
  if (!m) return next();
  const deal = m.contact_id ? await db.get('SELECT id, title FROM deals WHERE contact_id = ? ORDER BY id DESC LIMIT 1', m.contact_id) : null;
  let files = [];
  try { files = JSON.parse(m.attachments) || []; } catch (e) { /* none saved */ }
  if (!m.read_at) {
    await db.run('UPDATE messages SET read_at = ? WHERE id = ? AND read_at IS NULL', Mail.sqlTime(new Date()), m.id);
    res.locals.mailUnread = await Mail.unreadCount(db);
  }
  res.locals.navPath = m.direction === 'in' ? '/email' : '/email/sent';
  const intake = await Intake.getIntake(db, m.id);
  const cat = await E.catalogue(db);
  if (intake && intake.data) {
    intake.missing = Intake.missing(intake.data, cat);
    intake.products = [...cat.durian, ...cat.fruit, ...cat.service].filter((p) => intake.data.items[p.id] !== undefined).map((p) => p.name);
    if (intake.deal_id) intake.deal = await db.get('SELECT id, title FROM deals WHERE id = ?', intake.deal_id);
  }
  const draft = await db.get('SELECT d.*, u.name sender FROM mail_drafts d LEFT JOIN users u ON u.id = d.sent_by WHERE d.message_id = ?', m.id);
  res.render('email_view', { title: '邮件', m, people: Mail.recipientsOf(m), deal, intake, draft, files, bodyHtml: Mail.textToHtml(m.full_text || m.body) });
});

// ---------- Reply to a customer's email ----------
// The text may have been prepared by the system; it goes out only from the Send button on this page.
const incoming = (db, id) => (/^\d+$/.test(id) ? db.get(`SELECT * FROM messages WHERE id = ? AND channel = 'email' AND direction = 'in'`, Number(id)) : null);

router.get('/email/:id/reply', requirePerm('crm_edit'), async (req, res, next) => {
  const m = await incoming(req.db, req.params.id);
  if (!m) return next();
  let draft = await req.db.get('SELECT * FROM mail_drafts WHERE message_id = ?', m.id);
  if (!draft) draft = { status: 'draft', ...Intake.draftFor(m, null, await E.catalogue(req.db), req.settings) };
  if (draft.status === 'sent') return res.redirect('/email/' + m.id);
  const intake = await Intake.getIntake(req.db, m.id);
  const cfg = await Mail.getMailSettings(req.db);
  res.locals.navPath = '/email';
  res.render('email_reply', { title: '回复邮件', m, draft, from: cfg.user, prepared: !!(intake && intake.data && ['open', 'asked'].includes(intake.status)), bodyHtml: Mail.textToHtml(m.full_text || m.body) });
});

router.post('/email/:id/reply', requirePerm('crm_edit'), async (req, res, next) => {
  const db = req.db;
  const m = await incoming(db, req.params.id);
  if (!m) return next();
  const back = `/email/${m.id}/reply`;
  const subject = (str(req.body.subject) || 'Re:').replace(/[\r\n]+/g, ' ').slice(0, 300);
  const body = String(req.body.body || '').replace(/\r\n?/g, '\n').trim().slice(0, 50000);
  // Being sent by someone else right now, or already sent: change nothing. "sending" for over 5 minutes means the app stopped halfway.
  const free = `(status = 'draft' OR (status = 'sending' AND updated_at < datetime('now', '-5 minutes')))`;
  const saved = await db.run(`INSERT INTO mail_drafts (message_id, subject, body) VALUES (?, ?, ?)
    ON CONFLICT(message_id) DO UPDATE SET subject = excluded.subject, body = excluded.body, updated_at = datetime('now'), status = 'draft' WHERE ${free}`, m.id, subject, body);
  if (!Number(saved.changes)) { req.flash('error', '这封回信已经寄出，或者正在寄出。'); return res.redirect('/email/' + m.id); }
  if (req.body.action !== 'send') { req.flash('ok', '草稿已保存，还没有寄出。'); return res.redirect(back); }
  if (!body) { req.flash('error', '回信没有内容。'); return res.redirect(back); }
  const claim = await db.run(`UPDATE mail_drafts SET status = 'sending', updated_at = datetime('now') WHERE message_id = ? AND status = 'draft'`, m.id);
  if (!Number(claim.changes)) { req.flash('error', '这封回信已经寄出，或者正在寄出。'); return res.redirect('/email/' + m.id); }
  const quoted = String(m.full_text || m.body || '').slice(0, 20000).split('\n').map((l) => '> ' + l).join('\n');
  try {
    // Always to the address the email came from, never one posted by the page.
    await Mail.sendMail(db, { to: [{ address: m.addr, name: m.name || '' }], sentBy: req.user.id, subject, text: `${body}\n\nOn ${dates.display(Intake.sentDay(m))}, ${m.name || ''} <${m.addr}> wrote:\n${quoted}\n`,
      replyTo: /^email:<.+>$/.test(m.ext_id) ? m.ext_id.slice(6) : null }, req.app.locals.mailOpts);
  } catch (e) {
    await db.run(`UPDATE mail_drafts SET status = 'draft', updated_at = datetime('now') WHERE message_id = ?`, m.id);
    req.flash('error', req.t('没有寄出：{e}', { e: e.message === 'mailbox not set up' ? req.t('还没连上公司邮箱。') : e.message }));
    return res.redirect(back);
  }
  await db.run(`UPDATE mail_drafts SET status = 'sent', sent_by = ?, sent_at = datetime('now'), updated_at = datetime('now') WHERE message_id = ?`, req.user.id, m.id);
  await Intake.asked(db, m.id);
  req.flash('ok', req.t('已寄给 {x}。', { x: m.addr }));
  res.redirect('/email/' + m.id);
});

router.post('/email/:id/ignore', requirePerm('crm_edit'), async (req, res) => {
  await Intake.ignore(req.db, Number(req.params.id) || 0);
  res.redirect('/email');
});

// AI that reads the emails (optional). The key is never shown again.
router.post('/settings/ai', requirePerm('settings'), async (req, res) => {
  if (req.body.remove) { await Mail.setSetting(req.db, 'ai_key', ''); await Mail.setSetting(req.db, 'ai_last_error', ''); req.flash('ok', '已关掉 AI，改用免费规则。'); } else if (str(req.body.ai_key)) {
    await Mail.setSetting(req.db, 'ai_key', str(req.body.ai_key));
    await Mail.setSetting(req.db, 'ai_last_error', '');
    req.flash('ok', 'AI key 已保存，新邮件会用 AI 来读。');
  }
  res.redirect('/settings#ai');
});

router.post('/settings/mail', requirePerm('settings'), async (req, res) => {
  const b = req.body;
  await Mail.setSetting(req.db, 'mail_host', str(b.mail_host) || '');
  await Mail.setSetting(req.db, 'mail_port', int(b.mail_port) || 993);
  if (b.smtp_port !== undefined) {
    await Mail.setSetting(req.db, 'smtp_host', str(b.smtp_host) || '');
    await Mail.setSetting(req.db, 'smtp_port', int(b.smtp_port) || 465);
  }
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
  if (!r.skipped) await Intake.processNew(req.db);
  if (r.skipped) req.flash('error', '请先填好邮箱设定。');
  else if (r.error) req.flash('error', req.t('连不上邮箱：{e}', { e: r.error }));
  else req.flash('ok', req.t('邮箱同步好了：新加 {n} 封邮件。', { n: r.added }));
  res.redirect(['/email', '/email/sent'].includes(str(req.body.back)) ? str(req.body.back) : '/settings#mail');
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
