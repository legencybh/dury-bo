'use strict';
// Incoming enquiry email -> values for the Add New Enquiry form, the list of what the customer left out,
// a reply that asks for it (a draft: only a person can send it, see routes/mail.js), and a reminder for the team.
const C = require('./constants');
const ACTIVE = C.withOldStages(C.PIPELINE_STAGES);
const dates = require('./dates');
const E = require('./enquiry');
const R = require('./reminders');
const Rules = require('./mailread');

const SKIP_ADDR = /^(?:no-?reply|do-?not-?reply|mailer-daemon|postmaster|bounces?|notifications?|newsletter)\b/i;
const MAX_PER_RUN = 20;

const has = (v) => v !== undefined && v !== null && v !== '' && v !== 0;
const parse = (s) => { try { return JSON.parse(s) || null; } catch (e) { return null; } };
const isTime = (v) => /^([01]\d|2[0-3]):[0-5]\d$/.test(v || '');
const sentDay = (m) => dates.today(new Date(String(m.sent_at).replace(' ', 'T') + 'Z'));

// Whatever read the email, only values the form can hold get through.
function clean(raw, { ref, source }) {
  const line = (v, n) => Rules.clip(String(v || '').replace(/https?:\S+|www\.\S+|[<>]/gi, ''), n);
  const one = (v, list) => (list.includes(v) ? v : '');
  const f = {
    company_name: line(raw.company_name, 120), company_address: line(raw.company_address, 300),
    contact_salutation: one(raw.contact_salutation, C.SALUTATIONS), contact_name: line(raw.contact_name, 80),
    contact_phone: line(raw.contact_phone, 30), contact_position: line(raw.contact_position, 80),
    event_type: one(raw.event_type, C.EVENT_TYPES), setting: one(raw.setting, C.SETTINGS_TYPES.map((x) => x.key)),
    event_date: dates.isValidDate(raw.event_date) && raw.event_date >= ref ? raw.event_date : '', event_date_text: line(raw.event_date_text, 80),
    event_start: isTime(raw.event_start) ? raw.event_start : '', event_end: isTime(raw.event_end) ? raw.event_end : '',
    venue: line(raw.venue, 120), venue_address: line(raw.venue_address, 300), region: one(raw.region, C.REGIONS),
    pax: Number(raw.pax) > 0 && Number(raw.pax) <= 20000 ? Math.round(Number(raw.pax)) : 0,
    guest_type: one(raw.guest_type, C.GUEST_TYPES), durian_unload: line(raw.durian_unload, 300),
    budget: Number(raw.budget) > 0 && Number(raw.budget) < 1e8 ? Number(raw.budget) : 0, requirements: Rules.clip(raw.requirements, 1000),
  };
  if (f.event_date) f.event_date_text = '';
  // A phone number that is not in the email was made up.
  const d = Rules.digits(f.contact_phone);
  if (d.length < 8 || !Rules.digits(source).includes(d)) f.contact_phone = '';
  return Object.fromEntries(Object.entries(f).filter(([, v]) => has(v)));
}

async function setting(db, key) { const r = await db.get('SELECT value FROM settings WHERE key = ?', key); return (r && r.value) || ''; }
async function setSetting(db, key, value) { await db.run('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', key, value); }

// "From email" may only show words that are really in the email (or the sender's name).
const plain = (x) => String(x || '').replace(/[\s>]+/g, '').toLowerCase();
const onlyReal = (quotes, source) => { const s = plain(source); return Object.fromEntries(Object.entries(quotes).filter(([, q]) => plain(q) && s.includes(plain(q)))); };

