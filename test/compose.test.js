'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { startApp, client } = require('./helpers');
const Mail = require('../src/lib/mail');

test('addresses typed in To and Cc', () => {
  const { list, bad } = Mail.parseAddresses('Amy Tan <Amy@ABC.com>, bob@abc.com; "Lim, Mei" <mei@x.com.my>,\nbob@abc.com, nonsense, a@b, x@y.com z@y.com');
  assert.deepStrictEqual(list, [{ address: 'amy@abc.com', name: 'Amy Tan' }, { address: 'bob@abc.com', name: '' }, { address: 'mei@x.com.my', name: 'Lim, Mei' }]);
  assert.deepStrictEqual(bad, ['nonsense', 'a@b', 'x@y.com z@y.com']);
  assert.deepStrictEqual(Mail.parseAddresses(' , ;'), { list: [], bad: [] });
});

test('Compose sends a new email with To, Cc and Subject, once, and keeps it in Sent', async (t) => {
  const app = await startApp();
  t.after(app.close);
  const { db } = app;
  const owner = client(app.base);
  await owner.get('/setup');
  await owner.post('/setup', { name: 'CC', username: 'cc', password: 'secret123' });
  const mail = { to: 'Amy Tan <amy@abc.com>, bob@abc.com', cc: 'boss@durydury.com, amy@abc.com, cat@xyz.com', subject: 'Durian buffet 榴莲', body: 'Hi Amy,\n\n  See you <soon>.' };
  const open = async () => (await owner.get('/email/compose')).text.match(/name="id" value="([0-9a-f]{32})"/)[1];

  let r = await owner.post('/email/compose', { id: await open(), ...mail });
  assert.match(r.text, /没有寄出：还没连上公司邮箱/);
  await owner.post('/settings/mail', { mail_host: 'h', mail_port: '993', mail_user: 'event@durydury.com', mail_pass: 'pw' });

  const sent = []; let copy = null; let fail = true;
  app.app.locals.mailOpts = { transport: { sendMail: async (x) => { if (fail) throw new Error('no connection'); sent.push(x); return { rejected: [] }; } },
    connect: async () => ({ saveSent: async (raw) => { copy = raw; }, close: async () => {} }) };
  const id = await open();
  // Nothing goes out when something is wrong, and the typed text comes back.
  for (const [change, msg] of [[{ to: '' }, /请填写寄给谁/], [{ cc: 'boss@' }, /不是正确的 email 地址：boss@/], [{ subject: ' ' }, /请填写主题/], [{ body: ' ' }, /请填写内容/],
    [{ to: Array.from({ length: 51 }, (_, i) => `a${i}@x.com`).join(',') }, /一次最多寄给 50 个地址/], [{}, /没有寄出：no connection/]]) {
    r = await owner.post('/email/compose', { id, ...mail, ...change });
    assert.strictEqual(r.status, 200);
    assert.match(r.text, msg);
    if (!change.body) assert.match(r.text, /See you &lt;soon&gt;\./);
  }
  assert.strictEqual(sent.length, 0);

  fail = false;
  const send = () => owner.post('/email/compose', { id, ...mail, subject: mail.subject + '\r\nBcc: evil@x.com' });
  const both = await Promise.all([send(), send()]);
  await send();
  assert.strictEqual(sent.length, 1, 'a second click does not send again');
  assert.ok(both.every((x) => x.location === '/email/sent'));
  assert.deepStrictEqual(sent[0].envelope, { from: 'event@durydury.com', to: ['amy@abc.com', 'bob@abc.com', 'boss@durydury.com', 'cat@xyz.com'] });
  const raw = sent[0].raw.toString();
  assert.match(raw, /^To: Amy Tan <amy@abc\.com>, bob@abc\.com\r$/m);
  assert.match(raw, /^Cc: boss@durydury\.com, cat@xyz\.com\r$/m);
  assert.doesNotMatch(raw, /^Bcc:/im);
  assert.strictEqual(copy.toString(), raw);

  const row = await db.get(`SELECT * FROM messages WHERE direction = 'out'`);
  assert.strictEqual(row.body, 'Hi Amy,\n\n  See you <soon>.');
  r = await owner.get('/email/sent');
  for (const x of [/Amy Tan/, /bob@abc\.com/, /Cc: boss@durydury\.com, cat@xyz\.com/, /<td>CC<\/td>/]) assert.match(r.text, x);
  r = await owner.get('/email/' + row.id);
  assert.match(r.text, /寄给 amy@abc\.com, bob@abc\.com · Cc: boss@durydury\.com, cat@xyz\.com/);

  // Someone in Cc also has it in their Conversation log.
  r = await owner.post('/deals', { company_name: 'XYZ', contact_name: 'Cat', contact_phone: '012-3456789', contact_email: 'Cat@xyz.com' });
  assert.match((await owner.get(r.location)).text, /See you &lt;soon&gt;/);

  // To a colleague only: still in Sent. Refused addresses are named.
  app.app.locals.mailOpts.transport = { sendMail: async () => ({ rejected: ['x@durydury.com'] }) };
  await owner.post('/email/compose', { id: await open(), to: 'rena@durydury.com, x@durydury.com', subject: 'Internal', body: 'Hi' });
  r = await owner.get('/email/sent');
  assert.match(r.text, /这些地址被拒收：x@durydury\.com/);
  assert.match(r.text, /rena@durydury\.com/);

  await owner.post('/users', { name: 'Ops', username: 'ops', password: 'secret123', role: 'ops' });
  const ops = client(app.base);
  await ops.get('/login');
  await ops.post('/login', { username: 'ops', password: 'secret123' });
  assert.strictEqual((await ops.get('/email/compose')).status, 403);
  assert.strictEqual((await ops.post('/email/compose', mail)).status, 403);
});
