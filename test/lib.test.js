'use strict';
const test = require('node:test');
const assert = require('node:assert');
const dates = require('../src/lib/dates');
const Q = require('../src/lib/quote');
const { requiredStaff } = require('../src/lib/staffing');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { open, getSettings } = require('../src/db');

test('working days skip weekends', () => {
  assert.strictEqual(dates.addWorkingDays('2026-08-14', -5), '2026-08-07'); // Fri -> previous Fri
  assert.strictEqual(dates.addWorkingDays('2026-08-17', -5), '2026-08-10'); // Mon -> previous Mon
  assert.strictEqual(dates.addWorkingDays('2026-08-16', -1), '2026-08-14'); // Sun -> Fri
});

test('next recall month', () => {
  assert.strictEqual(dates.nextMonthStart(5, '2026-12-17'), '2027-05-01');
  assert.strictEqual(dates.nextMonthStart(5, '2026-03-01'), '2026-05-01');
  assert.strictEqual(dates.nextMonthStart(5, '2026-05-01'), '2027-05-01');
});

test('staffing rule: 1 cutter per 150 kg, crew per pax, 1 PIC', () => {
  const s = { cutter_max_kg: '150', crew_pax_per_person: '50' };
  assert.deepStrictEqual(requiredStaff(s, { kg: 300, pax: 150 }), { cutter: 2, crew: 3, pic: 1 });
  assert.deepStrictEqual(requiredStaff(s, { kg: 310, pax: 20 }), { cutter: 3, crew: 1, pic: 1 });
  assert.deepStrictEqual(requiredStaff(s, { kg: 0, pax: 0 }), { cutter: 1, crew: 1, pic: 1 });
});

test('suggested price and transport rule', () => {
  assert.strictEqual(Q.suggestedPrice(42, 40), 70);
  assert.strictEqual(Q.suggestedPrice(43, 40), 72); // 71.67 rounded up
  const s = { transport_threshold: '20000', transport_fee_small: '150', transport_fee_large_min: '500', transport_fee_large_max: '800' };
  assert.strictEqual(Q.transportSuggestion(s, 19999).amount, 150);
  assert.strictEqual(Q.transportSuggestion(s, 20001).name, 'Transport & Workmanship');
});

test('quote numbers run per month', async () => {
  const file = path.join(os.tmpdir(), `dury-lib-${process.pid}.db`);
  fs.rmSync(file, { force: true });
  const db = await open('file:' + file);
  assert.strictEqual(await Q.nextQuoteNumber(db, '2026-12-28'), 'QT202612281', 'first quote of the day');
  await db.run(`INSERT INTO deals (title) VALUES ('x')`);
  const add = (n) => db.run(`INSERT INTO quotations (deal_id, number, quote_date, valid_until) VALUES (1, ?, '2026-12-28', '2027-01-02')`, n);
  await add('QT202612281');
  assert.strictEqual(await Q.nextQuoteNumber(db, '2026-12-28'), 'QT202612282', 'second customer the same day');
  for (let i = 2; i <= 9; i++) await add('QT20261228' + i);
  assert.strictEqual(await Q.nextQuoteNumber(db, '2026-12-28'), 'QT2026122810', '10 comes after 9');
  await add('QT2026122810');
  assert.strictEqual(await Q.nextQuoteNumber(db, '2026-12-28'), 'QT2026122811');
  assert.strictEqual(await Q.nextQuoteNumber(db, '2026-12-29'), 'QT202612291', 'a new day starts at 1');
  const t = Q.computeTotals([{ section: 'A', qty: 240, unit_price: 68, unit_cost: 42 }, { section: 'B', qty: 1, unit_price: 1200 }], 100);
  assert.strictEqual(t.subtotal, 17520);
  assert.strictEqual(t.total, 17420);
  assert.strictEqual(t.totalCost, 10080);
  assert.match(t.words, /^RINGGIT MALAYSIA : SEVENTEEN THOUSAND FOUR HUNDRED TWENTY ONLY$/);
  assert.strictEqual((await getSettings(db)).default_kg_per_pax, '2');
  db.close();
  fs.rmSync(file, { force: true });
});
