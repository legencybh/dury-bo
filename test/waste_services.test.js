'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { startApp, client } = require('./helpers');
const { open } = require('../src/db');
const { catalogue } = require('../src/lib/enquiry');
const { priceCells } = require('../src/lib/pdf');
const { readEmail } = require('../src/lib/mailread');

test('RORO Bin (2 ft) and Cleaner are services on the enquiry and go to the quotation', async (t) => {
  const app = await startApp();
  t.after(app.close);
  const db = app.db;
  const u = client(app.base);
  await u.get('/setup');
  await u.post('/setup', { name: 'CC', username: 'cc', password: 'secret123' });
  const roro = await db.get("SELECT * FROM products WHERE name = 'RORO Bin (2 ft)'");
  const cleaner = await db.get("SELECT * FROM products WHERE name = 'Cleaner'");
  assert.deepStrictEqual([roro.section, roro.unit, cleaner.section, cleaner.unit], ['B', 'unit', 'B', 'person']);

  let r = await u.get('/deals/new');
  assert.match(r.text, /RORO Bin \(2 ft\)/);
  assert.match(r.text, /data-kind="cleaner"/);
  assert.match(r.text, /id="cleanNote">建议：1000 人需要 2-3 位 Cleaner。</);

  r = await u.post('/deals', { company_name: 'ABC', contact_name: 'Amy', pax: '1000', pick: [roro.id, cleaner.id], ['qty_' + roro.id]: '1', ['qty_' + cleaner.id]: '3' });
  const quote = (await u.post(`/deals/${r.location.split('/').pop()}/quotes`, {})).location.split('/').pop();
  const lines = await db.all("SELECT description, qty, unit, section FROM quotation_items WHERE quotation_id = ? AND section = 'B' ORDER BY sort", quote);
  for (const want of [['RORO Bin (2 ft)', 1, 'unit'], ['Cleaner', 3, 'person']]) assert.ok(lines.some((l) => l.description === want[0] && l.qty === want[1] && l.unit === want[2]), want[0]);

  const got = readEmail({ subject: 'Durian event', text: 'We also need a RORO bin and some cleaners after the event.' }, { cat: await catalogue(db) }).items;
  assert.deepStrictEqual(Object.keys(got).map(Number).sort((a, b) => a - b), [roro.id, cleaner.id].sort((a, b) => a - b));
});

test('an existing database gets the two services once, and keeps its own', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dury-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const url = 'file:' + path.join(dir, 'a.db');
  const names = async (db) => (await db.all("SELECT name, price FROM products WHERE name LIKE '%roro%' OR name LIKE '%cleaner%' ORDER BY name")).map((p) => p.name + ' ' + p.price);
  let db = await open(url);
  // As before this release, with a RORO bin somebody added by hand.
  await db.run("DELETE FROM settings WHERE key = 'seed_waste_v1'");
  await db.run("DELETE FROM products WHERE name = 'Cleaner'");
  await db.run("UPDATE products SET name = 'Roro bin 2ft', price = 450 WHERE name = 'RORO Bin (2 ft)'");
  db.close();
  db = await open(url);
  assert.deepStrictEqual(await names(db), ['Cleaner 0', 'Roro bin 2ft 450']);
  // Deleted later by the owner: it does not come back.
  await db.run("DELETE FROM products WHERE name = 'Cleaner'");
  db.close();
  db = await open(url);
  assert.deepStrictEqual(await names(db), ['Roro bin 2ft 450']);
  db.close();
});

test('quotation PDF: RORO Bin and Cleaner without a price are to be confirmed, free items stay FOC', () => {
  const cells = (section, description, qty, unit_price) => priceCells({ section, description, qty, unit_price, amount: qty * unit_price });
  for (const name of ['RORO Bin (2 ft)', 'Cleaner']) {
    const c = cells('B', name, 2, 0);
    assert.deepStrictEqual([c.price, c.amount], ['TBC', 'TBC']);
    assert.match(c.note, /Not included in the total/);
    assert.deepStrictEqual(cells('B', name, 2, 80), { price: '80.00', amount: '160.00' });
    assert.deepStrictEqual(cells('C', name, 2, 0), { price: '-', amount: 'FOC' }, 'given for free on purpose');
  }
  assert.deepStrictEqual(cells('C', 'Mineral Water', 40, 0), { price: '-', amount: 'FOC' });
  assert.deepStrictEqual(cells('B', 'Event Space Decoration', 1, 0), { price: '-', amount: 'FOC' }, 'other services are as before');
  assert.deepStrictEqual(cells('A', 'Musang King (D197)', 10, 68), { price: '68.00', amount: '680.00' });
});
