'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { startApp, client } = require('./helpers');
const WA = require('../src/lib/whatsapp');

const ANDROID = `29/12/2026, 9:10 am - Messages and calls are end-to-end encrypted. Only people in this chat can read them.
29/12/2026, 9:10 am - Elvina Ting: Hi, we want a durian buffet for 40 pax
on 15 Jan, can you quote?
29/12/2026, 9:15 am - Dury Dury: Hi Elvina, sure! Indoor or outdoor?
29/12/2026, 1:05 pm - Elvina Ting: <Media omitted>`;
const IPHONE = `[29/12/2026, 21:10:12] Elvina Ting: \u200eimage omitted
[29/12/2026, 21:11:00] Jimmy: Received, thank you`;

test('WhatsApp export parsing: Android and iPhone', () => {
  const a = WA.parseExport(ANDROID);
  assert.strictEqual(a.length, 3, 'the encryption notice is skipped');
  assert.strictEqual(a[0].name, 'Elvina Ting');
  assert.strictEqual(a[0].body, 'Hi, we want a durian buffet for 40 pax\non 15 Jan, can you quote?');
  assert.strictEqual(a[0].at, '2026-12-29 01:10:00', '9:10 am Malaysia time = 01:10 UTC');
  assert.strictEqual(a[2].at, '2026-12-29 05:05:00', '1:05 pm');
  assert.deepStrictEqual(WA.names(a), ['Elvina Ting', 'Dury Dury']);
  assert.strictEqual(WA.guessOurs(WA.names(a), 'Elvina Ting'), 'Dury Dury');
  const i = WA.parseExport(IPHONE);
  assert.strictEqual(i.length, 2);
  assert.strictEqual(i[1].at, '2026-12-29 13:11:00');
  assert.strictEqual(WA.guessOurs(WA.names(i), 'Ms Elvina Ting'), 'Jimmy');
});

test('WhatsApp import: confirm who is us, then messages show in the Conversation log', async (t) => {
  const app = await startApp();
  t.after(app.close);
  const db = app.db;
  const u = client(app.base);
  await u.get('/setup');
  await u.post('/setup', { name: 'CC', username: 'cc', password: 'secret123' });
  let r = await u.post('/deals', { company_name: 'Hannover-re', contact_name: 'Elvina Ting', contact_phone: '012-214 8856', pax: '40' });
  const id = Number(r.location.split('/').pop());
  r = await u.get(`/deals/${id}`);
  assert.match(r.text, /导入 WhatsApp 对话/);

  r = await u.post(`/deals/${id}/whatsapp`, { text: ANDROID });
  assert.strictEqual(r.status, 200);
  assert.match(r.text, /哪一个是我们/);
  assert.match(r.text, /value="Dury Dury" required checked/);
  r = await u.post(`/deals/${id}/whatsapp`, { text: ANDROID, ours: 'Dury Dury' });
  assert.strictEqual(r.status, 302);
  const rows = await db.all(`SELECT * FROM messages WHERE channel = 'whatsapp' ORDER BY sent_at`);
  assert.strictEqual(rows.length, 3);
  assert.strictEqual(rows[0].addr, '60122148856');
  assert.deepStrictEqual(rows.map((m) => m.direction), ['in', 'out', 'in']);
  await u.post(`/deals/${id}/whatsapp`, { text: ANDROID, ours: 'Dury Dury' });
  assert.strictEqual((await db.get(`SELECT COUNT(*) n FROM messages WHERE channel = 'whatsapp'`)).n, 3, 'importing twice adds nothing');

  r = await u.get(`/deals/${id}`);
  assert.match(r.text, /msg msg-out[\s\S]*?Hi Elvina, sure!/);
  assert.match(r.text, /can you quote\?/);

  r = await u.post(`/deals/${id}/whatsapp`, { text: 'hello there' });
  assert.strictEqual(r.status, 302, 'a file with no messages goes back with an error');
});
