'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { startApp, client } = require('./helpers');

async function setup(t) {
  const app = await startApp();
  t.after(app.close);
  const boss = client(app.base);
  await boss.get('/setup');
  await boss.post('/setup', { name: 'Boss', username: 'boss', password: 'secret123' });
  await boss.post('/users', { name: 'Owner Two', username: 'two', role: 'owner', password: 'secret456' });
  const two = client(app.base);
  await two.post('/login', { username: 'two', password: 'secret456' });
  const id = async (u) => (await app.db.get('SELECT id FROM users WHERE username = ?', u)).id;
  return { app, db: app.db, boss, two, id };
}

test('an Owner sees the money parts but only the Super Owner changes them', async (t) => {
  const { db, boss, two, id } = await setup(t);
  assert.strictEqual((await db.get(`SELECT is_super s FROM users WHERE username = 'boss'`)).s, 1, 'the first account is the Super Owner');
  await boss.post('/costs', { date: '2026-12-01', MK_C: '38', mix_MK_C: '100' });
  await boss.post('/settings', { margin_MK: '45', bank_details: 'Maybank 1', company_phone: '1' });
  await boss.post('/suppliers', { name: 'Raub', categories: ['durian'], bank: 'CIMB 9' });
  const sup = (await db.get('SELECT id FROM suppliers')).id;
  await boss.post(`/suppliers/${sup}/prices`, { item: 'MK', cost: '40' });

  // Sees.
  let r = await two.get('/settings');
  assert.strictEqual(r.status, 200);
  assert.match(r.text, /name="margin_MK" value="45" disabled/);
  assert.doesNotMatch(r.text, /href="\/backup"|开新账号|加产品/);
  r = await two.get('/costs');
  assert.match(r.text, /38\.00/);
  assert.match(r.text, /id="products"/, 'products and prices are on the Daily Cost page');
  assert.match(r.text, /name="price" value="68"/);
  assert.doesNotMatch(r.text, /加产品/);
  assert.doesNotMatch((await two.get('/settings')).text, /id="products"/);
  r = await two.get('/suppliers/' + sup);
  assert.match(r.text, /CIMB 9/);
  assert.match(r.text, /40\.00/);
  assert.doesNotMatch(r.text, /加价钱|prices\/\d+\/delete/);

  // Cannot change, even by posting directly.
  await two.post('/settings', { margin_MK: '1', bank_details: 'Mine', terms: 'x', deposit_percent: '1', company_phone: '222' });
  const s = Object.fromEntries((await db.all('SELECT key, value FROM settings')).map((x) => [x.key, x.value]));
  assert.strictEqual(s.margin_MK, '45');
  assert.strictEqual(s.bank_details, 'Maybank 1');
  assert.notStrictEqual(s.terms, 'x');
  assert.notStrictEqual(s.deposit_percent, '1');
  assert.strictEqual(s.company_phone, '222', 'other settings still save');
  const p = await db.get('SELECT * FROM products LIMIT 1');
  const bossId = await id('boss');
  for (const [url, form] of [['/costs', { MK_C: '1', mix_MK_C: '100' }], [`/products/${p.id}`, { name: 'x', price: '1' }], ['/products', { name: 'x' }],
    [`/suppliers/${sup}/prices`, { item: 'MK', cost: '1' }], [`/suppliers/${sup}/prices/1/delete`, {}],
    ['/users', { name: 'n', username: 'n', role: 'owner', password: 'secret789' }], [`/users/${bossId}`, { name: 'Boss', role: 'ops', password: 'hacked12345' }]]) {
    assert.strictEqual((await two.post(url, form)).status, 403, url);
  }
  assert.strictEqual((await two.get('/backup')).status, 403);
  assert.strictEqual((await boss.get('/backup')).status, 200);
  await two.post(`/suppliers/${sup}`, { name: 'Raub 2', categories: ['durian'], bank: 'Mine 1' });
  const after = await db.get('SELECT name, bank FROM suppliers WHERE id = ?', sup);
  assert.deepStrictEqual([after.name, after.bank], ['Raub 2', 'CIMB 9'], 'supplier details save, bank details stay');

  // Nobody can take over, and the Super Owner cannot be switched off by mistake.
  await two.post('/users/super', {});
  assert.strictEqual((await db.get('SELECT COUNT(*) c FROM users WHERE is_super = 1')).c, 1);
  await boss.post(`/users/${bossId}`, { name: 'Boss', role: 'ops' });
  const b = await db.get('SELECT role, active, is_super FROM users WHERE id = ?', bossId);
  assert.deepStrictEqual([b.role, b.active, b.is_super], ['owner', 1, 1]);
});

test('an Owner still makes quotations and records payments; the cost on a line stays', async (t) => {
  const { db, boss, two } = await setup(t);
  await boss.post('/deals', { company_name: 'ABC', contact_name: 'Tan', phone: '0123456789', title: 'Party', pax: '50' });
  const deal = await db.get('SELECT id FROM deals');
  await two.post(`/deals/${deal.id}/quotes`, { template: 'blank' });
  const q = await db.get('SELECT id FROM quotations');
  assert.ok(q, 'an Owner can make a quotation');
  const prod = await db.get(`SELECT id FROM products WHERE cost_group IS NULL LIMIT 1`);
  await db.run('UPDATE products SET cost = 7 WHERE id = ?', prod.id);
  await two.post(`/quotes/${q.id}`, { 'items[0][product_id]': String(prod.id), 'items[0][description]': 'Item', 'items[0][section]': 'A',
    'items[0][qty]': '2', 'items[0][unit]': 'pcs', 'items[0][unit_price]': '20', 'items[0][unit_cost]': '1' });
  let it = await db.get('SELECT id, unit_price, unit_cost FROM quotation_items WHERE quotation_id = ?', q.id);
  assert.deepStrictEqual([it.unit_price, it.unit_cost], [20, 7]);
  await boss.post(`/quotes/${q.id}`, { 'items[0][id]': String(it.id), 'items[0][product_id]': String(prod.id), 'items[0][description]': 'Item', 'items[0][section]': 'A',
    'items[0][qty]': '2', 'items[0][unit]': 'pcs', 'items[0][unit_price]': '20', 'items[0][unit_cost]': '9' });
  it = await db.get('SELECT unit_cost FROM quotation_items WHERE quotation_id = ?', q.id);
  assert.strictEqual(it.unit_cost, 9);
  await two.post(`/deals/${deal.id}/payments`, { kind: 'deposit', amount_due: '20' });
  assert.strictEqual((await db.get('SELECT COUNT(*) c FROM payments')).c, 1);
});

test('before there is a Super Owner, Owners work as before and one of them can take it', async (t) => {
  const { db, boss, two } = await setup(t);
  await db.run('UPDATE users SET is_super = 0');
  let r = await two.get('/settings');
  assert.match(r.text, /设我的账号为 Super Owner/);
  await two.post('/settings', { margin_MK: '41' });
  assert.strictEqual((await db.get(`SELECT value v FROM settings WHERE key = 'margin_MK'`)).v, '41');
  await boss.post('/users/super', {});
  await two.post('/users/super', {});
  assert.strictEqual((await db.get('SELECT username u FROM users WHERE is_super = 1')).u, 'boss');
  r = await boss.get('/settings');
  assert.doesNotMatch(r.text, /设我的账号为 Super Owner/);
  assert.match(r.text, /<b>Super Owner<\/b>/);
  await two.post('/settings', { margin_MK: '50' });
  assert.strictEqual((await db.get(`SELECT value v FROM settings WHERE key = 'margin_MK'`)).v, '41');
});
