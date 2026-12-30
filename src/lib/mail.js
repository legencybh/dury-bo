'use strict';
// Pulls customer emails from the company mailbox (cPanel IMAP) into the `messages` table.
// Each enquiry's Conversation log then shows the emails whose address matches its contact's email.

const KEYS = ['smtp_host', 'smtp_port', 'mail_host', 'mail_port', 'mail_user', 'mail_pass', 'mail_state', 'mail_last_sync', 'mail_last_error'];
const FIRST_SYNC_DAYS = 30; // the first sync only reaches this far back
const MAX_PER_RUN = 200;
const MAX_BODY = 20000;
const MAX_FULL = 200000;

async function getMailSettings(db) {
  const rows = await db.all(`SELECT key, value FROM settings WHERE key IN (${KEYS.map(() => '?').join(',')})`, ...KEYS);
  const s = Object.fromEntries(rows.map((r) => [r.key, r.value]));
  return { host: s.mail_host || '', port: Number(s.mail_port) || 993, user: s.mail_user || '', pass: s.mail_pass || '',
    // Sending: the same server, port 465, unless set otherwise.
    smtpHost: s.smtp_host || s.mail_host || '', smtpPort: Number(s.smtp_port) || 465,
    state: safeJson(s.mail_state), lastSync: s.mail_last_sync || '', lastError: s.mail_last_error || '' };
}

async function setSetting(db, key, value) {
  await db.run('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', key, value == null ? '' : String(value));
}

function safeJson(s) { try { return JSON.parse(s) || {}; } catch (e) { return {}; } }

const lower = (s) => String(s || '').trim().toLowerCase();
const domainOf = (addr) => lower(addr).split('@')[1] || '';
// "2026-12-28T13:05:00.000Z" -> "2026-12-28 13:05:00" (UTC, same as datetime('now'))
const sqlTime = (d) => (d instanceof Date && !Number.isNaN(d.getTime()) ? d : new Date()).toISOString().slice(0, 19).replace('T', ' ');

