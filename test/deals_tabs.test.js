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

test('Enquiries summary cards open their fixed list from every page', async (t) => {
  const app = await startApp();
  t.after(app.close);
  const db = app.db;
  const owner = client(app.base);
  await owner.get('/setup');
  await owner.post('/setup', { name: 'CC', username: 'cc', password: 'secret123' });
  for (const s of C.STAGES) {
    const r = await owner.post('/deals', { company_name: `Co-${s.key}.`, contact_name: 'P', contact_phone: '012-3456789', pax: '30' });
    await db.run('UPDATE deals SET stage = ? WHERE id = ?', s.key, Number(r.location.split('/').pop()));
  }
  const page = async (url) => (await owner.get(url)).text;
  const names = (html) => [...html.matchAll(/class="cust">Co-(\w+)\./g)].map((m) => m[1]).sort();
  for (const tab of C.DEAL_TABS) {
    const urls = [...(await page('/deals/' + tab.path)).matchAll(/<a class="kpi k-\w+" href="([^"]+)"/g)].map((m) => m[1]);
    // Total Enquiries, Total Quotation Value, Needs Follow-Up, Awaiting Quotation
    assert.deepStrictEqual(urls, ['/deals/sales?stage=qualifying', '/deals/sales?stage=quoted', '/deals/next-time', '/deals/sales?stage=negotiating'], tab.key);
  }
  assert.deepStrictEqual(names(await page('/deals/sales?stage=qualifying')), ['qualifying']);
  assert.deepStrictEqual(names(await page('/deals/sales?stage=quoted')), ['quoted']);
  assert.deepStrictEqual(names(await page('/deals/next-time')), ['cancelled', 'lost', 'next_time']);
  assert.deepStrictEqual(names(await page('/deals/sales?stage=negotiating')), ['negotiating']);
});
