'use strict';
const express = require('express');
const bcrypt = require('bcryptjs');
const { str } = require('../util');

const router = express.Router();

function userCount(db) {
  return db.prepare('SELECT COUNT(*) c FROM users').get().c;
}

// First run: create the owner account.
router.get('/setup', (req, res) => {
  if (userCount(req.db) > 0) return res.redirect('/login');
  res.render('setup', { title: '第一次设定', error: null });
});

router.post('/setup', (req, res) => {
  if (userCount(req.db) > 0) return res.redirect('/login');
  const name = str(req.body.name);
  const username = str(req.body.username);
  const password = String(req.body.password || '');
  if (!name || !username || password.length < 8) {
    return res.render('setup', { title: '第一次设定', error: '请填名字、登入名，密码至少 8 个字。' });
  }
  const info = req.db.prepare(`INSERT INTO users (name, username, password_hash, role) VALUES (?, ?, ?, 'owner')`)
    .run(name, username, bcrypt.hashSync(password, 10));
  req.session.uid = Number(info.lastInsertRowid);
  res.redirect('/');
});

router.get('/login', (req, res) => {
  if (userCount(req.db) === 0) return res.redirect('/setup');
  res.render('login', { title: '登入', error: null });
});

router.post('/login', (req, res) => {
  const u = req.db.prepare('SELECT * FROM users WHERE username = ? AND active = 1').get(String(req.body.username || '').trim());
  if (!u || !bcrypt.compareSync(String(req.body.password || ''), u.password_hash)) {
    return res.status(401).render('login', { title: '登入', error: '登入名或密码不对。' });
  }
  req.session.uid = u.id;
  res.redirect('/');
});

router.post('/logout', (req, res) => {
  req.session = null;
  res.redirect('/login');
});

router.get('/account', (req, res) => {
  if (!req.user) return res.redirect('/login');
  res.render('account', { title: '我的账号' });
});

router.post('/account', (req, res) => {
  if (!req.user) return res.redirect('/login');
  const u = req.db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
  const pw = String(req.body.new_password || '');
  if (!bcrypt.compareSync(String(req.body.old_password || ''), u.password_hash)) {
    req.flash('error', '旧密码不对。');
  } else if (pw.length < 8) {
    req.flash('error', '新密码至少 8 个字。');
  } else {
    req.db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(bcrypt.hashSync(pw, 10), u.id);
    req.flash('ok', '密码已更新。');
  }
  res.redirect('/account');
});

module.exports = router;
