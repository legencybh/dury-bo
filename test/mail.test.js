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
  assert.match(r.text, /href="\/deals\/new\?email=new%40stranger.com&name=New%20Person"/, 'unknown sender: start an enquiry');
  r = await owner.get('/deals/new?email=new%40stranger.com&name=New%20Person');
  assert.match(r.text, /name="contact_email"[^>]*value="new@stranger.com"/);
});
