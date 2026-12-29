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

test('Connect WhatsApp: code -> token, subscribe, contacts + history sync', async (t) => {
  const http = require('http');
  const calls = [];
  const stub = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const u = new URL(req.url, 'http://x');
      calls.push(`${req.method} ${u.pathname}${body ? ' ' + JSON.parse(body).sync_type : ''}`);
      res.setHeader('content-type', 'application/json');
      if (u.pathname === '/oauth/access_token') {
        if (u.searchParams.get('code') !== 'CODE1' || u.searchParams.get('client_secret') !== 'shh') { res.statusCode = 400; return res.end(JSON.stringify({ error: { message: 'bad code' } })); }
        return res.end(JSON.stringify({ access_token: 'BIZTOKEN' }));
      }
      if (req.headers.authorization !== 'Bearer BIZTOKEN') { res.statusCode = 401; return res.end('{}'); }
      if (u.pathname === '/555/subscribed_apps') return res.end('{"success":true}');
      if (u.pathname === '/777') return res.end(JSON.stringify({ display_phone_number: '+60 11-1302 9885', verified_name: 'Dury Dury', is_on_biz_app: true }));
      if (u.pathname === '/777/smb_app_data') return res.end(JSON.stringify({ request_id: 'req-' + JSON.parse(body).sync_type }));
      res.statusCode = 404; res.end('{}');
    });
  });
  await new Promise((r) => stub.listen(0, r));
  process.env.WA_GRAPH_URL = `http://127.0.0.1:${stub.address().port}`;
  const app = await startApp();
  t.after(async () => { delete process.env.WA_GRAPH_URL; stub.close(); await app.close(); });
  const u = client(app.base);
  await u.get('/setup');
  await u.post('/setup', { name: 'CC', username: 'cc', password: 'secret123' });
  let r = await u.get('/settings');
  assert.doesNotMatch(r.text, /id="waConnect"/, 'no button until App ID, secret and config are saved');
  await u.post('/settings/whatsapp', { wa_app_id: '2657825188062214', wa_app_secret: 'shh', wa_config_id: '999' });
  r = await u.get('/settings');
  assert.match(r.text, /id="waConnect"/);
  assert.match(r.text, /config_id: "999"/);

  r = await u.post('/settings/whatsapp/connect', { code: 'BAD', waba_id: '555', phone_number_id: '777' });
  assert.strictEqual(r.status, 400);
  r = await u.post('/settings/whatsapp/connect', { code: 'CODE1', waba_id: '555', phone_number_id: '777' });
  assert.strictEqual(r.status, 200, r.text);
  const cfg = await W.getWaSettings(app.db);
  assert.strictEqual(cfg.token, 'BIZTOKEN');
  assert.strictEqual(cfg.phoneId, '777');
  assert.strictEqual(cfg.businessPhone, '601113029885');
  assert.deepStrictEqual(JSON.parse(cfg.sync), { smb_app_state_sync: 'req-smb_app_state_sync', history: 'req-history' });
  assert.ok(calls.includes('POST /555/subscribed_apps'));
  r = await u.get('/settings');
  assert.match(r.text, /已连接：\+601113029885/);
});

test('Public privacy, terms and data deletion pages (for Meta app review)', async (t) => {
  const app = await startApp();
  t.after(app.close);
  for (const [p, re] of [['/privacy', /Privacy Policy[\s\S]*WhatsApp Business Platform/], ['/terms', /Terms of Service/], ['/data-deletion', /Delete my data/]]) {
    const res = await fetch(app.base + p, { redirect: 'manual' });
    assert.strictEqual(res.status, 200, p);
    assert.match(await res.text(), re);
  }
});
