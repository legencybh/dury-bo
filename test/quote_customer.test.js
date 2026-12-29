'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { startApp, client } = require('./helpers');

test('Edit Customer on a quotation changes the enquiry too', async (t) => {
  const app = await startApp();
  t.after(app.close);
  const db = app.db;
  const u = client(app.base);
  await u.get('/setup');
  await u.post('/setup', { name: 'CC', username: 'cc', password: 'secret123' });

  const who = { company_name: 'abc testing', company_address: 'Old address', contact_salutation: 'Mr', contact_name: 'Ali', contact_phone: '012-1111111', contact_email: 'ali@old.com', contact_position: 'HR' };
  const enquiry = async (extra) => Number((await u.post('/deals', { ...who, pax: '100', ...extra })).location.split('/').pop());
  const one = await enquiry({ event_date_text: 'MID AUG' });
  const two = await enquiry({ event_date_text: 'DEC' });
  const other = await enquiry({ company_name: 'Other Co', company_address: 'Other address', contact_name: 'Siti', contact_phone: '019-9999999' });
  const qid = Number((await u.post(`/deals/${one}/quotes`, { template: 'onsite', pax: '100' })).location.split('/').pop());
  const load = (id) => db.get(`SELECT d.title, c.name company, c.address, k.salutation, k.name contact, k.phone, k.email, k.position FROM deals d
    LEFT JOIN companies c ON c.id = d.company_id LEFT JOIN contacts k ON k.id = d.contact_id WHERE d.id = ?`, id);
  const save = (extra) => u.post(`/quotes/${qid}/customer`, { ...who, ...extra });

  let r = await u.get(`/quotes/${qid}`);
  assert.match(r.text, new RegExp(`href="/quotes/${qid}/customer"`), 'the button is on the quotation');
  r = await u.get(`/quotes/${qid}/customer`);
  assert.match(r.text, /value="abc testing"/);
  assert.match(r.text, /value="ali@old.com"/);

  // Letter case, address, email, name (same phone): same records, so the customer's other enquiry follows.
  r = await save({ company_name: 'ABC Testing', company_address: 'New address', contact_name: 'Ali Baba', contact_email: 'ali@new.com', contact_position: '' });
  assert.strictEqual(r.location, `/quotes/${qid}`);
  const want = { company: 'ABC Testing', address: 'New address', salutation: 'Mr', contact: 'Ali Baba', phone: '012-1111111', email: 'ali@new.com', position: null };
  assert.deepStrictEqual({ ...await load(one) }, { title: 'ABC Testing MID AUG', ...want });
  assert.deepStrictEqual({ ...await load(two) }, { title: 'abc testing DEC', ...want });
  r = await u.get(`/deals/${one}/edit`);
  assert.match(r.text, /value="ali@new.com"/, 'the enquiry form shows the same details');
  assert.strictEqual((await db.get('SELECT COUNT(*) n FROM contacts')).n, 2);
  assert.strictEqual((await db.get('SELECT COUNT(*) n FROM companies')).n, 2);

  // An emptied address is really emptied.
  await save({ company_name: 'ABC Testing', company_address: '', contact_name: 'Ali Baba' });
  assert.strictEqual((await load(one)).address, null);

  // A new company name or phone changes this enquiry only.
  await save({ company_name: 'ABC Holdings', contact_name: 'Ali Baba', contact_phone: '012-2222222' });
  assert.deepStrictEqual(Object.values(await load(one)).slice(0, 2), ['ABC Holdings MID AUG', 'ABC Holdings']);
  assert.strictEqual((await load(one)).phone, '012-2222222');
  assert.strictEqual((await load(two)).company, 'ABC Testing');
  assert.strictEqual((await load(two)).phone, '012-1111111');
  assert.strictEqual((await load(other)).address, 'Other address');

  // Nothing to bill to: not saved.
  r = await save({ company_name: '', contact_name: '' });
  assert.strictEqual(r.location, `/quotes/${qid}/customer`);
  assert.strictEqual((await load(one)).company, 'ABC Holdings');
  assert.strictEqual((await u.get('/quotes/9999/customer')).status, 404);

  // Operations staff can see quotations but not change customers.
  await u.post('/users', { name: 'Ops', username: 'ops1', password: 'secret123', role: 'ops' });
  const ops = client(app.base);
  await ops.post('/login', { username: 'ops1', password: 'secret123' });
  assert.doesNotMatch((await ops.get(`/quotes/${qid}`)).text, /id="editCustomer"/);
  assert.strictEqual((await ops.get(`/quotes/${qid}/customer`)).status, 403);
});
