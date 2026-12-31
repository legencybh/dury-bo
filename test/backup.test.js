'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const { startApp, client } = require('./helpers');
const Backup = require('../src/lib/backup');
const { open } = require('../src/db');

const URL1 = 'https://script.google.com/macros/s/AKfy_test-1/exec';

// Runs the real Google script against a pretend Drive.
function pretendDrive(source) {
  const folders = [];
  const props = {};
  const makeFile = (blob, at = new Date()) => ({ blob, at, trashed: false, getSize: () => blob.data.length, getName: () => blob.name, getDateCreated: () => at, setTrashed(x) { this.trashed = x; } });
  const makeFolder = (name) => {
    const f = { name, id: 'F' + folders.length, files: [], trashed: false, isTrashed: () => f.trashed, getId: () => f.id, getOwner: () => ({ getEmail: () => 'owner@example.com' }), getUrl: () => 'https://drive.google.com/drive/folders/' + f.id,
      createFile: (blob) => { const x = makeFile(blob); f.files.push(x); return x; },
      getFiles: () => { const list = f.files.filter((x) => !x.trashed); return { hasNext: () => list.length > 0, next: () => list.shift() }; } };
    folders.push(f);
    return f;
  };
  const ctx = vm.createContext({
    Utilities: { base64Decode: (s) => Buffer.from(s, 'base64'), newBlob: (data, type, name) => ({ data, type, name }) },
    PropertiesService: { getScriptProperties: () => ({ getProperty: (k) => props[k] || null, setProperty: (k, v) => { props[k] = v; } }) },
    DriveApp: { createFolder: makeFolder, getFolderById: (id) => { const f = folders.find((x) => x.id === id); if (!f) throw new Error('gone'); return f; } },
    ContentService: { MimeType: { JSON: 'json' }, createTextOutput: (s) => ({ text: s, setMimeType() { return this; } }) },
  });
  vm.runInContext(source, ctx);
  return { folders, makeFile, ctx, files: () => folders.flatMap((f) => f.files.filter((x) => !x.trashed)),
    fetch: async (url, opt) => { const text = ctx.doPost({ postData: { contents: opt.body } }).text; return { status: 200, text: async () => text }; } };
}

async function setup(t) {
  const app = await startApp();
  const real = Backup.net.fetch;
  t.after(async () => { Backup.net.fetch = real; await app.close(); });
  const boss = client(app.base);
  await boss.get('/setup');
  await boss.post('/setup', { name: 'Boss', username: 'boss', password: 'secret123' });
  const drive = pretendDrive(await Backup.script(app.db));
  Backup.net.fetch = drive.fetch;
  return { app, db: app.db, boss, drive };
}
const setting = async (db, k) => ((await db.get('SELECT value v FROM settings WHERE key = ?', k)) || {}).v;

test('saving the script address backs up at once, and the file restores with its invoice PDFs', async (t) => {
  const { db, boss, drive } = await setup(t);
  await boss.post('/deals', { company_name: 'ABC', contact_name: 'Tan', phone: '0123456789', title: 'Party', pax: '50' });
  const pdf = crypto.randomBytes(3000).toString('base64');
  await db.run(`INSERT INTO files (name, mime, size, data) VALUES ('inv.pdf', 'application/pdf', 3000, ?)`, pdf);
  await boss.post('/settings/backup', { backup_url: URL1 });
  let r = await boss.get('/settings');
  assert.match(r.text, /备份好了/);
  assert.match(r.text, /上次备份：/);
  assert.match(r.text, /drive\.google\.com\/drive\/folders\/F0/);
  assert.match(r.text, /Google 账号：owner@example\.com/);
  assert.strictEqual(drive.files().length, 1);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dury-restore-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, drive.files()[0].blob.name);
  fs.writeFileSync(file, drive.files()[0].blob.data);
  const out = path.join(dir, 'dury.db');
  const restore = () => execFileSync(process.execPath, [path.join(__dirname, '..', 'scripts', 'restore.js'), file], { env: { ...process.env, DB_FILE: out }, encoding: 'utf8', stdio: 'pipe' });
  assert.match(restore(), /1 enquiries, 1 files/);
  assert.throws(restore, /already exists/, 'never writes over a database');
  const back = await open('file:' + out);
  assert.strictEqual((await back.get('SELECT data FROM files')).data, pdf);
  assert.strictEqual((await back.get('SELECT name FROM users')).name, 'Boss');
  back.close();

  r = await boss.post('/settings/backup', { backup_url: '' });
  assert.match((await boss.get('/settings')).text, /备份已关掉/);
});

