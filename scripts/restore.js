'use strict';
// Restore a JSON backup (from 设定 → 下载备份) into an EMPTY database.
// Usage: DATABASE_URL=... DATABASE_AUTH_TOKEN=... node scripts/restore.js dury-backup.json
const fs = require('fs');
const { open } = require('../src/db');

async function main() {
  const file = process.argv[2];
  if (!file) throw new Error('Usage: node scripts/restore.js <backup.json>');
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
