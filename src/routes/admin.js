'use strict';
const express = require('express');
const bcrypt = require('bcryptjs');
const { requirePerm } = require('../app');
const { DEFAULT_SETTINGS } = require('../db');
const { str, num, int } = require('../util');
const dates = require('../lib/dates');

const router = express.Router();

router.get('/settings', requirePerm('settings'), async (req, res) => {
  const products = await req.db.all('SELECT * FROM products ORDER BY section, sort, id');
  const users = await req.db.all('SELECT id, name, username, role, active FROM users ORDER BY active DESC, name');
  const pushDevices = (await req.db.get('SELECT COUNT(*) c FROM push_subs')).c;
  const cronUrl = `${req.protocol}://${req.get('host')}/cron/push?key=${await require('../lib/push').cronKey(req.db)}`;
  const mail = await require('../lib/mail').getMailSettings(req.db);
  const mailCron = `curl -s "${cronUrl.replace('/cron/push', '/cron/mail')}" > /dev/null`;
  const wa = await require('../lib/wacloud').getWaSettings(req.db);
  const waUrl = `https://${req.get('host')}/webhooks/whatsapp`;
  res.render('settings', { title: '设定 Settings', products, users, pushDevices, cronCmd: `curl -s "${cronUrl}" > /dev/null`, mail, mailCron, wa, waUrl });
});

router.post('/settings', requirePerm('settings'), async (req, res) => {
  for (const key of Object.keys(DEFAULT_SETTINGS)) {
    // The logo must be a PNG/JPEG data URL (or empty to remove it).
    if (key === 'company_logo' && req.body[key] && !/^data:image\/(png|jpe?g);base64,[A-Za-z0-9+/=]+$/.test(req.body[key])) continue;
    if (req.body[key] !== undefined) {
      await req.db.run('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', key, String(req.body[key]).trim());
    }
  }
  req.flash('ok', '设定已保存。');
  res.redirect('/settings');
});

router.post('/products', requirePerm('settings'), async (req, res) => {
  const b = req.body;
  if (str(b.name)) {
    const sort = (await req.db.get('SELECT COALESCE(MAX(sort),0)+1 s FROM products')).s;
    await req.db.run('INSERT INTO products (section, category, name, unit, price, cost, cost_group, sort) VALUES (?,?,?,?,?,?,?,?)', ['A', 'B', 'C'].includes(b.section) ? b.section : 'A', str(b.category) || 'other', str(b.name), str(b.unit) || 'pcs',
        num(b.price, 0), num(b.cost), str(b.cost_group), sort);
  }
  res.redirect('/settings#products');
});

router.post('/products/:id', requirePerm('settings'), async (req, res) => {
  const b = req.body;
  await req.db.run('UPDATE products SET name=?, details=?, unit=?, price=?, cost=?, cost_group=?, active=? WHERE id = ?', str(b.name), str(b.details), str(b.unit) || 'pcs', num(b.price, 0), num(b.cost), str(b.cost_group), b.active ? 1 : 0, req.params.id);
  res.redirect('/settings#products');
});

router.post('/users', requirePerm('settings'), async (req, res) => {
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

router.post('/users/:id', requirePerm('settings'), async (req, res) => {
  const b = req.body;
  const id = int(req.params.id);
  const active = b.active ? 1 : 0;
  const role = ['owner', 'sales', 'ops'].includes(b.role) ? b.role : 'sales';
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
router.get('/backup', requirePerm('settings'), async (req, res) => {
  const tables = ['users', 'settings', 'companies', 'contacts', 'deals', 'activities', 'products', 'daily_costs', 'quotations',
    'quotation_items', 'events', 'staff', 'event_staff', 'payments', 'reminders'];
  const dump = { app: 'dury-bo', exported_at: new Date().toISOString(), tables: {} };
  for (const t of tables) dump.tables[t] = await req.db.all(`SELECT * FROM ${t}`);
  res.setHeader('Content-Disposition', `attachment; filename="dury-backup-${dates.today()}.json"`);
  res.json(dump);
});

module.exports = router;
