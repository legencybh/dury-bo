'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

test('the server exits by itself when the deploy touches tmp/restart.txt', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dury-restart-'));
  const file = path.join(dir, 'restart.txt');
  fs.writeFileSync(file, 'old');
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'src', 'server.js')], {
    env: { ...process.env, PORT: '0', DB_FILE: path.join(dir, 'db.sqlite'), RESTART_FILE: file, RESTART_WATCH_MS: '200' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  await new Promise((r, j) => { const t = setInterval(() => { if (/running on/.test(out)) { clearInterval(t); r(); } }, 50); setTimeout(() => j(new Error('no start: ' + out)), 10000); });
  await new Promise((r) => setTimeout(r, 500));
  assert.strictEqual(child.exitCode, null, 'still running while the file is unchanged');
  const later = new Date(Date.now() + 2000);
  fs.writeFileSync(file, 'deploy');
  fs.utimesSync(file, later, later);
  const code = await new Promise((r, j) => { child.on('exit', r); setTimeout(() => { child.kill(); j(new Error('did not exit')); }, 5000); });
  assert.strictEqual(code, 0);
  assert.match(out, /restarting to load the new version/);
  fs.rmSync(dir, { recursive: true, force: true });
});