// Read one saved email: with AI when a key is set, otherwise (or when the AI fails) with the rules.
async function read(db, m, cat, { client } = {}) {
  const s = Object.fromEntries((await db.all(`SELECT key, value FROM settings WHERE key IN ('company_name', 'company_phone', 'ai_key')`)).map((r) => [r.key, r.value]));
  const ours = { names: [s.company_name, 'Dury Dury'].filter(Boolean), phones: [s.company_phone].filter(Boolean) };
  const ref = sentDay(m);
  const mail = { subject: m.subject, text: m.body || '', full: m.full_text || m.body || '', name: m.name, addr: m.addr };
  const source = `${m.subject || ''}\n${mail.full}`;
  const words = `${source}\n${m.name || ''}`;
  if (s.ai_key) {
    try {
      const a = await require('./mailai').readEmailAi(s.ai_key, mail, { ref, cat, ours, client });
      const known = new Map([...cat.durian, ...cat.fruit, ...cat.service].map((p) => [p.id, p]));
      const items = {};
      for (const x of a.products || []) if (known.has(x.id)) items[x.id] = x.qty > 0 && x.qty < 100000 ? x.qty : 0;
      const quotes = Object.fromEntries((a.quotes || []).map((q) => [q.field, Rules.clip(q.words, 120)]));
      if (await setting(db, 'ai_last_error')) await setSetting(db, 'ai_last_error', '');
      return { engine: 'ai', enquiry: !!a.is_enquiry, fields: clean(a, { ref, source }), items, quotes: onlyReal(quotes, words) };
    } catch (e) {
      console.error('AI could not read an email', e.message);
      await setSetting(db, 'ai_last_error', Rules.clip(e.message, 300));
    }
  }
  const r = Rules.readEmail(mail, { ref, cat, ours });
  return { engine: 'rules', enquiry: r.enquiry, fields: clean(r.fields, { ref, source }), items: r.items, quotes: onlyReal(r.quotes, words) };
}

// Details already in the system for this email address: no need to ask the customer again.
async function knownCustomer(db, addr) {
  const k = await db.get(`SELECT k.*, c.name company, c.address FROM contacts k LEFT JOIN companies c ON c.id = k.company_id WHERE lower(k.email) = ? ORDER BY k.id DESC LIMIT 1`, addr);
  if (!k) return {};
  const f = { company_name: k.company, company_address: k.address, contact_salutation: k.salutation, contact_name: k.name, contact_phone: k.phone, contact_position: k.position };
  return Object.fromEntries(Object.entries(f).filter(([, v]) => has(v)));
}

const CUSTOMER = ['company_name', 'company_address', 'contact_salutation', 'contact_name', 'contact_phone', 'contact_position'];
const COMPANY_ONLY = ['company_name', 'company_address', 'contact_position'];
// What the form still needs, in form order (keys = form field names, plus "durian").
function missing({ fields: f, items }, cat) {
  // A wedding or birthday has no company, and its guests are family and friends.
  const personal = C.eventKind(f.event_type) === 'personal';
  const out = CUSTOMER.filter((k) => !has(f[k]) && !(personal && COMPANY_ONLY.includes(k)));
  if (!has(f.event_date) && !has(f.event_date_text)) out.push('event_date');
  if (!has(f.event_start)) out.push('event_start');
  if (!has(f.setting)) out.push('setting');
  if (f.setting !== 'instore') {
    if (!has(f.venue) && !has(f.venue_address)) out.push('venue');
    if (!has(f.durian_unload)) out.push('durian_unload');
  }
  if (!has(f.pax)) out.push('pax');
  if (!has(f.guest_type) && !personal) out.push('guest_type');
  if (!cat.durian.some((p) => items[p.id] !== undefined)) out.push('durian');
  return out;
}

// ---------- The reply that asks for the missing details ----------
// Each question is a line the customer can fill in; mailread.js reads the same labels back from their answer.
const ASK = {
  en: { company_name: 'Company name', company_address: 'Company address', contact_name: 'Full name', contact_salutation: 'How should we address you (Mr / Ms / Mrs / Dr)', contact_phone: 'Phone number', contact_position: 'Position',
    event_date: 'Event date', event_start: 'Start and end time', setting: 'At your venue, or at our store', venue: 'Venue name', venue_address: 'Venue address', durian_unload: 'Where can our team unload the durians (e.g. loading bay, service lift)',
    pax: 'Number of guests', guest_type: 'Type of guests (e.g. VIP, staff, factory workers, family)', durian: 'Durian varieties you would like' },
  zh: { company_name: '公司名称', company_address: '公司地址', contact_name: '全名', contact_salutation: '怎么称呼您（先生 / 小姐 / 太太 / Dr）', contact_phone: '电话号码', contact_position: '职位',
    event_date: '活动日期', event_start: '开始和结束时间', setting: '在您的场地，还是我们的店', venue: '场地名称', venue_address: '场地地址', durian_unload: '我们可以在哪里把榴莲下货（例如 loading bay、货梯）',
    pax: '人数', guest_type: '客人是哪一类（例如 VIP、员工、工厂工人、家人）', durian: '想要的榴莲种类' },
};

