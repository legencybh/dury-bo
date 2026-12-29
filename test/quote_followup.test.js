'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { startApp, client } = require('./helpers');
const dates = require('../src/lib/dates');
const { autoNextTime } = require('../src/services');
const { getSettings } = require('../src/db');
const { waPhone } = require('../src/routes/quotes');

test('quote details, split line, PDF, WhatsApp send, follow-ups and auto next-time', async (t) => {
  const app = await startApp();
  t.after(app.close);
  const db = app.db;
  const owner = client(app.base);
  await owner.get('/setup');
  await owner.post('/setup', { name: 'CC', username: 'cc', password: 'secret123' });

  const settings = await getSettings(db);
  assert.strictEqual(settings.company_name, 'AGRO TECH ASIA SDN BHD');
  assert.strictEqual(settings.followup_days, '1,3,7');
  assert.match(settings.terms, /remaining \{balance_pct\}% balance/);

  const p = async (re) => (await db.all('SELECT * FROM products')).find((x) => re.test(x.name));
  const mk = await p(/Musang King/), ut = await p(/^Dining Utensils/);
  assert.match(ut.details, /gloves, tissues/);
  const eventDate = dates.addDays(dates.today(), 30);
  let r = await owner.post('/deals', {
    company_name: 'Hannover-re Malaysia', company_address: 'Level 32, Mercu 2', contact_salutation: 'Ms', contact_name: 'Elvina Ting',
    contact_phone: '012-214 8856', setting: 'onsite', event_date: eventDate, event_time: '8:30pm', venue: 'Petaling Street 1', pax: '19',
    pick: [mk.id, ut.id], ['qty_' + mk.id]: '20', ['qty_' + ut.id]: '1',
  });
  const dealId = Number(r.location.split('/').pop());
  await owner.get(`/deals/${dealId}/quotes/new`);
  r = await owner.post(`/deals/${dealId}/quotes`, { template: 'onsite', pax: '19' });
  const quoteId = Number(r.location.split('/').pop());
  const q = await db.get('SELECT * FROM quotations WHERE id = ?', quoteId);
  assert.match(q.terms, /remaining 50% balance must be settled no later than 5 working days/);
  const items = await db.all('SELECT * FROM quotation_items WHERE quotation_id = ? ORDER BY section, sort', quoteId);
  assert.match(items.find((i) => i.product_id === ut.id).details, /gloves/);

  // Split Musang King into two lines with different prices and edit a detail line.
  r = await owner.get(`/quotes/${quoteId}`);
  assert.match(r.text, /拆行/);
  assert.match(r.text, /WhatsApp 发给客户/);
  const mkItem = items.find((i) => i.product_id === mk.id);
  const utItem = items.find((i) => i.product_id === ut.id);
  r = await owner.post(`/quotes/${quoteId}`, {
    quote_date: q.quote_date, pax: '19', discount: '0',
    'items[0][id]': String(mkItem.id), 'items[0][product_id]': String(mk.id), 'items[0][section]': 'A', 'items[0][description]': mkItem.description,
    'items[0][qty]': '10', 'items[0][unit]': 'kg', 'items[0][unit_price]': '68',
    'items[1][product_id]': String(mk.id), 'items[1][section]': 'A', 'items[1][description]': mkItem.description,
    'items[1][qty]': '10', 'items[1][unit]': 'kg', 'items[1][unit_price]': '58.5',
    'items[2][id]': String(utItem.id), 'items[2][product_id]': String(ut.id), 'items[2][section]': 'C', 'items[2][description]': utItem.description,
    'items[2][details]': '- Gloves and tissues.', 'items[2][qty]': '1', 'items[2][unit]': 'lot', 'items[2][unit_price]': '0',
  });
  assert.strictEqual(r.status, 302);
  const saved = await db.get('SELECT * FROM quotations WHERE id = ?', quoteId);
  assert.strictEqual(saved.total, 1265);
  assert.strictEqual((await db.get('SELECT COUNT(*) n FROM quotation_items WHERE quotation_id = ? AND product_id = ?', quoteId, mk.id)).n, 2);
  assert.strictEqual((await db.get('SELECT details FROM quotation_items WHERE quotation_id = ? AND product_id = ?', quoteId, ut.id)).details, '- Gloves and tissues.');

  // PDF renders.
  r = await owner.get(`/quotes/${quoteId}/pdf`);
  assert.strictEqual(r.status, 200);

  // WhatsApp: redirect to wa.me with the share link, quote marked sent, follow-ups on day 1, 3, 7.
  await owner.get(`/quotes/${quoteId}`);
  r = await owner.post(`/quotes/${quoteId}/whatsapp`, {});
  assert.strictEqual(r.status, 302);
  assert.match(r.location, /^https:\/\/wa\.me\/60122148856\?text=/);
  const sent = await db.get('SELECT * FROM quotations WHERE id = ?', quoteId);
  assert.strictEqual(sent.status, 'sent');
  assert.ok(sent.share_token);
  // The link shows the quotation number, then 8 characters that cannot be guessed.
  const link = decodeURIComponent(r.location).match(/\/q\/(\S+)/)[1];
  assert.match(link, new RegExp('^' + sent.number + '-[a-z2-9]{8}$'));
  assert.strictEqual((await db.get('SELECT stage FROM deals WHERE id = ?', dealId)).stage, 'quoted');
  const rem = await db.all(`SELECT auto_key, due_date, title FROM reminders WHERE deal_id = ? AND auto_key LIKE 'quote:%' ORDER BY due_date`, dealId);
  assert.deepStrictEqual(rem.map((x) => x.auto_key), [1, 3, 7].map((d) => `quote:${quoteId}:d${d}`));
  assert.match(rem[0].title, /收到报价吗/);
  assert.match(rem[2].title, /最后一次/);

  // The customer link works without login; a wrong token does not.
  const anon = client(app.base);
  for (const good of [link, link.toLowerCase(), sent.share_token]) { // the last one is how links looked before
    r = await anon.get('/q/' + good);
    assert.strictEqual(r.status, 200, good);
    assert.match(r.text, /^%PDF/);
  }
  for (const bad of [sent.number, sent.number + '-', sent.number + '-aaaaaaaa', 'QT209901011-' + link.slice(-8)]) {
    r = await anon.get('/q/' + bad);
    assert.strictEqual(r.status, 404, bad);
  }
  r = await owner.get(`/quotes/${quoteId}`);
  assert.match(r.text, new RegExp(`href="/q/${link}"`));
  // A new version gets its own link with its own number, and the V1 link does not open it.
  r = await owner.post(`/quotes/${quoteId}/revise`, {});
  const v2 = Number(r.location.split('/').pop());
  r = await owner.post(`/quotes/${v2}/whatsapp`, {});
  const link2 = decodeURIComponent(r.location).match(/\/q\/(\S+)/)[1];
  assert.match(link2, new RegExp('^' + sent.number + '-V2-[a-z2-9]{8}$'));
  assert.strictEqual((await anon.get('/q/' + link2)).status, 200);
  assert.strictEqual((await anon.get('/q/' + sent.number + '-V2-' + link.slice(-8))).status, 404);
  await db.run('DELETE FROM quotation_items WHERE quotation_id = ?', v2);
  await db.run(`DELETE FROM reminders WHERE auto_key LIKE 'quote:' || ? || ':%'`, v2);
  await db.run('DELETE FROM quotations WHERE id = ?', v2);
  await db.run(`UPDATE quotations SET status = 'sent' WHERE id = ?`, quoteId);
  await db.run(`UPDATE deals SET stage = 'quoted' WHERE id = ?`, dealId);
  r = await anon.get('/q/' + 'x'.repeat(24));
  assert.strictEqual(r.status, 404);

  // 14 days with no reply -> Next Time, reason 客户没回复, recall = next year same date - 2 months.
  assert.strictEqual(await autoNextTime(db, settings, dates.addDays(dates.today(), 13)), 0);
  assert.strictEqual(await autoNextTime(db, settings, dates.addDays(dates.today(), 15)), 1);
  const nt = await db.get('SELECT * FROM deals WHERE id = ?', dealId);
  assert.strictEqual(nt.stage, 'next_time');
  assert.strictEqual(nt.lost_reasons, '客户没回复');
  assert.strictEqual(nt.recall_date, dates.addMonths(dates.addYears(eventDate, 1), -2));
  assert.ok(await db.get(`SELECT 1 FROM reminders WHERE auto_key = ? AND done = 0`, `deal:${dealId}:recall`));
  assert.ok(!await db.get(`SELECT 1 FROM reminders WHERE auto_key LIKE 'quote:%' AND deal_id = ? AND done = 0`, dealId));

  // Dashboard shows every block, and the deal on the recall list.
  r = await owner.get('/');
  assert.strictEqual(r.status, 200);
  for (const t of ['今天要做', '销售漏斗', '接下来的活动', '下 14 天要订多少榴莲', '哪个来源最好', '输单 / 等下次原因', '等下次回访名单', '客户没回复']) assert.ok(r.text.includes(t), t);
  assert.match(r.text, /Hannover-re Malaysia/);

  // Cancelled needs a reason too.
  await owner.get(`/deals/${dealId}`);
  await owner.post(`/deals/${dealId}/stage`, { stage: 'cancelled' });
  assert.strictEqual((await db.get('SELECT stage FROM deals WHERE id = ?', dealId)).stage, 'next_time');
  await owner.post(`/deals/${dealId}/stage`, { stage: 'cancelled', reasons: ['活动取消'] });
  assert.strictEqual((await db.get('SELECT stage FROM deals WHERE id = ?', dealId)).stage, 'cancelled');
});

test('WhatsApp phone numbers', () => {
  assert.strictEqual(waPhone('012-214 8856'), '60122148856');
  assert.strictEqual(waPhone('+60 12-214 8856'), '60122148856');
  assert.strictEqual(waPhone('+65 9123 4567'), '6591234567');
  assert.strictEqual(waPhone(''), '');
});
