'use strict';
const express = require('express');
const bcrypt = require('bcryptjs');
const { requirePerm, can } = require('../app');
const { DEFAULT_SETTINGS } = require('../db');
const { str, num, int } = require('../util');
const dates = require('../lib/dates');
const Backup = require('../lib/backup');

const router = express.Router();

// Settings only the Super Owner can change (money_edit); an Owner sees them.
const MONEY_SETTINGS = ['margin_MK', 'margin_BT', 'margin_BRANDED', 'transport_threshold', 'transport_fee_small', 'transport_fee_large_min',
  'transport_fee_large_max', 'deposit_percent', 'balance_working_days', 'terms', 'payment_term', 'bank_details',
  'grade_mix_MK', 'grade_mix_BT', 'grade_mix_BRANDED'];

router.get('/settings', requirePerm('settings'), async (req, res) => {
  const users = await req.db.all('SELECT id, name, username, role, active, is_super FROM users ORDER BY active DESC, name');
  const pushDevices = (await req.db.get('SELECT COUNT(*) c FROM push_subs')).c;
  const cronUrl = `${req.protocol}://${req.get('host')}/cron/push?key=${await require('../lib/push').cronKey(req.db)}`;
  const mail = await require('../lib/mail').getMailSettings(req.db);
  const mailCron = `curl -s "${cronUrl.replace('/cron/push', '/cron/mail')}" > /dev/null`;
  const wa = await require('../lib/wacloud').getWaSettings(req.db);
  const waUrl = `https://${req.get('host')}/webhooks/whatsapp`;
  res.render('settings', { title: '设定 Settings', users, moneySettings: MONEY_SETTINGS, pushDevices, cronCmd: `curl -s "${cronUrl}" > /dev/null`, mail, mailCron, wa, waUrl,
    backupScript: can(req.user, 'backup') && Backup.isFile(req.db) ? await Backup.script(req.db) : null,
    backupFiles: (await req.db.get('SELECT COUNT(*) c FROM backup_files')).c });
});

router.post('/settings', requirePerm('settings'), async (req, res) => {
  const money = can(req.user, 'money_edit');
  for (const key of Object.keys(DEFAULT_SETTINGS)) {
    if (!money && MONEY_SETTINGS.includes(key)) continue;
    // The logo must be a PNG/JPEG data URL (or empty to remove it).
    if (key === 'company_logo' && req.body[key] && !/^data:image\/(png|jpe?g);base64,[A-Za-z0-9+/=]+$/.test(req.body[key])) continue;
    if (req.body[key] !== undefined) {
      await req.db.run('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', key, String(req.body[key]).trim());
    }
  }
  req.flash('ok', '设定已保存。');
  res.redirect('/settings');
});

router.post('/products', requirePerm('money_edit'), async (req, res) => {
  const b = req.body;
  if (str(b.name)) {
    const sort = (await req.db.get('SELECT COALESCE(MAX(sort),0)+1 s FROM products')).s;
    await req.db.run('INSERT INTO products (section, category, name, unit, price, cost, cost_group, sort) VALUES (?,?,?,?,?,?,?,?)', ['A', 'B', 'C'].includes(b.section) ? b.section : 'A', str(b.category) || 'other', str(b.name), str(b.unit) || 'pcs',
        num(b.price, 0), num(b.cost), str(b.cost_group), sort);
  }
  res.redirect('/costs#products');
});

router.post('/products/:id', requirePerm('money_edit'), async (req, res) => {
  const b = req.body;
  await req.db.run('UPDATE products SET name=?, details=?, unit=?, price=?, cost=?, cost_group=?, supplier_id=?, active=? WHERE id = ?', str(b.name), str(b.details), str(b.unit) || 'pcs', num(b.price, 0), num(b.cost), str(b.cost_group), int(b.supplier_id), b.active ? 1 : 0, req.params.id);
  res.redirect('/costs#products');
});

// No Super Owner yet: an Owner can take it for their own account. After that nobody can take it over.
router.post('/users/super', requirePerm('settings'), async (req, res) => {
  const info = await req.db.run(`UPDATE users SET is_super = 1 WHERE id = ? AND role = 'owner' AND active = 1
    AND NOT EXISTS (SELECT 1 FROM users WHERE is_super = 1 AND active = 1)`, req.user.id);
  if (info.changes) req.flash('ok', '你现在是 Super Owner。');
  else req.flash('error', '已经有 Super Owner 了。');
  res.redirect('/settings#users');
});

