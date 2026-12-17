'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const express = require('express');
const bcrypt = require('bcryptjs');
const { requirePerm } = require('../app');
const { DEFAULT_SETTINGS } = require('../db');
const { str, num, int } = require('../util');
const dates = require('../lib/dates');

const router = express.Router();

router.get('/settings', requirePerm('settings'), (req, res) => {
  const products = req.db.prepare('SELECT * FROM products ORDER BY section, sort, id').all();
  const users = req.db.prepare('SELECT id, name, username, role, active FROM users ORDER BY active DESC, name').all();
  res.render('settings', { title: '设定 Settings', products, users });
});

router.post('/settings', requirePerm('settings'), (req, res) => {
  const up = req.db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
  for (const key of Object.keys(DEFAULT_SETTINGS)) {
    if (req.body[key] !== undefined) up.run(key, String(req.body[key]).trim());
  }
  req.flash('ok', '设定已保存。');
  res.redirect('/settings');
});

router.post('/products', requirePerm('settings'), (req, res) => {
  const b = req.body;
  if (str(b.name)) {
    const sort = req.db.prepare('SELECT COALESCE(MAX(sort),0)+1 s FROM products').get().s;
    req.db.prepare('INSERT INTO products (section, category, name, unit, price, cost, cost_group, sort) VALUES (?,?,?,?,?,?,?,?)')
      .run(['A', 'B', 'C'].includes(b.section) ? b.section : 'A', str(b.category) || 'other', str(b.name), str(b.unit) || 'pcs',
        num(b.price, 0), num(b.cost), str(b.cost_group), sort);
  }
  res.redirect('/settings#products');
});

router.post('/products/:id', requirePerm('settings'), (req, res) => {
  const b = req.body;
  req.db.prepare('UPDATE products SET name=?, unit=?, price=?, cost=?, cost_group=?, active=? WHERE id = ?')
    .run(str(b.name), str(b.unit) || 'pcs', num(b.price, 0), num(b.cost), str(b.cost_group), b.active ? 1 : 0, req.params.id);
  res.redirect('/settings#products');
});

router.post('/users', requirePerm('settings'), (req, res) => {
  const b = req.body;
  const pw = String(b.password || '');
  if (!str(b.name) || !str(b.username) || pw.length < 8 || !['owner', 'sales', 'ops'].includes(b.role)) {
    req.flash('error', '请填名字、登入名、角色，密码至少 8 个字。');
  } else if (req.db.prepare('SELECT 1 FROM users WHERE username = ?').get(str(b.username))) {
    req.flash('error', '这个登入名已经有人用。');
  } else {
    req.db.prepare('INSERT INTO users (name, username, password_hash, role) VALUES (?,?,?,?)').run(str(b.name), str(b.username), bcrypt.hashSync(pw, 10), b.role);
    req.flash('ok', `已开账号 ${str(b.username)}。`);
  }
  res.redirect('/settings#users');
});

router.post('/users/:id', requirePerm('settings'), (req, res) => {
  const b = req.body;
  const id = int(req.params.id);
  const active = b.active ? 1 : 0;
  const role = ['owner', 'sales', 'ops'].includes(b.role) ? b.role : 'sales';
  const owners = req.db.prepare(`SELECT COUNT(*) c FROM users WHERE role = 'owner' AND active = 1 AND id != ?`).get(id).c;
  if (owners === 0 && (role !== 'owner' || !active)) {
    req.flash('error', '至少要保留一个启用中的 Owner 账号。');
    return res.redirect('/settings#users');
  }
  req.db.prepare('UPDATE users SET name = ?, role = ?, active = ? WHERE id = ?').run(str(b.name), role, active, id);
  if (String(b.password || '').length >= 8) {
    req.db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(bcrypt.hashSync(String(b.password), 10), id);
  }
  req.flash('ok', '账号已更新。');
  res.redirect('/settings#users');
});

// Download a consistent copy of the whole database.
router.get('/backup', requirePerm('settings'), async (req, res, next) => {
  try {
    const tmp = path.join(os.tmpdir(), `dury-backup-${Date.now()}.db`);
    await req.db.backup(tmp);
    res.download(tmp, `dury-backup-${dates.today()}.db`, () => fs.unlink(tmp, () => {}));
  } catch (e) { next(e); }
});

module.exports = router;
