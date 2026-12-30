'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { startApp, client } = require('./helpers');

test('before a quotation is emailed: a reminder of paid items at RM 0, which never blocks sending', async (t) => {
  const app = await startApp();
  t.after(app.close);
  const db = app.db;
  const u = client(app.base);
  await u.get('/setup');
  await u.post('/setup', { name: 'CC', username: 'cc', password: 'secret123' });
  const deal = (await u.post('/deals', { company_name: 'ABC', contact_name: 'Amy', contact_email: 'amy@abc.com', pax: '40' })).location.split('/').pop();
  const id = (await u.post(`/deals/${deal}/quotes`, {})).location.split('/').pop();
  await db.run('DELETE FROM quotation_items WHERE quotation_id = ?', id);
  const add = (section, description, qty, price) => db.run('INSERT INTO quotation_items (quotation_id, section, description, qty, unit, unit_price) VALUES (?, ?, ?, ?, ?, ?)', id, section, description, qty, 'unit', price);
  await add('A', 'Musang King', 20, 68);
  await add('C', 'Mineral Water', 40, 0);
  const listed = (html) => [...html.matchAll(/<li><span>([^<]+)<\/span> <b>RM 0\.00<\/b>/g)].map((m) => m[1]);

  let r = await u.get(`/quotes/${id}/email`);
  assert.doesNotMatch(r.text, /id="freeDlg"/, 'complimentary items are meant to be free');

  await add('B', 'RORO Bin', 1, 0);
  await add('B', 'Cleaner', 0, 80);
  const before = await db.all('SELECT * FROM quotation_items WHERE quotation_id = ? ORDER BY id', id);
  r = await u.get(`/quotes/${id}/email`);
  assert.deepStrictEqual(listed(r.text).sort(), ['Cleaner', 'RORO Bin']);
  assert.match(r.text, new RegExp(`href="/quotes/${id}#items"`));
  assert.match((await u.get(`/quotes/${id}`)).text, /id="items"/);

  // A mistake in the form shows the page again, without the reminder. Sending works with the items still at RM 0.
  const page = r.text;
  const field = (n) => (new RegExp(`name="${n}" value="([^"]*)"`).exec(page) || [])[1];
  const form = { id: field('id'), subject: field('subject'), body: 'Hello', to: 'not an email' };
  r = await u.post(`/quotes/${id}/email`, form);
  assert.match(r.text, /不是正确的 email 地址/);
  assert.doesNotMatch(r.text, /id="freeDlg"/);
  const sent = [];
  app.app.locals.mailOpts = { transport: { sendMail: async (m) => { sent.push(m); return { rejected: [] }; } }, connect: async () => ({ saveSent: async () => {}, close: async () => {} }) };
  await u.post('/settings/mail', { mail_host: 'h', mail_port: '993', mail_user: 'event@durydury.com', mail_pass: 'pw' });
  r = await u.post(`/quotes/${id}/email`, { ...form, to: 'amy@abc.com' });
  assert.strictEqual(r.location, `/quotes/${id}?notify=1`);
  assert.strictEqual(sent.length, 1);
  assert.deepStrictEqual(await db.all('SELECT * FROM quotation_items WHERE quotation_id = ? ORDER BY id', id), before, 'nothing about the items or prices changes');
});
