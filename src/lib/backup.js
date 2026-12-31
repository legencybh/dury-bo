'use strict';
// Daily backup of the whole database (with invoice PDFs and payment slips) to the owner's Google Drive.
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
  if (r.size !== body.size) throw new Error('incomplete upload');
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

// Called every 15 minutes. Runs once after each 2 am; a failed one is tried again an hour later.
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
  return (settings.backup_last_ok || settings.backup_since || '') < sqlTime(new Date(now.getTime() - 48 * HOUR));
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

module.exports = { URL_OK, PART, EXCEL, net, script, snapshot, run, runDue, late, unpack, isFile, stamp };
