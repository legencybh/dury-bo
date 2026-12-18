'use strict';
const express = require('express');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const { str } = require('../util');

const router = express.Router();

async function userCount(db) {
  return (await db.get('SELECT COUNT(*) c FROM users')).c;
}

// First run: create the owner account.
router.get('/setup', async (req, res) => {
  if (await userCount(req.db) > 0) return res.redirect('/login');
  res.render('setup', { title: '第一次设定', error: null });
});

router.post('/setup', async (req, res) => {
  if (await userCount(req.db) > 0) return res.redirect('/login');
  const name = str(req.body.name);
  const username = str(req.body.username);
  const password = String(req.body.password || '');
  if (!name || !username || password.length < 8) {
    return res.render('setup', { title: '第一次设定', error: '请填名字、登入名，密码至少 8 个字。' });
  }
  const info = await req.db.run(`INSERT INTO users (name, username, password_hash, role) VALUES (?, ?, ?, 'owner')`, name, username, bcrypt.hashSync(password, 10));
  req.session.uid = Number(info.lastInsertRowid);
  res.redirect('/');
});

// Owner recovery: scripts/owner-link.js (run on the server) stores a one-time token valid for 1 hour.
async function recoveryValid(db, token) {
  const row = await db.get(`SELECT value FROM settings WHERE key = 'owner_recovery'`);
  if (!row || !token) return false;
  let r;
  try { r = JSON.parse(row.value); } catch (e) { return false; }
  const hash = crypto.createHash('sha256').update(String(token)).digest('hex');
  return !!r && Date.now() < r.expires && r.hash.length === hash.length
    && crypto.timingSafeEqual(Buffer.from(r.hash), Buffer.from(hash));
}

router.get('/recover/:token', async (req, res) => {
  if (!(await recoveryValid(req.db, req.params.token))) {
    return res.status(404).render('message', { title: '链接无效', message: '这个链接已经过期或用过了。请在 cPanel 再跑一次 owner-link。' });
  }
  res.render('recover', { title: '找回 Owner 账号', token: req.params.token, error: null });
});

router.post('/recover/:token', async (req, res) => {
  const db = req.db;
  const token = req.params.token;
  if (!(await recoveryValid(db, token))) {
    return res.status(404).render('message', { title: '链接无效', message: '这个链接已经过期或用过了。请在 cPanel 再跑一次 owner-link。' });
  }
  const name = str(req.body.name);
  const username = str(req.body.username);
  const password = String(req.body.password || '');
  if (!username || password.length < 8) {
    return res.render('recover', { title: '找回 Owner 账号', token, error: '请填登入名，密码至少 8 个字。' });
  }
  const hash = bcrypt.hashSync(password, 10);
  const existing = await db.get('SELECT id FROM users WHERE username = ?', username);
  let id;
  if (existing) {
    await db.run(`UPDATE users SET password_hash = ?, role = 'owner', active = 1${name ? ', name = ?' : ''} WHERE id = ?`,
      ...(name ? [hash, name, existing.id] : [hash, existing.id]));
    id = existing.id;
  } else {
    if (!name) return res.render('recover', { title: '找回 Owner 账号', token, error: '新账号请填名字。' });
    const info = await db.run(`INSERT INTO users (name, username, password_hash, role) VALUES (?, ?, ?, 'owner')`, name, username, hash);
    id = Number(info.lastInsertRowid);
  }
  await db.run(`DELETE FROM settings WHERE key = 'owner_recovery'`);
  req.session.uid = id;
  req.flash('ok', existing ? '密码已更新，已登入。' : 'Owner 账号已建立，已登入。');
  res.redirect('/');
});

router.get('/login', async (req, res) => {
  if (await userCount(req.db) === 0) return res.redirect('/setup');
  res.render('login', { title: '登入', error: null });
});

router.post('/login', async (req, res) => {
  const u = await req.db.get('SELECT * FROM users WHERE username = ? AND active = 1', String(req.body.username || '').trim());
  if (!u || !bcrypt.compareSync(String(req.body.password || ''), u.password_hash)) {
    return res.status(401).render('login', { title: '登入', error: '登入名或密码不对。' });
  }
  req.session.uid = u.id;
  res.redirect('/');
});

router.post('/logout', async (req, res) => {
  req.session = null;
  res.redirect('/login');
});

router.get('/account', async (req, res) => {
  if (!req.user) return res.redirect('/login');
  res.render('account', { title: '我的账号' });
});

router.post('/account', async (req, res) => {
  if (!req.user) return res.redirect('/login');
  const u = await req.db.get('SELECT * FROM users WHERE id = ?', req.user.id);
  const pw = String(req.body.new_password || '');
  if (!bcrypt.compareSync(String(req.body.old_password || ''), u.password_hash)) {
    req.flash('error', '旧密码不对。');
  } else if (pw.length < 8) {
    req.flash('error', '新密码至少 8 个字。');
  } else {
    await req.db.run('UPDATE users SET password_hash = ? WHERE id = ?', bcrypt.hashSync(pw, 10), u.id);
    req.flash('ok', '密码已更新。');
  }
  res.redirect('/account');
});

module.exports = router;
