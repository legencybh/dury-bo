'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { startApp, client } = require('./helpers');
const Mail = require('../src/lib/mail');
const Intake = require('../src/lib/intake');
const Rules = require('../src/lib/mailread');
const E = require('../src/lib/enquiry');

const REF = '2026-12-29';
const EMAIL = `Hi,

We are planning our company annual dinner on 20 January 2027, 7pm to 10pm, for 80-100 pax at our office in Petaling Jaya.
We would like Musang King and Black Thorn. No red prawn please. Budget around RM12k. Please reply by 5 Jan.

Best regards,
Ng Yii Han
Tel: 012-345 6789`;

async function setup(t) {
  const app = await startApp();
  t.after(app.close);
  const owner = client(app.base);
  await owner.get('/setup');
  await owner.post('/setup', { name: 'CC', username: 'cc', password: 'secret123' });
  await owner.post('/settings/mail', { mail_host: 'h', mail_port: '993', mail_user: 'event@durydury.com', mail_pass: 'pw' });
  let uid = 0;
  const arrive = async (from, subject, text, extra = {}) => {
    uid += 1;
    await Mail.recordEmail(app.db, { direction: 'in', uid, folder: 'INBOX', messageId: `<m${uid}@x>`, from: [from], subject, text, date: new Date(`${REF}T03:00:00Z`), ...extra }, 'event@durydury.com');
    return (await app.db.get('SELECT MAX(id) id FROM messages')).id;
  };
  return { ...app, owner, arrive };
}
const HAN = { address: 'han@gmail.com', name: 'Ng Yii Han' };
const field = (html, name) => (new RegExp(`name="${name}"[^>]*value="([^"]*)"`).exec(html) || [])[1];

test('rules: dates, times and numbers as Malaysians write them', () => {
  const day = (s, loose) => Rules.readDate(s, REF, loose);
  assert.strictEqual(day('on 3/2/2027').event_date, '2027-02-03');
  assert.strictEqual(day('Jan 20, 2027').event_date, '2027-01-20');
  assert.strictEqual(day('on 20th Jan 7pm').event_date, '2027-01-20');
  assert.strictEqual(day('1月20日').event_date, '2027-01-20');
  assert.strictEqual(day('20-Jan-27').event_date, '2027-01-20');
  assert.deepStrictEqual(day('20 or 21 Jan'), { event_date_text: '20 or 21 Jan' });
  assert.deepStrictEqual(day('sometime mid August'), { event_date_text: 'mid August' });
  assert.deepStrictEqual(day('we met on 3/2/2025, please revert by 5 Jan'), {}, 'past dates and deadlines are not the event');
  assert.strictEqual(day('31/2/2027').event_date, undefined);
  const time = (s) => { const r = Rules.readTime(s); return [r.event_start, r.event_end]; };
  assert.deepStrictEqual(time('7 - 10pm'), ['19:00', '22:00']);
  assert.deepStrictEqual(time('11am to 2pm'), ['11:00', '14:00']);
  assert.deepStrictEqual(time('11 - 2pm'), ['11:00', '14:00']);
  assert.deepStrictEqual(time('7.30pm'), ['19:30', undefined]);
  assert.deepStrictEqual(time('1900-2200hrs'), ['19:00', '22:00']);
  assert.deepStrictEqual(time('晚上7点半'), ['19:30', undefined]);
  assert.strictEqual(Rules.readPax('about 80-100 pax').pax, 100);
  assert.strictEqual(Rules.readPax('1,200 guests').pax, 1200);
  assert.strictEqual(Rules.readPax('大概50人').pax, 50);
});

test('sales pitches are not enquiries', () => {
  assert.strictEqual(Rules.looksEnquiry('Boost your SEO', 'We offer SEO for durydury.com, ask for a durian event quotation'), false);
  assert.strictEqual(Rules.looksEnquiry('Partnership', 'Hello Dury Dury team, visit https://x.com/event'), false);
  assert.strictEqual(Rules.looksEnquiry('Durian buffet', 'How much for 50 pax?'), true);
  assert.strictEqual(Rules.looksEnquiry('询问榴莲自助餐', '请报价'), true);
});