router.post('/users', requirePerm('users_edit'), async (req, res) => {
  const b = req.body;
  const pw = String(b.password || '');
  if (!str(b.name) || !str(b.username) || pw.length < 8 || !['owner', 'sales', 'ops'].includes(b.role)) {
    req.flash('error', '请填名字、登入名、角色，密码至少 8 个字。');
  } else if (await req.db.get('SELECT 1 FROM users WHERE username = ?', str(b.username))) {
    req.flash('error', '这个登入名已经有人用。');
  } else {
    await req.db.run('INSERT INTO users (name, username, password_hash, role) VALUES (?,?,?,?)', str(b.name), str(b.username), bcrypt.hashSync(pw, 10), b.role);
    req.flash('ok', `已开账号 ${str(b.username)}。`);
  }
  res.redirect('/settings#users');
});

router.post('/users/:id', requirePerm('users_edit'), async (req, res) => {
  const b = req.body;
  const id = int(req.params.id);
  // The Super Owner's account always stays an active Owner.
  const isSuper = !!(await req.db.get('SELECT 1 FROM users WHERE id = ? AND is_super = 1', id));
  const active = isSuper || b.active ? 1 : 0;
  const role = isSuper ? 'owner' : (['owner', 'sales', 'ops'].includes(b.role) ? b.role : 'sales');
  const owners = (await req.db.get(`SELECT COUNT(*) c FROM users WHERE role = 'owner' AND active = 1 AND id != ?`, id)).c;
  if (owners === 0 && (role !== 'owner' || !active)) {
    req.flash('error', '至少要保留一个启用中的 Owner 账号。');
    return res.redirect('/settings#users');
  }
  await req.db.run('UPDATE users SET name = ?, role = ?, active = ? WHERE id = ?', str(b.name), role, active, id);
  if (String(b.password || '').length >= 8) {
    await req.db.run('UPDATE users SET password_hash = ? WHERE id = ?', bcrypt.hashSync(String(b.password), 10), id);
  }
  req.flash('ok', '账号已更新。');
  res.redirect('/settings#users');
});

// Download every table as one JSON file (restore with scripts/restore.js).
router.get('/backup', requirePerm('backup'), async (req, res) => {
  const tables = ['users', 'settings', 'companies', 'contacts', 'deals', 'activities', 'products', 'daily_costs', 'daily_grade_costs', 'quotations',
    'quotation_items', 'events', 'staff', 'event_staff', 'payments', 'invoices', 'reminders']; // files (invoice PDFs, slips) are left out: too big for this backup
  const dump = { app: 'dury-bo', exported_at: new Date().toISOString(), tables: {} };
  for (const t of tables) dump.tables[t] = await req.db.all(`SELECT * FROM ${t}`);
  res.setHeader('Content-Disposition', `attachment; filename="dury-backup-${dates.today()}.json"`);
  res.json(dump);
});

// The whole database in one compressed file, invoice PDFs and slips included: the same file that goes to Google Drive.
router.get('/backup/full', requirePerm('backup'), async (req, res) => {
  if (!Backup.isFile(req.db)) return res.redirect('/backup');
  const data = await Backup.snapshot(req.db);
  res.setHeader('Content-Disposition', `attachment; filename="dury-bo-${Backup.stamp(new Date())}.db.gz"`);
  res.type('application/gzip').send(data);
});

// The Excel summary that goes to Google Drive with the backup.
router.get('/backup/excel', requirePerm('backup'), async (req, res) => {
  const data = await require('../lib/summary').summary(req.db);
  res.setHeader('Content-Disposition', `attachment; filename="dury-bo-summary-${dates.today()}.xlsx"`);
  res.type('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet').send(data);
});

const backupResult = (req, r) => {
  if (r.excelError) req.flash('error', req.t('备份好了，但是 Excel 没有存到：{e}', { e: r.excelError }));
  else if (r.ok) req.flash('ok', '备份好了，已经放进你的 Google Drive。');
  else req.flash('error', r.skipped ? '请先填好 Google 脚本网址。' : req.t('备份失败：{e}', { e: req.t(r.error) }));
};

async function backupNow(req) {
  backupResult(req, await Backup.run(req.db));
  // The PDFs can take minutes the first time: they go up in the background.
  Backup.syncFiles(req.db).catch((e) => console.error('backup files', e.message));
}

// Save the owner's Google script address and make the first backup at once. Empty = switch off.
router.post('/settings/backup', requirePerm('backup'), async (req, res) => {
  const url = str(req.body.backup_url) || '';
  if (url && !Backup.URL_OK.test(url)) {
    req.flash('error', '网址不对：要 https://script.google.com/ 开头、/exec 结尾的那个。');
    return res.redirect('/settings#backup');
  }
  await Backup.connect(req.db, url);
  if (!url) req.flash('ok', 'Google Drive 备份已关掉。');
  else await backupNow(req);
  res.redirect('/settings#backup');
});

router.post('/settings/backup/run', requirePerm('backup'), async (req, res) => {
  await backupNow(req);
  res.redirect('/settings#backup');
});

module.exports = router;
