'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { startApp, client } = require('./helpers');
const dates = require('../src/lib/dates');

test('enquiries list: the WhatsApp button opens the right chat, and is off without a usable phone', async (t) => {
  const app = await startApp();
  t.after(app.close);
  const db = app.db;
  const u = client(app.base);
  await u.get('/setup');
  await u.post('/setup', { name: 'CC', username: 'cc', password: 'secret123' });

  const add = async (company_name, contact_phone) => Number((await u.post('/deals', { company_name, contact_name: 'Roy', contact_phone, pax: '30' })).location.split('/').pop());
  const row = async (name, tab = 'all') => (await u.get(`/deals/${tab}?q=${name}`)).text.split('<tr>').find((x) => x.includes(`class="cust">${name}`));
  const chat = async (name) => ((await row(name)).match(/href="https:\/\/web\.whatsapp\.com\/send\?phone=(\d+)"/) || [])[1];

  const local = await add('LocalCo', '012-3456789');
  await add('PlusCo', '+60 12-345 6789');
  await add('SgCo', '+65 9123 4567');
  await add('ZerosCo', '0065 9123 4567');
  await add('NoneCo', '');
  await add('TwoCo', '012-3456789 / 016-9600366');
  await add('ShortCo', '1234');

  assert.strictEqual(await chat('LocalCo'), '60123456789');
  assert.strictEqual(await chat('PlusCo'), '60123456789');
  assert.strictEqual(await chat('SgCo'), '6591234567');
  assert.strictEqual(await chat('ZerosCo'), '6591234567');
  for (const [name, why] of [['NoneCo', '没有电话'], ['TwoCo', '电话不对'], ['ShortCo', '电话不对']]) {
    const html = await row(name);
    assert.doesNotMatch(html, /web\.whatsapp\.com/, name + ' has no link');
    assert.match(html, /class="wa-btn off"/);
    assert.ok(html.includes(why), name + ' says why');
  }

  // The red number is the follow-ups due; without any, there is no number.
  await db.run('UPDATE reminders SET done = 1 WHERE deal_id = ?', local);
  assert.doesNotMatch(await row('LocalCo'), /wa-due/);
  await db.run('UPDATE reminders SET done = 0, due_date = ? WHERE deal_id = ?', dates.addDays(dates.today(), -1), local);
  const n = (await db.get('SELECT COUNT(*) n FROM reminders WHERE deal_id = ?', local)).n;
  assert.ok(n > 0);
  assert.ok((await row('LocalCo')).includes(`<i class="wa-due">${n}</i>`));

  // Next Time keeps its recall date next to the button.
  await db.run("UPDATE deals SET stage = 'next_time', recall_date = '2030-03-04' WHERE id = ?", local);
  const next = await row('LocalCo', 'next-time');
  assert.match(next, /web\.whatsapp\.com/);
  assert.match(next, /2030/);
});