test('a new enquiry email fills the form, writes a draft and tells the team, but sends nothing', async (t) => {
  const { db, app, owner, arrive } = await setup(t);
  const sent = [];
  app.locals.mailOpts = { transport: { sendMail: async (x) => sent.push(x) }, connect: async () => ({ saveSent: async (raw) => { sent.copy = raw; }, close: async () => {} }) };
  const id = await arrive(HAN, 'Durian buffet', EMAIL);
  const spam = await arrive({ address: 'joe@seo.com', name: 'Joe' }, 'SEO for your website', 'We offer SEO services');
  const news = await arrive({ address: 'x@news.com', name: 'News' }, 'Durian event price for 50 pax', 'durian buffet quotation', { bulk: true });
  assert.deepStrictEqual(await Intake.processNew(db), { read: 2, enquiries: 1 });
  assert.deepStrictEqual(await Intake.processNew(db), { read: 0, enquiries: 0 }, 'each email is read once');
  assert.strictEqual((await Intake.getIntake(db, spam)).status, 'no');
  assert.strictEqual((await Intake.getIntake(db, news)).status, 'skip');
  assert.strictEqual(sent.length, 0);

  // Told on the bell, linking to the email.
  const rem = await db.all(`SELECT * FROM reminders WHERE auto_key LIKE 'mail:%' AND done = 0`);
  assert.strictEqual(rem.length, 1);
  let r = await owner.get('/');
  assert.match(r.text, new RegExp(`class="pop-item" href="/email/${id}"`));
  assert.match(r.text, /回信已写好，请检查后按发送/);
  r = await owner.get('/email');
  assert.match(r.text, /新询问 · 还缺 \d+ 项/);

  // The form.
  r = await owner.get(`/deals/new?mail=${id}`);
  assert.strictEqual(field(r.text, 'contact_name'), 'Ng Yii Han');
  assert.strictEqual(field(r.text, 'contact_phone'), '012-345 6789');
  assert.strictEqual(field(r.text, 'contact_email'), 'han@gmail.com');
  assert.strictEqual(field(r.text, 'event_date'), '2027-01-20');
  assert.strictEqual(field(r.text, 'event_start'), '19:00');
  assert.strictEqual(field(r.text, 'pax'), '100');
  assert.strictEqual(field(r.text, 'budget'), '12000');
  assert.match(r.text, /name="event_kind" value="corporate" checked/);
  assert.match(r.text, /name="event_type" value="Annual Dinner" checked/);
  assert.match(r.text, /<option value="Email" selected>/);
  const cat = await E.catalogue(db);
  const p = (re) => cat.durian.find((x) => re.test(x.name)).id;
  assert.match(r.text, new RegExp(`name="pick" value="${p(/Musang/)}" checked`));
  assert.match(r.text, new RegExp(`name="pick" value="${p(/Thorn/)}" checked`));
  assert.doesNotMatch(r.text, new RegExp(`name="pick" value="${p(/Prawn/)}" checked`));

  // The draft asks only for what is missing. Saving it, or opening it, sends nothing.
  r = await owner.get(`/email/${id}/reply`);
  assert.match(r.text, /- Company name: /);
  assert.match(r.text, /- Position: /);
  assert.doesNotMatch(r.text, /- Phone number|- Number of guests|- Durian varieties/);
  await owner.post(`/email/${id}/reply`, { subject: 'Re: Durian buffet', body: 'Dear Han,\n- Company name:', action: 'save' });
  assert.strictEqual(sent.length, 0);

  // A failed send keeps the draft; Send goes to the email's own address, once.
  const good = app.locals.mailOpts.transport;
  app.locals.mailOpts.transport = { sendMail: async () => { throw new Error('no connection'); } };
  r = await owner.post(`/email/${id}/reply`, { subject: 'Re: Durian buffet', body: 'Dear Han', action: 'send' });
  assert.strictEqual((await db.get('SELECT status FROM mail_drafts WHERE message_id = ?', id)).status, 'draft');
  assert.match((await owner.get(r.location)).text, /没有寄出：no connection/);
  app.locals.mailOpts.transport = good;
  const send = () => owner.post(`/email/${id}/reply`, { subject: 'Re: Durian buffet\r\nBcc: evil@x.com', body: 'Dear Han,\n- Company name:', action: 'send', to: 'evil@x.com' });
  await Promise.all([send(), send()]);
  await send();
  assert.strictEqual(sent.length, 1);
  assert.deepStrictEqual(sent[0].envelope, { from: 'event@durydury.com', to: ['han@gmail.com'] });
  const raw = sent[0].raw.toString();
  assert.match(raw, /In-Reply-To: <m1@x>/i);
  assert.doesNotMatch(raw, /^Bcc:/im);
  assert.strictEqual(sent.copy.toString(), raw, 'the same email is kept in Sent');
  assert.strictEqual((await Intake.getIntake(db, id)).status, 'asked');
  assert.strictEqual((await db.get(`SELECT COUNT(*) c FROM reminders WHERE auto_key LIKE 'mail:%' AND done = 0`)).c, 0);
  assert.strictEqual((await db.get(`SELECT COUNT(*) c FROM messages WHERE direction = 'out' AND addr = 'han@gmail.com'`)).c, 1);

  // Sent shows who it went to and who pressed Send; the Inbox has only what customers sent.
  const reply = await db.get(`SELECT id FROM messages WHERE direction = 'out' AND addr = 'han@gmail.com'`);
  const line = (html, x) => (html.match(/<tr[ >][\s\S]*?<\/tr>/g) || []).find((l) => l.includes(`href="/email/${x}"`));
  const sentRow = line((await owner.get('/email/sent')).text, reply.id);
  assert.match(sentRow, /han@gmail\.com[\s\S]*<td>CC<\/td>/);
  assert.strictEqual(line((await owner.get('/email/sent')).text, id), undefined);
  r = await owner.get('/email');
  assert.ok(line(r.text, id));
  assert.strictEqual(line(r.text, reply.id), undefined);
  r = await owner.get(`/email/${reply.id}`);
  assert.match(r.text, /寄给 han@gmail\.com[^<]*CC 寄出/);
  assert.match(r.text, /href="\/email\/sent">返回已发送/);
  assert.match((await owner.get(`/email/${id}`)).text, /寄给 han@gmail\.com · CC/);
  // The same subject sent from webmail another time has no sender name.
  await db.run(`INSERT INTO messages (id, channel, direction, ext_id, addr, subject, sent_at) SELECT 990, 'email', 'out', 'email:<web@x>', addr, subject, datetime(sent_at, '-1 day') FROM messages WHERE id = ?`, reply.id);
  assert.match(line((await owner.get('/email/sent')).text, 990), /在系统外寄出/);

  // The customer types the answers into our quoted questions: they are added to what was known.
  const id2 = await arrive(HAN, 'Re: Durian buffet', `Please see below.

On 29 Dec 2026, Dury Dury wrote:
> - Company name: Sunrise Tech Sdn Bhd
> - Company address: Level 8, Menara UOA,
> 59000 Kuala Lumpur
> - How should we address you (Mr / Ms / Mrs / Dr): Mr
> - Position: HR Manager
> - Venue name: Sunrise Office
> - Where can our team unload the durians (e.g. loading bay, service lift): Loading bay at Basement 1,
> then the service lift
> - Type of guests (e.g. VIP, staff, factory workers, family): staff`);
  await Intake.processNew(db);
  assert.strictEqual((await Intake.getIntake(db, id)).status, 'merged');
  const now = await Intake.getIntake(db, id2);
  assert.strictEqual(now.data.fields.company_address, 'Level 8, Menara UOA, 59000 Kuala Lumpur');
  assert.strictEqual(now.data.fields.guest_type, '一般员工');
  assert.strictEqual(now.data.fields.durian_unload, 'Loading bay at Basement 1, then the service lift');
  assert.strictEqual(now.data.fields.pax, 100, 'kept from the first email');
  assert.deepStrictEqual(Intake.missing(now.data, cat), []);
  assert.match((await owner.get('/')).text, /资料齐全，请检查表格后保存/);

  // Saving the form closes it.
  r = await owner.post('/deals', { mail_id: String(id2), company_name: 'Sunrise Tech Sdn Bhd', contact_name: 'Ng Yii Han', contact_phone: '012-345 6789', contact_email: 'han@gmail.com', source: 'Email' });
  assert.strictEqual((await Intake.getIntake(db, id2)).deal_id, Number(r.location.split('/').pop()));
  assert.strictEqual((await db.get(`SELECT COUNT(*) c FROM reminders WHERE auto_key LIKE 'mail:%' AND done = 0`)).c, 0);
  // Later emails of a customer with an enquiry in progress only go to its log.
  const id3 = await arrive(HAN, 'Durian buffet', 'Can we change to 120 pax durian?');
  await Intake.processNew(db);
  assert.strictEqual((await Intake.getIntake(db, id3)).status, 'skip');
});

