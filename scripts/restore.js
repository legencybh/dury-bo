'use strict';
// Full backup (Google Drive, or 设定 → 下载完整备份): turns the .db.gz file, or all its .partXofY files, back into a
// database file at DB_FILE. The file must not exist yet: rename the old one first, and stop the app.
// Usage: DB_FILE=/path/to/dury.db node scripts/restore.js dury-bo-2027-01-01-02-00.db.gz
//
// Old JSON backup: loads it into an EMPTY database.
// Usage: DATABASE_URL=... DATABASE_AUTH_TOKEN=... node scripts/restore.js dury-backup.json
const fs = require('fs');
const { open } = require('../src/db');
const { unpack } = require('../src/lib/backup');

async function main() {
  const file = process.argv[2];
  if (!file) throw new Error('Usage: node scripts/restore.js <backup file>');
  if (/\.db\.gz(\.part\d+of\d+)?$/.test(file)) {
    if (!process.env.DB_FILE) throw new Error('Set DB_FILE to where the database file should go.');
    unpack(process.argv.slice(2), process.env.DB_FILE);
    const db = await open('file:' + process.env.DB_FILE);
    const check = (await db.get('PRAGMA integrity_check')).integrity_check;
    if (check !== 'ok') throw new Error('The backup file is damaged: ' + check);
    console.log(`Restored to ${process.env.DB_FILE}: ${(await db.get('SELECT COUNT(*) c FROM deals')).c} enquiries, ${(await db.get('SELECT COUNT(*) c FROM files')).c} files`);
    return;
  }
  const dump = JSON.parse(fs.readFileSync(file, 'utf8'));
  const db = await open();
  if ((await db.get('SELECT COUNT(*) c FROM users')).c > 0) throw new Error('Database is not empty; refusing to overwrite.');
  await db.transaction(async (t) => {
    await t.run('DELETE FROM products');
    await t.run('DELETE FROM settings');
    for (const [table, rows] of Object.entries(dump.tables)) {
      for (const row of rows) {
        const cols = Object.keys(row);
        await t.run(`INSERT INTO ${table} (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`, ...cols.map((c) => row[c]));
      }
    }
  });
  console.log('Restored', Object.entries(dump.tables).map(([k, v]) => `${k}:${v.length}`).join(' '));
}

main().catch((e) => { console.error(e.message); process.exit(1); });
