'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { startApp, client } = require('./helpers');
const Mail = require('../src/lib/mail');

// A pretend mailbox: Inbox has a customer email, Sent has our reply.
function fakeMailbox(boxes) {
  let path = null;
  return async () => ({
    folders: async () => [{ path: 'INBOX', direction: 'in' }, { path: 'Sent', direction: 'out' }],
    open: async (p) => { path = p; return { uidValidity: 7 }; },
    fetchNew: async ({ afterUid }) => (boxes[path] || []).filter((m) => m.uid > afterUid),
    close: async () => {},
  });
}

test('customer emails land in the enquiry Conversation log', async (t) => {
  const app = await startApp();
  t.after(app.close);
  const db = app.db;
  const owner = client(app.base);
  await owner.get('/setup');
  await owner.post('/setup', { name: 'CC', username: 'cc', password: 'secret123' });

  assert.deepStrictEqual(await Mail.syncMail(db), { skipped: 'not set up' });
  let r = await owner.post('/settings/mail', { mail_host: 'mail.example.com', mail_port: '993', mail_user: 'event@durydury.com', mail_pass: 'pw' });
  assert.strictEqual((await Mail.getMailSettings(db)).pass, 'pw');
  await owner.post('/settings/mail', { mail_host: 'mail.example.com', mail_port: '993', mail_user: 'event@durydury.com', mail_pass: '' });
  assert.strictEqual((await Mail.getMailSettings(db)).pass, 'pw', 'an empty password box keeps the saved one');
  r = await owner.get('/settings');
  assert.doesNotMatch(r.text, /value="pw"/, 'the password is never shown');

  const when = new Date('2026-12-28T05:00:00Z');
  const boxes = {
    INBOX: [
      { uid: 1, messageId: '<a1@x>', from: [{ address: 'Ellison@ABC.com', name: 'Ellison Roy' }], to: [{ address: 'event@durydury.com' }], subject: 'Durian buffet for 100 pax', text: 'Hi, can you quote?\n\nOn Mon someone wrote:\n> old', date: when },
      { uid: 2, messageId: '<a2@x>', from: [{ address: 'boss@durydury.com' }], to: [{ address: 'event@durydury.com' }], subject: 'internal', text: 'x', date: when },
      { uid: 3, messageId: '<a3@x>', from: [{ address: 'new@stranger.com', name: 'New Person' }], to: [{ address: 'event@durydury.com' }], subject: 'Hello', text: 'Price?', date: when },
    ],
    Sent: [{ uid: 9, messageId: '<s1@x>', from: [{ address: 'event@durydury.com' }], to: [{ address: 'ellison@abc.com' }], subject: 'Re: Durian buffet', text: 'Sure, quote attached.', date: new Date('2026-12-28T06:00:00Z') }],
  };
  let res = await Mail.syncMail(db, { connect: fakeMailbox(boxes) });
  assert.strictEqual(res.added, 3, 'internal mail between our own addresses is skipped');
  res = await Mail.syncMail(db, { connect: fakeMailbox(boxes) });
  assert.strictEqual(res.seen, 0, 'the next sync only reads new mail');

  r = await owner.post('/deals', { company_name: 'ABC', contact_name: 'Ellison Roy', contact_phone: '012-3456789', contact_email: 'ellison@abc.com' });
  const dealId = Number(r.location.split('/').pop());
  r = await owner.get(`/deals/${dealId}`);
  assert.match(r.text, /Durian buffet for 100 pax/);
  assert.match(r.text, /Hi, can you quote\?/);
  assert.doesNotMatch(r.text, /&gt; old/, 'quoted older mail is dropped');
  assert.ok(r.text.indexOf('Sure, quote attached.') < r.text.indexOf('Hi, can you quote?'), 'newest first');

  r = await owner.get('/email');
  assert.match(r.text, /new@stranger\.com/);
  const stranger = await db.get(`SELECT id FROM messages WHERE ext_id = 'email:<a3@x>'`);
  assert.match(r.text, new RegExp(`href="/deals/new\\?mail=${stranger.id}"`), 'unknown sender: start an enquiry');
  r = await owner.get('/deals/new?email=new%40stranger.com&name=New%20Person');
  assert.match(r.text, /name="contact_email"[^>]*value="new@stranger.com"/);

  // Opening one email shows all of it, quoted part included, as escaped text.
  const row = await db.get(`SELECT id FROM messages WHERE ext_id = 'email:<a1@x>'`);
  r = await owner.get('/email');
  assert.match(r.text, new RegExp(`href="/email/${row.id}"`));
  r = await owner.get(`/email/${row.id}`);
  assert.strictEqual(r.status, 200);
  assert.match(r.text, /Hi, can you quote\?[\s\S]*&gt; old/);
  assert.match(r.text, new RegExp(`href="/deals/${dealId}#activity"`));
  assert.strictEqual((await owner.get('/email/99999')).status, 404);
  assert.strictEqual((await owner.get('/email/compose')).status, 200);
  assert.strictEqual((await client(app.base).get(`/email/${row.id}`)).location, '/login', 'needs a login');

  // An email saved before full_text existed is filled in by the next read, without a second copy.
  await db.run('UPDATE messages SET full_text = NULL, attachments = NULL WHERE id = ?', row.id);
  await Mail.setSetting(db, 'mail_state', '{}');
  boxes.INBOX[0].attachments = [{ name: 'floor plan.pdf', size: 2048 }];
  res = await Mail.syncMail(db, { connect: fakeMailbox(boxes) });
  assert.strictEqual(res.added, 0);
  r = await owner.get(`/email/${row.id}`);
  assert.match(r.text, /&gt; old/);
  assert.match(r.text, /floor plan\.pdf/);
});