test('emails from before the update are read only when someone opens the form; ops cannot reply', async (t) => {
  const { db, owner, arrive, base } = await setup(t);
  const id = await arrive(HAN, 'Durian buffet', EMAIL);
  await Mail.setSetting(db, 'intake_after_id', id);
  assert.deepStrictEqual(await Intake.processNew(db), { read: 0, enquiries: 0 });
  const r = await owner.get(`/deals/new?mail=${id}`);
  assert.strictEqual(field(r.text, 'pax'), '100');
  assert.strictEqual((await db.get('SELECT COUNT(*) c FROM reminders')).c, 0);
  await owner.post(`/email/${id}/ignore`, {});
  assert.strictEqual((await Intake.getIntake(db, id)).status, 'ignored');
  assert.strictEqual((await client(base).get(`/email/${id}/reply`)).location, '/login');
  await owner.post('/users', { name: 'Op', username: 'op', password: 'secret123', role: 'ops' });
  const ops = client(base);
  await ops.get('/login'); await ops.post('/login', { username: 'op', password: 'secret123' });
  assert.strictEqual((await ops.get(`/email/${id}/reply`)).status, 403);
  assert.strictEqual((await ops.post(`/email/${id}/reply`, { body: 'x', action: 'send' })).status, 403);
});

test('AI: used when a key is set, its answer is checked, and the rules take over when it fails', async (t) => {
  const { db, owner, arrive } = await setup(t);
  await owner.post('/settings/ai', { ai_key: 'sk-test-123' });
  assert.doesNotMatch((await owner.get('/settings')).text, /sk-test-123/);
  const cat = await E.catalogue(db);
  const seen = [];
  const answer = { is_enquiry: true, company_name: 'ABC <b>https://evil.com', company_address: '', contact_salutation: 'Boss', contact_name: 'Han', contact_phone: '019-999 9999', contact_position: '', event_type: 'Rave', setting: 'onsite',
    event_date: '2020-01-01', event_date_text: '', event_start: '7pm', event_end: '22:00', venue: '', venue_address: '', region: 'KL', pax: 100, guest_type: '', durian_unload: '', budget: 0, requirements: '',
    products: [{ id: cat.durian[0].id, qty: 50 }, { id: 99999, qty: 1 }], quotes: [{ field: 'pax', words: '80-100 pax' }] };
  const ai = { messages: { parse: async (q) => { seen.push(q); return { stop_reason: 'end_turn', parsed_output: answer }; } } };
  const id = await arrive(HAN, 'Hello', EMAIL);
  await Intake.processNew(db, { client: ai });
  const i = await Intake.getIntake(db, id);
  assert.strictEqual(i.engine, 'ai');
  assert.deepStrictEqual(i.data.fields, { company_name: 'ABC b', contact_name: 'Han', setting: 'onsite', event_end: '22:00', region: 'KL', pax: 100 }, 'values the form cannot hold, past dates and made-up phone numbers are dropped');
  assert.deepStrictEqual(i.data.items, { [cat.durian[0].id]: 50 });
  assert.strictEqual(seen.length, 1);

  const id2 = await arrive({ address: 'b@b.com', name: 'Bea Tan' }, 'Durian buffet', EMAIL);
  await Intake.processNew(db, { client: { messages: { parse: async () => ({ stop_reason: 'refusal' }) } } });
  assert.strictEqual((await Intake.getIntake(db, id2)).engine, 'rules');
  assert.match((await owner.get('/settings')).text, /改用了免费规则/);
  await owner.post('/settings/ai', { remove: '1' });
  assert.strictEqual((await db.get(`SELECT value FROM settings WHERE key = 'ai_key'`)).value, '');
});

