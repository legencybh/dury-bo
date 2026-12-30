'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { startApp, client } = require('./helpers');

test('Send on WhatsApp: message with the PDF link, recorded as sent; accepting is under More', async (t) => {
  const app = await startApp();
  t.after(app.close);
  const db = app.db;
  const u = client(app.base);
  await u.get('/setup');
  await u.post('/setup', { name: 'CC', username: 'cc', password: 'secret123' });
  const deal = (await u.post('/deals', { company_name: 'ABC', contact_salutation: 'Ms', contact_name: 'Amy', contact_phone: '012-345 6789', event_date: '2030-01-15', pax: '40' })).location.split('/').pop();
  const id = (await u.post(`/deals/${deal}/quotes`, {})).location.split('/').pop();
  const get = () => db.get('SELECT * FROM quotations WHERE id = ?', id);
  const items = () => db.all('SELECT * FROM quotation_items WHERE quotation_id = ? ORDER BY id', id);
  const before = await get(); const lines = await items();

  // A draft: both ways to send stand side by side. Opening the message sends nothing yet.
  let r = await u.get(`/quotes/${id}`);
  assert.match(r.text, new RegExp(`href="/quotes/${id}/email"[\\s\\S]*?</a>\\s*<a class="btn whatsapp" href="/quotes/${id}\\?whatsapp=1"`));
  assert.doesNotMatch(r.text, /标记为已接受|id="noticeDlg"/);
  r = await u.get(`/quotes/${id}?whatsapp=1`);
  assert.match(r.text, new RegExp(`action="/quotes/${id}/send-whatsapp"`));
  const text = r.text.match(/<textarea class="bubble"[^>]*>([\s\S]*?)<\/textarea>/)[1];
  assert.match(text, /^Hi Ms Amy, this is CC from Dury Dury/);
  assert.strictEqual((await get()).status, 'draft');

  // Sent: the chat opens with the text, the link works without login, the quotation counts as sent and nothing in it changes.
  r = await u.post(`/quotes/${id}/send-whatsapp`, { text });
  assert.match(r.location, /^https:\/\/wa\.me\/60123456789\?text=/);
  const link = decodeURIComponent(r.location).match(/https?:\/\/[^/]+(\/q\/\S+)/)[1];
  assert.strictEqual((await client(app.base).get(link)).status, 200);
  const after = await get();
  assert.strictEqual(after.status, 'sent');
  for (const k of ['number', 'subtotal', 'discount', 'total', 'total_cost', 'pax', 'quote_date', 'valid_until']) assert.strictEqual(after[k], before[k], k);
  assert.deepStrictEqual(await items(), lines);
  assert.strictEqual((await db.get('SELECT stage FROM deals WHERE id = ?', deal)).stage, 'quoted');
  assert.ok(await db.get("SELECT 1 FROM reminders WHERE deal_id = ? AND auto_key LIKE 'quote:%'", deal), 'follow-ups start');
  assert.match((await u.get(`/deals/${deal}`)).text, /已发给客户（WhatsApp）/);

  // Accepting moved under More.
  r = await u.get(`/quotes/${id}`);
  const more = r.text.slice(r.text.indexOf('id="quoteMore"'));
  assert.match(more.slice(0, more.indexOf('</details>')), /标记为已接受[\s\S]*客户不接受/);
  assert.strictEqual((r.text.match(/标记为已接受/g) || []).length, 1);

  // An accepted quotation is locked: no sending.
  await u.post(`/quotes/${id}/accept`, {});
  r = await u.get(`/quotes/${id}?whatsapp=1`);
  assert.doesNotMatch(r.text, /id="noticeDlg"|href="\/quotes\/\d+\?whatsapp=1"/);
  assert.strictEqual((await u.post(`/quotes/${id}/send-whatsapp`, {})).location, `/quotes/${id}`);
  assert.strictEqual((await get()).status, 'accepted');
});
