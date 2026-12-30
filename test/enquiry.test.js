'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { startApp, client } = require('./helpers');
const dates = require('../src/lib/dates');

test('enquiry form: customer details, venue and checklist flow into the quote', async (t) => {
  const app = await startApp();
  t.after(app.close);
  const db = app.db;
  const owner = client(app.base);
  await owner.get('/setup');
  await owner.post('/setup', { name: 'CC', username: 'cc', password: 'secret123' });

  let r = await owner.get('/deals/new');
  assert.strictEqual(r.status, 200);
  assert.match(r.text, /第 1 步 · 活动类型[\s\S]*第 2 步 · 客户详情/);
  assert.match(r.text, /第 5 步 · 询问来源/);
  assert.match(r.text, /class="site-foot"/, 'the form has the footer');
  assert.match(r.text, /name="contact_phone" required/, 'a new enquiry needs the customer details');
  const required = (html) => [...html.matchAll(/<(?:input|select|textarea)[^>]*>/g)].filter((m) => / required[ >]/.test(m[0])).map((m) => (/ name="([^"]+)"/.exec(m[0]) || [])[1]);
  for (const k of ['event_type', 'source', 'enquiry_date', 'owner_id', 'setting', 'event_date', 'event_start', 'event_end', 'venue', 'venue_address', 'pax', 'guest_type']) assert.ok(required(r.text).includes(k), `a new enquiry needs ${k}`);
  for (const k of ['event_date_text', 'region', 'durian_unload', 'budget', 'pick']) assert.ok(!required(r.text).includes(k), `${k} is optional`);
  assert.match(r.text, /id="kgNote"[^>]*>建议：每人大约 2 kg</, 'suggested kg, as a hint only');
  assert.match(r.text, /勾选后，数量会自动填成人数，可以自己改。/);
  assert.strictEqual(/水果与甜品[\s\S]*?class="pick-name">([^<]+)</.exec(r.text)[1], 'Fresh Coconut', 'Fresh Coconut is the first fruit option');
  r = await owner.get('/deals/new?from=sales');
  assert.match(r.text, /<span class="sep">›<\/span><a href="\/deals\/sales">洽谈中<\/a>/, 'breadcrumb follows the sub page');
  assert.match(r.text, /href="\/deals\/sales" class="on"/, 'In Discussion is lit');
  assert.doesNotMatch(r.text, /href="\/deals\/all" class="on"/);
  r = await owner.get('/deals/new');
  assert.match(r.text, /href="\/deals\/all" class="on"/, 'All Enquiries is lit in the sub menu');
  assert.match(r.text, /Dining Utensils &amp; Consumables/);
  assert.match(r.text, /Event Manpower/);

  const p = async (re) => (await db.all('SELECT * FROM products')).find((x) => re.test(x.name));
  const mk = await p(/Musang King/), bt = await p(/Black Thorn/), coco = await p(/Coconut/),
    man = await p(/Event Manpower/), deco = await p(/^Event Space Decoration/), ut = await p(/^Dining Utensils/), ta = await p(/^Takeaway/);
  const eventDate = dates.addDays(dates.today(), 20);
  r = await owner.post('/deals', {
    company_name: 'Hannover-re Malaysia', company_address: 'Level 32, Mercu 2, KL Eco City',
    contact_salutation: 'Ms', contact_name: 'Elvina Ting', contact_phone: '+60 12-214 8856', contact_position: 'HR Executive',
    source: 'Google', event_type: 'Corporate', setting: 'onsite', event_date: eventDate, event_time: '8:30pm - 9:30pm',
    venue: 'Petaling Street 1 (No.91G)', venue_address: 'No.91G, Jalan Petaling', pax: '19', guest_type: 'VIP / 管理层',
    durian_unload: 'Loading bay, Basement 1\r\nLift to Level 3', requirements: '客户要美',
    pick: [mk.id, bt.id, coco.id, man.id, deco.id, ut.id, ta.id],
    ['qty_' + mk.id]: '10.43', ['qty_' + bt.id]: '10.18', ['qty_' + coco.id]: '19', ['qty_' + man.id]: '3',
    ['qty_' + deco.id]: '1', ['qty_' + ut.id]: '1', ['qty_' + ta.id]: '30',
  });
  const dealId = Number(r.location.split('/').pop());
  const deal = await db.get('SELECT * FROM deals WHERE id = ?', dealId);
  assert.strictEqual(deal.stage, 'qualifying');
  assert.strictEqual(deal.venue_address, 'No.91G, Jalan Petaling');
  assert.match(deal.durian_unload, /^Loading bay, Basement 1\r?\nLift to Level 3$/);
  assert.strictEqual(deal.durian_pref, 'Mix');
  const k = await db.get('SELECT * FROM contacts WHERE id = ?', deal.contact_id);
  assert.deepStrictEqual([k.salutation, k.position], ['Ms', 'HR Executive']);
  assert.strictEqual((await db.get('SELECT address FROM companies WHERE id = ?', deal.company_id)).address, 'Level 32, Mercu 2, KL Eco City');
  assert.strictEqual((await db.get('SELECT COUNT(*) n FROM deal_items WHERE deal_id = ?', dealId)).n, 7);

  r = await owner.get(`/deals/${dealId}`);
  assert.match(r.text, /Ms Elvina Ting/);
  assert.match(r.text, /Musang King \(D197\) 10\.43 kg/);
  r = await owner.get(`/deals/${dealId}/edit`);
  assert.match(r.text, /class="req"/, 'the same marks as on a new enquiry');
  assert.doesNotMatch(r.text, / required[ >]/, 'editing an older enquiry does not force the customer details');
  assert.match(r.text, /value="10.43"/);
  assert.match(r.text, /type="time" name="event_start" value="20:30"/, 'saved time shows in the Start Time picker');
  assert.match(r.text, /type="time" name="event_end" value="21:30"/);
  assert.match(r.text, /HR Executive/);

  // Editing keeps the same contact and replaces the checklist.
  r = await owner.post(`/deals/${dealId}`, {
    company_name: 'Hannover-re Malaysia', contact_salutation: 'Ms', contact_name: 'Elvina Ting Siu Yien', contact_phone: '+60 12-214 8856',
    setting: 'onsite', pax: '19', venue: 'Petaling Street 1', durian_unload: 'Back door',
    pick: [mk.id, ut.id], ['qty_' + mk.id]: '20', ['qty_' + ut.id]: '1',
  });
  assert.strictEqual(r.status, 302);
  assert.strictEqual((await db.get('SELECT COUNT(*) n FROM contacts')).n, 1);
  assert.strictEqual((await db.get('SELECT name FROM contacts')).name, 'Elvina Ting Siu Yien');
  assert.strictEqual((await db.get('SELECT durian_pref FROM deals WHERE id = ?', dealId)).durian_pref, 'Musang King');

  // New quote: each ticked item becomes a line.
  r = await owner.post(`/deals/${dealId}/quotes`, {});
  const qid = Number(r.location.split('/').pop());
  const lines = await db.all('SELECT description, qty, section FROM quotation_items WHERE quotation_id = ? ORDER BY sort', qid);
  assert.deepStrictEqual(lines.map((l) => [l.description, l.qty, l.section]), [['Musang King (D197)', 20, 'A'], ['Dining Utensils & Consumables', 1, 'C']]);
});

