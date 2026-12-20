'use strict';
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const webpush = require('../src/lib/webpush');
const push = require('../src/lib/push');
const dates = require('../src/lib/dates');
const { startApp, client } = require('./helpers');

const u = webpush.unb64u;

test('aes128gcm encryption matches RFC 8291 example', () => {
  const as = crypto.createECDH('prime256v1');
  as.setPrivateKey(u('yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw'));
  const body = webpush.encrypt('When I grow up, I want to be a watermelon',
    'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4',
    'BTBZMqHH6r4Tts7J_aSIgg', { salt: u('DGv6ra1nlYgDCS1FRnbzlw'), ecdh: as });
  assert.strictEqual(webpush.b64u(body),
    'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN');
});

test('VAPID header is a valid ES256 JWT for the push service', () => {
  const keys = webpush.makeVapidKeys();
  const h = webpush.vapidHeader('https://fcm.googleapis.com/fcm/send/abc', keys, 'mailto:a@b.c');
  const [, jwt, k] = /^vapid t=([^,]+), k=(.+)$/.exec(h);
  assert.strictEqual(k, keys.publicKey);
  const [head, body, sig] = jwt.split('.');
  assert.strictEqual(JSON.parse(u(body)).aud, 'https://fcm.googleapis.com');
  const pub = u(keys.publicKey);
  const key = crypto.createPublicKey({ format: 'jwk', key: { kty: 'EC', crv: 'P-256', x: webpush.b64u(pub.subarray(1, 33)), y: webpush.b64u(pub.subarray(33)) } });
  assert.ok(crypto.verify('sha256', Buffer.from(`${head}.${body}`), { key, dsaEncoding: 'ieee-p1363' }, u(sig)));
});

test('subscribe, per-role push, no repeats, cron key', async () => {
  const app = await startApp();
  try {
    const c = client(app.base);
    await c.get('/setup');
    await c.post('/setup', { name: 'Boss', username: 'boss', password: 'secret123' });
    const ua = crypto.createECDH('prime256v1'); ua.generateKeys();
    const sub = { endpoint: 'https://push.example.com/abc', keys: { p256dh: webpush.b64u(ua.getPublicKey()), auth: webpush.b64u(crypto.randomBytes(16)) } };
    assert.match((await c.get('/push/key')).text, /"key":"B/);
    assert.strictEqual((await c.json('/push/subscribe', { subscription: sub })).status, 200);
    assert.strictEqual((await app.db.get('SELECT COUNT(*) c FROM push_subs')).c, 1);

    await app.db.run(`INSERT INTO reminders (title, due_date, auto_key) VALUES ('跟进客户', ?, NULL)`, dates.today());
    const calls = [];
    const fetchImpl = async (url, opts) => { calls.push({ url, opts }); return { status: 201 }; };
    const noon = new Date(Date.UTC(2026, 11, 20, 4));
    let r = await push.pushDue(app.db, { now: noon, sendOpts: { fetchImpl } });
    assert.strictEqual(r.sent, 1);
    assert.strictEqual(calls[0].opts.headers['Content-Encoding'], 'aes128gcm');
    r = await push.pushDue(app.db, { now: noon, sendOpts: { fetchImpl } });
    assert.strictEqual(r.sent, 0, 'same reminder is not pushed twice');
    r = await push.pushDue(app.db, { now: new Date(Date.UTC(2026, 11, 20, 16)), sendOpts: { fetchImpl } });
    assert.ok(r.skipped, 'no pushes at midnight');

    // A gone subscription is removed.
    await app.db.run(`INSERT INTO reminders (title, due_date) VALUES ('再跟进', ?)`, dates.today());
    await push.pushDue(app.db, { now: noon, sendOpts: { fetchImpl: async () => ({ status: 410 }) } });
    assert.strictEqual((await app.db.get('SELECT COUNT(*) c FROM push_subs')).c, 0);

    assert.strictEqual((await c.get('/cron/push?key=wrong')).status, 403);
    const key = await push.cronKey(app.db);
    assert.strictEqual((await c.get('/cron/push?key=' + key)).status, 200);
    assert.match((await c.get('/settings')).text, /cron\/push\?key=/);
    assert.match((await c.get('/sw.js')).text, /showNotification/);
  } finally { await app.close(); }
});

test('ops does not get sales-only reminders', () => {
  const { visibleTo } = require('../src/lib/reminders');
  assert.strictEqual(visibleTo('ops', 'quote:1:followup'), false);
});
