'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { startApp, client } = require('./helpers');
const dates = require('../src/lib/dates');

test('enquiries list: date from today, 10 per page, owner-only delete', async (t) => {
  const app = await startApp();
  t.after(app.close);
  const db = app.db;
  const owner = client(app.base);
  await owner.get('/setup');
  await owner.post('/setup', { name: 'CC', username: 'cc', password: 'secret123' });
  await owner.post('/users', { name: 'Lynn', username: 'lynn', role: 'sales', password: 'salespass1' });

  const ids = [];
  for (let i = 0; i < 12; i++) {
    const r = await owner.post('/deals', { company_name: 'Co ' + i, contact_name: 'P' + i, pax: '30', setting: 'onsite', event_date: dates.addDays(dates.today(), i + 1) });
    ids.push(Number(r.location.split('/').pop()));
  }
  const past = Number((await owner.post('/deals', { company_name: 'Old Past Co', contact_name: 'X', pax: '30', event_date: dates.addDays(dates.today(), -30) })).location.split('/').pop());

  let r = await owner.get('/deals/all');
  assert.strictEqual(r.status, 200);
  assert.match(r.text, /Old Past Co/, 'all dates by default');
  r = await owner.get(`/deals/all?from=${dates.today()}`);
  assert.doesNotMatch(r.text, /Old Past Co/, 'a date shows events from that day on');
  r = await owner.get('/deals/all');
  assert.strictEqual((r.text.match(/class="icon-btn view"/g) || []).length, 10, '10 rows per page');
  assert.doesNotMatch(r.text, /name="ids"|icon-btn del|bulkDelBtn|\/deals\/delete/, 'no delete controls on the list, even for the Owner');
  // Pager: 13 enquiries = 2 pages; first and last page always shown.
  r = await owner.get('/deals/all?page=2');
  assert.match(r.text, /Showing 11–13 of 13|显示 11–13，共 13 笔/);
  r = await owner.get('/deals/all?from=all&q=Old Past');
  assert.match(r.text, /Old Past Co/);
  r = await owner.get('/deals/all?q=Old Past');
  assert.match(r.text, /Old Past Co/, 'a search looks at every date');
  r = await owner.get('/deals/all?view=board');
  assert.strictEqual(r.status, 200, 'old board links still open');
  assert.match(r.text, /class="data deals-table"/, 'old board links show the list');
  assert.doesNotMatch(r.text, />看板<|>Board</, 'no List / Board switch any more');

  // Sales cannot delete.
  const sales = client(app.base);
  await sales.get('/login');
  r = await sales.post('/login', { username: 'lynn', password: 'salespass1' });
  assert.strictEqual(r.location, '/');
  r = await sales.get('/deals/all');
  assert.strictEqual(r.status, 200);
  assert.match(r.text, /Co 0/);
  r = await sales.post('/deals/delete', { ids: [ids[0]] });
  assert.strictEqual(r.status, 403);
  assert.ok(await db.get('SELECT id FROM deals WHERE id = ?', ids[0]));

  // Owner deletes two; one with money received is kept.
  await db.run('INSERT INTO payments (deal_id, kind, amount_due, amount_paid, due_date) VALUES (?, ?, ?, ?, ?)', ids[2], 'deposit', 100, 100, dates.today());
  r = await owner.post('/deals/delete', { ids: [ids[0], ids[1], ids[2]], back: '/deals/all?page=2' });
  assert.strictEqual(r.location, '/deals/all?page=2');
  assert.strictEqual(await db.get('SELECT id FROM deals WHERE id = ?', ids[0]), undefined);
  assert.strictEqual(await db.get('SELECT id FROM reminders WHERE deal_id = ?', ids[1]), undefined);
  assert.ok(await db.get('SELECT id FROM deals WHERE id = ?', ids[2]));
  r = await owner.post('/deals/delete', { ids: [past], back: 'https://evil.example' });
  assert.strictEqual(r.location, '/deals');
});
