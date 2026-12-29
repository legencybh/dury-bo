'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { amountInWords, fmt, round2 } = require('../src/lib/money');
const { startApp, client } = require('./helpers');
const Q = require('../src/lib/quote');
const dates = require('../src/lib/dates');

test('amount in words', () => {
  const W = (x) => 'RINGGIT MALAYSIA : ' + x + ' ONLY';
  assert.strictEqual(amountInWords(1777.55), W('ONE THOUSAND SEVEN HUNDRED SEVENTY SEVEN AND FIFTY FIVE CENTS'));
  assert.strictEqual(amountInWords(19130), W('NINETEEN THOUSAND ONE HUNDRED THIRTY'));
  assert.strictEqual(amountInWords(6870), W('SIX THOUSAND EIGHT HUNDRED SEVENTY'));
  assert.strictEqual(amountInWords(0), W('ZERO'));
  assert.strictEqual(amountInWords(1000), W('ONE THOUSAND'));
  assert.strictEqual(amountInWords(19030), W('NINETEEN THOUSAND THIRTY'));
  assert.strictEqual(amountInWords(1250.5), W('ONE THOUSAND TWO HUNDRED FIFTY AND FIFTY CENTS'));
  assert.strictEqual(amountInWords(115), W('ONE HUNDRED FIFTEEN'));
  assert.strictEqual(amountInWords(1000000), W('ONE MILLION'));
  assert.strictEqual(amountInWords(73114.1), W('SEVENTY THREE THOUSAND ONE HUNDRED FOURTEEN AND TEN CENTS'));
  assert.strictEqual(amountInWords(0.07), W('ZERO AND SEVEN CENTS'));
});

test('rounding and formatting', () => {
  assert.strictEqual(round2(0.1 + 0.2), 0.3);
  assert.strictEqual(fmt(19130), '19,130.00');
});

test('durian grades: usual mix gives the average cost; a line can have its own grades', async (t) => {
  assert.strictEqual(Q.mixCost({ B: 40, C: 32 }, Q.parseMix('B:20,C:80')), 33.6);
  assert.strictEqual(Q.mixCost({ C: 32 }, Q.parseMix('B:20,C:80')), null, 'a used grade without a cost: no average');
  assert.strictEqual(Q.formatMix(Q.parseMix('CC:30,X:5,B:10,C:-1,A:0')), 'B:10,CC:30');

  const app = await startApp();
  t.after(app.close);
  const db = app.db;
  const boss = client(app.base);
  await boss.get('/setup');
  await boss.post('/setup', { name: 'Boss', username: 'boss', password: 'secret123' });
  await boss.post('/users', { name: 'Lynn', username: 'lynn', role: 'sales', password: 'salespass1' });
  const today = dates.today();
  const mk = await db.get(`SELECT * FROM products WHERE cost_group = 'MK'`);

  // Shares that are not 100%, or a used grade without a cost: nothing is saved.
  await boss.post('/costs', { date: today, MK_C: '32', mix_MK_C: '90' });
  await boss.post('/costs', { date: today, MK_C: '32' });
  assert.strictEqual((await db.get('SELECT COUNT(*) n FROM daily_costs')).n, 0);

  // 10% x 40 + 60% x 32 + 30% x 28 = 31.60, the usual mix; reference price 31.6 / 0.6 -> 53.
  await boss.post('/costs', { date: today, MK_B: '40', MK_C: '32', MK_CC: '28' });
  assert.strictEqual((await db.get(`SELECT cost_per_kg c FROM daily_costs WHERE cost_group = 'MK'`)).c, 31.6);
  let r = await boss.get('/costs');
  assert.match(r.text, /31\.60/);
  assert.match(r.text, /RM 53/);

  // Sales quotes: the line gets the average cost and the usual grades, but the page never shows them.
  const sales = client(app.base);
  await sales.get('/login');
  await sales.post('/login', { username: 'lynn', password: 'salespass1' });
  r = await sales.post('/deals', { company_name: 'Co', contact_name: 'P', pax: '50', pick: [String(mk.id)] });
  const deal = r.location.split('/').pop();
  r = await sales.post(`/deals/${deal}/quotes`, { template: 'onsite', pax: '50' });
  const quote = r.location;
  let line = await db.get('SELECT * FROM quotation_items');
  assert.deepStrictEqual([line.unit_price, line.unit_cost, line.grade_mix], [68, 31.6, 'B:10,C:60,CC:30']);
  r = await sales.get(quote);
  assert.doesNotMatch(r.text, /31\.6|B:10|class="mix"/);
  const form = (extra) => ({ 'items[0][id]': line.id, 'items[0][product_id]': mk.id, 'items[0][section]': 'A', 'items[0][description]': 'Musang King', 'items[0][qty]': '100', 'items[0][unit]': 'kg', 'items[0][unit_price]': '64', ...extra });
  await sales.post(quote, form({ 'items[0][grade_mix]': 'A:1', 'items[0][unit_cost]': '1' }));
  line = await db.get('SELECT * FROM quotation_items');
  assert.deepStrictEqual([line.unit_cost, line.grade_mix], [31.6, 'B:10,C:60,CC:30'], 'Sales cannot change grades or cost');

  // Under the target margin (40%): Sales get a warning without any number, Owners see why.
  assert.ok(!Q.belowTarget({ margin_MK: '40' }, 'MK', 68, 31.6) && Q.belowTarget({ margin_MK: '40' }, 'MK', 50, 31.6));
  assert.ok(!Q.belowTarget({ margin_MK: '40' }, 'MK', 100, 60), 'exactly on target is fine');
  const warned = /lowprice" >价钱偏低，请先问老板/;
  assert.doesNotMatch((await sales.get(quote)).text, warned);
  await sales.post(quote, form({ 'items[0][unit_price]': '50' }));
  line = await db.get('SELECT * FROM quotation_items');
  r = await sales.get(quote);
  assert.match(r.text, warned);
  assert.doesNotMatch(r.text, /31\.6|"MK":|RM ?53|suggested/);
  // The dashboard tells Owners only when the price in the products table is under target.
  await db.run("UPDATE products SET price = 50 WHERE cost_group = 'MK'");
  assert.match((await boss.get('/')).text, /卖价不够目标利润：Musang King/);
  assert.doesNotMatch((await sales.get('/')).text, /卖价不够目标利润/);
  await db.run("UPDATE products SET price = 68 WHERE cost_group = 'MK'");

  // Jimmy's example: 100 kg = 20 kg B + 80 kg C. One price for the customer.
  await boss.post(quote, form({ 'items[0][grade_mix]': 'B:20,C:80', 'items[0][unit_cost]': '33.6' }));
  let q = await db.get('SELECT total, total_cost FROM quotations');
  assert.deepStrictEqual([q.total, q.total_cost], [6400, 3360]);

  // A new version takes the new costs with the same grades; the old one stays.
  await boss.post('/costs', { date: today, MK_B: '50', MK_C: '42', MK_CC: '38' });
  r = await boss.post(quote + '/revise', {});
  line = await db.get('SELECT * FROM quotation_items WHERE quotation_id = ?', r.location.split('/').pop());
  assert.deepStrictEqual([line.unit_cost, line.grade_mix], [43.6, 'B:20,C:80']);
  q = await db.get('SELECT total_cost FROM quotations WHERE version = 1');
  assert.strictEqual(q.total_cost, 3360);
});

