'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { startApp, client } = require('./helpers');
const dates = require('../src/lib/dates');

test('suppliers: list, default per category, price list for the Owner only', async (t) => {
  const app = await startApp();
  t.after(app.close);
  const db = app.db;
  const owner = client(app.base);
  await owner.get('/setup');
  await owner.post('/setup', { name: 'CC', username: 'cc', password: 'secret123' });
  await owner.post('/users', { name: 'Lynn', username: 'lynn', role: 'sales', password: 'salespass1' });
  await owner.post('/users', { name: 'Ops', username: 'ops', role: 'ops', password: 'opspass12' });

  let r = await owner.get('/suppliers');
  assert.strictEqual(r.status, 200);
  assert.match(r.text, /还没有供应商/);
  assert.match(r.text, /href="\/suppliers" class="on"/, 'Suppliers is lit in the sidebar');

  r = await owner.post('/suppliers', { name: 'Raub Durian', categories: ['durian'], is_default: '1', contact: 'Ah Meng', phone: '012-3456789',
    area: 'Raub, Pahang', supplies: 'Musang King, Black Thorn', lead_days: '2', payment_terms: 'COD', bank: 'Maybank 111' });
  const a = await db.get("SELECT * FROM suppliers WHERE name = 'Raub Durian'");
  assert.strictEqual(a.default_for, 'durian');
  await owner.post('/suppliers', { name: 'Bentong Durian', categories: ['durian', 'fruit'], is_default: '1' });
  assert.strictEqual((await db.get('SELECT default_for FROM suppliers WHERE id = ?', a.id)).default_for, '', 'only one default per category');
  await owner.post('/suppliers', { name: 'KL Canopy', categories: ['canopy'], contact: 'Mr Lim' });

  const mk = (await db.all('SELECT * FROM products')).find((x) => /Musang King/.test(x.name));
  await owner.post(`/suppliers/${a.id}/prices`, { product_id: String(mk.id), cost: '40', effective_date: '2026-12-01' });
  await owner.post(`/suppliers/${a.id}/prices`, { product_id: String(mk.id), cost: '42', effective_date: '2026-12-20' });
  r = await owner.get(`/suppliers/${a.id}`);
  assert.match(r.text, /价格表/);
  assert.match(r.text, /42\.00/);
  assert.match(r.text, /看旧价钱（1）/, 'the older price is kept as history');
  assert.match(r.text, /Maybank 111/);
  assert.match(r.text, /wa\.me\/60123456789/);

  r = await owner.get('/suppliers?cat=canopy');
  assert.match(r.text, /KL Canopy/);
  assert.doesNotMatch(r.text, /Raub Durian/);
  r = await owner.get('/suppliers?q=Ah+Meng');
  assert.match(r.text, /Raub Durian/);
  assert.doesNotMatch(r.text, /KL Canopy/);

  await owner.post('/suppliers', { name: 'KL Bin', categories: ['roro', 'cleaner'] });
  for (const cat of ['roro', 'cleaner']) {
    r = await owner.get('/suppliers?cat=' + cat);
    assert.match(r.text, /KL Bin/);
    assert.match(r.text, /垃圾桶 RORO Bin, 清洁工人/);
    assert.doesNotMatch(r.text, /KL Canopy/);
  }

  const sales = client(app.base);
  await sales.post('/login', { username: 'lynn', password: 'salespass1' });
  r = await sales.get('/suppliers');
  assert.strictEqual(r.status, 200);
  assert.doesNotMatch(r.text, /进货价|RM 42/, 'Sales sees no cost price');
  assert.doesNotMatch(r.text, /新供应商/, 'Sales cannot add suppliers');
  r = await sales.get(`/suppliers/${a.id}`);
  assert.doesNotMatch(r.text, /价格表|Maybank/);
  r = await sales.get('/suppliers/new');
  assert.strictEqual(r.status, 403);

  const ops = client(app.base);
  await ops.post('/login', { username: 'ops', password: 'opspass12' });
  r = await ops.post(`/suppliers/${a.id}`, { name: 'Raub Durian Co', categories: ['durian'] });
  const after = await db.get('SELECT * FROM suppliers WHERE id = ?', a.id);
  assert.strictEqual(after.name, 'Raub Durian Co');
  assert.strictEqual(after.bank, 'Maybank 111', 'Ops cannot wipe bank details they cannot see');
  r = await ops.post(`/suppliers/${a.id}/prices`, { item: 'x', cost: '1' });
  assert.strictEqual(r.status, 403);

  await owner.post('/suppliers/delete', { ids: [String(a.id)] });
  r = await owner.get('/suppliers');
  assert.doesNotMatch(r.text, /Raub Durian/);
});