test('a big backup goes up in parts that join back together', async (t) => {
  const { db, drive } = await setup(t);
  await db.run(`INSERT INTO files (name, mime, size, data) VALUES ('big', 'application/pdf', 1, ?)`, crypto.randomBytes(Backup.PART + 2e6).toString('base64'));
  await db.run(`INSERT INTO settings (key, value) VALUES ('backup_url', ?)`, URL1);
  const r = await Backup.run(db);
  assert.ok(r.ok && r.parts === 2, JSON.stringify(r));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dury-parts-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const files = drive.files().map((f) => { const p = path.join(dir, f.blob.name); fs.writeFileSync(p, f.blob.data); return p; });
  assert.throws(() => Backup.unpack(files.slice(0, 1), path.join(dir, 'x.db')), /2 file/);
  Backup.unpack(files.reverse(), path.join(dir, 'x.db'));
  const back = await open('file:' + path.join(dir, 'x.db'));
  assert.strictEqual((await back.get('SELECT COUNT(*) c FROM files')).c, 1);
  back.close();
});

test('once a day after 2 am Malaysia time; a failure is tried again an hour later and shown', async (t) => {
  const { db, boss, drive } = await setup(t);
  const at = (s) => new Date(s + '+08:00');
  assert.ok((await Backup.runDue(db, at('2027-01-01T03:00:00'))).skipped, 'off until set up');
  await db.run(`INSERT INTO settings (key, value) VALUES ('backup_url', ?), ('backup_last_ok', '2026-12-31 01:00:00')`, URL1); // 9 am on 31 Dec
  assert.ok((await Backup.runDue(db, at('2027-01-01T01:45:00'))).skipped, 'not before 2 am');
  assert.ok((await Backup.runDue(db, at('2027-01-01T02:05:00'))).ok);
  assert.ok((await Backup.runDue(db, at('2027-01-01T02:20:00'))).skipped, 'only once');
  assert.ok((await Backup.runDue(db, at('2027-01-01T23:59:00'))).skipped);

  Backup.net.fetch = async () => ({ status: 200, text: async () => '<html>Sign in</html>' });
  assert.match((await Backup.runDue(db, at('2027-01-02T02:05:00'))).error, /Anyone/);
  assert.ok((await Backup.runDue(db, at('2027-01-02T02:20:00'))).skipped, 'waits an hour');
  assert.match(await setting(db, 'backup_last_error'), /Anyone/);
  Backup.net.fetch = drive.fetch;
  assert.ok((await Backup.runDue(db, at('2027-01-02T03:10:00'))).ok);
  assert.strictEqual(await setting(db, 'backup_last_error'), '');
  assert.strictEqual(drive.files().length, 2);

  await db.run(`UPDATE settings SET value = '2020-01-01 00:00:00' WHERE key = 'backup_last_ok'`);
  assert.match((await boss.get('/')).text, /超过 2 天没有成功/);
});

test('only the Super Owner reaches the backup, and the script takes nothing without the key', async (t) => {
  const { app, boss, drive } = await setup(t);
  await boss.post('/users', { name: 'Two', username: 'two', role: 'owner', password: 'secret456' });
  const two = client(app.base);
  await two.post('/login', { username: 'two', password: 'secret456' });
  assert.doesNotMatch((await two.get('/settings')).text, /doPost|id="backup"|\/backup\/full/);
  assert.strictEqual((await two.get('/backup/full')).status, 403);
  for (const p of ['/settings/backup', '/settings/backup/run']) assert.strictEqual((await two.post(p, { backup_url: URL1 })).status, 403);
  assert.strictEqual((await boss.get('/backup/full')).status, 200);
  await boss.post('/settings/backup', { backup_url: 'https://evil.example/macros/s/x/exec' });
  assert.match((await boss.get('/settings')).text, /网址不对/);
  assert.strictEqual(await setting(app.db, 'backup_url'), undefined);
  const r = JSON.parse(drive.ctx.doPost({ postData: { contents: JSON.stringify({ key: 'x', name: 'dury-bo-1.db.gz', data: '' }) } }).text);
  assert.deepStrictEqual(r, { ok: false, error: 'bad key' });
  assert.strictEqual(drive.folders.length, 0);
});

test('old backups: 30 days daily, then the first of each month for a year; other files stay', async (t) => {
  const { drive } = await setup(t);
  const folder = drive.ctx.DriveApp.createFolder('x');
  const now = new Date('2027-06-30T00:00:00Z');
  for (let i = 0; i < 500; i++) {
    const at = new Date(now - i * 24 * 3600 * 1000);
    folder.files.push(drive.makeFile({ name: `dury-bo-${at.toISOString().slice(0, 10)}-02-00.db.gz`, data: [] }, at));
  }
  folder.files.push(drive.makeFile({ name: 'my notes.pdf', data: [] }, new Date('2020-01-01')));
  drive.ctx.tidy(folder, now);
  const left = folder.files.filter((f) => !f.trashed).map((f) => f.blob.name);
  assert.ok(left.includes('my notes.pdf'));
  assert.ok(left.includes('dury-bo-2027-06-29-02-00.db.gz') && left.includes('dury-bo-2027-05-01-02-00.db.gz') && left.includes('dury-bo-2026-07-01-02-00.db.gz'));
  assert.ok(!left.includes('dury-bo-2027-05-02-02-00.db.gz') && !left.includes('dury-bo-2026-03-01-02-00.db.gz'));
  assert.ok(left.length >= 42 && left.length <= 45, String(left.length));
});
