'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { startApp, client } = require('./helpers');
const dates = require('../src/lib/dates');

test('full enquiry → quote → event → payment flow with roles', async (t) => {
  const app = await startApp();
  t.after(app.close);
  const db = app.db;
  const owner = client(app.base);

  // First run setup creates the owner.
  let r = await owner.get('/');
  assert.strictEqual(r.location, '/setup');
  await owner.get('/setup');
  r = await owner.post('/setup', { name: 'Jimmy', username: 'jimmy', password: 'secret123' });
  assert.strictEqual(r.status, 302);
  r = await owner.get('/');
  assert.strictEqual(r.status, 200);
  assert.match(r.text, /总览/);

  // Settings, a sales user and staff.
  await owner.get('/settings');
  r = await owner.post('/users', { name: 'Lynn', username: 'lynn', role: 'sales', password: 'salespass1' });
  assert.strictEqual(r.status, 302);
  for (const [name, cut, pic] of [['Ah Keong', 1, 0], ['Ah Seng', 1, 0], ['Cecilia', 0, 1], ['Emily', 0, 0]]) {
    await owner.post('/staff', { name, can_cut: cut ? '1' : '', can_crew: '1', can_pic: pic ? '1' : '' });
  }
  assert.strictEqual((await db.get('SELECT COUNT(*) c FROM staff')).c, 4);

  // Daily wholesale cost -> suggested price.
  const today = dates.today();
  r = await owner.post('/costs', { date: today, MK_C: '42', mix_MK_C: '100', BT_C: '50', mix_BT_C: '100', BRANDED_C: '25', mix_BRANDED_C: '100' });
  r = await owner.get('/costs');
  assert.match(r.text, /RM 70/); // reference price: 42 / (1 - 0.4) = 70
  assert.match((await owner.get('/')).text, /卖价不够目标利润：Musang King/); // 68 earns 38.2%, under 40%

  // Sales creates an enquiry.
  const sales = client(app.base);
  await sales.get('/login');
  r = await sales.post('/login', { username: 'lynn', password: 'salespass1' });
  assert.strictEqual(r.location, '/');
  const eventDate = dates.addDays(today, 30);
  r = await sales.post('/deals', {
    company_name: 'Swiss Re', contact_name: 'Ms Tan', contact_phone: '012-3456789', source: 'Google',
    event_type: 'Corporate', setting: 'onsite', event_date: eventDate, event_time: '3pm', venue: 'Menara KL', pax: '120',
    guest_type: '一般员工', durian_pref: 'Mix', first_note: 'Asked via WhatsApp',
  });
  const dealId = Number(r.location.split('/').pop());
  assert.ok(dealId);
  assert.ok(await db.get(`SELECT 1 FROM reminders WHERE auto_key = ?`, `deal:${dealId}:qualify`));

  // Quote from the On-Site template: 120 pax x 2 kg = 240 kg.
  r = await sales.post(`/deals/${dealId}/quotes`, { template: 'onsite', quote_date: today, pax: '120' });
  const quoteId = Number(r.location.split('/').pop());
  const q = await db.get('SELECT * FROM quotations WHERE id = ?', quoteId);
  assert.match(q.number, new RegExp('^QT' + today.replace(/-/g, '') + '1$'), 'first quote of the day is QT<date>1');
  const kg = (await db.get(`SELECT SUM(qty) kg FROM quotation_items WHERE quotation_id = ? AND cost_group IS NOT NULL`, quoteId)).kg;
  assert.strictEqual(kg, 240);
  assert.ok(q.total_cost > 0, 'cost captured from daily wholesale price');

  // Sales never sees cost or margin.
  r = await sales.get(`/quotes/${quoteId}`);
  assert.strictEqual(r.status, 200);
  assert.doesNotMatch(r.text, /成本 RM|预计毛利|"cost":/);
  r = await sales.get('/costs');
  assert.strictEqual(r.status, 403);
  r = await owner.get(`/quotes/${quoteId}`);
  assert.match(r.text, /预计毛利/);

  // Sales edits a price; cost stays server-side.
  const items = await db.all('SELECT * FROM quotation_items WHERE quotation_id = ? ORDER BY section, sort', quoteId);
  const form = { quote_date: today, valid_until: q.valid_until, pax: '120', discount: '0', notes: '', terms: q.terms };
  items.forEach((it, i) => {
    form[`items[${i}][id]`] = String(it.id);
    form[`items[${i}][product_id]`] = String(it.product_id || '');
    form[`items[${i}][section]`] = it.section;
    form[`items[${i}][description]`] = it.description;
    form[`items[${i}][qty]`] = String(it.qty);
    form[`items[${i}][unit]`] = it.unit;
    form[`items[${i}][unit_price]`] = String(it.description.startsWith('Musang') ? 80 : it.unit_price);
    if (it.description.startsWith('Musang')) assert.strictEqual(it.unit_price, 68, 'template uses the price in the products table');
    form[`items[${i}][unit_cost]`] = '0'; // ignored for Sales
  });
  form['items[99][section]'] = 'B';
  form['items[99][description]'] = 'Transport';
  form['items[99][qty]'] = '1';
  form['items[99][unit]'] = 'trip';
  form['items[99][unit_price]'] = '150';
  r = await sales.post(`/quotes/${quoteId}`, form);
  assert.strictEqual(r.status, 302);
  const q2 = await db.get('SELECT * FROM quotations WHERE id = ?', quoteId);
  const mk = await db.get(`SELECT * FROM quotation_items WHERE quotation_id = ? AND description LIKE 'Musang%'`, quoteId);
  assert.strictEqual(mk.unit_price, 80);
  assert.strictEqual(mk.unit_cost, 42);
  assert.strictEqual(q2.total, q2.subtotal);
  assert.ok(await db.get(`SELECT 1 FROM quotation_items WHERE quotation_id = ? AND description = 'Transport'`, quoteId));

  // PDF renders.
  const pdf = await fetch(`${app.base}/quotes/${quoteId}/pdf`, { headers: { cookie: '' }, redirect: 'manual' });
  assert.strictEqual(pdf.status, 302, 'PDF needs login');
  r = await sales.get(`/quotes/${quoteId}/pdf`);
  assert.ok(r.text.startsWith('%PDF'));

  // Send -> quoted + follow-up reminders on day 1, 3 and 7.
  await sales.get(`/quotes/${quoteId}`);
  await sales.post(`/quotes/${quoteId}/send`, {});
  assert.strictEqual((await db.get('SELECT stage FROM deals WHERE id = ?', dealId)).stage, 'quoted');
  const rem = await db.all(`SELECT due_date FROM reminders WHERE auto_key LIKE 'quote:${quoteId}:%' ORDER BY due_date`);
  assert.deepStrictEqual(rem.map((x) => x.due_date), [1, 3, 7].map((n) => dates.addDays(today, n)));

  // New version V2 -> negotiating.
  r = await sales.post(`/quotes/${quoteId}/revise`, {});
  const v2 = Number(r.location.split('/').pop());
  const qv2 = await db.get('SELECT * FROM quotations WHERE id = ?', v2);
  assert.strictEqual(qv2.number, q.number);
  assert.strictEqual(qv2.version, 2);
  assert.strictEqual((await db.get('SELECT stage FROM deals WHERE id = ?', dealId)).stage, 'negotiating');

  // Customer accepts V2: event, deposit and balance created.
  r = await sales.post(`/quotes/${v2}/accept`, {});
  assert.match(r.location, /^\/events\/\d+$/);
  const eventId = Number(r.location.split('/').pop());
  assert.strictEqual((await db.get('SELECT stage FROM deals WHERE id = ?', dealId)).stage, 'confirmed');
  assert.strictEqual((await db.get('SELECT status FROM quotations WHERE id = ?', quoteId)).status, 'superseded');
  const pays = await db.all('SELECT * FROM payments WHERE deal_id = ? ORDER BY id', dealId);
  assert.strictEqual(pays.length, 2);
  assert.strictEqual(pays[0].kind, 'deposit');
  assert.strictEqual(Math.round((pays[0].amount_due + pays[1].amount_due) * 100), Math.round(qv2.total * 100));
  assert.strictEqual(pays[1].due_date, dates.addWorkingDays(eventDate, -5));

  // Staffing: 240 kg -> 2 cutters, 120 pax -> 3 crew, 1 PIC. Not enough staff -> cannot mark ready.
  r = await owner.get(`/events/${eventId}`);
  assert.match(r.text, /不够/);
  await owner.post(`/events/${eventId}/staff`, { role: 'cutter', staff_id: '1' });
  r = await owner.post(`/events/${eventId}/status`, { status: 'ready' });
  assert.strictEqual((await db.get('SELECT status FROM events WHERE id = ?', eventId)).status, 'confirmed');
  await owner.post(`/events/${eventId}/staff`, { role: 'cutter', staff_id: '2' });
  for (const id of ['1', '4', '3']) await owner.post(`/events/${eventId}/staff`, { role: 'crew', staff_id: id });
  await owner.post(`/events/${eventId}/staff`, { role: 'pic', staff_id: '3' });
  await owner.post(`/events/${eventId}/status`, { status: 'ready' });
  assert.strictEqual((await db.get('SELECT status FROM events WHERE id = ?', eventId)).status, 'ready');
  assert.strictEqual((await db.get('SELECT stage FROM deals WHERE id = ?', dealId)).stage, 'preparing');

  // Calendar shows the event.
  r = await owner.get(`/events?month=${eventDate.slice(0, 7)}`);
  assert.match(r.text, /Swiss Re/);
  // One week label per row, from 1 in every month; no row that is all next month (February 2027 is exactly 4 weeks).
  for (const [month, n] of [['2026-12', 5], ['2027-02', 4], ['2026-08', 6]]) {
    r = await owner.get(`/events?month=${month}`);
    assert.deepStrictEqual(r.text.match(/第 \d 周/g), Array.from({ length: n }, (_, i) => `第 ${i + 1} 周`));
  }

  // Payments, event done -> Closed-Paid.
  await owner.get(`/deals/${dealId}`);
  for (const p of pays) {
    await owner.post(`/payments/${p.id}`, { amount_due: String(p.amount_due), due_date: p.due_date, amount_paid: String(p.amount_due), paid_date: today, method: 'Bank', reference: 'X' });
  }
  await owner.post(`/events/${eventId}/status`, { status: 'done' });
  assert.strictEqual((await db.get('SELECT stage FROM deals WHERE id = ?', dealId)).stage, 'paid');
  assert.ok(await db.get(`SELECT 1 FROM reminders WHERE auto_key = ? AND done = 0`, `event:${eventId}:anniv`));

  // Lost needs a reason; Next Time gets a recall reminder.
  r = await sales.post('/deals', { company_name: 'AHAM', contact_name: 'Mr Lim', pax: '40', setting: 'onsite' });
  const lostId = Number(r.location.split('/').pop());
  await sales.get(`/deals/${lostId}`);
  await sales.post(`/deals/${lostId}/stage`, { stage: 'lost' });
  assert.strictEqual((await db.get('SELECT stage FROM deals WHERE id = ?', lostId)).stage, 'qualifying');
  await sales.post(`/deals/${lostId}/stage`, { stage: 'next_time', reasons: ['价格太高', '没货/不是季节'] });
  const nt = await db.get('SELECT * FROM deals WHERE id = ?', lostId);
  assert.strictEqual(nt.stage, 'next_time');
  assert.strictEqual(nt.recall_date.slice(5), '05-01');
  assert.ok(await db.get(`SELECT 1 FROM reminders WHERE auto_key = ? AND done = 0`, `deal:${lostId}:recall`));

  // Every main page renders for both roles.
  for (const p of ['/deals/new', `/deals/${dealId}/edit`, '/companies/new', '/companies/1/edit', `/quotes/${v2}`, '/settings', '/costs']) {
    r = await owner.get(p);
    assert.strictEqual(r.status, 200, `${p} -> ${r.status}`);
  }
  for (const c of [owner, sales]) {
    for (const p of ['/', '/deals', '/deals?view=list&f=all', '/companies', '/companies/1', `/deals/${dealId}`, '/quotes', '/events', `/events/${eventId}`, '/payments?show=all', '/reminders', '/reminders?show=done', '/staff', '/account']) {
      r = await c.get(p);
      assert.strictEqual(r.status, 200, `${p} -> ${r.status}`);
    }
  }
  r = await sales.get('/settings');
  assert.strictEqual(r.status, 403);
  r = await owner.get('/settings');
  assert.strictEqual(r.status, 200);
  r = await owner.get('/backup');
  assert.strictEqual(r.status, 200);

  // CSRF is enforced.
  const raw = await fetch(`${app.base}/login`, { method: 'POST', body: 'username=jimmy&password=secret123', headers: { 'content-type': 'application/x-www-form-urlencoded' } });
  assert.strictEqual(raw.status, 403);
});
