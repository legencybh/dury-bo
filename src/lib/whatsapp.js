'use strict';
// WhatsApp "Export chat" files (Android and iPhone) -> messages in the Conversation log.
// Free: staff export the chat from the phone and upload it on the enquiry page.
const crypto = require('crypto');
const { waPhone } = require('../util');

// Android: "29/12/2026, 9:10 am - Name: text"  or  "29/12/26, 21:10 - Name: text"
// iPhone:  "[29/12/2026, 9:10:12 AM] Name: text"
const LINE = /^\[?(\d{1,2})[/.-](\d{1,2})[/.-](\d{2,4}),?\s+(\d{1,2})[:.](\d{2})(?:[:.](\d{2}))?\s*([ap]\.?\s?m\.?)?\]?\s*(?:-\s)?(.*)$/i;

function clean(s) {
  return String(s || '').replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, '').replace(/\u202f|\u00a0/g, ' ');
}

// Times in the file are the phone's local time (Malaysia, UTC+8); stored as UTC like the emails.
function toUtc(y, mo, d, h, mi, s) {
  const t = Date.UTC(y, mo - 1, d, h, mi, s) - 8 * 3600 * 1000;
  return new Date(t).toISOString().slice(0, 19).replace('T', ' ');
}

function parseExport(text) {
  const raw = [];
  for (const line of clean(text).split(/\r?\n/)) {
    const m = LINE.exec(line);
    if (m) {
      const rest = m[8];
      const i = rest.indexOf(': ');
      raw.push({ a: +m[1], b: +m[2], y: +m[3], h: +m[4], mi: +m[5], s: +(m[6] || 0), ap: (m[7] || '').toLowerCase().replace(/[.\s]/g, ''),
        name: i > 0 ? rest.slice(0, i).trim() : null, body: i > 0 ? rest.slice(i + 2) : rest });
    } else if (raw.length && line.trim() !== '') {
      raw[raw.length - 1].body += '\n' + line;
    }
  }
  // Day/month order: Malaysian phones write day first; switch only if the file proves otherwise.
  const monthFirst = raw.some((r) => r.b > 12) && !raw.some((r) => r.a > 12);
  const out = [];
  for (const r of raw) {
    if (!r.name) continue; // "Messages are end-to-end encrypted", "X created group" ...
    let h = r.h;
    if (r.ap === 'pm' && h < 12) h += 12;
    if (r.ap === 'am' && h === 12) h = 0;
    const y = r.y < 100 ? 2000 + r.y : r.y;
    const [d, mo] = monthFirst ? [r.b, r.a] : [r.a, r.b];
    if (mo < 1 || mo > 12 || d < 1 || d > 31) continue;
    out.push({ at: toUtc(y, mo, d, h, r.mi, r.s), name: r.name, body: r.body.trim() });
  }
  return out;
}

function names(msgs) {
  const count = {};
  for (const m of msgs) count[m.name] = (count[m.name] || 0) + 1;
  return Object.entries(count).sort((x, y) => y[1] - x[1]).map(([n]) => n);
}

// Best guess for which sender is us: a name with "Dury", else the one that is not the customer.
function guessOurs(list, contactName) {
  const dury = list.find((n) => /dury/i.test(n));
  if (dury) return dury;
  const c = String(contactName || '').toLowerCase();
  const notCustomer = list.filter((n) => !(c && (n.toLowerCase().includes(c) || c.includes(n.toLowerCase()))));
  return notCustomer.length === 1 ? notCustomer[0] : '';
}

async function importChat(db, { phone, text, ours }) {
  const addr = waPhone(phone);
  if (!addr) return { error: 'no-phone', added: 0, total: 0 };
  const msgs = parseExport(text);
  let added = 0;
  for (const m of msgs) {
    const extId = 'wa:' + crypto.createHash('sha1').update([addr, m.at, m.name, m.body].join('|')).digest('hex');
    const r = await db.run(`INSERT OR IGNORE INTO messages (channel, direction, ext_id, addr, name, body, sent_at) VALUES ('whatsapp', ?, ?, ?, ?, ?, ?)`,
      m.name === ours ? 'out' : 'in', extId, addr, m.name, m.body, m.at);
    if (Number(r.changes || 0) > 0) added += 1;
  }
  return { added, total: msgs.length };
}

module.exports = { parseExport, names, guessOurs, importChat };
