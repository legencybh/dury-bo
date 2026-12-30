'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { startApp, client } = require('./helpers');

test('Quotations list: view, edit, download, delete; only drafts can be deleted', async (t) => {
  const app = await startApp();
  t.after(app.close);
  const { db } = app;
  const u = client(app.base);
  await u.get('/setup');
  await u.post('/setup', { name: 'CC', username: 'cc', password: 'secret123' });
  const ids = [];
  for (let i = 0; i < 12; i += 1) ids.push(Number((await u.post('/deals', { company_name: 'Co ' + i, contact_name: 'Amy' + i, event_date: '2027-01-16', pax: '40', next: 'quote' })).location.split('/').pop()));
  const [draft, sent] = [ids[11], ids[10]];
  await u.post(`/quotes/${sent}/send`, {});
  let r = await u.get('/quotes');
  assert.match(r.text, /显示 1–10，共 12 笔/);
  for (const x of [`href="/quotes/${draft}/pdf"`, `href="/quotes/${draft}/pdf?download=1"`, `class="icon-btn edit" href="/quotes/${draft}"`, `action="/quotes/${draft}/delete"`]) assert.ok(r.text.includes(x), x);
  assert.ok(!r.text.includes(`action="/quotes/${sent}/delete"`));
  assert.match((await u.get('/quotes?page=2')).text, /显示 11–12，共 12 笔/);
  assert.match((await u.get('/quotes?q=Amy3')).text, /共 1 笔/);

  assert.strictEqual((await u.post(`/quotes/${sent}/delete`, { back: 'list' })).location, '/quotes/' + sent);
  assert.strictEqual((await u.post(`/quotes/${draft}/delete`, { back: 'list' })).location, '/quotes');
  assert.deepStrictEqual((await db.all('SELECT id FROM quotations WHERE id IN (?, ?)', draft, sent)).map((x) => x.id), [sent]);
  assert.strictEqual((await u.post('/quotes/99999/delete', {})).status, 404);

  // Ops can look, but not edit, delete or send.
  await u.post('/users', { name: 'Ops', username: 'ops', password: 'secret123', role: 'ops' });
  const ops = client(app.base);
  await ops.get('/login');
  await ops.post('/login', { username: 'ops', password: 'secret123' });
  r = await ops.get('/quotes');
  assert.doesNotMatch(r.text, /\/delete"|icon-btn edit/);
  for (const [m, p] of [['get', `/quotes/${sent}/email`], ['post', `/quotes/${sent}/email`], ['post', `/quotes/${sent}/whatsapp`], ['post', `/quotes/${sent}/send-whatsapp`], ['post', `/quotes/${ids[0]}/delete`]]) assert.strictEqual((await ops[m](p, m === 'post' ? {} : undefined)).status, 403, p);
});
