'use strict';
const express = require('express');
const bcrypt = require('bcryptjs');
const { str } = require('../util');

const router = express.Router();

async function userCount(db) {
  return (await db.get('SELECT COUNT(*) c FROM users')).c;
}

// First run: create the owner account (the Super Owner).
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
  const info = await req.db.run(`INSERT INTO users (name, username, password_hash, role, is_super) VALUES (?, ?, ?, 'owner', 1)`, name, username, bcrypt.hashSync(password, 10));
  req.session.uid = Number(info.lastInsertRowid);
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
