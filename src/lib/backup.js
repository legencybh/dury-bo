'use strict';
// Daily backup to the owner's Google Drive: the whole database (to restore from), an Excel summary, and every quotation
// PDF, invoice PDF and payment slip as its own file (to open and read).
// The owner runs a small script in their own Google account (gdrive/receiver.gs). We send it a compressed copy
// of the database; it can only add files, so nothing here can read or change the rest of that Drive.
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { promisify } = require('util');
const { setSetting } = require('./mail');

const gzip = promisify(zlib.gzip);
const PART = 10 * 1024 * 1024; // bigger backups go up in parts, well under Google's limits
const EXCEL = 'Dury BO Summary.xlsx'; // same name as in gdrive/receiver.gs
const HOUR = 3600 * 1000;
const RUN_AT = 2; // 2 am Malaysia time
const URL_OK = /^https:\/\/script\.google\.com\/(a\/macros\/[\w.-]+|macros)\/s\/[\w-]+\/exec$/;
const net = { fetch: (...a) => fetch(...a) }; // replaced in tests

const sqlTime = (d) => d.toISOString().slice(0, 19).replace('T', ' ');
const stamp = (d) => new Date(d.getTime() + 8 * HOUR).toISOString().slice(0, 16).replace(/[T:]/g, '-'); // Malaysia time
const isFile = (db) => /^file:/.test(db.url || '');

async function get(db, key) {
  const r = await db.get('SELECT value FROM settings WHERE key = ?', key);
  return (r && r.value) || '';
}

// The script to paste into script.google.com, with this system's own key in it.
async function script(db) {
  let key = await get(db, 'backup_key');
  if (!key) {
    key = crypto.randomBytes(24).toString('base64url');
    await setSetting(db, 'backup_key', key);
  }
  return fs.readFileSync(path.join(__dirname, 'gdrive', 'receiver.gs'), 'utf8').replace('__KEY__', key);
}

// A consistent, compressed copy of the live database file, safe to take while people are working.
async function snapshot(db) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dury-backup-'));
  try {
    const file = path.join(dir, 'dury.db');
    await db.client.execute({ sql: 'VACUUM INTO ?', args: [file] });
    return await gzip(await fs.promises.readFile(file));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

async function send(url, body) {
  const res = await net.fetch(url, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: JSON.stringify(body), signal: AbortSignal.timeout(5 * 60 * 1000) });
  const text = await res.text();
  let r;
  // Google answers with a web page instead of our JSON when the script is not open to "Anyone" or was removed.
  try { r = JSON.parse(text); } catch (e) { throw new Error(`Google ${res.status}: 网址不对，或 Who has access 没有选 Anyone`); }
  if (!r.ok) throw new Error(r.error === 'bad key' ? '脚本里的密钥不对，请重新复制整段脚本' : String(r.error || 'Google error'));
  const sizes = body.files ? body.files.map((f, i) => [f.size, r.files && r.files[i] && r.files[i].size]) : [[body.size, r.size]];
  if (sizes.some(([a, b]) => a !== b)) throw new Error('incomplete upload');
  return r;
}

