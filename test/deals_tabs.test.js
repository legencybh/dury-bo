'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { startApp, client } = require('./helpers');
const C = require('../src/lib/constants');

test('Enquiries sub menu: every stage sits on exactly one page besides All', async (t) => {
  for (const s of C.STAGES) {
    assert.strictEqual(C.DEAL_TABS.filter((x) => x.key !== 'all' && x.stages.includes(s.key)).length, 1, s.key);
  }

  const app = await startApp();
  t.after(app.close);
  const db = app.db;
  const owner = client(app.base);
  await owner.get('/setup');
  await owner.post('/setup', { name: 'CC', username: 'cc', password: 'secret123' });
  for (const s of C.STAGES) {
    const r = await owner.post('/deals', { company_name: `Co-${s.key}.`, contact_name: 'P', contact_phone: '012-3456789', pax: '30' });
    // A recall date left over from an earlier Next Time must not show once the enquiry is Lost.
    await db.run('UPDATE deals SET stage = ?, recall_date = ? WHERE id = ?', s.key, s.key === 'next_time' ? '2031-05-01' : '2030-03-04', Number(r.location.split('/').pop()));
  }
  const on = async (url) => [...(await owner.get(url)).text.matchAll(/class="cust">Co-(\w+)\./g)].map((m) => m[1]);
  assert.deepStrictEqual((await on('/deals/sales')).sort(), ['negotiating', 'qualifying', 'quoted']);
  assert.deepStrictEqual((await on('/deals/events')).sort(), ['confirmed', 'preparing']);
  assert.deepStrictEqual((await on('/deals/closed')).sort(), ['done', 'paid']);
  const later = await on('/deals/next-time');
  assert.strictEqual(later[0], 'next_time', 'the one with a recall date comes first');
  assert.deepStrictEqual(later.sort(), ['cancelled', 'lost', 'next_time']);
  const html = (await owner.get('/deals/next-time')).text;
  assert.match(html, /2031/);
  assert.doesNotMatch(html, /2030/);

  // The dashboard counts one stage at a time, so its links open that stage only.
  for (const s of ['next_time', 'lost', 'cancelled', 'done']) assert.deepStrictEqual(await on('/deals?f=' + s), [s]);

  // The old names are gone in both languages.
  for (const lang of ['zh', 'en']) {
    await owner.get(`/lang/${lang}?back=/`);
    for (const p of ['/', '/deals/next-time', '/settings']) {
      assert.doesNotMatch((await owner.get(p)).text, /等下次|Next Time|In Sales|Confirmed Events|销售中/, `${lang} ${p}`);
    }
  }
});