// Keep the reply itself: drop the quoted earlier messages ("On ... wrote:" and "> ..." lines).
function cleanBody(text) {
  const lines = String(text || '').replace(/\r/g, '').split('\n');
  const out = [];
  for (const line of lines) {
    if (/^\s*On .+wrote:\s*$/i.test(line) || /^-{2,}\s*Original Message\s*-{2,}/i.test(line) || (out.length && /^\s*From:\s.+/i.test(line))) break;
    if (/^\s*>/.test(line)) continue;
    out.push(line);
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n').trim().slice(0, MAX_BODY);
}

// The whole email as plain text, quoted and forwarded parts included.
function fullText(text) {
  return String(text || '').replace(/\r/g, '').replace(/[ \t]+$/gm, '').replace(/\n{3,}/g, '\n\n').trim().slice(0, MAX_FULL);
}

const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// Email text -> safe HTML. Everything is escaped; only http(s) addresses become links, showing where they really go.
function textToHtml(text) {
  return String(text || '').split(/(https?:\/\/[^\s<>"'\])]+)/i).map((part, i) => {
    if (i % 2 === 0) return escapeHtml(part);
    const url = part.replace(/[.,;:!?]+$/, '');
    return `<a href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer nofollow">${escapeHtml(url)}</a>${escapeHtml(part.slice(url.length))}`;
  }).join('');
}

// Save one parsed email. `own` = our mailbox address: mail between our own addresses is skipped.
// Returns true when a new message was stored.
async function recordEmail(db, m, own) {
  const ownDomain = domainOf(own);
  const isOurs = (a) => !a || lower(a) === lower(own) || (ownDomain && domainOf(a) === ownDomain);
  let party;
  if (m.direction === 'in') party = (m.from || [])[0];
  else party = [...(m.to || []), ...(m.cc || [])].find((p) => !isOurs(p.address));
  // Written in the BO to a colleague only: still belongs in Sent.
  if (!party && m.sentBy) party = (m.to || [])[0];
  if (!party || (isOurs(party.address) && !m.sentBy)) return false;
  const extId = 'email:' + (m.messageId || `${m.folder}:${m.uid}`);
  const full = fullText(m.text);
  const files = JSON.stringify(m.attachments || []);
  const people = (list) => (list || []).filter((p) => p.address).map((p) => ({ address: lower(p.address), name: p.name || '' }));
  const recipients = m.direction === 'out' ? JSON.stringify({ to: people(m.to), cc: people(m.cc) }) : null;
  const r = await db.run(`INSERT OR IGNORE INTO messages (channel, direction, ext_id, addr, name, subject, body, sent_at, full_text, attachments, read_at, bulk, recipients, sent_by)
    VALUES ('email', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, m.direction, extId, lower(party.address), party.name || null,
  m.subject || null, cleanBody(m.text), sqlTime(m.date), full, files,
  m.direction === 'in' && !m.old ? null : sqlTime(new Date()), m.bulk ? 1 : 0, recipients, m.sentBy || null);
  if (Number(r.changes || 0) > 0) return true;
  // Already saved before full_text existed: fill it in (and the preview, if it was empty).
  await db.run(`UPDATE messages SET full_text = ?, attachments = ?, body = CASE WHEN COALESCE(body, '') = '' THEN ? ELSE body END
    WHERE ext_id = ? AND full_text IS NULL`, full, files, cleanBody(m.text), extId);
  return false;
}

// Connects to the mailbox and stores new mail from the Inbox (customer -> us) and Sent (us -> customer).
// `connect` can be swapped in tests.
async function syncMail(db, { connect = imapConnect } = {}) {
  const cfg = await getMailSettings(db);
  if (!cfg.host || !cfg.user || !cfg.pass) return { skipped: 'not set up' };
  let client;
  const result = { added: 0, seen: 0 };
  try {
    client = await connect(cfg);
    const folders = await client.folders();
    const state = cfg.state;
    for (const f of folders) {
      const st = state[f.path] || {};
      const box = await client.open(f.path);
      if (st.validity && String(st.validity) !== String(box.uidValidity)) delete st.uid; // mailbox was rebuilt
      const since = st.uid ? null : new Date(Date.now() - FIRST_SYNC_DAYS * 86400000);
      const msgs = await client.fetchNew({ afterUid: st.uid || 0, since, limit: MAX_PER_RUN });
      let maxUid = st.uid || 0;
      for (const m of msgs) {
        result.seen += 1;
        // The first read of a mailbox brings in 30 days of mail: only the last day of it starts as unread.
        const old = !!since && m.date instanceof Date && m.date.getTime() < Date.now() - 86400000;
        if (await recordEmail(db, { ...m, folder: f.path, direction: f.direction, old }, cfg.user)) result.added += 1;
        maxUid = Math.max(maxUid, m.uid);
      }
      state[f.path] = { validity: String(box.uidValidity), uid: maxUid };
    }
    await setSetting(db, 'mail_state', JSON.stringify(state));
    await setSetting(db, 'mail_last_error', '');
  } catch (e) {
    result.error = e.responseText || e.message || String(e);
    await setSetting(db, 'mail_last_error', result.error);
  } finally {
    await setSetting(db, 'mail_last_sync', sqlTime(new Date()));
    if (client) await client.close().catch(() => {});
  }
  return result;
}

// mailparser gives no text for a multipart email that only has an HTML part, so turn that HTML into text
// (by parsing it again as a plain text/html email). Pictures are dropped.
async function plainText(p) {
  if ((p.text && p.text.trim()) || !p.html) return p.text || '';
  const html = p.html.replace(/<img\b[^>]*>/gi, '');
  const again = await require('mailparser').simpleParser(Buffer.from('Content-Type: text/html; charset=utf-8\r\n\r\n' + html));
  return again.text || '';
}

// Newsletters and automatic emails say so in their headers.
function isBulk(p) {
  const h = p.headers || new Map();
  const v = (k) => String(h.get(k) || '').toLowerCase();
  const l = h.get('list');
  return !!(l && l.unsubscribe) || /bulk|list|junk/.test(v('precedence')) || (!!v('auto-submitted') && v('auto-submitted') !== 'no');
}

// Real IMAP connection (imapflow + mailparser), wrapped in the small interface syncMail uses.
async function imapConnect(cfg) {
  const { ImapFlow } = require('imapflow');
  const { simpleParser } = require('mailparser');
  const imap = new ImapFlow({ host: cfg.host, port: cfg.port, secure: cfg.port === 993, auth: { user: cfg.user, pass: cfg.pass }, logger: false });
  await imap.connect();
  let lock = null;
  const sentBox = async () => {
    const list = await imap.list();
    return list.find((b) => b.specialUse === '\\Sent') || list.find((b) => /^(inbox\.)?sent( items| messages)?$/i.test(b.path));
  };
  return {
    // Keep a copy of an email sent from here in the mailbox's Sent folder.
    async saveSent(raw) { const sent = await sentBox(); if (sent) await imap.append(sent.path, raw, ['\\Seen']); },
    async folders() {
      const sent = await sentBox();
      return [{ path: 'INBOX', direction: 'in' }, ...(sent ? [{ path: sent.path, direction: 'out' }] : [])];
    },
    async open(path) {
      if (lock) lock.release();
      lock = await imap.getMailboxLock(path);
      return { uidValidity: imap.mailbox.uidValidity };
    },
    async fetchNew({ afterUid, since, limit }) {
      const query = since ? { since } : { uid: `${afterUid + 1}:*` };
      const uids = ((await imap.search(query, { uid: true })) || []).filter((u) => u > afterUid).sort((a, b) => a - b).slice(0, limit);
      const out = [];
      for (const uid of uids) {
        const msg = await imap.fetchOne(String(uid), { source: true }, { uid: true });
        if (!msg || !msg.source) continue;
        const p = await simpleParser(msg.source);
        const list = (a) => (a && a.value ? a.value : []).map((x) => ({ address: x.address, name: x.name }));
        out.push({ uid, messageId: p.messageId, from: list(p.from), to: list(p.to), cc: list(p.cc), subject: p.subject, text: await plainText(p), date: p.date, bulk: isBulk(p),
          // Names only; pictures inside the text (logos in signatures) are left out.
          attachments: (p.attachments || []).filter((a) => !a.related).map((a) => ({ name: a.filename || a.contentType || 'file', size: a.size || 0 })) });
      }
      return out;
    },
    async close() { if (lock) lock.release(); await imap.logout(); },
  };
}

// Everyone an email we sent went to. Emails saved before `recipients` existed know only one address.
function recipientsOf(m) {
  const r = safeJson(m.recipients);
  return { to: r.to && r.to.length ? r.to : [{ address: m.addr, name: m.name || '' }], cc: r.cc || [] };
}

// "Amy <amy@a.com>, bob@b.com; ..." -> { list: [{ address, name }], bad: [what is not an email address] }
function parseAddresses(text) {
  const list = [];
  const bad = [];
  for (const raw of String(text || '').match(/(?:"[^"]*"|[^",;\n])+/g) || []) {
    const part = raw.trim();
    if (!part) continue;
    const m = /^(.*)<([^<>]*)>$/.exec(part);
    const address = lower(m ? m[2] : part);
    const name = m ? m[1].replace(/["\r]/g, '').trim() : '';
    if (!/^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/.test(address)) bad.push(part);
    else if (!list.some((x) => x.address === address)) list.push({ address, name });
  }
  return { list, bad };
}

// A posted To / Cc / Subject / Message form -> { form, to, cc, error }. `t` translates; `form` is what was typed, to show it again.
const MAX_PEOPLE = 50;
function readForm(b, t) {
  const form = {
    id: /^[0-9a-f]{32}$/.test(b.id) ? b.id : require('crypto').randomBytes(16).toString('hex'),
    to: String(b.to || '').slice(0, 5000), cc: String(b.cc || '').slice(0, 5000),
    subject: String(b.subject || '').replace(/[\r\n]+/g, ' ').trim().slice(0, 300),
    body: String(b.body || '').replace(/\r\n?/g, '\n').trimEnd().slice(0, 50000),
  };
  const to = parseAddresses(form.to);
  const cc = parseAddresses(form.cc);
  cc.list = cc.list.filter((c) => !to.list.some((p) => p.address === c.address));
  const bad = [...to.bad, ...cc.bad];
  let error = null;
  if (bad.length) error = t('这些不是正确的 email 地址：{x}', { x: bad.join(', ') });
  else if (!to.list.length) error = t('请填写寄给谁。');
  else if (to.list.length + cc.list.length > MAX_PEOPLE) error = t('一次最多寄给 {n} 个地址。', { n: MAX_PEOPLE });
  else if (!form.subject) error = t('请填写主题。');
  else if (!form.body.trim()) error = t('请填写内容。');
  return { form, to: to.list, cc: cc.list, error };
}

// Send one plain-text email from the company mailbox and keep a copy in Sent and in the Conversation log.
// `attachments` is a list of { filename, content (Buffer), contentType }.
// `to` and `cc` are lists of { address, name }; `sentBy` is the user who pressed Send.
// Returns the addresses the mail server refused (the others did get it); throws when nobody got it.
// Only called when a person presses Send. `transport` and `connect` can be swapped in tests.
async function sendMail(db, { to, cc = [], subject, text, replyTo, sentBy, id, attachments = [] }, { transport, connect = imapConnect } = {}) {
  const cfg = await getMailSettings(db);
  if (!cfg.smtpHost || !cfg.user || !cfg.pass) throw new Error('mailbox not set up');
  const nodemailer = require('nodemailer');
  const messageId = `<${id || require('crypto').randomBytes(16).toString('hex')}@${domainOf(cfg.user)}>`;
  const date = new Date();
  // Built once, so the customer's copy and the Sent copy are the same.
  const { message } = await nodemailer.createTransport({ streamTransport: true, buffer: true, newline: 'windows' })
    .sendMail({ from: { name: 'Dury Dury', address: cfg.user }, to, cc, subject, text, date, messageId, attachments, ...(replyTo ? { inReplyTo: replyTo, references: replyTo } : {}) });
  const smtp = transport || nodemailer.createTransport({ host: cfg.smtpHost, port: cfg.smtpPort, secure: cfg.smtpPort === 465, requireTLS: cfg.smtpPort !== 465,
    auth: { user: cfg.user, pass: cfg.pass }, connectionTimeout: 20000, greetingTimeout: 20000, socketTimeout: 40000 });
  const info = await smtp.sendMail({ envelope: { from: cfg.user, to: [...to, ...cc].map((p) => p.address) }, raw: message });
  // It has gone out: nothing after this point may report a failure (someone would send it again).
  let client;
  try {
    await recordEmail(db, { direction: 'out', messageId, to, cc, subject, text, date, sentBy, attachments: attachments.map((a) => ({ name: a.filename, size: a.content.length })) }, cfg.user);
    client = await connect(cfg);
    await client.saveSent(message);
  } catch (e) { console.error('sent, but no copy saved', e.message); }
  if (client) await client.close().catch(() => {});
  return ((info && info.rejected) || []).map(String);
}

// Customer emails nobody has opened yet.
async function unreadCount(db) {
  return Number((await db.get(`SELECT COUNT(*) c FROM messages WHERE channel = 'email' AND direction = 'in' AND read_at IS NULL`)).c);
}

// Messages for one enquiry's contact, newest first.
// Emails (by the contact's email) and WhatsApp messages (by the contact's phone) with this customer.
async function messagesFor(db, contact) {
  if (!contact) return [];
  const out = [];
  if (contact.email) out.push(...await db.all(`SELECT * FROM messages WHERE channel = 'email' AND (addr = ? OR instr(recipients, ?) > 0) ORDER BY sent_at DESC LIMIT 200`, lower(contact.email), JSON.stringify(lower(contact.email))));
  const phone = require('../util').waPhone(contact.phone);
  if (phone) out.push(...await db.all(`SELECT * FROM messages WHERE channel = 'whatsapp' AND addr = ? ORDER BY sent_at DESC LIMIT 500`, phone));
  return out;
}

module.exports = { sendMail, readForm, recipientsOf, parseAddresses, getMailSettings, setSetting, syncMail, recordEmail, cleanBody, textToHtml, plainText, unreadCount, messagesFor, sqlTime };