test('"From email" shows only words the customer wrote', async (t) => {
  const { db, arrive } = await setup(t);
  const id = await arrive(HAN, 'Durian buffet', EMAIL);
  await Intake.processNew(db);
  const it = (await Intake.getIntake(db, id)).data;
  assert.strictEqual(it.fields.region, 'Selangor');
  assert.strictEqual(it.quotes.region, 'Petaling Jaya');
  assert.strictEqual(it.quotes.setting, 'our office');
  for (const q of Object.values(it.quotes)) assert.ok(`${EMAIL} ${HAN.name}`.replace(/\s+/g, ' ').toLowerCase().includes(q.toLowerCase()), q);
});

test('a wedding is not asked for a company, a position or the type of guests', () => {
  const cat = { durian: [{ id: 1, name: 'Musang King' }] };
  const ask = (event_type) => Intake.missing({ fields: { event_type }, items: {} }, cat);
  const corporateOnly = ['company_name', 'company_address', 'contact_position', 'guest_type'];
  assert.deepStrictEqual(ask('Annual Dinner').filter((k) => !ask('Wedding').includes(k)), corporateOnly);
  assert.deepStrictEqual(ask('Birthday'), ask('Wedding'));
  assert.ok(ask('Wedding').includes('contact_phone'));
});