test('a product costs what its chosen supplier charges', async (t) => {
  const app = await startApp();
  t.after(app.close);
  const db = app.db;
  const boss = client(app.base);
  await boss.get('/setup');
  await boss.post('/setup', { name: 'Boss', username: 'boss', password: 'secret123' });
  const p = await db.get(`SELECT * FROM products WHERE name = 'Mangosteen'`);
  const ids = {};
  for (const [name, cost, unit] of [['Sup A', '12', 'kg'], ['Sup B', '13', 'kg'], ['Sup C', '60', 'box'], ['Sup D', '', 'kg']]) {
    ids[name] = (await boss.post('/suppliers', { name, categories: ['fruit'] })).location.split('/').pop();
    await boss.post(`/suppliers/${ids[name]}/prices`, { product_id: p.id, cost, unit });
  }
  const cost = async () => (await Q.productCosts(db, [await db.get('SELECT * FROM products WHERE id = ?', p.id)], dates.today()))[p.id];
  const choose = (id) => boss.post('/products/' + p.id, { name: p.name, unit: 'kg', price: '20', cost: '9', supplier_id: id, active: '1' });
  await choose('');
  assert.strictEqual(await cost(), 9, 'no supplier: the typed cost');
  await choose(ids['Sup A']);
  assert.strictEqual(await cost(), 12);
  await boss.post(`/suppliers/${ids['Sup A']}/prices`, { product_id: p.id, cost: '14', unit: 'kg' });
  assert.strictEqual(await cost(), 14, 'the latest price');
  await boss.post(`/suppliers/${ids['Sup A']}/prices`, { product_id: p.id, cost: '99', unit: 'kg', effective_date: dates.addDays(dates.today(), 5) });
  assert.strictEqual(await cost(), 14, 'a future price waits for its day');
  await choose(ids['Sup C']);
  assert.strictEqual(await cost(), 9, 'a price per box is not a price per kg');
  await choose(ids['Sup D']);
  assert.strictEqual(await cost(), 9, 'market price: the typed cost');
  await choose(ids['Sup B']);
  let r = await boss.get('/costs');
  assert.match(r.text, /selected>Sup B · RM 13\.00/);
  r = await boss.post('/deals', { company_name: 'Co', contact_name: 'P', pax: '50', pick: [String(p.id)] });
  await boss.post(`/deals/${r.location.split('/').pop()}/quotes`, { template: 'onsite', pax: '50' });
  assert.strictEqual((await db.get('SELECT unit_cost FROM quotation_items')).unit_cost, 13);
});