test('Save & Create Quotation goes from the enquiry straight to its new quotation', async (t) => {
  const app = await startApp();
  t.after(app.close);
  const owner = client(app.base);
  await owner.get('/setup');
  await owner.post('/setup', { name: 'CC', username: 'cc', password: 'secret123' });
  const mk = (await app.db.all('SELECT * FROM products')).find((x) => /Musang King/.test(x.name));

  let r = await owner.get('/deals/new');
  assert.match(r.text, /<button class="primary" name="next" value="quote">保存并开报价单<\/button>/);
  assert.doesNotMatch(r.text, /<button[^>]*>保存<\/button>/, 'a new enquiry has one save button');
  const form = { company_name: 'Jimmy Company', contact_name: 'Jimmy', contact_phone: '0123456789', setting: 'instore', pax: '50', pick: [mk.id], ['qty_' + mk.id]: '80' };
  r = await owner.post('/deals', form);
  assert.match(r.location, /^\/deals\/\d+$/, 'plain Save opens the enquiry');
  r = await owner.post('/deals', { ...form, next: 'quote' });
  assert.match(r.location, /^\/quotes\/\d+$/, 'the quotation is made and opened at once');
  const made = await app.db.get('SELECT * FROM quotations WHERE id = ?', r.location.split('/')[2]);
  assert.strictEqual(made.pax, 50);
  assert.strictEqual(made.quote_date, dates.today());
  assert.strictEqual(made.valid_until, dates.addDays(dates.today(), 5));
  assert.strictEqual((await app.db.get('SELECT qty FROM quotation_items WHERE quotation_id = ?', made.id)).qty, 80);
  r = await owner.get(r.location);
  assert.match(r.text, /value="instore" selected/);
  assert.match(r.text, new RegExp(`<input value="${made.number}" disabled>`), 'the number is shown, not editable');

  // The number and the option name cannot be changed by sending them anyway; the venue type is saved on the enquiry and leaves the lines alone.
  await app.db.run("UPDATE quotations SET option_label = 'Pool Side' WHERE id = ?", made.id);
  const line = await app.db.get('SELECT * FROM quotation_items WHERE quotation_id = ?', made.id);
  await owner.post(`/quotes/${made.id}`, { number: 'QT209901019', option_label: 'x', setting: 'onsite', quote_date: made.quote_date, valid_until: made.valid_until, pax: '50', terms: made.terms,
    'items[0][id]': line.id, 'items[0][product_id]': line.product_id, 'items[0][section]': 'A', 'items[0][description]': line.description, 'items[0][qty]': line.qty, 'items[0][unit]': 'kg', 'items[0][unit_price]': line.unit_price });
  const after = await app.db.get('SELECT * FROM quotations WHERE id = ?', made.id);
  assert.deepStrictEqual([after.number, after.option_label, after.total], [made.number, 'Pool Side', made.total]);
  assert.strictEqual((await app.db.get('SELECT setting FROM deals WHERE id = ?', made.deal_id)).setting, 'onsite');

  // A double click, or Back and Save again, opens the same enquiry and quotation.
  const twice = { ...form, company_name: 'Twice Co', next: 'quote', form_key: 'k1' };
  const [a, b] = await Promise.all([owner.post('/deals', twice), owner.post('/deals', twice)]);
  assert.strictEqual(a.location, b.location);
  assert.strictEqual((await owner.post('/deals', twice)).location, a.location);
  assert.strictEqual((await app.db.get("SELECT COUNT(*) n FROM deals d JOIN quotations q ON q.deal_id = d.id WHERE d.title = 'Twice Co'")).n, 1);

  // An enquiry without a quotation yet.
  r = await owner.post('/deals', form);
  const id = r.location.split('/')[2];
  r = await owner.get(`/deals/${id}`);
  assert.match(r.text, /action="\/deals\/\d+\/quotes"[^]*?\+ 开报价单<\/button>/, 'the empty Quotations card has the button');
  r = await owner.get(`/deals/${id}/edit`);
  assert.match(r.text, /<button class="primary" name="next" value="quote">保存并开报价单<\/button>/);
  assert.doesNotMatch(r.text, /<button[^>]*>保存<\/button>/, 'no quotation yet: one save button when editing too');
  for (const stage of ['done', 'paid', 'lost', 'next_time', 'cancelled']) {
    await app.db.run('UPDATE deals SET stage = ? WHERE id = ?', stage, id);
    r = await owner.get(`/deals/${id}/edit`);
    assert.match(r.text, /<button class="primary">保存<\/button>/, `${stage}: only saved`);
    assert.doesNotMatch(r.text, /保存并开报价单/, `${stage}: no quotation`);
  }
  await app.db.run("UPDATE deals SET stage = 'qualifying' WHERE id = ?", id);
  r = await owner.post(`/deals/${id}`, { ...form, next: 'quote' });
  assert.match(r.location, /^\/quotes\/\d+$/, 'editing can go on to the quotation too');
  assert.strictEqual((await owner.post(`/deals/${id}`, { ...form, next: 'quote' })).location, r.location, 'a second click opens the same quotation');
  assert.strictEqual((await owner.post(`/deals/${id}/quotes`, {})).location, r.location, 'so does a double click on + New Quotation');
  r = await owner.get(`/deals/${id}`);
  assert.doesNotMatch(r.text, /开报价单/);
  assert.match(r.text, /\+ 新报价/);
  r = await owner.get(`/deals/${id}/edit`);
  assert.doesNotMatch(r.text, /保存并开报价单/, 'the enquiry already has a quotation');
  assert.match(r.text, /<button class="primary" name="next" value="view">保存并查看报价单<\/button>/);
  const has = await app.db.all('SELECT * FROM quotations WHERE deal_id = ?', id);
  assert.strictEqual((await owner.post(`/deals/${id}`, { ...form, next: 'view' })).location, '/quotes/' + has[0].id);
  assert.deepStrictEqual(await app.db.all('SELECT * FROM quotations WHERE deal_id = ?', id), has, 'saving neither adds nor changes a quotation');
  const newer = await app.db.run("INSERT INTO quotations (deal_id, number, status, quote_date, valid_until) VALUES (?, 'X-1', 'superseded', '2026-01-01', '2026-01-08')", id);
  assert.strictEqual((await owner.post(`/deals/${id}`, { ...form, next: 'view' })).location, '/quotes/' + has[0].id, 'not a replaced one');
  await app.db.run('DELETE FROM quotations WHERE id = ?', Number(newer.lastInsertRowid));
  await app.db.run("UPDATE deals SET stage = 'done' WHERE id = ?", id);
  r = await owner.get(`/deals/${id}/edit`);
  assert.match(r.text, /<button class="primary">保存<\/button>/, 'a finished event is only saved');
});

