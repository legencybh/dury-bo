'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { startApp, client } = require('./helpers');
const dates = require('../src/lib/dates');

const PDF = 'data:application/pdf;base64,' + Buffer.from('%PDF-1.4 test invoice').toString('base64');
const JPG = 'data:image/jpeg;base64,' + Buffer.from('ffd8ffe000104a464946', 'hex').toString('base64');
const wa = (r) => { assert.strictEqual(r.status, 302); assert.match(r.location, /^https:\/\/wa\.me\//); return decodeURIComponent(r.location.split('text=')[1]); };

async function setup(t) {
  const app = await startApp();
  t.after(app.close);
  const u = client(app.base);
  await u.get('/setup');
  await u.post('/setup', { name: 'CC', username: 'cc', password: 'secret123' });
  const mk = await app.db.get(`SELECT * FROM products WHERE name LIKE 'Musang King%'`);
  const accept = async (company, price = '68') => {
    let r = await u.post('/deals', { company_name: company, company_address: 'No. 1, Jalan Ampang\n50250 KL', contact_salutation: 'Ms', contact_name: 'Mei', contact_phone: '012-345 6789',
      event_date: dates.addDays(dates.today(), 40), pax: '50', pick: [mk.id], ['qty_' + mk.id]: '100' });
    const deal = Number(r.location.split('/').pop());
    r = await u.post(`/deals/${deal}/quotes`, { template: 'onsite', pax: '50' });
    const quote = Number(r.location.split('/').pop());
    await setPrice(quote, price);
    await u.post(`/quotes/${quote}/accept`, {});
    return { deal, quote };
  };
  const setPrice = (quote, price) => u.post(`/quotes/${quote}`, { quote_date: dates.today(), pax: '50', discount: '0', 'items[0][product_id]': String(mk.id), 'items[0][section]': 'A',
    'items[0][description]': 'Musang King', 'items[0][qty]': '100', 'items[0][unit]': 'kg', 'items[0][unit_price]': price });
  const pays = (deal) => app.db.all('SELECT * FROM payments WHERE deal_id = ? ORDER BY id', deal);
  return { app, db: app.db, u, accept, setPrice, pays };
}

test('invoice: request, number and PDF, send to customer, payment received', async (t) => {
  const { app, db, u, accept, pays } = await setup(t);
  const { deal, quote } = await accept('ABC Company Sdn Bhd');
  const [dep, bal] = await pays(deal);
  assert.strictEqual(dep.amount_due, 3400);

  let r = await u.get('/quotes/' + quote);
  assert.match(r.text, new RegExp(`/payments\\?open=${dep.id}&step=request`));
  r = await u.get(`/payments?open=${dep.id}&step=request`);
  const no = (await db.get('SELECT number FROM quotations WHERE id = ?', quote)).number;
  for (const s of [`Quotation: ${no}`, 'Bill to: ABC Company Sdn Bhd', 'Address: No. 1, Jalan Ampang 50250 KL', 'Invoice amount: RM 3,400.00 (Deposit 50% of RM 6,800.00)', `/q/${no}-`]) assert.ok(r.text.includes(s), s);

  r = await u.post(`/payments/${dep.id}/request`, { scope: String(dep.id), text: 'please issue\ninvoice & thanks' });
  assert.strictEqual(wa(r), 'please issue\ninvoice & thanks');
  // Pressed twice: still one invoice.
  await u.post(`/payments/${dep.id}/request`, { scope: String(dep.id), text: 'x' });
  assert.strictEqual((await db.get('SELECT COUNT(*) n FROM invoices')).n, 1);
  // The browser's own check of /sw.js in between does not use up the notice.
  await u.post(`/payments/${dep.id}/request`, { scope: String(dep.id), text: 'x' });
  await u.get('/sw.js');
  r = await u.get('/payments?tab=w');
  assert.match(r.text, /class="flash error">这一笔已经请求过了/);
  assert.match(r.text, /填发票号码/);

  // A file that is not a PDF or picture is refused, whatever its name says.
  r = await u.post(`/payments/${dep.id}/number`, { number: 'INV-0123', file_name: 'a.pdf', file_data: 'data:application/pdf;base64,' + Buffer.from('<html>').toString('base64') });
  assert.match(r.location, /step=number/);
  assert.strictEqual((await db.get('SELECT number FROM invoices')).number, null);
  r = await u.post(`/payments/${dep.id}/number`, { number: 'INV-0123', file_name: 'INV-0123.pdf', file_data: PDF, next: 'send' });
  assert.match(r.location, new RegExp(`open=${dep.id}&step=send`));
  r = await u.get(`/payments?open=${dep.id}&step=send`);
  const link = r.text.match(/\/i\/INV-0123-[a-f0-9]{24}/)[0];

  // The customer opens the link without a login; a wrong code finds nothing, and the staff link needs a login.
  const guest = client(app.base);
  let g = await fetch(app.base + link);
  assert.strictEqual(g.headers.get('content-type'), 'application/pdf');
  assert.strictEqual(await g.text(), '%PDF-1.4 test invoice');
  g = await guest.get('/i/INV-0123-' + 'a'.repeat(24));
  assert.strictEqual(g.status, 404);
  const file = await db.get('SELECT id FROM files');
  assert.strictEqual((await guest.get('/payments/files/' + file.id)).location, '/login');

  r = await u.post(`/payments/${dep.id}/send-invoice`, { text: 'here' });
  assert.match(r.location, /^https:\/\/wa\.me\/60123456789\?text=here$/);

  // Payment: too much is refused, part is added up, the same form sent twice counts once.
  await u.post(`/payments/${dep.id}/receive`, { amount: '3400.01', before: '0' });
  assert.strictEqual((await pays(deal))[0].amount_paid, 0);
  await u.post(`/payments/${dep.id}/receive`, { amount: '1400', before: '0' });
  await u.post(`/payments/${dep.id}/receive`, { amount: '1400', before: '0' });
  assert.strictEqual((await pays(deal))[0].amount_paid, 1400);
  r = await u.post(`/payments/${dep.id}/receive`, { amount: '2000', before: '1400', method: '银行转账', reference: 'MBB 1', notify: '1', text: 'Payment received', file_name: 'slip.jpg', file_data: JPG });
  assert.strictEqual(wa(r), 'Payment received');
  const paid = (await pays(deal))[0];
  assert.deepStrictEqual([paid.amount_paid, paid.reference, paid.paid_date], [3400, 'MBB 1', dates.today()]);
  assert.strictEqual((await db.get(`SELECT done FROM reminders WHERE auto_key = ?`, `deal:${deal}:deposit`)).done, 1);
  assert.strictEqual((await db.get('SELECT mime FROM files WHERE payment_id = ?', dep.id)).mime, 'image/jpeg');
  assert.strictEqual((await pays(deal))[1].amount_paid, 0);
  assert.strictEqual(bal.invoice_id, null);
});

test('cards: each number equals the list it opens', async (t) => {
  const { db, u, accept, pays } = await setup(t);
  const a = await accept('A Co'), b = await accept('B Co', '50'), c = await accept('C Co', '10');
  const [a1] = await pays(a.deal), [b1, b2] = await pays(b.deal), [c1] = await pays(c.deal);
  await u.post(`/payments/${a1.id}/request`, { text: 'x' });
  await u.post(`/payments/${b1.id}/number`, { number: 'INV-1' });
  await db.run('UPDATE payments SET due_date = ? WHERE id = ?', dates.addDays(dates.today(), -3), b1.id);
  await u.post(`/payments/${b2.id}/receive`, { amount: '1000', before: '0' });
  await u.post(`/payments/${c1.id}/receive`, { amount: '500', before: '0' });
  const want = { n: [4, '6,900.00'], w: [1, '3,400.00'], due: [5, '11,300.00'], o: [1, '2,500.00'], pay: [1, '2,500.00'], p: [1, '500.00'] };
  for (const [tab, [n, sum]] of Object.entries(want)) {
    const r = await u.get('/payments?tab=' + tab);
    assert.strictEqual((r.text.match(/<b class="cust">/g) || []).length, n, tab);
    assert.ok(r.text.includes(`共 ${n} 笔`), tab);
    assert.match(r.text, new RegExp(`pay-sum">RM ${sum}<`), tab);
  }
});

test('one full invoice covers deposit and balance; a changed quotation cancels the invoice', async (t) => {
  const { app, db, u, accept, setPrice, pays } = await setup(t);
  const { deal, quote } = await accept('Full Co');
  let [dep, bal] = await pays(deal);
  await u.post(`/payments/${dep.id}/request`, { scope: 'full', text: 'x' });
  await u.post(`/payments/${bal.id}/number`, { number: 'INV-9', file_name: 'i.pdf', file_data: PDF });
  let inv = await db.get('SELECT * FROM invoices');
  assert.deepStrictEqual([inv.scope, inv.amount, inv.number], ['full', 6800, 'INV-9']);
  assert.deepStrictEqual((await pays(deal)).map((p) => p.invoice_id), [inv.id, inv.id]);

  // The same number on another customer is refused.
  const other = await accept('Other Co');
  const [o1] = await pays(other.deal);
  await u.post(`/payments/${o1.id}/number`, { number: 'inv-9' });
  assert.strictEqual((await pays(other.deal))[0].invoice_id, null);

  // New version, same total: the invoice stays.
  const revise = async (price) => {
    const r = await u.post(`/quotes/${quote}/revise`, {});
    const id = Number(r.location.split('/').pop());
    await setPrice(id, price);
    await u.post(`/quotes/${id}/accept`, {});
  };
  await revise('68');
  assert.deepStrictEqual((await pays(deal)).map((p) => p.invoice_id), [inv.id, inv.id]);
  // New total: the invoice is void, its link stops working, and both payments need a new one.
  await revise('70');
  assert.deepStrictEqual((await pays(deal)).map((p) => [p.amount_due, p.invoice_id]), [[3500, null], [3500, null]]);
  inv = await db.get('SELECT * FROM invoices WHERE id = ?', inv.id);
  assert.strictEqual(inv.void, 1);
  assert.strictEqual((await fetch(`${app.base}/i/INV-9-${inv.share_token}`)).status, 404);
  assert.ok(await db.get(`SELECT 1 FROM activities WHERE deal_id = ? AND body = '发票 INV-9 作废：报价金额改了'`, deal));

  // Taking back a request by hand.
  [dep] = await pays(deal);
  await u.post(`/payments/${dep.id}/request`, { text: 'x' });
  await u.post(`/payments/${dep.id}/void-invoice`, {});
  assert.strictEqual((await pays(deal))[0].invoice_id, null);
});
