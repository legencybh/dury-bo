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
  let ids = 0;
  const iter = (list) => ({ hasNext: () => list.length > 0, next: () => list.shift() });
  const makeFile = (blob, at = new Date(), folder) => ({ id: 'D' + ++ids, blob, at, folder, trashed: false, getId() { return this.id; }, getSize: () => blob.data.length, getName: () => blob.name,
    getDateCreated: () => at, setTrashed(x) { this.trashed = x; }, getParents: () => iter([folder]) });
  const makeFolder = (name) => {
    const f = { name, id: 'F' + folders.length, files: [], trashed: false, isTrashed: () => f.trashed, getId: () => f.id, getUrl: () => 'https://drive.google.com/drive/folders/' + f.id,
      getOwner: () => ({ getEmail: () => 'owner@example.com' }), createFolder: makeFolder,
      createFile: (blob) => { const x = makeFile(blob, new Date(), f); f.files.push(x); return x; },
      getFilesByName: (n) => iter(f.files.filter((x) => !x.trashed && x.blob.name === n)),
      getFiles: () => iter(f.files.filter((x) => !x.trashed)) };
    folders.push(f);
    return f;
  };
  const ctx = vm.createContext({
    Utilities: { base64Decode: (s) => Buffer.from(s, 'base64'), newBlob: (data, type, name) => ({ data, type, name }) },
    PropertiesService: { getScriptProperties: () => ({ getProperty: (k) => props[k] || null, setProperty: (k, v) => { props[k] = v; } }) },
    DriveApp: { createFolder: makeFolder, getFolderById: (id) => { const f = folders.find((x) => x.id === id); if (!f) throw new Error('gone'); return f; },
      getFileById: (id) => { const x = folders.flatMap((f) => f.files).find((y) => y.id === id); if (!x) throw new Error('gone'); return x; } },
    ContentService: { MimeType: { JSON: 'json' }, createTextOutput: (s) => ({ text: s, setMimeType() { return this; } }) },
  });
  vm.runInContext(source, ctx);
  const names = (dir) => folders.filter((f) => f.name === dir).flatMap((f) => f.files.filter((x) => !x.trashed));
  return { folders, makeFile, ctx, dir: names, files: () => names('Dury BO Backup').filter((x) => x.blob.name !== Backup.EXCEL), excel: () => names('Dury BO Backup').filter((x) => x.blob.name === Backup.EXCEL),
    fetch: async (url, opt) => { const text = ctx.doPost({ postData: { contents: opt.body } }).text; return { status: 200, text: async () => text }; } };
}