test('event orders: quote lines go to default suppliers, WhatsApp order, status and reminder', async (t) => {
  const app = await startApp();
  t.after(app.close);
  const db = app.db;
  const u = client(app.base);
  await u.get('/setup');
  await u.post('/setup', { name: 'CC', username: 'cc', password: 'secret123' });
  const prods = await db.all('SELECT * FROM products');
  const P = (re) => prods.find((x) => re.test(x.name));
  const mk = P(/Musang King/), coco = P(/Coconut/), canopy = P(/^Canopy/), man = P(/Event Manpower/);

  await u.post('/suppliers', { name: 'Raub Durian', categories: ['durian'], is_default: '1', contact: 'Ah Meng', phone: '012-3456789' });
  await u.post('/suppliers', { name: 'Kelapa Co', categories: ['coconut'], is_default: '1', contact: 'Kumar', phone: '017-1112222', lead_days: '1' });
  await u.post('/suppliers', { name: 'Kelapa Two', categories: ['coconut'] });
  const kelapa = await db.get("SELECT id FROM suppliers WHERE name = 'Kelapa Co'");
  const two = await db.get("SELECT id FROM suppliers WHERE name = 'Kelapa Two'");
  await u.post(`/suppliers/${kelapa.id}/prices`, { product_id: String(coco.id), cost: '3.5' });

  const eventDate = dates.addDays(dates.today(), 1);
  let r = await u.post('/deals', {
    company_name: 'Hannover-re', contact_name: 'Elvina', contact_phone: '012-214 8856', setting: 'onsite', event_date: eventDate,
    venue: 'Petaling Street 1', pax: '19', pick: [mk.id, coco.id, canopy.id, man.id], ['qty_' + mk.id]: '10', ['qty_' + coco.id]: '19', ['qty_' + canopy.id]: '2', ['qty_' + man.id]: '3',
  });
  const dealId = Number(r.location.split('/').pop());
  r = await u.post(`/deals/${dealId}/quotes`, { template: 'onsite', pax: '19' });
  const quoteId = Number(r.location.split('/').pop());
  await u.post(`/quotes/${quoteId}/send`, {});
  await u.post(`/quotes/${quoteId}/accept`, {});
  const ev = await db.get('SELECT id FROM events WHERE deal_id = ?', dealId);
  assert.ok(ev, 'accepting the quote makes an event');

  r = await u.get(`/events/${ev.id}`);
  assert.match(r.text, /向供应商订货/);
  assert.match(r.text, /Raub Durian/);
  assert.match(r.text, /Kelapa Co/);
  assert.match(r.text, /还没有供应商/, 'canopy has no supplier yet');
  assert.doesNotMatch(r.text, /order-line"><span class="grow">Event Manpower/, 'manpower is our own staff, not ordered');
  assert.match(r.text, /RM 66\.50/, 'coconut cost = 19 x 3.50');
  assert.match(r.text, /已订 0 \/ 3/);

  r = await u.get('/');
  assert.match(r.text, /Kelapa Co 还没订/, 'not-ordered supplier shows on the dashboard to-do');

  const csrfPage = await u.get(`/events/${ev.id}`);
  const wa = /orders\/coconut"[^>]*>[\s\S]*?name="go" value="([^"]+)"/.exec(csrfPage.text.replace(/&amp;/g, '&'));
  assert.ok(wa && /^https:\/\/wa\.me\/60171112222\?text=/.test(wa[1]));
  r = await u.post(`/events/${ev.id}/orders/coconut`, { status: 'ordered', go: wa[1] });
  assert.strictEqual(r.status, 302);
  assert.match(r.location, /^https:\/\/wa\.me\/60171112222/);
  assert.match(decodeURIComponent(r.location), /Fresh Coconut × 19 pcs/);
  assert.strictEqual((await db.get(`SELECT status FROM event_orders WHERE event_id = ? AND cat = 'coconut'`, ev.id)).status, 'ordered');
  r = await u.post(`/events/${ev.id}/orders/coconut`, { status: 'delivered' });
  assert.strictEqual((await db.get(`SELECT status, delivered_at FROM event_orders WHERE event_id = ? AND cat = 'coconut'`, ev.id)).status, 'delivered');
  r = await u.get('/');
  assert.doesNotMatch(r.text, /Kelapa Co 还没订/);

  await u.post(`/events/${ev.id}/orders/coconut`, { supplier_id: String(two.id) });
  const o = await db.get(`SELECT * FROM event_orders WHERE event_id = ? AND cat = 'coconut'`, ev.id);
  assert.strictEqual(o.supplier_id, two.id);
  assert.strictEqual(o.status, 'none', 'a new supplier starts as not ordered');
  r = await u.get(`/events/${ev.id}`);
  assert.match(r.text, /Kelapa Two/);
});
