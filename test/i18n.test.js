'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { startApp, client } = require('./helpers');
const dates = require('../src/lib/dates');
const { translator } = require('../src/lib/i18n');

const CJK = /[\u3000-\u303f\u4e00-\u9fff\uff00-\uffef]+/g;
// Visible Chinese left on a page, ignoring form values (data the user typed or stored values).
function leftovers(html) {
  const visible = html
    .replace(/<script[\s\S]*?<\/script>/g, '')
    .replace(/<span class="langswitch">[\s\S]*?<\/span>/g, '')
    .replace(/<textarea[^>]*>[\s\S]*?<\/textarea>/g, '')
    .replace(/\svalue="[^"]*"/g, '');
  // The language picker always shows 中文 as the name of that language.
  return [...new Set(visible.match(CJK) || [])].filter((x) => x !== '中文' && x !== '中');
}

test('translator: exact, pattern and fallback', () => {
  const t = translator('en');
  assert.strictEqual(t('保存'), 'Save');
  assert.strictEqual(t('3 张报价明天到期。'), '3 quote(s) expire tomorrow.');
  assert.strictEqual(t('阶段：新询问 New → 收集资料 Qualifying'), 'Stage: New → Qualifying');
  assert.strictEqual(t('人手还不够，不能确认出车：刀手 缺 1 人，Service Crew 缺 2 人'),
    'Not enough staff to confirm dispatch: Cutter short by 1, Service Crew short by 2');
  assert.strictEqual(t('榴莲季倒数：距离 6 月还有 {n} 天', { n: 5 }), 'Durian season countdown: 5 days to June');
  assert.strictEqual(t('Hannover-re'), 'Hannover-re');
  const zh = translator('zh');
  assert.strictEqual(zh('保存'), '保存');
  assert.strictEqual(zh('还有 {n} 天', { n: 2 }), '还有 2 天');
});

