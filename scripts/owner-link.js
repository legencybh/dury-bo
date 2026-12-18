'use strict';
// Forgot the Owner password? Run this on the server (cPanel › Setup Node.js App › Run JS script › owner-link).
// It prints a one-time link, valid for 1 hour. Open it to set a new password or create a new Owner account.
const crypto = require('crypto');
const { open } = require('../src/db');

async function main() {
  const db = await open();
  const token = crypto.randomBytes(24).toString('base64url');
  const hash = crypto.createHash('sha256').update(token).digest('hex');
  const value = JSON.stringify({ hash, expires: Date.now() + 3600 * 1000 });
  await db.run(`INSERT INTO settings (key, value) VALUES ('owner_recovery', ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value`, value);
  const owners = await db.all(`SELECT username, active FROM users WHERE role = 'owner' ORDER BY id`);
  const base = (process.env.APP_URL || 'https://bo.durydury.com').replace(/\/$/, '');
  console.log('');
  console.log('现有 Owner 登入名 / Owner usernames: ' + (owners.map((o) => o.username + (o.active ? '' : ' (停用)')).join(', ') || '-'));
  console.log('');
  console.log('一次性链接（1 小时内有效）/ One-time link (valid 1 hour):');
  console.log(base + '/recover/' + token);
  console.log('');
  db.close();
}

main().catch((e) => { console.error(e); process.exit(1); });