test('New is merged into Qualifying, also for enquiries saved before', async (t) => {
  const app = await startApp();
  t.after(app.close);
  const db = app.db;
  const owner = client(app.base);
  await owner.get('/setup');
  await owner.post('/setup', { name: 'CC', username: 'cc', password: 'secret123' });
  const form = { company_name: 'Bare Co', contact_name: 'P', contact_phone: '012-3456789' };
  const id = Number((await owner.post('/deals', form)).location.split('/').pop());
  const stage = async () => (await db.get('SELECT stage FROM deals WHERE id = ?', id)).stage;
  assert.strictEqual(await stage(), 'qualifying', 'a new enquiry starts at Qualifying');

  await db.run("UPDATE deals SET stage = 'new' WHERE id = ?", id);
  for (const url of ['/deals/all', '/deals/sales', '/deals/sales?stage=qualifying', '/deals?f=new', '/deals?f=qualifying']) {
    const r = await owner.get(url);
    assert.match(r.text, /Bare Co/, url);
    assert.match(r.text, /class="stage s-qualifying">收集资料</, url);
    assert.doesNotMatch(r.text, /s-new|value="new"/, url);
  }
  const dash = await owner.get('/');
  assert.match(dash.text, /class="flabel" href="\/deals\?f=new/, 'the dashboard still counts it');
  assert.doesNotMatch((await owner.get('/deals/' + id)).text, /<option value="new"/);
  await owner.post('/deals/' + id, form);
  assert.strictEqual(await stage(), 'qualifying', 'saving an old one moves it');
  assert.doesNotMatch((await owner.get('/')).text, /deals\?f=new/);
});

test('Enquiries summary cards open the enquiries they count', async (t) => {
  const app = await startApp();
  t.after(app.close);
  const db = app.db;
  const owner = client(app.base);
  await owner.get('/setup');
  await owner.post('/setup', { name: 'CC', username: 'cc', password: 'secret123' });
  const mk = (await db.all('SELECT * FROM products')).find((x) => /Musang King/.test(x.name));
  const add = async (name, stage) => {
    const id = Number((await owner.post('/deals', { company_name: `Co-${name}.`, contact_name: 'P', contact_phone: '012-3456789', pax: '30', pick: [mk.id], ['qty_' + mk.id]: '20' })).location.split('/').pop());
    await db.run('UPDATE deals SET stage = ? WHERE id = ?', stage, id);
    await db.run('UPDATE reminders SET done = 1 WHERE deal_id = ?', id);
    return id;
  };
  const quoted = await add('quoted', 'quoted');
  const due = await add('due', 'qualifying');
  await add('plain', 'negotiating');
  await add('gone', 'lost');
  await owner.post(`/deals/${quoted}/quotes`, { template: 'onsite', pax: '30' });
  const q = await db.get('SELECT total FROM quotations WHERE deal_id = ?', quoted);
  assert.ok(q.total > 0);
  await db.run("UPDATE reminders SET done = 0, due_date = '2026-01-02' WHERE deal_id = ?", due);

  const page = async (url) => (await owner.get(url)).text;
  const names = (html) => [...html.matchAll(/class="cust">Co-(\w+)\./g)].map((m) => m[1]).sort();
  const cards = (html) => [...html.matchAll(/<a class="kpi [^>]*href="([^"]+)"[^>]*>[\s\S]*?<b>([^<]+)<\/b>/g)].map((m) => ({ url: m[1].replace(/&amp;/g, '&'), n: m[2] }));
  const all = cards(await page('/deals/all'));
  assert.deepStrictEqual([all[0].n, all[2].n, all[3].n], ['4', '1', '2']);
  assert.deepStrictEqual(names(await page(all[0].url)), ['due', 'gone', 'plain', 'quoted']);
  assert.deepStrictEqual(names(await page(all[1].url)), ['quoted']);
  assert.deepStrictEqual(names(await page(all[2].url)), ['due']);
  assert.deepStrictEqual(names(await page(all[3].url)), ['due', 'plain'], 'lost enquiries are not waiting for a quotation');
  // The numbers stay the same after a click, and the pager counts what is shown.
  const after = await page(all[3].url);
  assert.deepStrictEqual(cards(after).map((c) => c.n), all.map((c) => c.n));
  assert.match(after, /显示 1–2，共 2 笔/);
  assert.match(after, /class="kpi k-brown" [^>]*aria-current="true"/, "the clicked card is marked for screen readers only, no outline");
  // Only All Enquiries has the cards. The other pages go straight to the list, also from an old card link.
  for (const p of ['sales', 'events', 'next-time', 'closed']) assert.doesNotMatch(await page('/deals/' + p), /class="kpi/, p);
  assert.deepStrictEqual(names(await page('/deals/sales?show=due')), ['due', 'plain', 'quoted']);
});

test('Future Follow Up shows why, All Enquiries writes Cancelled', async (t) => {
  const app = await startApp();
  t.after(app.close);
  const owner = client(app.base);
  await owner.get('/setup');
  await owner.post('/setup', { name: 'CC', username: 'cc', password: 'secret123' });
  const why = { next_time: '预算被砍', lost: '选了别家', cancelled: '活动取消' };
  let i = 0;
  for (const s of ['quoted', ...Object.keys(why)]) {
    const r = await owner.post('/deals', { company_name: `Co-${s}.`, contact_name: 'P', contact_phone: '012-345678' + i++, pax: '30' });
    await owner.post(r.location + '/stage', { stage: s, reasons: why[s] ? [why[s], '其他'] : [], note: why[s] ? `note-${s}` : '' });
  }
  const page = async (url) => (await owner.get(url)).text;
  const badges = (html) => Object.fromEntries([...html.matchAll(/class="cust">Co-(\w+)\.[\s\S]*?class="stage s-(\w+)"/g)].map((m) => [m[1], m[2]]));
  const later = await page('/deals/next-time');
  assert.match(later, /<th>取消原因<\/th>/);
  for (const [s, reason] of Object.entries(why)) assert.match(later, new RegExp(`Co-${s}\\.[\\s\\S]*?class="why">${reason}、其他<div class="muted small">note-${s}<`));
  assert.deepStrictEqual(badges(later), { next_time: 'next_time', lost: 'lost', cancelled: 'cancelled' }, 'the exact stage stays here');

  const all = await page('/deals/all');
  assert.doesNotMatch(all, /取消原因/);
  assert.deepStrictEqual(badges(all), { quoted: 'quoted', next_time: 'cancelled', lost: 'cancelled', cancelled: 'cancelled' });
  assert.doesNotMatch(all, /<option value="(lost|next_time)"/, 'one Cancelled choice in the filter');
  for (const s of Object.keys(why)) assert.deepStrictEqual(Object.keys(badges(await page('/deals/all?stage=' + s))).sort(), ['cancelled', 'lost', 'next_time']);
});