test('every page can switch to English and back', async (t) => {
  const app = await startApp();
  t.after(app.close);
  const db = app.db;
  const u = client(app.base);

  let r = await u.get('/lang/en?back=/login');
  assert.strictEqual(r.location, '/login');
  r = await u.get('/setup');
  assert.match(r.text, /Create Owner account/);
  await u.post('/setup', { name: 'CC', username: 'cc', password: 'secret123' });

  const mk = (await db.all('SELECT * FROM products')).find((x) => /Musang King/.test(x.name));
  const eventDate = dates.addDays(dates.today(), 10);
  r = await u.post('/deals', {
    company_name: 'Hannover-re Malaysia', contact_name: 'Elvina Ting', contact_phone: '012-214 8856', source: '介绍',
    setting: 'onsite', event_date: eventDate, event_time: '8pm', venue: 'Hall 1', pax: '40', guest_type: '一般员工',
    durian_unload: 'Loading bay', pick: [mk.id], ['qty_' + mk.id]: '80',
  });
  const dealId = Number(r.location.split('/').pop());
  r = await u.post(`/deals/${dealId}/quotes`, { template: 'onsite', pax: '40' });
  const quoteId = Number(r.location.split('/').pop());
  await u.post(`/quotes/${quoteId}/send`, {});
  r = await u.post(`/quotes/${quoteId}/accept`, {});
  const ev = await db.get('SELECT id FROM events WHERE deal_id = ?', dealId);
  const lost = await u.post('/deals', { company_name: 'Far Away Sdn Bhd', contact_name: 'Ali', pax: '30' });
  const lostId = Number(lost.location.split('/').pop());
  await u.post(`/deals/${lostId}/stage`, { stage: 'lost', reasons: ['距离太远', '价格太高'] });
  await u.post('/staff', { name: 'Ah Meng', phone: '0123', can_cut: '1', can_crew: '1' });
  await u.post('/suppliers', { name: 'Raub Durian', categories: ['durian', 'dessert'], is_default: '1', phone: '0123', lead_days: '2', payment_terms: '7 天' });
  const sup = await db.get('SELECT id FROM suppliers');
  await u.post(`/suppliers/${sup.id}/prices`, { item: 'Musang King', unit: 'kg', cost: '40', effective_date: '2026-12-01' });
  await u.post(`/suppliers/${sup.id}/prices`, { item: 'Musang King', unit: 'kg', cost: '42' });

  await db.run(`INSERT INTO messages (id, channel, direction, ext_id, addr, name, subject, body, full_text, sent_at) VALUES (901, 'email', 'in', 'email:<i1@x>', 'amy@abc.com', 'Amy Lee', 'Durian buffet', 'Quote for 50 staff with Musang King please', 'Quote for 50 staff with Musang King please', datetime('now'))`);
  await db.run(`INSERT INTO messages (id, channel, direction, ext_id, addr, name, subject, body, full_text, sent_at) VALUES (902, 'email', 'in', 'email:<i2@x>', 'bob@abc.com', 'Bob Lim', 'Durian buffet', 'Quote for 60 pax durian please', 'x', datetime('now'))`);
  await db.run(`INSERT INTO messages (id, channel, direction, ext_id, addr, name, subject, body, full_text, sent_at) VALUES (903, 'email', 'out', 'email:<i3@x>', 'bob@abc.com', 'Bob Lim', 'Re: Durian buffet', 'Hi Bob', 'Hi Bob', datetime('now'))`);
  await require('../src/lib/intake').processNew(db);

  const pay = (await db.all('SELECT id FROM payments WHERE deal_id = ? ORDER BY id', dealId)).map((x) => x.id);
  await u.post(`/payments/${pay[0]}/number`, { number: 'INV-1' });
  await u.post(`/payments/${pay[0]}/send-invoice`, { other: '1' });
  await u.post(`/payments/${pay[1]}/request`, { text: 'x' });
  await u.post(`/payments/${pay[1]}/void-invoice`, {});

  // A quotation that is still open and was emailed: the send page and the WhatsApp notice.
  const openId = Number((await u.post(`/deals/${dealId}/quotes`, {})).location.split('/').pop());
  await db.run(`INSERT INTO messages (channel, direction, ext_id, addr, body, sent_at) VALUES ('email', 'out', ?, 'amy@abc.com', 'Hi', datetime('now'))`, `email:<quote-${openId}-x@durydury.com>`);
  const pages = [`/payments?open=${pay[1]}&step=request`, `/payments?open=${pay[1]}&step=number`, `/payments?open=${pay[0]}&step=number`, `/payments?open=${pay[0]}&step=send`, `/payments?open=${pay[0]}&step=paid`, '/payments?tab=p', '/', '/deals/new?mail=901', '/email/901', '/email/901/reply', '/email/902', '/deals', '/deals?view=list', '/deals/new', `/deals/${dealId}`, `/deals/${dealId}/edit`, `/deals/${lostId}`,
    '/companies', '/companies/new', '/quotes', `/quotes/${quoteId}`, `/quotes/${quoteId}/customer`, `/quotes/${openId}/email`, `/quotes/${openId}?notify=1`, `/quotes/${openId}?whatsapp=1`, '/events', '/events/list', '/events/list?show=upcoming&sort=kg', `/events/${ev.id}`,
    '/payments', '/reminders', '/staff', '/costs', '/settings', '/account', '/whatsapp', '/email', '/email/sent', '/email/903', '/email/compose', '/suppliers', '/suppliers/new', `/suppliers/${sup.id}`, `/suppliers/${sup.id}/edit`, '/nope'];
  const report = {};
  for (const p of pages) {
    r = await u.get(p);
    assert.ok([200, 404].includes(r.status), `${p} -> ${r.status}`);
    assert.match(r.text, /<html lang="en">/, p);
    const left = leftovers(r.text);
    if (left.length) report[p] = left;
  }
  assert.deepStrictEqual(report, {}, 'Chinese left on English pages: ' + JSON.stringify(report));

  // Stored values stay Chinese so switching language never changes data.
  r = await u.get(`/deals/${lostId}`);
  assert.match(r.text, /value="距离太远" checked> Too far/);
  assert.match(r.text, /Reasons: Too far, Price too high/);
  r = await u.get(`/deals/${dealId}/edit`);
  assert.match(r.text, /<option value="介绍" selected>Referral<\/option>/);

  // Back to Chinese.
  r = await u.get('/lang/zh?back=/');
  r = await u.get('/');
  assert.match(r.text, /<html lang="zh">/);
  assert.match(r.text, /今天要做/);
  // Only same-site paths are accepted as "back".
  r = await u.get('/lang/en?back=//evil.example');
  assert.strictEqual(r.location, '/');
});