test('Corporate or Personal: event types, other events and customer details', async (t) => {
  const app = await startApp();
  t.after(app.close);
  const db = app.db;
  const u = client(app.base);
  await u.get('/setup');
  await u.post('/setup', { name: 'CC', username: 'cc', password: 'secret123' });
  const ticked = (html) => [...html.matchAll(/name="event_(kind|type)" value="([^"]*)" checked/g)].map((m) => m[2]);
  const save = async (path, form) => Number((await u.post(path, form)).location.split('/')[2]);

  let r = await u.get('/deals/new');
  assert.deepStrictEqual(ticked(r.text), [], 'the person chooses first');
  assert.match(r.text, /name="event_kind" value="personal" required/);
  assert.doesNotMatch(r.text, /<select name="event_type"/, 'asked once only');

  // A personal event has no company; what "other" is gets saved with the type.
  const own = await save('/deals', { event_kind: 'personal', event_type: 'Private', event_other: ' Baby\r\nFull Moon ', contact_salutation: 'Ms', contact_name: 'Mei', contact_phone: '012-7654321', contact_email: 'mei@x.com', pax: '40' });
  const deal = await db.get('SELECT * FROM deals WHERE id = ?', own);
  assert.strictEqual(deal.event_type, 'Private: Baby Full Moon');
  assert.strictEqual(deal.company_id, null);
  assert.strictEqual(deal.title, 'Mei');
  assert.match((await u.get('/deals/' + own)).text, /<dd>Baby Full Moon<\/dd>/);
  r = await u.get(`/deals/${own}/edit`);
  assert.deepStrictEqual(ticked(r.text), ['personal', 'Private']);
  assert.match(r.text, /name="event_other"[^>]*>Baby Full Moon</);
  const q = await save(`/deals/${own}/quotes`, { template: 'onsite', pax: '40' });
  r = await u.get(`/quotes/${q}/customer`);
  assert.match(r.text, /name="contact_name"/);
  assert.doesNotMatch(r.text, /name="company_name"|name="contact_position"/, 'no company boxes on Edit Customer either');

  // The text only belongs to "other"; older enquiries are sorted by their type, or else by their customer.
  const old = await save('/deals', { event_type: 'Wedding', event_other: 'left over', company_name: 'Old Co', contact_name: 'Ali' });
  assert.strictEqual((await db.get('SELECT event_type FROM deals WHERE id = ?', old)).event_type, 'Wedding');
  const oldQuote = await save(`/deals/${old}/quotes`, { template: 'onsite', pax: '40' });
  assert.match((await u.get(`/quotes/${oldQuote}/customer`)).text, /name="company_name"[^>]*value="Old Co"/, 'a company that is already there stays');
  // The old durian question is gone from the form; an answer given before stays on the enquiry.
  await db.run(`UPDATE deals SET durian_allowed = '不可以' WHERE id = ?`, old);
  await u.post('/deals/' + old, { event_type: 'Wedding', company_name: 'Old Co', contact_name: 'Ali', durian_unload: 'Guardhouse' });
  assert.deepStrictEqual(await db.get('SELECT durian_allowed a, durian_unload b FROM deals WHERE id = ?', old), { a: '不可以', b: 'Guardhouse' });
  assert.match((await u.get('/deals/' + old)).text, /Guardhouse<\/dd>[\s\S]*<dd>不可以<\/dd>/);
  await db.run(`UPDATE deals SET event_type = '其他' WHERE id = ?`, old);
  assert.deepStrictEqual(ticked((await u.get(`/deals/${old}/edit`)).text), ['corporate', 'Corporate']);
  await db.run('UPDATE deals SET event_type = NULL WHERE id = ?', old);
  assert.deepStrictEqual(ticked((await u.get(`/deals/${old}/edit`)).text), ['corporate']);
});
