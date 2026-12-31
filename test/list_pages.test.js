'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { startApp, client } = require('./helpers');

test('Lists show 10 records a page, and nothing is lost between pages', async (t) => {
  const app = await startApp();
  t.after(app.close);
  const { db } = app;
  const u = client(app.base);
  await u.get('/setup');
  await u.post('/setup', { name: 'CC', username: 'cc', password: 'secret123' });
  for (let i = 0; i < 12; i += 1) {
    const x = String(i).padStart(2, '0');
    await db.run('INSERT INTO companies (name) VALUES (?)', `Co-${x}.`);
    await db.run('INSERT INTO staff (name) VALUES (?)', `Crew-${x}.`);
    await db.run("INSERT INTO reminders (due_date, title) VALUES ('2027-01-05', ?)", `Call-${x}.`);
    // All at the same time: the order must still be the same on both pages.
    for (const [channel, direction] of [['email', 'in'], ['email', 'out'], ['whatsapp', 'in']]) {
      await db.run("INSERT INTO messages (channel, direction, ext_id, addr, name, subject, body, sent_at) VALUES (?, ?, ?, 'a@example.com', 'A', ?, ?, '2026-12-01 10:00:00')",
        channel, direction, channel + direction + i, `Msg-${x}.`, `Msg-${x}.`);
    }
  }
  const main = (html) => html.slice(html.indexOf('<main>'));
  const names = (html, re) => [...new Set(main(html).match(re))];
  for (const [url, re] of [['/companies', /Co-\d\d\./g], ['/staff', /Crew-\d\d\./g], ['/reminders', /Call-\d\d\./g],
    ['/email', /Msg-\d\d\./g], ['/email/sent', /Msg-\d\d\./g], ['/whatsapp', /Msg-\d\d\./g]]) {
    const one = (await u.get(url)).text, two = (await u.get(url + '?page=2')).text;
    assert.match(one, /显示 1–10，共 12 笔/, url);
    assert.match(two, /显示 11–12，共 12 笔/, url);
    assert.strictEqual(names(one, re).length, 10, url);
    assert.strictEqual(new Set([...names(one, re), ...names(two, re)]).size, 12, url);
    // Too far, or not a number: the last page and the first page, never an empty or broken one.
    assert.match((await u.get(url + '?page=99')).text, /显示 11–12，共 12 笔/, url);
    assert.match((await u.get(url + '?page=x')).text, /显示 1–10，共 12 笔/, url);
  }

  // Search looks through every page, and the page links keep it.
  let r = await u.get('/companies?q=Co-11');
  assert.match(r.text, /显示 1–1，共 1 笔/);
  assert.ok((await u.get('/companies?q=Co-')).text.includes('/companies?q=Co-&amp;page=2'));
  assert.ok(!(await u.get('/companies?q=nobody')).text.includes('class="pager"'));

  // Working on page 2 stays on page 2.
  const s = await db.get("SELECT id FROM staff WHERE name = 'Crew-11.'");
  assert.strictEqual((await u.post('/staff/' + s.id, { name: 'Crew-11.', active: '1', page: '2' })).location, '/staff?page=2');
  assert.ok((await u.get('/reminders?mine=&page=2')).text.includes('name="back" value="/reminders?mine=&amp;page=2"'));
});