test('email text is shown safely', () => {
  const html = Mail.textToHtml('<script>alert(1)</script> <img src=x> see https://a.com/x?a=1&b=2. javascript:alert(1) [https://b.com/"onclick=x]');
  assert.doesNotMatch(html, /<script|<img|"onclick/);
  assert.match(html, /<a href="https:\/\/a\.com\/x\?a=1&amp;b=2" target="_blank" rel="noopener noreferrer nofollow">/);
  assert.strictEqual((html.match(/<a /g) || []).length, 2);
});

test('an email with only an HTML part still has text', async () => {
  const { simpleParser } = require('mailparser');
  const p = await simpleParser(['From: a@b.com', 'MIME-Version: 1.0', 'Content-Type: multipart/mixed; boundary=B', '', '--B',
    'Content-Type: text/html; charset=utf-8', '', '<style>p{color:red}</style><p>Price for 80 pax? 榴莲</p><script>alert(1)</script><img src="https://t.example/p.gif">', '--B--', ''].join('\r\n'));
  assert.strictEqual((await Mail.plainText(p)).trim(), 'Price for 80 pax? 榴莲');
  assert.strictEqual(await Mail.plainText({ text: 'Hi', html: '<p>Hi</p>' }), 'Hi');
});

test('new emails are unread until opened; the first read of old mail is not', async (t) => {
  const app = await startApp();
  t.after(app.close);
  const db = app.db;
  const owner = client(app.base);
  await owner.get('/setup');
  await owner.post('/setup', { name: 'CC', username: 'cc', password: 'secret123' });
  await owner.post('/settings/mail', { mail_host: 'h', mail_port: '993', mail_user: 'event@durydury.com', mail_pass: 'pw' });
  const mail = (uid, ageHours, subject) => ({ uid, messageId: `<u${uid}@x>`, from: [{ address: 'c@abc.com', name: 'C' }], subject, text: 'x', date: new Date(Date.now() - ageHours * 3600000) });
  const boxes = { INBOX: [mail(1, 240, 'old one'), mail(2, 1, 'fresh one')], Sent: [{ ...mail(3, 1, 'our reply'), to: [{ address: 'c@abc.com' }] }] };
  await Mail.syncMail(db, { connect: fakeMailbox(boxes) });
  assert.strictEqual(await Mail.unreadCount(db), 1);
  boxes.INBOX.push(mail(4, 48, 'arrived later')); // delayed mail still counts as new
  await Mail.syncMail(db, { connect: fakeMailbox(boxes) });
  assert.strictEqual(await Mail.unreadCount(db), 2);

  let r = await owner.get('/email');
  assert.strictEqual((r.text.match(/<tr class="unread">/g) || []).length, 2);
  assert.match(r.text, /class="sb-count"[^>]*>2</);
  const { id } = await db.get(`SELECT id FROM messages WHERE subject = 'fresh one'`);
  r = await owner.get(`/email/${id}`);
  assert.match(r.text, /class="sb-count"[^>]*>1</, 'opening it lowers the number at once');
  r = await owner.get('/email');
  assert.strictEqual((r.text.match(/<tr class="unread">/g) || []).length, 1);
  await db.run(`UPDATE messages SET read_at = datetime('now')`);
  assert.doesNotMatch((await owner.get('/')).text, /class="sb-count"/, 'no number when everything is read');
});

test('upgrade: emails already saved count as read and the mailbox is read once more', async () => {
  const fs = require('fs'); const os = require('os'); const path = require('path');
  const { open } = require('../src/db');
  const file = path.join(os.tmpdir(), `dury-up-${process.pid}.db`);
  let db = await open('file:' + file);
  await db.run(`DELETE FROM settings WHERE key = 'mail_full_text_v1'`);
  await Mail.setSetting(db, 'mail_state', '{"INBOX":{"uid":5}}');
  await db.run(`INSERT INTO messages (channel, direction, ext_id, addr, sent_at) VALUES ('email', 'in', 'email:o', 'a@b.com', '2026-12-20 01:00:00')`);
  db.close();
  db = await open('file:' + file);
  assert.strictEqual(await Mail.unreadCount(db), 0);
  assert.deepStrictEqual((await Mail.getMailSettings(db)).state, {});
  db.close();
  for (const f of [file, file + '-wal', file + '-shm']) fs.rmSync(f, { force: true });
});