function greeting(name, salutation, zh) {
  if (zh) return `${name ? name + ({ Mr: '先生', Ms: '小姐', Mrs: '太太' }[salutation] || '') : ''}您好，`;
  return `Dear ${name ? [salutation, name].filter(Boolean).join(' ') : 'Sir / Madam'},`;
}
function signature(settings, zh) {
  return [zh ? '谢谢！' : 'Best regards,', zh ? 'Dury Dury 活动团队' : 'Dury Dury Event Team', settings.company_phone, settings.company_website].filter(Boolean).join('\n');
}
const isZh = (m) => { const s = `${m.subject || ''}${m.body || ''}`; return (s.match(/[\u4e00-\u9fff]/g) || []).length > Math.max(5, s.length * 0.1); };
const reSubject = (s) => { const x = Rules.clip(s, 200); return /^re\s*:/i.test(x) ? x : `Re: ${x || 'Your enquiry'}`; };

function draftFor(m, data, cat, settings) {
  const zh = isZh(m); const L = zh ? 'zh' : 'en';
  const f = (data && data.fields) || {};
  const hello = greeting(f.contact_name || (data ? '' : m.name), f.contact_salutation, zh);
  const end = signature(settings, zh);
  if (!data) return { subject: reSubject(m.subject), body: `${hello}\n\n\n\n${end}` };
  const miss = missing(data, cat);
  if (!miss.length) {
    return { subject: reSubject(m.subject), body: [hello, '', zh ? '谢谢您的询问，资料我们已经收齐了，会尽快把报价单发给您。' : 'Thank you for your enquiry. We have all the details we need and will send you our quotation shortly.', '', end].join('\n') };
  }
  const names = cat.durian.map((p) => p.name.replace(/\s*\(D\d+\)$/, '')).join(zh ? '、' : ', ');
  const ask = (k) => `- ${ASK[L][k]}${k === 'durian' ? (zh ? `（${names}）` : ` (${names})`) : ''}${zh ? '：' : ':'} `;
  const lines = (keys) => miss.filter((k) => keys(k)).flatMap((k) => (k === 'venue' ? [ask('venue'), ask('venue_address')] : [ask(k)]));
  const a = lines((k) => CUSTOMER.includes(k)); const b = lines((k) => !CUSTOMER.includes(k));
  return { subject: reSubject(m.subject), body: [hello, '',
    zh ? '谢谢您询问我们的榴莲自助餐。为了帮您准备报价单，请补上以下资料，直接回复这封邮件就可以：' : 'Thank you for your interest in our durian buffet. To prepare your quotation, could you please fill in the details below? You can simply reply to this email.',
    ...(a.length ? ['', zh ? '您的资料' : 'Your details', ...a] : []), ...(b.length ? ['', zh ? '活动资料' : 'Event details', ...b] : []), '', end].join('\n') };
}

// ---------- Saving ----------
const getIntake = async (db, id) => { const r = await db.get('SELECT * FROM mail_intake WHERE message_id = ?', id); return r ? { ...r, data: parse(r.data) } : null; };
async function save(db, m, status, res) {
  await db.run(`INSERT INTO mail_intake (message_id, addr, status, engine, data) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(message_id) DO UPDATE SET status = excluded.status, engine = excluded.engine, data = excluded.data, updated_at = datetime('now')`,
  m.id, m.addr, status, res ? res.engine : null, res ? JSON.stringify({ fields: res.fields, items: res.items, quotes: res.quotes }) : null);
}
const closeReminder = (db, id) => db.run(`UPDATE reminders SET done = 1, done_at = datetime('now') WHERE auto_key = ? AND done = 0`, `mail:${id}`);

// An earlier email of the same customer that is still being worked on (their answer adds to it).
const earlier = (db, m) => db.get(`SELECT i.* FROM mail_intake i WHERE i.addr = ? AND i.message_id < ? AND i.status IN ('open', 'asked') ORDER BY i.message_id DESC LIMIT 1`, m.addr, m.id);

async function makeOpen(db, m, res, prior, cat) {
  const old = prior ? parse(prior.data) : null;
  if (old) {
    const f = { ...old.fields, ...res.fields };
    if (res.fields.event_date) delete f.event_date_text; else if (res.fields.event_date_text) delete f.event_date;
    res = { ...res, fields: f, items: { ...old.items, ...res.items }, quotes: { ...old.quotes, ...res.quotes } };
  }
  res.fields = { ...await knownCustomer(db, m.addr), ...res.fields };
  await save(db, m, 'open', res);
  if (prior) { await db.run(`UPDATE mail_intake SET status = 'merged', updated_at = datetime('now') WHERE message_id = ?`, prior.message_id); await closeReminder(db, prior.message_id); }
  const settings = Object.fromEntries((await db.all('SELECT key, value FROM settings')).map((r) => [r.key, r.value]));
  const d = draftFor(m, res, cat, settings);
  await db.run('INSERT OR IGNORE INTO mail_drafts (message_id, subject, body) VALUES (?, ?, ?)', m.id, d.subject, d.body);
  return res;
}