// Make a backup now and upload it. Never throws: the result is kept for the Settings page.
async function run(db, now = new Date()) {
  const url = await get(db, 'backup_url');
  if (!url || !isFile(db)) return { skipped: true };
  await setSetting(db, 'backup_last_try', sqlTime(now));
  try {
    const key = await get(db, 'backup_key');
    const data = await snapshot(db);
    const parts = Math.ceil(data.length / PART);
    let r;
    for (let i = 0; i < parts; i++) {
      const buf = data.subarray(i * PART, (i + 1) * PART);
      const name = `dury-bo-${stamp(now)}.db.gz` + (parts > 1 ? `.part${i + 1}of${parts}` : '');
      r = await send(url, { key, name, size: buf.length, last: i === parts - 1, data: buf.toString('base64') });
    }
    await setSetting(db, 'backup_last_ok', sqlTime(now));
    await setSetting(db, 'backup_last_size', data.length);
    await setSetting(db, 'backup_last_error', '');
    if (/^https:\/\/drive\.google\.com\//.test(r.folder || '')) await setSetting(db, 'backup_folder', r.folder);
    await setSetting(db, 'backup_account', String(r.account || '').slice(0, 200));
    // The Excel summary comes second: if it fails, the real backup is already safe.
    await setSetting(db, 'backup_files_pending', '1'); // syncFiles takes it from here
    let excelError;
    try {
      const x = await require('./summary').summary(db);
      await send(url, { key, name: EXCEL, size: x.length, data: x.toString('base64') });
    } catch (e) {
      excelError = `Excel: ${e.message}`.slice(0, 300);
      console.error('backup', excelError);
      await setSetting(db, 'backup_last_error', excelError);
    }
    return { ok: true, size: data.length, parts, excelError };
  } catch (e) {
    console.error('backup failed', e.message);
    await setSetting(db, 'backup_last_error', e.message.slice(0, 300));
    return { error: e.message };
  }
}

// ---- Quotation PDFs, invoice PDFs and payment slips as separate files ----
const EXT = { 'application/pdf': 'pdf', 'image/jpeg': 'jpg', 'image/png': 'png' };
const BATCH_FILES = 10;
const BATCH_BYTES = 8 * 1024 * 1024;
const LOCK_MS = 10 * 60 * 1000;
const KIND = { deposit: 'Deposit', balance: 'Balance', other: 'Other', full: 'Full' };
const fileName = (...parts) => parts.filter(Boolean).join(' ').replace(/[\\/:*?"<>|\x00-\x1f]+/g, '-').slice(0, 150);
const hash = (x) => crypto.createHash('sha1').update(JSON.stringify(x)).digest('hex');

// Every document there is now: { key, sig, dir, name, type, load() }. The time in the key: SQLite can give the id of a
// deleted row to a new one, and the copy of the deleted document must stay in Drive.
async function documents(db) {
  const { loadQuote, pdfBuffer } = require('../routes/quotes');
  const settings = await require('../db').getSettings(db);
  const printed = Object.entries(settings).filter(([k]) => /^(company_|payment_term|quote_intro|bank_details)/.test(k)).sort();
  const out = [];
  for (const { id } of await db.all('SELECT id FROM quotations q WHERE EXISTS (SELECT 1 FROM quotation_items i WHERE i.quotation_id = q.id) ORDER BY id')) {
    const q = await loadQuote(db, id);
    const d = q.deal;
    const name = fileName(q.displayNumber, d.company || d.contact) + '.pdf';
    // Only what is printed: moving an enquiry to another stage does not send its PDF again.
    const sig = hash([name, printed, q.quote_date, q.valid_until, q.option_label, q.pax, q.discount, q.notes, q.terms,
      q.items.map((i) => [i.section, i.description, i.details, i.qty, i.unit, i.unit_price, i.amount]),
      [d.company, d.company_address, d.contact, d.salutation, d.position, d.phone, d.email, d.setting, d.event_date, d.event_date_text, d.event_time, d.venue, d.venue_address]]);
    out.push({ key: `quote ${id} ${q.created_at}`, sig, dir: 'Quotations', name, type: 'application/pdf', load: () => pdfBuffer(q, settings) });
  }
  const files = await db.all(`SELECT f.id, f.mime, f.created_at, f.invoice_id, i.number, i.scope, p.kind, p.paid_date, COALESCE(c.name, k.name) customer
    FROM files f LEFT JOIN invoices i ON i.id = f.invoice_id LEFT JOIN payments p ON p.id = f.payment_id
    JOIN deals d ON d.id = COALESCE(i.deal_id, p.deal_id) LEFT JOIN companies c ON c.id = d.company_id LEFT JOIN contacts k ON k.id = d.contact_id ORDER BY f.id`);
  for (const f of files) {
    // The number at the end keeps two uploads for the same invoice or payment apart.
    const name = (f.invoice_id ? fileName(f.number || 'Invoice', f.customer, KIND[f.scope], `#${f.id}`) : fileName(f.paid_date, f.customer, KIND[f.kind], `#${f.id}`)) + '.' + (EXT[f.mime] || 'bin');
    out.push({ key: `file ${f.id} ${f.created_at}`, sig: name, dir: f.invoice_id ? 'Invoices' : 'Payment Slips', name, type: f.mime,
      load: async () => Buffer.from((await db.get('SELECT data FROM files WHERE id = ?', f.id)).data, 'base64') });
  }
  return out;
}

// Sends the documents that are new or changed since last time, a few at a time. The first round can take a while, so
// it runs in the background and carries on at the next 15-minute call if it was cut off.
const running = new WeakMap();
function syncFiles(db) {
  if (!running.has(db)) running.set(db, sendFiles(db).finally(() => running.delete(db)));
  return running.get(db);
}
async function sendFiles(db) {
  const url = await get(db, 'backup_url');
  if (!url || (await get(db, 'backup_files_pending')) !== '1') return { skipped: true };
  await db.run(`INSERT OR IGNORE INTO settings (key, value) VALUES ('backup_files_lock', '')`);
  const lock = await db.run(`UPDATE settings SET value = ? WHERE key = 'backup_files_lock' AND value < ?`, sqlTime(new Date()), sqlTime(new Date(Date.now() - LOCK_MS)));
  if (!lock.changes) return { skipped: true };
  let sent = 0;
  const failed = [];
  try {
    const key = await get(db, 'backup_key');
    const done = new Map((await db.all('SELECT key, sig, drive_id FROM backup_files')).map((r) => [r.key, r]));
    let batch = [];
    const flush = async () => {
      if (!batch.length) return;
      // The owner changed the address or switched the backup off meanwhile.
      if ((await get(db, 'backup_url')) !== url) throw new Error('stopped');
      const r = await send(url, { key, files: batch.map(({ doc, buf }) => ({ dir: doc.dir, name: doc.name, type: doc.type, size: buf.length, old: (done.get(doc.key) || {}).drive_id || '', data: buf.toString('base64') })) });
      for (const [i, { doc }] of batch.entries()) {
        await db.run(`INSERT INTO backup_files (key, sig, drive_id) VALUES (?, ?, ?)
          ON CONFLICT(key) DO UPDATE SET sig = excluded.sig, drive_id = excluded.drive_id, sent_at = datetime('now')`, doc.key, doc.sig, String(r.files[i].id || ''));
      }
      sent += batch.length;
      batch = [];
      await setSetting(db, 'backup_files_lock', sqlTime(new Date()));
    };
    for (const doc of await documents(db)) {
      if ((done.get(doc.key) || {}).sig === doc.sig) continue;
      let buf;
      try { buf = await doc.load(); } catch (e) { console.error('backup file', doc.key, e.message); failed.push(doc.name); continue; }
      if (batch.length >= BATCH_FILES || batch.reduce((n, x) => n + x.buf.length, 0) + buf.length > BATCH_BYTES) await flush();
      batch.push({ doc, buf });
    }
    await flush();
    await setSetting(db, 'backup_files_pending', '');
    await setSetting(db, 'backup_files_error', failed.length ? `PDF: ${failed.slice(0, 3).join(', ')}` : '');
    if (!failed.length) await setSetting(db, 'backup_files_ok', sqlTime(new Date()));
    return { ok: !failed.length, sent };
  } catch (e) {
    if (e.message === 'stopped') return { skipped: true };
    console.error('backup files failed', e.message);
    await setSetting(db, 'backup_files_error', e.message.slice(0, 300));
    return { error: e.message, sent };
  } finally { await setSetting(db, 'backup_files_lock', ''); }
}

// Called every 15 minutes: the daily backup when it is due, then the documents.
async function tick(db) {
  await runDue(db);
  return syncFiles(db);
}

// The owner's Google script address. Another address is another Drive, so everything goes there again.
async function connect(db, url, now = new Date()) {
  if (url !== await get(db, 'backup_url')) await db.run('DELETE FROM backup_files');
  await setSetting(db, 'backup_url', url);
  await setSetting(db, 'backup_since', sqlTime(now));
  for (const k of ['backup_last_error', 'backup_files_error', 'backup_files_ok', 'backup_files_pending', 'backup_last_ok', 'backup_account', 'backup_folder']) await setSetting(db, k, '');
}

// Runs once after each 2 am; a failed one is tried again an hour later.
async function runDue(db, now = new Date()) {
  if (!(await get(db, 'backup_url'))) return { skipped: true };
  const my = new Date(now.getTime() + 8 * HOUR);
  const due = new Date(Date.UTC(my.getUTCFullYear(), my.getUTCMonth(), my.getUTCDate(), RUN_AT) - 8 * HOUR);
  if (due > now) due.setTime(due.getTime() - 24 * HOUR);
  if (await get(db, 'backup_last_ok') >= sqlTime(due)) return { skipped: true };
  // Claim the turn, so that two app processes do not both upload.
  await db.run(`INSERT OR IGNORE INTO settings (key, value) VALUES ('backup_last_try', '')`);
  const claim = await db.run(`UPDATE settings SET value = ? WHERE key = 'backup_last_try' AND value < ?`, sqlTime(now), sqlTime(new Date(now.getTime() - HOUR)));
  if (!claim.changes) return { skipped: true };
  return run(db, now);
}

// True when the backup is switched on but has not worked for 2 days (shown on every page to the Super Owner).
function late(settings, now = new Date()) {
  if (!settings.backup_url) return false;
  const limit = sqlTime(new Date(now.getTime() - 48 * HOUR));
  return [settings.backup_last_ok, settings.backup_files_ok].some((at) => (at || settings.backup_since || '') < limit);
}

// Put downloaded backup files (one .db.gz, or all its .partXofY) back together as a database file.
function unpack(files, out) {
  const n = (f) => Number((/\.part(\d+)of\d+$/.exec(f) || [])[1] || 0);
  const total = Number((/\.part\d+of(\d+)$/.exec(files[0]) || [])[1] || 1);
  if (files.length !== total) throw new Error(`This backup has ${total} file(s), got ${files.length}.`);
  if (fs.existsSync(out)) throw new Error(`${out} already exists; refusing to overwrite.`);
  const raw = Buffer.concat([...files].sort((a, b) => n(a) - n(b)).map((f) => fs.readFileSync(f)));
  fs.writeFileSync(out, zlib.gunzipSync(raw), { mode: 0o600, flag: 'wx' });
}

module.exports = { URL_OK, PART, EXCEL, net, script, snapshot, run, runDue, syncFiles, tick, connect, late, unpack, isFile, stamp };
