'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { startApp, client } = require('./helpers');
const dates = require('../src/lib/dates');

test('dashboard: four cards, late payments in the notice, to-do beside upcoming events above the funnel', async (t) => {
  const app = await startApp();
  t.after(app.close);
  const db = app.db;
  const u = client(app.base);
  await u.get('/setup');
  await u.post('/setup', { name: 'CC', username: 'cc', password: 'secret123' });
  const cards = async () => {
    const text = (await u.get('/')).text;
    return { text, b: [...text.matchAll(/<div class="kpi k-[\s\S]*?<b>([^<]*)<\/b>/g)].map((m) => m[1]) };
  };
  assert.deepStrictEqual((await cards()).b, ['RM 0.00', '0', '0 kg', '0'], 'empty system');

  const today = dates.today();
  const add = async (name, days, kg, total, status) => {
    const deal = Number((await db.run(`INSERT INTO deals (title, stage) VALUES (?, 'confirmed')`, name)).lastInsertRowid);
    const quote = Number((await db.run(`INSERT INTO quotations (deal_id, number, version, status, total, quote_date, valid_until) VALUES (?, ?, 1, 'accepted', ?, ?, ?)`, deal, 'QT-' + name, total, today, today)).lastInsertRowid);
    await db.run('INSERT INTO events (deal_id, quotation_id, event_date, pax, durian_kg, status) VALUES (?, ?, ?, 50, ?, ?)', deal, quote, dates.addDays(today, days), kg, status);
    return deal;
  };
  const past = await add('Past', -10, 100, 10000, 'done');
  await add('Today', 0, 20.5, 2000, 'confirmed');
  await add('Later', 40, 30, 3000.5, 'preparing');
  await add('Dropped', 5, 999, 99999, 'cancelled');
  await db.run(`INSERT INTO payments (deal_id, kind, amount_due, amount_paid, due_date) VALUES (?, 'deposit', 5000, 1000, ?), (?, 'balance', 5000, 0, ?)`,
    past, dates.addDays(today, -20), past, dates.addDays(today, -15));

  const r = await cards();
  assert.deepStrictEqual(r.b, ['RM 15,000.50', '3', '150.5 kg', '2'], 'cancelled events never count; today is still upcoming');
  assert.match(r.text, /2 笔付款逾期，共 RM 9,000\.00。/, 'late balances count too, less what was paid');
  assert.match(r.text, /href="\/payments\?tab=o"/);
  const at = ['今天要做</h2>', '接下来的活动</h2>', '销售漏斗（数量 + 金额）</h2>', '下 14 天要订多少榴莲</h2>'].map((x) => r.text.indexOf(x));
  assert.ok(at.every((x) => x > 0) && at.every((x, i) => !i || x > at[i - 1]), 'order of the sections: ' + at);
});