async function setup(t) {
  const app = await startApp();
  const real = Backup.net.fetch;
  t.after(async () => { await Backup.syncFiles(app.db); Backup.net.fetch = real; await app.close(); });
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

  await Backup.syncFiles(db);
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

test('an Excel file with every part of the system goes along, always just the newest', async (t) => {
  const { app, db, boss, drive } = await setup(t);
  await boss.post('/deals', { company_name: 'Tan & Sons <KL>', contact_name: '=1+1', contact_phone: '0123456789', pax: '50', event_date: '2027-01-23' });
  const deal = await db.get('SELECT id FROM deals');
  await boss.post(`/deals/${deal.id}/quotes`, { template: 'onsite' });
  await db.run(`UPDATE quotations SET total = 1234.5, total_cost = 987.65`);
  await db.run(`INSERT INTO payments (deal_id, kind, amount_due, amount_paid) VALUES (?, 'deposit', 600, 100)`, deal.id);
  await db.run(`INSERT INTO settings (key, value) VALUES ('backup_url', ?)`, URL1);
  await db.run(`INSERT INTO messages (channel, direction, ext_id, addr, subject, body, sent_at) VALUES ('whatsapp', 'in', 'w1', '60123456789', NULL, 'Is KLCC ok?', '2026-12-30 20:00:00')`);
  await boss.post('/costs', { date: '2026-12-01', MK_C: '38', mix_MK_C: '100' });
  await db.run(`INSERT INTO suppliers (name, bank) VALUES ('Raub', 'CIMB 99')`);
  await db.run(`INSERT INTO settings (key, value) VALUES ('mail_pass', 'secret-mail')`);
  for (let i = 0; i < 2; i++) assert.ok((await Backup.run(db)).ok);
  assert.strictEqual(drive.excel().length, 1);

  // Read the zip back: every entry, by its local header.
  const xml = {};
  const z = drive.excel()[0].blob.data;
  for (let at = 0; z.readUInt32LE(at) === 0x04034b50;) {
    const size = z.readUInt32LE(at + 18), n = z.readUInt16LE(at + 26), from = at + 30 + n;
    xml[z.toString('utf8', at + 30, from)] = require('zlib').inflateRawSync(z.subarray(from, from + size)).toString();
    at = from + size;
  }
  assert.match(xml['xl/workbook.xml'], /客户.*询问.*提醒.*对话记录.*报价.*报价项目.*活动.*活动订货.*员工.*发票与付款.*每日进价.*供应商.*供应商价钱.*产品.*公司与规则.*登入账号/);
  const [customers, enquiries, log, quotes, pays, costs, users] = [1, 2, 4, 5, 10, 11, 16].map((i) => xml[`xl/worksheets/sheet${i}.xml`]);
  assert.match(customers, /Tan &amp; Sons &lt;KL&gt;/);
  assert.match(customers, /t="inlineStr"><is><t xml:space="preserve">0123456789</, 'the phone keeps its 0');
  assert.match(customers, /t="inlineStr"><is><t xml:space="preserve">=1\+1</, 'typed text is never a formula');
  assert.match(enquiries, /<c r="I2" s="2"><v>46410<\/v>/, '2027-01-23 is a real date');
  assert.match(log, /2026-12-31 04:00.*Tan &amp; Sons.*Is KLCC ok\?/, 'a WhatsApp message, with its customer, in Malaysia time');
  assert.match(costs, /猫山王.*<v>38<\/v>/);
  assert.match(users, /boss.*Super Owner/);
  assert.match(quotes, /<v>1234\.5<\/v>/);
  assert.match(pays, /<v>600<\/v>.*<v>100<\/v>.*<v>500<\/v>/);
  assert.doesNotMatch(Object.values(xml).join(''), /secret|CIMB 99|\$2[aby]\$/, 'no passwords, keys or supplier bank accounts');

  // An Excel problem does not undo the backup itself.
  Backup.net.fetch = async (u, o) => (JSON.parse(o.body).name === Backup.EXCEL ? { status: 200, text: async () => '{"ok":false,"error":"full"}' } : drive.fetch(u, o));
  await boss.post('/settings/backup/run', {});
  assert.match((await boss.get('/settings')).text, /备份好了，但是 Excel 没有存到/);
  assert.strictEqual(drive.files().length, 3);

  await boss.post('/users', { name: 'Two', username: 'two', role: 'owner', password: 'secret456' });
  const two = client(app.base);
  await two.post('/login', { username: 'two', password: 'secret456' });
  assert.strictEqual((await two.get('/backup/excel')).status, 403);
  assert.strictEqual((await boss.get('/backup/excel')).status, 200);
});

test('every quotation, invoice PDF and payment slip is its own file; a changed one takes the place of the old', async (t) => {
  const { db, boss, drive } = await setup(t);
  await boss.post('/deals', { company_name: 'ABC / KL', contact_name: 'Tan', contact_phone: '0123456789', pax: '50', event_date: '2027-01-23' });
  const deal = (await db.get('SELECT id FROM deals')).id;
  await boss.post(`/deals/${deal}/quotes`, { template: 'onsite' });
  const inv = Number((await db.run(`INSERT INTO invoices (deal_id, scope, amount, number) VALUES (?, 'deposit', 600, 'INV-7')`, deal)).lastInsertRowid);
  const pay = Number((await db.run(`INSERT INTO payments (deal_id, kind, amount_due, amount_paid, paid_date) VALUES (?, 'deposit', 600, 600, '2027-01-04')`, deal)).lastInsertRowid);
  const pdf = Buffer.from('%PDF-1.4 invoice'), jpg = crypto.randomBytes(500);
  await db.run(`INSERT INTO files (invoice_id, name, mime, size, data) VALUES (?, 'x', 'application/pdf', 1, ?)`, inv, pdf.toString('base64'));
  await db.run(`INSERT INTO files (payment_id, name, mime, size, data) VALUES (?, 'y', 'image/jpeg', 1, ?)`, pay, jpg.toString('base64'));
  await boss.post('/settings/backup', { backup_url: URL1 });
  await Backup.syncFiles(db);
  const names = (d) => drive.dir(d).map((f) => f.blob.name);
  const no = (await db.get('SELECT number FROM quotations')).number;
  assert.deepStrictEqual(names('Quotations'), [`${no} ABC - KL.pdf`]);
  assert.deepStrictEqual(names('Invoices'), ['INV-7 ABC - KL Deposit #1.pdf']);
  assert.deepStrictEqual(names('Payment Slips'), ['2027-01-04 ABC - KL Deposit #2.jpg']);
  assert.ok(drive.dir('Quotations')[0].blob.data.subarray(0, 5).equals(Buffer.from('%PDF-')));
  assert.ok(drive.dir('Invoices')[0].blob.data.equals(pdf) && drive.dir('Payment Slips')[0].blob.data.equals(jpg));
  assert.match((await boss.get('/settings')).text, /已存 3 个/);

  // Nothing changed (a new stage is not printed): nothing is sent again.
  await db.run(`UPDATE deals SET stage = 'quoted'`);
  await Backup.run(db);
  assert.deepStrictEqual(await Backup.syncFiles(db), { ok: true, sent: 0 });
  // A changed quotation replaces its file, also when its name changes.
  const old = drive.dir('Quotations')[0];
  await db.run(`UPDATE companies SET name = 'XYZ'`);
  await db.run(`UPDATE quotation_items SET qty = 9`);
  await Backup.run(db);
  assert.strictEqual((await Backup.syncFiles(db)).sent, 3);
  assert.deepStrictEqual(names('Quotations'), [`${no} XYZ.pdf`]);
  assert.ok(old.trashed);
  // Deleted in the BO: the copies stay in Drive, also when a new quotation gets the same id.
  await db.run(`UPDATE quotations SET created_at = '2026-01-01 00:00:00'`);
  await db.run(`UPDATE backup_files SET key = 'quote 1 2026-01-01 00:00:00' WHERE key LIKE 'quote%'`);
  await db.run('DELETE FROM deals');
  await boss.post('/deals', { company_name: 'New', contact_name: 'Lee', contact_phone: '0111111111', pax: '50' });
  await boss.post(`/deals/${(await db.get('SELECT id FROM deals')).id}/quotes`, { template: 'onsite' });
  await Backup.run(db);
  await Backup.syncFiles(db);
  assert.strictEqual(names('Quotations').length, 2);
  assert.strictEqual(names('Invoices').length, 1);

  // Google refuses: shown, and picked up again at the next round. Files outside our folders are never removed.
  const outside = drive.ctx.DriveApp.createFolder('Private').createFile({ name: 'mine.pdf', data: pdf });
  await db.run('UPDATE backup_files SET drive_id = ?', outside.id);
  await db.run(`UPDATE quotation_items SET qty = 11`);
  await Backup.run(db);
  Backup.net.fetch = async () => ({ status: 500, text: async () => 'oops' });
  assert.match((await Backup.syncFiles(db)).error, /500/);
  assert.match((await boss.get('/settings')).text, /还在传，会自己继续/);
  Backup.net.fetch = drive.fetch;
  assert.strictEqual((await Backup.tick(db)).sent, 1);
  assert.ok(!outside.trashed);

  const before = names('Quotations').length;
  assert.strictEqual(before, 3);
  // Another address is another Drive: everything goes there.
  await boss.post('/settings/backup', { backup_url: URL1.replace('test-1', 'test-2') });
  await Backup.syncFiles(db);
  assert.strictEqual(names('Quotations').length, 4, 'the new Drive gets every quotation again (here it is the same pretend Drive)');
});
