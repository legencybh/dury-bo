'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { execFileSync } = require('child_process');
const path = require('path');
const { startApp, client } = require('./helpers');

test('owner recovery link: one-time, resets or creates an owner', async (t) => {
  const app = await startApp();
  t.after(app.close);
  const a = client(app.base);
  await a.get('/setup');
  await a.post('/setup', { name: 'Jimmy', username: 'jimmy', password: 'forgotten1' });

  const run = () => execFileSync('node', [path.join(__dirname, '..', 'scripts', 'owner-link.js')], {
    env: { ...process.env, DB_FILE: app.dbFile }, encoding: 'utf8',
  });
  let out = run();
  assert.match(out, /Owner usernames: jimmy/);
  let token = out.match(/\/recover\/([\w-]+)/)[1];

  const u = client(app.base);
  let r = await u.get('/recover/wrongtoken');
  assert.strictEqual(r.status, 404);
  r = await u.get('/recover/' + token);
  assert.match(r.text, /找回 Owner 账号/);
  r = await u.post('/recover/' + token, { username: 'jimmy', password: 'newpass123' });
  assert.strictEqual(r.location, '/');
  r = await u.get('/');
  assert.strictEqual(r.status, 200);
  // Used once only.
  r = await u.get('/recover/' + token);
  assert.strictEqual(r.status, 404);
  const login = client(app.base);
  r = await login.post('/login', { username: 'jimmy', password: 'newpass123' });
  assert.strictEqual(r.location, '/');

  // A second link can create a brand-new owner.
  token = run().match(/\/recover\/([\w-]+)/)[1];
  const v = client(app.base);
  await v.get('/recover/' + token);
  r = await v.post('/recover/' + token, { username: 'boss2', name: 'Boss Two', password: 'another123' });
  assert.strictEqual(r.location, '/');
  const row = await app.db.get('SELECT role, active FROM users WHERE username = ?', 'boss2');
  assert.deepStrictEqual({ ...row }, { role: 'owner', active: 1 });
});