// After each mailbox sync: read the new customer emails and tell the team. Never sends anything.
async function processNew(db, opts = {}) {
  const after = Number(await setting(db, 'intake_after_id')) || 0;
  const rows = await db.all(`SELECT m.* FROM messages m LEFT JOIN mail_intake i ON i.message_id = m.id
    WHERE m.channel = 'email' AND m.direction = 'in' AND m.id > ? AND (i.message_id IS NULL OR (i.status = 'reading' AND i.updated_at < datetime('now', '-10 minutes')))
    ORDER BY m.id LIMIT ${MAX_PER_RUN}`, after);
  const out = { read: 0, enquiries: 0 };
  if (!rows.length) return out;
  const cat = await E.catalogue(db);
  for (const m of rows) {
    // Claim it, so two syncs running together do not both read it.
    const claim = await db.run(`INSERT INTO mail_intake (message_id, addr, status) VALUES (?, ?, 'reading')
      ON CONFLICT(message_id) DO UPDATE SET updated_at = datetime('now') WHERE status = 'reading' AND updated_at < datetime('now', '-10 minutes')`, m.id, m.addr);
    if (!Number(claim.changes)) continue;
    const prior = await earlier(db, m);
    const active = await db.get(`SELECT 1 x FROM deals d JOIN contacts k ON k.id = d.contact_id WHERE lower(k.email) = ? AND d.stage IN (${ACTIVE.map(() => '?').join(',')}) LIMIT 1`, m.addr, ...ACTIVE);
    // Customers with an enquiry in progress: the email is already in its Conversation log.
    if (!prior && (active || m.bulk || SKIP_ADDR.test(m.addr))) { await save(db, m, 'skip'); continue; }
    let res = await read(db, m, cat, opts);
    out.read += 1;
    if (!res.enquiry && !prior) { await save(db, m, 'no', res); continue; }
    res = await makeOpen(db, m, res, prior, cat);
    out.enquiries += 1;
    const who = [res.fields.contact_name || m.name || m.addr, res.fields.company_name].filter(Boolean).join(' · ');
    const n = missing(res, cat).length;
    await R.upsert(db, { dealId: null, key: `mail:${m.id}`, due: dates.today(),
      title: n ? `顾客邮件询问：${who}，还缺 ${n} 项资料，回信已写好，请检查后按发送` : `顾客邮件询问：${who}，资料齐全，请检查表格后保存` });
  }
  return out;
}

// Someone opens the form from an email: use what was read, or read it now (older emails, or ones taken for a sales pitch).
async function ensureOpen(db, m, opts = {}) {
  const cur = await getIntake(db, m.id);
  if (cur && cur.data && ['open', 'asked', 'done', 'merged'].includes(cur.status)) return cur;
  const cat = await E.catalogue(db);
  const res = cur && cur.data ? { engine: cur.engine, ...cur.data } : await read(db, m, cat, opts);
  await makeOpen(db, m, res, await earlier(db, m), cat);
  return getIntake(db, m.id);
}

// Not an enquiry after all.
async function ignore(db, id) {
  await db.run(`UPDATE mail_intake SET status = 'ignored', updated_at = datetime('now') WHERE message_id = ? AND status IN ('open', 'asked')`, id);
  await closeReminder(db, id);
}
// The form was saved as an enquiry.
async function finish(db, id, dealId) {
  await db.run(`UPDATE mail_intake SET status = 'done', deal_id = ?, updated_at = datetime('now') WHERE message_id = ? AND status IN ('open', 'asked')`, dealId, id);
  await closeReminder(db, id);
}
async function asked(db, id) {
  await db.run(`UPDATE mail_intake SET status = 'asked', updated_at = datetime('now') WHERE message_id = ? AND status = 'open'`, id);
  await closeReminder(db, id);
}

module.exports = { processNew, ensureOpen, getIntake, missing, draftFor, ignore, finish, asked, sentDay };
