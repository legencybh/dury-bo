'use strict';
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const { startApp, client } = require('./helpers');
const W = require('../src/lib/wacloud');

const meta = { display_phone_number: '60111302 9885', phone_number_id: '123' };
const incoming = { object: 'whatsapp_business_account', entry: [{ id: 'waba', changes: [{ field: 'messages', value: {
  messaging_product: 'whatsapp', metadata: meta,
  contacts: [{ profile: { name: 'Elvina Ting' }, wa_id: '60122148856' }],
  messages: [{ from: '60122148856', id: 'wamid.A1', timestamp: '1798506600', type: 'text', text: { body: 'Hi, durian buffet for 40 pax?' } },
    { from: '60122148856', id: 'wamid.A2', timestamp: '1798506660', type: 'image', image: { caption: 'our venue' } }],
} }] }] };
const echo = { object: 'whatsapp_business_account', entry: [{ id: 'waba', changes: [{ field: 'smb_message_echoes', value: {
  messaging_product: 'whatsapp', metadata: meta,
  message_echoes: [{ from: '601113029885', to: '60122148856', id: 'wamid.B1', timestamp: '1798506720', type: 'text', text: { body: 'Sure! Indoor or outdoor?' } }],
} }] }] };
const statusOnly = { object: 'whatsapp_business_account', entry: [{ changes: [{ field: 'messages', value: { metadata: meta, statuses: [{ id: 'x', status: 'read' }] } }] }] };

test('WhatsApp webhook parsing', () => {
  const a = W.parseWebhook(incoming);
  assert.strictEqual(a.length, 2);
  assert.deepStrictEqual(a[0], { ext_id: 'wam:wamid.A1', direction: 'in', addr: '60122148856', name: 'Elvina Ting', body: 'Hi, durian buffet for 40 pax?', sent_at: '2026-12-29 01:10:00' });
  assert.strictEqual(a[1].body, '[image] our venue');
  const b = W.parseWebhook(echo);
  assert.strictEqual(b[0].direction, 'out');
  assert.strictEqual(b[0].addr, '60122148856');
  assert.strictEqual(W.parseWebhook(statusOnly).length, 0, 'read receipts are not messages');
  assert.strictEqual(W.parseWebhook({ object: 'page' }).length, 0);
});

test('WhatsApp webhook: Meta check, signature, messages land in the Conversation log', async (t) => {
  const app = await startApp();
  t.after(app.close);
  const db = app.db;
  const u = client(app.base);
  await u.get('/setup');
  await u.post('/setup', { name: 'CC', username: 'cc', password: 'secret123' });
  let r = await u.get('/settings');
  assert.match(r.text, /\/webhooks\/whatsapp/);
  const token = r.text.match(/Verify token[^]*?value="([a-f0-9]+)"/)[1];

  // Meta's one-time check
  let res = await fetch(`${app.base}/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=${token}&hub.challenge=4242`);
  assert.strictEqual(await res.text(), '4242');
  res = await fetch(`${app.base}/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=wrong&hub.challenge=4242`);
  assert.strictEqual(res.status, 403);

  r = await u.post('/settings/whatsapp', { wa_app_secret: 'shh-secret', wa_token: 'EAAG-test', wa_phone_id: '123', wa_business_phone: '+60 11-1302 9885' });
  assert.strictEqual(r.status, 302);
  r = await u.get('/settings');
  assert.doesNotMatch(r.text, /shh-secret|EAAG-test/, 'secrets are never shown again');

  const send = (body, secret = 'shh-secret') => {
    const raw = JSON.stringify(body);
    const sig = 'sha256=' + crypto.createHmac('sha256', secret).update(raw).digest('hex');
    return fetch(`${app.base}/webhooks/whatsapp`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-hub-signature-256': sig }, body: raw });
  };
  res = await send(incoming, 'wrong-secret');
  assert.strictEqual(res.status, 401, 'a fake sender is refused');
  assert.strictEqual((await db.get(`SELECT COUNT(*) n FROM messages`)).n, 0);

  r = await u.post('/deals', { company_name: 'Hannover-re', contact_name: 'Elvina Ting', contact_phone: '012-214 8856', pax: '40' });
  const id = Number(r.location.split('/').pop());
  assert.strictEqual((await send(incoming)).status, 200);
  assert.strictEqual((await send(echo)).status, 200);
  assert.strictEqual((await send(incoming)).status, 200, 'Meta resends: no copies');
  const rows = await db.all(`SELECT direction, body FROM messages WHERE channel = 'whatsapp' ORDER BY sent_at`);
  assert.deepStrictEqual(rows.map((m) => m.direction), ['in', 'in', 'out']);

  r = await u.get(`/deals/${id}`);
  assert.match(r.text, /durian buffet for 40 pax\?/);
  assert.match(r.text, /msg msg-out[\s\S]*?Indoor or outdoor\?/);
  r = await u.get('/whatsapp');
  assert.match(r.text, /Hannover-re|Elvina Ting/);
  assert.match(r.text, new RegExp(`/deals/${id}#activity`));
});
